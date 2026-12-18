#!/usr/bin/env bash
# First-attempt job durations (completed_at - started_at, from the jobs API) for recent
# runs of one workflow, plus n / median / p25-p75 (IQR) / min / max. Reruns are excluded
# on purpose: a rerun skips tasks and lands on a warm machine, so it is not comparable.
#
#   job-durations.sh <owner/repo> [--workflow ci.yml] [--job ci] [--event pull_request|push]
#                    [--branch <name>] [--limit 20] [--since <date>] [--until <date>]
#                    [--runner <regex>] [--by-runner] [--step <regex>] [--with-cache]
#                    [--run-success] [--all] [--compare <date|commit>]
#
#   --job          job name to time (default: every job with a runner, one row each).
#                  Allows completed runs whose target job succeeded unless --run-success is set.
#   --since        lower bound on run created_at (YYYY-MM-DD or ISO 8601)
#   --until        upper bound on run created_at (YYYY-MM-DD or ISO 8601)
#   --runner       filter jobs whose runner name, labels or group match <regex>
#   --by-runner    stratify summaries by job x runner labels
#   --step         also report median / p25-p75 duration of steps matching <regex> (0 extra API calls)
#   --with-cache   opt-in: fetch job logs to parse ci-cache metrics/report lines alongside duration
#   --run-success  require run-level conclusion == success even when --job is set
#   --all          include runs and jobs that did not succeed
#   --compare      before/after mode: up to --limit runs before the date (YYYY-MM-DD or ISO 8601)
#                  or commit (committer date), and up to --limit runs since; prints a markdown
#                  table and warns loudly if runner label sets changed across the boundary
#
# Read-only. One API call per run (+1 per sampled job with --with-cache), checking the
# remaining quota first: keep --limit modest (5,000 calls/h per user).
# Output: TSV rows (run, created, event, branch, job, seconds, runner, labels), then summary;
# with --compare, the TSV of both sides on stderr and the markdown table on stdout.
set -euo pipefail

usage() { sed -n '2,29s/^# \{0,1\}//p' "$0" >&2; exit 2; }
die() { echo "job-durations: $*" >&2; exit 1; }

DATE_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9:]+(Z|[+-][0-9:]+)?)?$'

repo="" workflow=ci.yml job="" event="" branch="" limit=20
since_opt="" until_opt="" runner_re="" by_runner=false step_re="" with_cache=false
run_success=false all=false compare=""
while [[ $# -gt 0 ]]; do
  case $1 in
    --workflow) workflow=${2:-}; shift 2 ;;
    --job) job=${2:-}; shift 2 ;;
    --event) event=${2:-}; shift 2 ;;
    --branch) branch=${2:-}; shift 2 ;;
    --limit) limit=${2:-}; shift 2 ;;
    --since) since_opt=${2:-}; shift 2 ;;
    --until) until_opt=${2:-}; shift 2 ;;
    --runner) runner_re=${2:-}; shift 2 ;;
    --by-runner) by_runner=true; shift ;;
    --step) step_re=${2:-}; shift 2 ;;
    --with-cache) with_cache=true; shift ;;
    --run-success) run_success=true; shift ;;
    --all) all=true; shift ;;
    --compare) compare=${2:-}; shift 2 ;;
    -h | --help) usage ;;
    -*) usage ;;
    *) repo=$1; shift ;;
  esac
done
[[ $repo =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || usage
[[ $limit =~ ^[1-9][0-9]*$ ]] || { echo "bad --limit" >&2; exit 2; }
if [[ -n $since_opt && ! $since_opt =~ $DATE_RE ]]; then die "bad --since: expected YYYY-MM-DD or ISO 8601"; fi
if [[ -n $until_opt && ! $until_opt =~ $DATE_RE ]]; then die "bad --until: expected YYYY-MM-DD or ISO 8601"; fi

# Calls this run needs, against what is left of the hour's quota (rate_limit itself is free).
need=$limit
if [[ -n $compare ]]; then need=$((2 * limit + 3)); fi
if [[ $with_cache == true ]]; then
  if [[ -n $compare ]]; then need=$((need + 2 * limit)); else need=$((need + limit)); fi
fi
left=$(gh api rate_limit --jq .resources.core.remaining 2>/dev/null || echo "")
if [[ $left =~ ^[0-9]+$ ]] && ((left < need + 50)); then
  reset=$(gh api rate_limit --jq .resources.core.reset 2>/dev/null || echo "")
  die "needs ~$need API calls and only $left are left this hour${reset:+ (resets at epoch $reset)}: lower --limit or wait"
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
step_log="$work/steps.tsv"
cache_log="$work/cache.tsv"
: >"$step_log"
: >"$cache_log"

# Parses `ci-cache metrics:` (preferred) or `ci-cache report:` lines from a job log.
# Prints `tier\thit_pct` (or nothing if no ci-cache data found).
parse_cache_log() {
  awk '
    /ci-cache metrics:/ {
      tier = "unknown"; tc = 0; ta = 0; sh = 0; sm = 0
      if (match($0, /tier=[^[:space:]]+/)) tier = substr($0, RSTART + 5, RLENGTH - 5)
      if (match($0, /turbo_cached=[0-9]+/)) tc = substr($0, RSTART + 13, RLENGTH - 13) + 0
      if (match($0, /turbo_attempted=[0-9]+/)) ta = substr($0, RSTART + 16, RLENGTH - 16) + 0
      if (match($0, /sccache_hits=[0-9]+/)) sh = substr($0, RSTART + 13, RLENGTH - 13) + 0
      if (match($0, /sccache_misses=[0-9]+/)) sm = substr($0, RSTART + 15, RLENGTH - 15) + 0
      found_metrics = 1
      m_tier = tier; m_hits = tc + sh; m_total = ta + sh + sm
    }
    /ci-cache report: \| Session \|/ {
      if (match($0, /`[^`]+`/)) r_tier = substr($0, RSTART + 1, RLENGTH - 2)
    }
    /ci-cache report: \| sccache \|/ {
      if (match($0, /[0-9]+ hits, [0-9]+ misses/)) {
        s = substr($0, RSTART, RLENGTH)
        split(s, p, /[^0-9]+/)
        r_sh = p[1] + 0; r_sm = p[2] + 0
      }
    }
    /ci-cache report: \| Turbo \|/ {
      if (match($0, /[0-9]+ of [0-9]+ tasks from cache/)) {
        s = substr($0, RSTART, RLENGTH)
        split(s, p, /[^0-9]+/)
        r_tc = p[1] + 0; r_ta = p[2] + 0
      }
    }
    END {
      if (found_metrics) {
        if (m_total > 0) printf "%s\t%.1f\n", m_tier, 100 * m_hits / m_total
        else printf "%s\t\n", m_tier
      } else if (r_tier != "" || (r_ta + r_sh + r_sm) > 0) {
        tot = r_ta + r_sh + r_sm
        if (tot > 0) printf "%s\t%.1f\n", (r_tier != "" ? r_tier : "unknown"), 100 * (r_tc + r_sh) / tot
        else printf "%s\t\n", (r_tier != "" ? r_tier : "unknown")
      }
    }'
}

# Prints TSV rows for matching runs (plus optional --created query and boundary check).
# Columns emitted: run, created, event, branch, job, seconds, runner, labels
collect() { # <side> [created query] [strict_lt_date] [ge_date]
  local side=$1 created=${2:-} strict_lt=${3:-} ge_date=${4:-}
  local runs args run_filter
  args=(-R "$repo" --workflow "$workflow" --limit "$limit" --json "databaseId,createdAt,event,headBranch,conclusion,status")
  if [[ -n $event ]]; then args+=(--event "$event"); fi
  if [[ -n $branch ]]; then args+=(--branch "$branch"); fi
  if [[ -n $created ]]; then args+=(--created "$created"); fi

  # When --job is specified (without --run-success or --all), allow completed runs whose
  # other jobs failed and filter on the target job's own conclusion below.
  if [[ $all == true ]] || [[ -n $job && $run_success == false ]]; then
    run_filter='true'
  else
    run_filter='.conclusion == "success"'
  fi

  runs=$(gh run list "${args[@]}" --jq \
    ".[] | select(.status == \"completed\") | select($run_filter)
     | select(\"$strict_lt\" == \"\" or .createdAt < \"$strict_lt\")
     | select(\"$ge_date\" == \"\" or .createdAt >= \"$ge_date\")
     | [.databaseId, .createdAt, .event, .headBranch, (.conclusion // \"\")] | @tsv")
  [[ -n $runs ]] || return 0

  while IFS=$'\t' read -r id created_at ev br run_concl; do
    # attempts/1: the first attempt only, even when the run was rerun later.
    if ! jobs=$(gh api "repos/$repo/actions/runs/$id/attempts/1/jobs?per_page=100" 2>/dev/null); then
      echo "run $id: could not read its jobs" >&2
      continue
    fi
    # Jobs with a runner only: API-created check runs show up as pseudo-jobs without one.
    local job_lines
    job_lines=$(jq -r \
      --arg job "$job" --arg id "$id" --arg created "$created_at" --arg ev "$ev" --arg br "$br" \
      --arg run_concl "$run_concl" --arg runner_re "$runner_re" --argjson all "$all" '
      .jobs[]
      | select(.runner_name != null and .runner_name != "" and .started_at != null and .completed_at != null)
      | select($job == "" or .name == $job)
      | select($all or ((.conclusion // $run_concl) == "success"))
      | ((.labels // []) | map(tostring) | unique | join(",")) as $lbls
      | (if $lbls != "" then $lbls else (.runner_group_name // "") end) as $eff_lbls
      | ("\(.runner_name // "") \($lbls) \(.runner_group_name // "")") as $runner_haystack
      | select($runner_re == "" or ($runner_haystack | test($runner_re)))
      | [(.id // ""), $id, $created, $ev, $br, .name,
         ((.completed_at | fromdateiso8601) - (.started_at | fromdateiso8601)),
         .runner_name, $eff_lbls] | @tsv' \
      <<<"$jobs")

    [[ -n $job_lines ]] || continue
    while IFS=$'\t' read -r jid rid rc rev rbr jname secs rname rlbls; do
      printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$rid" "$rc" "$rev" "$rbr" "$jname" "$secs" "$rname" "$rlbls"
      local jkey=$jname
      if [[ $by_runner == true ]]; then
        jkey="$jname [${rlbls:-$rname}]"
      fi
      if [[ $with_cache == true && $jid =~ ^[0-9]+$ ]]; then
        local log_text parsed
        if log_text=$(gh api "repos/$repo/actions/jobs/$jid/logs" 2>/dev/null); then
          parsed=$(parse_cache_log <<<"$log_text")
          if [[ -n $parsed ]]; then
            printf '%s\t%s\t%s\n' "$side" "$jkey" "$parsed" >>"$cache_log"
          fi
        fi
      fi
    done <<<"$job_lines"

    if [[ -n $step_re ]]; then
      jq -r \
        --arg side "$side" --arg job "$job" --arg run_concl "$run_concl" \
        --arg runner_re "$runner_re" --arg step_re "$step_re" \
        --argjson all "$all" --argjson by_runner "$by_runner" '
        .jobs[]
        | select(.runner_name != null and .runner_name != "" and .started_at != null and .completed_at != null)
        | select($job == "" or .name == $job)
        | select($all or ((.conclusion // $run_concl) == "success"))
        | ((.labels // []) | map(tostring) | unique | join(",")) as $lbls
        | (if $lbls != "" then $lbls else (.runner_group_name // "") end) as $eff_lbls
        | ("\(.runner_name // "") \($lbls) \(.runner_group_name // "")") as $runner_haystack
        | select($runner_re == "" or ($runner_haystack | test($runner_re)))
        | (if $by_runner then "\(.name) [\(if $eff_lbls != "" then $eff_lbls else .runner_name end)]" else .name end) as $jkey
        | (.steps // [])[]
        | select(.started_at != null and .completed_at != null)
        | select($all or ((.conclusion // "success") == "success"))
        | select(.name | test($step_re))
        | [$side, "\($jkey) / \(.name)",
           ((.completed_at | fromdateiso8601) - (.started_at | fromdateiso8601))] | @tsv' \
        <<<"$jobs" >>"$step_log"
    fi
  done <<<"$runs"
}

# `key n median p25 p75 min max` from TSV rows on stdin (group key from col 5 [+ col 8/7], seconds col 6).
stats() {
  local group_runner=$1
  awk -F'\t' -v by_runner="$group_runner" '
    function quantile(v, n, p,    pos, lo_i, hi_i, frac) {
      pos = 1 + p * (n - 1)
      lo_i = int(pos)
      hi_i = (pos == lo_i) ? lo_i : lo_i + 1
      frac = pos - lo_i
      return v[lo_i] + frac * (v[hi_i] - v[lo_i])
    }
    {
      k = $5
      if (by_runner == "true") {
        lbl = ($8 != "") ? $8 : $7
        k = $5 " [" lbl "]"
      }
      s[k] = s[k] " " $6
    }
    END {
      for (j in s) {
        n = split(substr(s[j], 2), v, " ")
        for (i = 2; i <= n; i++) {
          x = v[i] + 0; k2 = i - 1
          while (k2 > 0 && v[k2] + 0 > x) { v[k2 + 1] = v[k2]; k2-- }
          v[k2 + 1] = x
        }
        med = quantile(v, n, 0.5)
        p25 = quantile(v, n, 0.25)
        p75 = quantile(v, n, 0.75)
        printf "%s\t%d\t%.0f\t%.0f\t%.0f\t%d\t%d\n", j, n, med, p25, p75, v[1], v[n]
      }
    }' | LC_ALL=C sort
}

# `key n median p25 p75 min max` from generic `side\tkey\tseconds` rows filtered by side.
step_stats() { # <side>
  local want_side=$1
  awk -F'\t' -v side="$want_side" '
    function quantile(v, n, p,    pos, lo_i, hi_i, frac) {
      pos = 1 + p * (n - 1)
      lo_i = int(pos)
      hi_i = (pos == lo_i) ? lo_i : lo_i + 1
      frac = pos - lo_i
      return v[lo_i] + frac * (v[hi_i] - v[lo_i])
    }
    $1 == side { s[$2] = s[$2] " " $3 }
    END {
      for (j in s) {
        n = split(substr(s[j], 2), v, " ")
        for (i = 2; i <= n; i++) {
          x = v[i] + 0; k2 = i - 1
          while (k2 > 0 && v[k2] + 0 > x) { v[k2 + 1] = v[k2]; k2-- }
          v[k2 + 1] = x
        }
        med = quantile(v, n, 0.5)
        p25 = quantile(v, n, 0.25)
        p75 = quantile(v, n, 0.75)
        printf "%s\t%d\t%.0f\t%.0f\t%.0f\t%d\t%d\n", j, n, med, p25, p75, v[1], v[n]
      }
    }' "$step_log" | LC_ALL=C sort
}

# Cache summary per (side, key): `side\tkey\tmedian_hit_pct\ttiers`
cache_summary_file="$work/cache-summary.tsv"
build_cache_summary() {
  : >"$cache_summary_file"
  [[ -s $cache_log ]] || return 0
  awk -F'\t' '
    function quantile(v, n, p,    pos, lo_i, hi_i, frac) {
      pos = 1 + p * (n - 1)
      lo_i = int(pos)
      hi_i = (pos == lo_i) ? lo_i : lo_i + 1
      frac = pos - lo_i
      return v[lo_i] + frac * (v[hi_i] - v[lo_i])
    }
    {
      k = $1 SUBSEP $2
      seen[k] = 1
      if ($3 != "") tiers[k, $3] = 1
      if ($4 != "") pcts[k] = pcts[k] " " $4
    }
    END {
      for (k in seen) {
        split(k, kp, SUBSEP)
        side = kp[1]; j = kp[2]
        med = ""
        if (pcts[k] != "") {
          n = split(substr(pcts[k], 2), v, " ")
          for (i = 2; i <= n; i++) {
            x = v[i] + 0; m = i - 1
            while (m > 0 && v[m] + 0 > x) { v[m + 1] = v[m]; m-- }
            v[m + 1] = x
          }
          med = sprintf("%.1f%%", quantile(v, n, 0.5))
        }
        nt = 0
        for (tk in tiers) {
          split(tk, tp, SUBSEP)
          if (tp[1] == side && tp[2] == j) { tlist[++nt] = tp[3] }
        }
        for (i = 2; i <= nt; i++) {
          x = tlist[i]; m = i - 1
          while (m > 0 && tlist[m] > x) { tlist[m + 1] = tlist[m]; m-- }
          tlist[m + 1] = x
        }
        tstr = ""
        for (i = 1; i <= nt; i++) tstr = (i == 1 ? tlist[i] : tstr "," tlist[i])
        printf "%s\t%s\t%s\t%s\n", side, j, med, tstr
      }
    }' "$cache_log" | LC_ALL=C sort >"$cache_summary_file"
}

header=$'run\tcreated\tevent\tbranch\tjob\tseconds\trunner\tlabels'

if [[ -z $compare ]]; then
  created_q=""
  if [[ -n $since_opt && -n $until_opt ]]; then
    created_q="$since_opt..$until_opt"
  elif [[ -n $since_opt ]]; then
    created_q=">=$since_opt"
  elif [[ -n $until_opt ]]; then
    created_q="<=$until_opt"
  fi
  rows=$(collect "single" "$created_q")
  [[ -n $rows ]] || die "no matching completed runs"
  build_cache_summary
  printf '%s\n%s\n\n' "$header" "$rows"
  stats "$by_runner" <<<"$rows" | while IFS=$'\t' read -r j n med p25 p75 lo hi; do
    cache_extra=""
    if [[ $with_cache == true && -s $cache_summary_file ]]; then
      cinfo=$(awk -F'\t' -v j="$j" '$1 == "single" && $2 == j {
        if ($3 != "" && $4 != "") printf " cache=%s (tier=%s)", $3, $4
        else if ($4 != "") printf " cache=tier:%s", $4
        exit
      }' "$cache_summary_file")
      cache_extra=$cinfo
    fi
    printf '%s: n=%d median=%d s (%s min) min=%d max=%d p25-p75=%d-%d s%s%s\n' \
      "$j" "$n" "$med" "$(awk -v s="$med" 'BEGIN { printf "%.1f", s / 60 }')" "$lo" "$hi" "$p25" "$p75" \
      "$cache_extra" \
      "$( ((n < 5)) && echo "  <- fewer than 5 runs: no verdict yet")"
  done
  if [[ -n $step_re && -s $step_log ]]; then
    echo
    echo "Steps matching /$step_re/:"
    step_stats "single" | while IFS=$'\t' read -r sk n med p25 p75 lo hi; do
      printf '  %s: n=%d median=%d s (%s min) min=%d max=%d p25-p75=%d-%d s\n' \
        "$sk" "$n" "$med" "$(awk -v s="$med" 'BEGIN { printf "%.1f", s / 60 }')" "$lo" "$hi" "$p25" "$p75"
    done
  fi
  exit 0
fi

# --compare: a date, an ISO time, or a commit (resolved to its committer date).
if [[ $compare =~ $DATE_RE ]]; then
  since=$compare
elif [[ $compare =~ ^[0-9a-f]{7,40}$ ]]; then
  since=$(gh api "repos/$repo/commits/$compare" --jq .commit.committer.date 2>/dev/null) ||
    die "could not resolve commit $compare in $repo"
  [[ -n $since ]] || die "commit $compare has no committer date"
else
  die "--compare takes a date (YYYY-MM-DD), an ISO 8601 time or a commit SHA"
fi

if [[ -n $since_opt ]]; then
  before_q="$since_opt..$since"
  before=$(collect "before" "$before_q" "$since" "")
else
  before=$(collect "before" "<$since")
fi
if [[ -n $until_opt ]]; then
  after_q="$since..$until_opt"
  after=$(collect "after" "$after_q" "" "$since")
else
  after=$(collect "after" ">=$since")
fi

{
  printf 'side\t%s\n' "$header"
  if [[ -n $before ]]; then awk '{ print "before\t" $0 }' <<<"$before"; fi
  if [[ -n $after ]]; then awk '{ print "after\t" $0 }' <<<"$after"; fi
} >&2
[[ -n $before || -n $after ]] || die "no matching completed runs on either side of $since"
build_cache_summary

# Detect runner label-set changes across before vs after per job (without --by-runner hiding it).
runner_warnings_file="$work/runner-warnings.tsv"
{
  if [[ -n $before ]]; then awk -F'\t' '{ lbl = ($8 != "") ? $8 : $7; print "before\t" $5 "\t" lbl }' <<<"$before"; fi
  if [[ -n $after ]]; then awk -F'\t' '{ lbl = ($8 != "") ? $8 : $7; print "after\t" $5 "\t" lbl }' <<<"$after"; fi
} | awk -F'\t' '
  {
    jobs[$2] = 1
    sets[$1, $2, $3] = 1
  }
  function joined(side, j,    arr, n, k, kp, i, m, x, out) {
    n = 0
    for (k in sets) {
      split(k, kp, SUBSEP)
      if (kp[1] == side && kp[2] == j) arr[++n] = kp[3]
    }
    for (i = 2; i <= n; i++) {
      x = arr[i]; m = i - 1
      while (m > 0 && arr[m] > x) { arr[m + 1] = arr[m]; m-- }
      arr[m + 1] = x
    }
    out = ""
    for (i = 1; i <= n; i++) out = (i == 1 ? arr[i] : out "; " arr[i])
    return out
  }
  END {
    nj = 0
    for (j in jobs) jlist[++nj] = j
    for (i = 2; i <= nj; i++) {
      x = jlist[i]; m = i - 1
      while (m > 0 && jlist[m] > x) { jlist[m + 1] = jlist[m]; m-- }
      jlist[m + 1] = x
    }
    for (i = 1; i <= nj; i++) {
      j = jlist[i]
      b = joined("before", j)
      a = joined("after", j)
      if (b != "" && a != "" && b != a) {
        printf "%s\t%s\t%s\n", j, b, a
      }
    }
  }' >"$runner_warnings_file"

join_stats() { # side\tjob\tn\tmed\tp25\tp75\tlo\thi
  local side rows
  for side in before after; do
    rows=$before
    [[ $side == after ]] && rows=$after
    if [[ -n $rows ]]; then stats "$by_runner" <<<"$rows" | sed "s/^/$side\t/"; fi
  done
}

concl_label="successful runs"
if [[ $all == true ]]; then
  concl_label="all conclusions"
elif [[ -n $job && $run_success == false ]]; then
  concl_label="successful jobs"
fi
filters="workflow \`$workflow\`${event:+, event \`$event\`}${branch:+, branch \`$branch\`}${since_opt:+, since \`$since_opt\`}${until_opt:+, until \`$until_opt\`}${runner_re:+, runner \`$runner_re\`}, $concl_label only, first attempts"

join_stats | awk -F'\t' \
  -v since="$since" -v compare="$compare" -v filters="$filters" \
  -v with_cache="$with_cache" -v cache_file="$cache_summary_file" '
  function fmt(s) { return sprintf("%.1f min", s / 60) }
  BEGIN {
    if (with_cache == "true") {
      while ((getline line < cache_file) > 0) {
        split(line, f, "\t")
        if (f[3] != "" && f[4] != "") cval[f[1], f[2]] = f[3] " (" f[4] ")"
        else if (f[4] != "") cval[f[1], f[2]] = f[4]
      }
      close(cache_file)
    }
  }
  {
    jobs[$2] = 1
    n[$1, $2] = $3; med[$1, $2] = $4; p25[$1, $2] = $5; p75[$1, $2] = $6; lo[$1, $2] = $7; hi[$1, $2] = $8
  }
  END {
    nj = 0
    for (j in jobs) jlist[++nj] = j
    for (i = 2; i <= nj; i++) {
      x = jlist[i]; m = i - 1
      while (m > 0 && jlist[m] > x) { jlist[m + 1] = jlist[m]; m-- }
      jlist[m + 1] = x
    }
    label = (compare == since) ? since : compare " (" since ")"
    printf "First-attempt job duration, median, before vs since %s (%s):\n\n", label, filters
    if (with_cache == "true") {
      print "| Job | Before | After | Change | Cache (Before → After) |"
      print "| --- | ---: | ---: | ---: | --- |"
    } else {
      print "| Job | Before | After | Change |"
      print "| --- | ---: | ---: | ---: |"
    }
    few = 0
    for (i = 1; i <= nj; i++) {
      j = jlist[i]
      b = (("before", j) in n) ? sprintf("%s (n=%d, p25–p75 %s–%s, %s–%s)", fmt(med["before", j]), n["before", j], fmt(p25["before", j]), fmt(p75["before", j]), fmt(lo["before", j]), fmt(hi["before", j])) : "no runs"
      a = (("after", j) in n) ? sprintf("%s (n=%d, p25–p75 %s–%s, %s–%s)", fmt(med["after", j]), n["after", j], fmt(p25["after", j]), fmt(p75["after", j]), fmt(lo["after", j]), fmt(hi["after", j])) : "no runs"
      c = "n/a"
      if ((("before", j) in n) && (("after", j) in n) && med["before", j] > 0)
        c = sprintf("%+.0f %%", 100 * (med["after", j] - med["before", j]) / med["before", j])
      if (n["before", j] + 0 < 5 || n["after", j] + 0 < 5) { c = c " *"; few = 1 }
      if (with_cache == "true") {
        cb = (("before", j) in cval) ? cval["before", j] : "n/a"
        ca = (("after", j) in cval) ? cval["after", j] : "n/a"
        printf "| `%s` | %s | %s | %s | %s → %s |\n", j, b, a, c, cb, ca
      } else {
        printf "| `%s` | %s | %s | %s |\n", j, b, a, c
      }
    }
    if (few) print "\n\\* fewer than 5 runs on one side: no verdict yet."
  }'

if [[ -s $runner_warnings_file ]]; then
  echo
  while IFS=$'\t' read -r wjob wbefore wafter; do
    echo "job-durations: WARNING: runner labels changed between before and after for '$wjob': [$wbefore] -> [$wafter] (re-run with --by-runner or --runner)" >&2
    # shellcheck disable=SC2016 # backticks are literal markdown, not command substitution
    printf '> **WARNING:** runner labels changed between before and after for `%s` (`%s` -> `%s`). Re-run with `--by-runner` or `--runner` so runner migrations are not conflated with cache changes.\n' \
      "$wjob" "$wbefore" "$wafter"
  done <"$runner_warnings_file"
fi

if [[ -n $step_re && -s $step_log ]]; then
  {
    step_stats "before" | sed 's/^/before\t/'
    step_stats "after" | sed 's/^/after\t/'
  } | awk -F'\t' -v pat="$step_re" '
    function fmt(s) { return (s < 60) ? sprintf("%d s", s) : sprintf("%.1f min", s / 60) }
    {
      keys[$2] = 1
      n[$1, $2] = $3; med[$1, $2] = $4; p25[$1, $2] = $5; p75[$1, $2] = $6
    }
    END {
      nk = 0
      for (k in keys) klist[++nk] = k
      for (i = 2; i <= nk; i++) {
        x = klist[i]; m = i - 1
        while (m > 0 && klist[m] > x) { klist[m + 1] = klist[m]; m-- }
        klist[m + 1] = x
      }
      if (nk == 0) exit
      printf "\nStep durations matching `%s`:\n\n", pat
      print "| Step | Before | After | Change |"
      print "| --- | ---: | ---: | ---: |"
      for (i = 1; i <= nk; i++) {
        k = klist[i]
        b = (("before", k) in n) ? sprintf("%s (n=%d, p25–p75 %s–%s)", fmt(med["before", k]), n["before", k], fmt(p25["before", k]), fmt(p75["before", k])) : "no runs"
        a = (("after", k) in n) ? sprintf("%s (n=%d, p25–p75 %s–%s)", fmt(med["after", k]), n["after", k], fmt(p25["after", k]), fmt(p75["after", k])) : "no runs"
        c = "n/a"
        if ((("before", k) in n) && (("after", k) in n) && med["before", k] > 0)
          c = sprintf("%+.0f %%", 100 * (med["after", k] - med["before", k]) / med["before", k])
        printf "| `%s` | %s | %s | %s |\n", k, b, a, c
      }
    }'
fi
