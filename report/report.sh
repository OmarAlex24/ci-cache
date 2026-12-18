#!/usr/bin/env bash
# Step of report/action.yml: writes a ci-cache table to the job summary
# ($GITHUB_STEP_SUMMARY) at the end of the job:
#   - the session's tier and branch (inputs, or what the setup action left in
#     $RUNNER_TEMP/ci-cache/session);
#   - sccache hits, misses, hit rate, average hit-read latency, timeouts/errors, and an
#     estimate of the compile time the hits saved;
#   - Turbo tasks from cache vs executed (remote vs local, wall duration, timeSaved,
#     remote restore overhead), plus a per-task-family breakdown table and red-flag callouts;
#   - Go (ci-cache-go) and Archive cache stats;
#   - the sandbox vs CI fingerprint comparison, plus a late-job toolchain drift check if
#     toolchains changed after ci-cache/setup;
#   - one secret-free machine-readable `ci-cache metrics:` line for job-durations.sh.
#
# It never fails the job: every problem becomes a row that says so, and it always exits 0.
# It never prints sccache's cache location (with WebDAV it is the Worker's URL) or tokens.
set -uo pipefail
tmp_files=()
cleanup() {
  if ((${#tmp_files[@]} > 0)); then rm -f "${tmp_files[@]}" 2>/dev/null || true; fi
  exit 0
}
trap cleanup EXIT

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
scripts=${CI_CACHE_SCRIPTS:-$here/../scripts}
state=${RUNNER_TEMP:+$RUNNER_TEMP/ci-cache}

# Value of `name=` in a key=value state file.
state_value() { # <file> <name>
  [[ -r $1 ]] || return 0
  sed -n "s/^$2=//p" "$1" | head -1
}

# Workflow-command data: %, CR and LF must be escaped.
command_data() {
  local s=$1
  s=${s//'%'/'%25'}
  s=${s//$'\r'/'%0D'}
  s=${s//$'\n'/'%0A'}
  printf '%s' "$s"
}

# A markdown cell from text we don't control (branch names, task names, remote fingerprints).
md() {
  local s=${1:0:200}
  s=${s//'&'/'&amp;'}
  s=${s//'<'/'&lt;'}
  s=${s//'>'/'&gt;'}
  s=${s//'|'/'&#124;'}
  s=${s//'`'/'&#96;'}
  s=${s//'['/'&#91;'}
  s=${s//']'/'&#93;'}
  printf '%s' "$s"
}

# Extracts one normalized value from a fingerprint file (`== section` / `label: value`).
fp_field() { # <file> <section> <label>
  awk -v want_sec="$2" -v want_lbl="$3" '
    /^== / { sec = substr($0, 4); next }
    sec == want_sec {
      i = index($0, ":"); if (!i) next
      lbl = substr($0, 1, i - 1)
      if (lbl != want_lbl) next
      v = substr($0, i + 1)
      sub(/^[ \t]+/, "", v); sub(/[ \t]+$/, "", v)
      if (v == "(no instalado)") v = "(not installed)"
      print v
      exit
    }' "$1" 2>/dev/null
}

# `hits misses compilations compile_ms hit_read_ms timeouts read_errors write_errors`
# from sccache's JSON stats.
sccache_counts() { # <json file>
  if command -v jq >/dev/null 2>&1; then
    jq -r '.stats | def ms(d): ((d.secs // 0) * 1000 + (d.nanos // 0) / 1000000 | floor);
      [([.cache_hits.counts[]?] | add // 0), ([.cache_misses.counts[]?] | add // 0),
       (.compilations // 0), ms(.compiler_write_duration // {}), ms(.cache_read_hit_duration // {}),
       (.cache_timeouts // 0), (.cache_read_errors // 0), (.cache_write_errors // 0)] | @tsv' "$1"
  else
    python3 -c '
import json, sys
s = json.load(open(sys.argv[1]))["stats"]
ms = lambda d: int((d or {}).get("secs", 0) * 1000 + (d or {}).get("nanos", 0) / 1e6)
print(sum(s["cache_hits"]["counts"].values()), sum(s["cache_misses"]["counts"].values()),
      s.get("compilations", 0), ms(s.get("compiler_write_duration")), ms(s.get("cache_read_hit_duration")),
      s.get("cache_timeouts", 0), s.get("cache_read_errors", 0), s.get("cache_write_errors", 0), sep="\t")' "$1"
  fi
}

# Analyzes turbo run summaries and emits structured TSV records:
#   SUMMARY       runs cached attempted remote local wall_ms saved_ms restore_ms uncacheable_total dot_turbo_tasks loose_runs
#   FAMILY        family cached attempted remote local misses uncacheable miss_wall_ms saved_ms
#   UNCACHEABLE   taskId    (up to 5)
#   SLOWEST_MISS  taskId dur_ms (up to 5)
turbo_analyze() { # <min_start_ms> <json files...>
  local min_start=$1
  shift
  if command -v jq >/dev/null 2>&1; then
    jq -rs --argjson min_start "$min_start" '
      def dur(e): ((e.endTime // 0) - (e.startTime // 0) | if . > 0 then . else 0 end);
      def is_hit: (.cache.status == "HIT");
      def is_remote: (is_hit and ((.cache.source == "REMOTE") or ((.cache.remote == true) and (.cache.local != true))));
      def is_local: (is_hit and (is_remote | not));
      def is_uncacheable: (.resolvedTaskDefinition.cache == false);
      def fam: ((.task // "") | if . != "" then . else ((.taskId // "unknown") | sub("^[^#]*#"; "")) end);
      def has_dot_turbo: ((.inputs // {}) | keys | any(test("(^|/)\\.turbo(/|$)")));

      (map(select($min_start <= 0 or ((.execution.startTime // 0) >= $min_start)))) as $runs |
      ([$runs[].tasks[]?]) as $tasks |
      ($runs | length) as $run_count |
      ([$runs[].execution.cached // 0] | add // 0) as $cached |
      ([$runs[].execution.attempted // 0] | add // 0) as $attempted |
      ([$tasks[] | select(is_remote)] | length) as $remote |
      ([$tasks[] | select(is_local)] | length) as $local |
      ([$runs[] | dur(.execution // {})] | add // 0) as $wall_ms |
      ([$tasks[].cache.timeSaved // 0] | add // 0) as $saved_ms |
      ([$tasks[] | select(is_remote) | dur(.execution // {})] | add // 0) as $restore_ms |
      ([$tasks[] | select(is_uncacheable)] | length) as $uncacheable_total |
      ([$tasks[] | select(has_dot_turbo)] | length) as $dot_turbo_tasks |
      ([$runs[] | select((.envMode == "loose") or ((.tasks // []) | any(.envMode == "loose")))] | length) as $loose_runs |

      (["SUMMARY", $run_count, $cached, $attempted, $remote, $local, $wall_ms, $saved_ms, $restore_ms, $uncacheable_total, $dot_turbo_tasks, $loose_runs] | @tsv),

      (
        $tasks | group_by(fam) | map({
          family: (.[0] | fam),
          cached: ([.[] | select(is_hit)] | length),
          attempted: length,
          remote: ([.[] | select(is_remote)] | length),
          local: ([.[] | select(is_local)] | length),
          misses: ([.[] | select((is_hit | not) and (is_uncacheable | not))] | length),
          uncacheable: ([.[] | select(is_uncacheable)] | length),
          miss_wall_ms: ([.[] | select(is_hit | not) | dur(.execution // {})] | add // 0),
          saved_ms: ([.[].cache.timeSaved // 0] | add // 0)
        }) | sort_by([-.miss_wall_ms, -.misses, .family])[] |
        ["FAMILY", .family, .cached, .attempted, .remote, .local, .misses, .uncacheable, .miss_wall_ms, .saved_ms] | @tsv
      ),

      (
        [$tasks[] | select(is_uncacheable) | (.taskId // fam)] | unique[:5][] |
        ["UNCACHEABLE", .] | @tsv
      ),

      (
        [$tasks[] | select(is_hit | not) | { id: (.taskId // fam), d: dur(.execution // {}) }] |
        sort_by([-.d, .id])[:5][] |
        ["SLOWEST_MISS", .id, .d] | @tsv
      )
    ' "$@"
  else
    python3 -c '
import json, re, sys

min_start = int(sys.argv[1])
raw_runs = [json.load(open(f)) for f in sys.argv[2:]]
runs = [r for r in raw_runs if min_start <= 0 or (r.get("execution") or {}).get("startTime", 0) >= min_start]
tasks = [t for r in runs for t in (r.get("tasks") or [])]

def dur(e):
    d = int((e or {}).get("endTime") or 0) - int((e or {}).get("startTime") or 0)
    return d if d > 0 else 0

def is_hit(t):
    return (t.get("cache") or {}).get("status") == "HIT"

def is_remote(t):
    c = t.get("cache") or {}
    return is_hit(t) and (c.get("source") == "REMOTE" or (c.get("remote") is True and c.get("local") is not True))

def is_local(t):
    return is_hit(t) and not is_remote(t)

def is_uncacheable(t):
    return (t.get("resolvedTaskDefinition") or {}).get("cache") is False

def fam(t):
    name = t.get("task") or ""
    if name:
        return name
    tid = t.get("taskId") or "unknown"
    return tid.split("#", 1)[1] if "#" in tid else tid

dot_turbo_re = re.compile(r"(^|/)\.turbo(/|$)")
def has_dot_turbo(t):
    inputs = t.get("inputs") or {}
    return isinstance(inputs, dict) and any(dot_turbo_re.search(k) for k in inputs.keys())

cached = sum(int((r.get("execution") or {}).get("cached") or 0) for r in runs)
attempted = sum(int((r.get("execution") or {}).get("attempted") or 0) for r in runs)
remote = sum(1 for t in tasks if is_remote(t))
local = sum(1 for t in tasks if is_local(t))
wall_ms = sum(dur(r.get("execution")) for r in runs)
saved_ms = sum(int((t.get("cache") or {}).get("timeSaved") or 0) for t in tasks)
restore_ms = sum(dur(t.get("execution")) for t in tasks if is_remote(t))
uncacheable_total = sum(1 for t in tasks if is_uncacheable(t))
dot_turbo_tasks = sum(1 for t in tasks if has_dot_turbo(t))
loose_runs = sum(1 for r in runs if r.get("envMode") == "loose" or any(t.get("envMode") == "loose" for t in (r.get("tasks") or [])))

print("SUMMARY", len(runs), cached, attempted, remote, local, wall_ms, saved_ms, restore_ms, uncacheable_total, dot_turbo_tasks, loose_runs, sep="\t")

by_fam = {}
for t in tasks:
    f = fam(t)
    row = by_fam.setdefault(f, {"family": f, "cached": 0, "attempted": 0, "remote": 0, "local": 0, "misses": 0, "uncacheable": 0, "miss_wall_ms": 0, "saved_ms": 0})
    row["attempted"] += 1
    if is_hit(t):
        row["cached"] += 1
        if is_remote(t):
            row["remote"] += 1
        else:
            row["local"] += 1
    else:
        if is_uncacheable(t):
            row["uncacheable"] += 1
        else:
            row["misses"] += 1
        row["miss_wall_ms"] += dur(t.get("execution"))
    row["saved_ms"] += int((t.get("cache") or {}).get("timeSaved") or 0)

for row in sorted(by_fam.values(), key=lambda x: (-x["miss_wall_ms"], -x["misses"], x["family"])):
    print("FAMILY", row["family"], row["cached"], row["attempted"], row["remote"], row["local"], row["misses"], row["uncacheable"], row["miss_wall_ms"], row["saved_ms"], sep="\t")

unc = sorted({(t.get("taskId") or fam(t)) for t in tasks if is_uncacheable(t)})[:5]
for tid in unc:
    print("UNCACHEABLE", tid, sep="\t")

missed = [{"id": (t.get("taskId") or fam(t)), "d": dur(t.get("execution"))} for t in tasks if not is_hit(t)]
for m in sorted(missed, key=lambda x: (-x["d"], x["id"]))[:5]:
    print("SLOWEST_MISS", m["id"], m["d"], sep="\t")
' "$min_start" "$@"
  fi
}

# Milliseconds as "850 ms", "12.3 s" or "4 min 05 s".
duration() { # <ms>
  awk -v ms="$1" 'BEGIN {
    if (ms < 1000) printf "%d ms", ms
    else if (ms < 60000) printf "%.1f s", ms / 1000
    else { s = int(ms / 1000 + 0.5); printf "%d min %02d s", int(s / 60), s % 60 } }'
}

# An ESTIMATE of the compile time sccache's hits saved: hits x (the job's average compile
# time - the average time to read a hit), both from sccache's own totals.
MIN_COMPILATIONS=10
sccache_saved() { # <hits> <compilations> <compile_ms> <hit_read_ms>
  local hits=$1 compilations=$2 compile_ms=$3 read_ms=$4
  ((hits > 0 && compilations >= MIN_COMPILATIONS)) || return 0
  awk -v h="$hits" -v c="$compilations" -v cm="$compile_ms" -v rm="$read_ms" 'BEGIN {
    saved = h * (cm / c - rm / h); if (saved > 0) printf "%d", saved }'
}

percent() { # <part> <total>
  awk -v p="$1" -v t="$2" 'BEGIN { if (t > 0) printf "%.1f %%", 100 * p / t; else printf "n/a" }'
}

# `local_hits remote_hits misses writes skipped_large bytes_read bytes_written remote_errors remote_read_ms
#  remote_writes remote_writes_dropped bytes_read_wire bytes_written_wire`
go_counts() { # <json files...>
  if command -v jq >/dev/null 2>&1; then
    jq -rs 'def total($f): [.[].[$f]? // 0] | add // 0;
      [total("local_hits"), total("remote_hits"), total("misses"), total("writes"), total("write_skipped_large"),
       total("bytes_read"), total("bytes_written"), total("remote_errors"), total("remote_read_ms"),
       total("remote_writes"), total("remote_writes_dropped"), total("bytes_read_wire"), total("bytes_written_wire")] | @tsv' "$@"
  else
    python3 -c '
import json, sys
rows = [json.load(open(f)) for f in sys.argv[1:]]
def total(name): return sum(int(r.get(name) or 0) for r in rows)
print(*(total(n) for n in ("local_hits", "remote_hits", "misses", "writes", "write_skipped_large", "bytes_read", "bytes_written", "remote_errors", "remote_read_ms", "remote_writes", "remote_writes_dropped", "bytes_read_wire", "bytes_written_wire")), sep="\t")' "$@"
  fi
}

# `exact prefix misses lookup_only errors restore_bytes restore_ms save_count save_bytes save_ms tiers`
archive_counts() { # <jsonl file>
  if command -v jq >/dev/null 2>&1; then
    jq -rs 'def hits: map(select(.action == "restore" and (.status == "restored" or .status == "lookup")));
      [(hits | map(select(.exactMatch == true)) | length), (hits | map(select(.exactMatch != true)) | length),
       (map(select(.action == "restore" and .status == "miss")) | length),
       (map(select(.action == "restore" and .status == "lookup")) | length),
       (map(select(.status == "error")) | length),
       (map(select(.action == "restore" and .status == "restored") | .bytes // 0) | add // 0),
       (map(select(.action == "restore") | .durationMs // 0) | add // 0),
       (map(select(.action == "save")) | length),
       (map(select(.action == "save") | .bytes // 0) | add // 0),
       (map(select(.action == "save") | .durationMs // 0) | add // 0),
       ([hits[].tier? | select(. != "")] | unique | join("+"))] | @tsv' "$1"
  else
    python3 -c '
import json, sys
rows = [json.loads(line) for line in open(sys.argv[1]) if line.strip()]
hits = [r for r in rows if r.get("action") == "restore" and r.get("status") in ("restored", "lookup")]
restores = [r for r in rows if r.get("action") == "restore"]
saves = [r for r in rows if r.get("action") == "save"]
print(sum(1 for r in hits if r.get("exactMatch") is True), sum(1 for r in hits if r.get("exactMatch") is not True),
      sum(1 for r in restores if r.get("status") == "miss"), sum(1 for r in restores if r.get("status") == "lookup"),
      sum(1 for r in rows if r.get("status") == "error"),
      sum(int(r.get("bytes") or 0) for r in restores if r.get("status") == "restored"),
      sum(int(r.get("durationMs") or 0) for r in restores), len(saves),
      sum(int(r.get("bytes") or 0) for r in saves), sum(int(r.get("durationMs") or 0) for r in saves),
      "+".join(sorted({str(r.get("tier")) for r in hits if r.get("tier")})), sep="\t")' "$1"
  fi
}

# Bytes as KiB/MiB/GiB, compactly.
bytes_human() { # <bytes>
  awk -v b="$1" 'BEGIN {
    if (b >= 1073741824) printf "%.1f GiB", b / 1073741824
    else if (b >= 1048576) printf "%.1f MiB", b / 1048576
    else if (b >= 1024) printf "%.1f KiB", b / 1024
    else printf "%d B", b }'
}

# Machine-readable metrics defaults (always integers).
m_turbo_cached=0 m_turbo_remote=0 m_turbo_attempted=0
m_turbo_wall_ms=0 m_turbo_saved_ms=0 m_turbo_restore_ms=0
m_sccache_hits=0 m_sccache_misses=0 m_sccache_avg_read_ms=0

# --- session -------------------------------------------------------------------------
tier=${INPUT_TIER:-$(state_value "$state/session" tier)}
branch=${INPUT_BRANCH:-$(state_value "$state/session" branch)}
workdir=${INPUT_WORKING_DIRECTORY:-$(state_value "$state/session" workdir)}
workdir=${workdir:-${GITHUB_WORKSPACE:-$PWD}}
started_at_ms=$(state_value "$state/session" started_at_ms)
[[ $started_at_ms =~ ^[0-9]+$ ]] || started_at_ms=0
if [[ -n $tier ]]; then
  session_row="\`$(md "$tier")\` (branch $(md "${branch:-?}"))"
else
  session_row="no ci-cache session in this job (did the setup step run?)"
fi

# --- sccache ---------------------------------------------------------------------------
sccache_row="sccache is not on PATH"
if command -v sccache >/dev/null 2>&1; then
  tmp=$(mktemp)
  tmp_files+=("$tmp")
  if sccache --show-stats --stats-format json >"$tmp" 2>/dev/null && counts=$(sccache_counts "$tmp" 2>/dev/null) && [[ -n $counts ]]; then
    IFS=$'\t' read -r hits misses compilations compile_ms read_ms timeouts read_errors write_errors <<<"$counts"
    m_sccache_hits=${hits:-0}
    m_sccache_misses=${misses:-0}
    if ((hits > 0 && read_ms > 0)); then
      m_sccache_avg_read_ms=$(awk -v r="$read_ms" -v h="$hits" 'BEGIN { printf "%d", int(r / h + 0.5) }')
    fi
    if ((hits + misses == 0)); then
      sccache_row="no compilations went through sccache"
    else
      sccache_row="$hits hits, $misses misses ($(percent "$hits" $((hits + misses))) hit rate)"
      saved=$(sccache_saved "$hits" "${compilations:-0}" "${compile_ms:-0}" "${read_ms:-0}")
      if [[ -n $saved ]]; then
        sccache_row+="; est. ~$(duration "$saved") of compile time saved (hits × this job's average compile time over $compilations compilations; summed over crates, not wall-clock)"
      elif ((hits > 0)); then
        sccache_row+="; no time-saved estimate (fewer than $MIN_COMPILATIONS compilations in this job to average)"
      fi
      if ((hits > 0 && read_ms > 0)); then
        sccache_row+="; avg hit read $(duration "$m_sccache_avg_read_ms")"
      fi
      ((${timeouts:-0} > 0)) && sccache_row+="; $timeouts cache timeout(s)"
      ((${read_errors:-0} > 0)) && sccache_row+="; $read_errors cache read error(s)"
      ((${write_errors:-0} > 0)) && sccache_row+="; $write_errors cache write error(s)"
    fi
  else
    sccache_row="could not read sccache's stats (is the server still running? set SCCACHE_IDLE_TIMEOUT=0)"
  fi
fi

# --- turbo -----------------------------------------------------------------------------
# Only the summaries written during this job: prune heavy dirs, and filter by started_at_ms
# when recorded or by `mtime >= session_mtime` (`! session -nt file`) to avoid the 1s race.
turbo_row="no turbo run summaries found (the setup action exports TURBO_RUN_SUMMARY=true; with an older pin, add --summarize to turbo run)"
turbo_breakdown=""
turbo_redflags=""
runs=()
while IFS= read -r file; do
  [[ -n $file ]] || continue
  if ((started_at_ms > 0)); then
    runs+=("$file")
  elif [[ -f $state/session ]]; then
    if [[ ! $state/session -nt $file ]]; then runs+=("$file"); fi
  else
    runs+=("$file")
  fi
done < <(
  find "$workdir" -maxdepth 4 \
    \( -path '*/node_modules' -o -path '*/.git' -o -path '*/target' \) -prune \
    -o -path '*/.turbo/runs/*.json' -type f -print 2>/dev/null | sort
)
if ((${#runs[@]} > 0)); then
  if analysis=$(turbo_analyze "$started_at_ms" "${runs[@]}" 2>/dev/null) && [[ -n $analysis ]]; then
    runs_count=0 cached=0 attempted=0 remote=0 local_hits=0 wall_ms=0 saved_ms=0 restore_ms=0
    uncacheable_total=0 dot_turbo_tasks=0 loose_runs=0
    family_rows="" uncacheable_list=() slowest_list=()
    while IFS=$'\t' read -r rec f1 f2 f3 f4 f5 f6 f7 f8 f9 f10 f11; do
      case $rec in
        SUMMARY)
          runs_count=$f1 cached=$f2 attempted=$f3 remote=$f4 local_hits=$f5
          wall_ms=$f6 saved_ms=$f7 restore_ms=$f8 uncacheable_total=$f9
          dot_turbo_tasks=$f10 loose_runs=$f11
          ;;
        FAMILY)
          family_rows+="| \`$(md "$f1")\` | $f2/$f3 ($(percent "$f2" "$f3")) | $f4 | $f5 | $f6 | $f7 | $(duration "$f8") | $(duration "$f9") |"$'\n'
          ;;
        UNCACHEABLE)
          uncacheable_list+=("\`$(md "$f1")\`")
          ;;
        SLOWEST_MISS)
          slowest_list+=("\`$(md "$f1")\` ($(duration "$f2"))")
          ;;
      esac
    done <<<"$analysis"

    if ((runs_count > 0)); then
      m_turbo_cached=$cached
      m_turbo_remote=$remote
      m_turbo_attempted=$attempted
      m_turbo_wall_ms=$wall_ms
      m_turbo_saved_ms=$saved_ms
      m_turbo_restore_ms=$restore_ms

      turbo_row="$cached of $attempted tasks from cache, $remote remote / $local_hits local ($(percent "$cached" "$attempted")); $runs_count run(s), $(duration "$wall_ms") wall"
      if ((saved_ms > 0)); then turbo_row+="; $(duration "$saved_ms") of task time saved"; fi
      if ((restore_ms > 0)); then turbo_row+="; $(duration "$restore_ms") remote restore"; fi

      if [[ -n $family_rows ]]; then
        if ((cached < attempted)); then
          turbo_breakdown="<details open><summary>Turbo task breakdown ($cached/$attempted cached)</summary>"$'\n\n'
        else
          turbo_breakdown="<details><summary>Turbo task breakdown ($cached/$attempted — 100% cached)</summary>"$'\n\n'
        fi
        turbo_breakdown+="| Task | Cached | Remote | Local | Misses | Uncacheable | Miss wall | Time saved |"$'\n'
        turbo_breakdown+="| --- | --- | --- | --- | --- | --- | --- | --- |"$'\n'
        turbo_breakdown+="$family_rows"$'\n'"</details>"$'\n'
      fi

      flags=()
      if ((uncacheable_total > 0)); then
        joined_unc=$(printf '%s, ' "${uncacheable_list[@]}")
        flags+=("- **Uncacheable tasks (\`cache: false\`):** $uncacheable_total task(s)${joined_unc:+ (${joined_unc%, })} — Turbo never caches them.")
      fi
      if ((dot_turbo_tasks > 0)); then
        flags+=("- **\`.turbo/*\` in task inputs:** $dot_turbo_tasks task(s) hashed \`.turbo/\` files — add \`.turbo\` to \`.gitignore\` so run logs don't bust cache keys.")
      fi
      if ((loose_runs > 0)); then
        flags+=("- **\`envMode: loose\`:** $loose_runs run(s) used loose env mode — ambient environment variables can silently bust remote cache keys; prefer \`strict\`.")
      fi
      if [[ -n $tier ]] && ((attempted > 0 && remote == 0)); then
        flags+=("- **0 remote hits with active session:** $attempted task(s) ran with 0 remote hits (normal on a brand-new branch; otherwise check fingerprint mismatches).")
      fi
      if ((${#slowest_list[@]} > 0)); then
        joined_slow=$(printf '%s, ' "${slowest_list[@]}")
        flags+=("- **Slowest missed tasks:** ${joined_slow%, }.")
      fi
      if ((${#flags[@]} > 0)); then
        turbo_redflags="#### Turbo diagnostics"$'\n\n'
        for flag in "${flags[@]}"; do
          turbo_redflags+="$flag"$'\n'
        done
      fi
    fi
  else
    turbo_row="could not read the turbo run summaries"
  fi
fi

# --- go --------------------------------------------------------------------------------
go_row="no ci-cache-go stats files found (GOCACHEPROG was not set, or no go command ran)"
go_files=()
while IFS= read -r file; do go_files+=("$file"); done < <(find "$state/go-stats" -maxdepth 1 -type f -name '*.json' 2>/dev/null | sort)
if ((${#go_files[@]} > 0)); then
  if counts=$(go_counts "${go_files[@]}" 2>/dev/null) && [[ -n $counts ]]; then
    IFS=$'\t' read -r local_hits remote_hits misses writes skipped_large bytes_read bytes_written remote_errors remote_read_ms remote_writes remote_writes_dropped bytes_read_wire bytes_written_wire <<<"$counts"
    lookups=$((local_hits + remote_hits + misses))
    if ((lookups == 0)); then
      go_row="no Go cache lookups in ${#go_files[@]} process(es)"
    else
      hits=$((local_hits + remote_hits))
      read_part="$(bytes_human "$bytes_read") read"
      ((bytes_read_wire > 0)) && read_part+=" ($(bytes_human "$bytes_read_wire") on wire)"
      write_part="$(bytes_human "$bytes_written") written in $writes writes"
      ((bytes_written_wire > 0)) && write_part+=" ($(bytes_human "$bytes_written_wire") on wire)"
      go_row="$hits of $lookups lookups hit ($(percent "$hits" "$lookups")): $local_hits local, $remote_hits remote, $misses misses; $read_part, $write_part"
      details=()
      ((remote_writes > 0)) && details+=("$remote_writes remote writes")
      ((remote_writes_dropped > 0)) && details+=("$remote_writes_dropped remote writes dropped")
      ((remote_read_ms > 0)) && details+=("$(duration "$remote_read_ms") reading remote hits")
      ((skipped_large > 0)) && details+=("$skipped_large writes skipped over the size cap")
      ((remote_errors > 0)) && details+=("$remote_errors remote errors")
      if ((${#details[@]} > 0)); then
        joined_details=$(printf '%s, ' "${details[@]}")
        go_row+="; ${joined_details%, }"
      fi
    fi
  else
    go_row="could not read the ci-cache-go stats files"
  fi
elif [[ -n ${GOCACHEPROG:-} ]]; then
  go_row="GOCACHEPROG is set, but no ci-cache-go stats files exist yet"
fi

# --- archives ---------------------------------------------------------------------------
archives_row="no archive cache operations in this job"
archives_log="$state/archives.jsonl"
if [[ -s $archives_log ]]; then
  if counts=$(archive_counts "$archives_log" 2>/dev/null) && [[ -n $counts ]]; then
    IFS=$'\t' read -r exact prefix misses lookup_only errors restore_bytes restore_ms save_count save_bytes save_ms tiers <<<"$counts"
    parts=("$exact exact")
    ((prefix > 0)) && parts+=("$prefix prefix")
    ((lookup_only > 0)) && parts+=("$lookup_only lookup-only")
    parts+=("$misses misses")
    ((errors > 0)) && parts+=("$errors errors")
    joined_parts=$(printf '%s, ' "${parts[@]}")
    archives_row="${joined_parts%, }"
    ((restore_bytes > 0)) && archives_row+="; restored $(bytes_human "$restore_bytes") in $(duration "$restore_ms")"
    if ((save_count > 0)); then
      archives_row+="; $save_count save(s) ($(bytes_human "$save_bytes") in $(duration "$save_ms"))"
    fi
    [[ -n $tiers ]] && archives_row+="; source tier(s): $tiers"
  else
    archives_row="could not read archives.jsonl"
  fi
fi

# --- fingerprint + late-job toolchain drift check --------------------------------------
status=$(state_value "$state/fingerprint-compare" status)
keys=$(state_value "$state/fingerprint-compare" keys)
case $status in
  match) fingerprint_row="matches the sandbox's on every line that enters the cache keys" ;;
  mismatch) fingerprint_row="**${keys:-?} line(s) that enter the cache keys differ from the sandbox's**: see the warnings and the table above" ;;
  none) fingerprint_row="no sandbox fingerprint for this branch" ;;
  skipped) fingerprint_row="not compared (only on the branch tier)" ;;
  error) fingerprint_row="could not be compared (see the setup step's log)" ;;
  *) fingerprint_row="not compared (fingerprint-compare off, or an older setup action)" ;;
esac

drift_section=""
if [[ -n $state && -s $state/ci-fingerprint.txt && -r $scripts/cache-fingerprint.sh ]]; then
  late_fp=$(mktemp)
  tmp_files+=("$late_fp")
  if (cd "$workdir" && bash "$scripts/cache-fingerprint.sh") >"$late_fp" 2>/dev/null && [[ -s $late_fp ]]; then
    drift_items=()
    for pair in "node|node_major" "node|pm_major" "node|turbo" "go|go" "rust|rustc"; do
      sec=${pair%%|*}
      lbl=${pair#*|}
      before_v=$(fp_field "$state/ci-fingerprint.txt" "$sec" "$lbl")
      after_v=$(fp_field "$late_fp" "$sec" "$lbl")
      if [[ $before_v != "$after_v" && (-n $before_v || -n $after_v) ]]; then
        drift_items+=("$lbl (${before_v:-(missing)} -> ${after_v:-(missing)})")
      fi
    done

    if ((${#drift_items[@]} > 0)); then
      drift_summary=$(printf '%s, ' "${drift_items[@]}")
      drift_summary=${drift_summary%, }
      echo "::warning title=ci-cache toolchain drift::$(command_data "Toolchains changed after ci-cache/setup: $drift_summary. Move setup-node/setup-go/rust-toolchain before ci-cache/setup.")"
      drift_section="#### Toolchain drift detected"$'\n\n'
      drift_section+="Toolchains changed between \`ci-cache/setup\` and job end: $(md "$drift_summary"). Move \`setup-node\`/\`setup-go\`/\`rust-toolchain\` before \`ci-cache/setup\`."$'\n'

      if [[ -s $state/sandbox-fingerprint.txt && -r $scripts/fingerprint-diff.sh ]]; then
        late_diff=$(FP_FORMAT=tsv bash "$scripts/fingerprint-diff.sh" "$state/sandbox-fingerprint.txt" "$late_fp" 2>/dev/null)
        late_rc=$?
        if ((late_rc <= 1)); then
          late_keys=0
          late_rows=""
          while IFS=$'\t' read -r c item sb_val ci_val; do
            [[ ${c:-} == KEY ]] || continue
            late_keys=$((late_keys + 1))
            lbl=${item#*|}
            echo "::warning title=ci-cache cache key mismatch::$(command_data "$lbl: sandbox=${sb_val:0:200} ci=${ci_val:0:200}")"
            late_rows+="| $(md "$lbl") | $(md "$sb_val") | $(md "$ci_val") |"$'\n'
          done <<<"$late_diff"
          if ((late_keys > 0)); then
            fingerprint_row="**$late_keys line(s) that enter the cache keys differ from the sandbox's** (detected at report time after toolchain drift; see table below)"
            drift_section+=$'\n'"| Item | Sandbox | CI (job end) |"$'\n'
            drift_section+="| --- | --- | --- |"$'\n'
            drift_section+="$late_rows"
          elif [[ $status == mismatch ]]; then
            fingerprint_row="matches the sandbox's at job end after toolchain setup (setup-time snapshot differed)"
          fi
        fi
      fi

      api_url=${CI_CACHE_URL:-${TURBO_API:-}}
      api_token=${CI_CACHE_TOKEN:-${TURBO_TOKEN:-}}
      if [[ $tier != main-ro && -n $api_url && -n $api_token ]]; then
        if ! grep -qF -- "$api_token" "$late_fp" 2>/dev/null; then
          printf 'Authorization: Bearer %s\n' "$api_token" |
            curl -sS --connect-timeout 5 --max-time 10 --retry 1 -X PUT \
              -H @- -H 'content-type: text/plain; charset=utf-8' --data-binary "@$late_fp" \
              -o /dev/null "$api_url/v1/fingerprint" 2>/dev/null || true
        fi
      fi
    fi
  fi
fi

table=$(
  echo "### ci-cache"
  echo
  echo "| | |"
  echo "| --- | --- |"
  echo "| Session | $session_row |"
  echo "| sccache | $sccache_row |"
  echo "| Turbo | $turbo_row |"
  echo "| Go | $go_row |"
  echo "| Archives | $archives_row |"
  echo "| Fingerprint vs sandbox | $fingerprint_row |"
  echo
  if [[ -n $turbo_breakdown ]]; then
    printf '%s\n' "$turbo_breakdown"
  fi
  if [[ -n $turbo_redflags ]]; then
    printf '%s\n' "$turbo_redflags"
  fi
  if [[ -n $drift_section ]]; then
    printf '%s\n' "$drift_section"
  fi
)
if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  printf '%s\n' "$table" >>"$GITHUB_STEP_SUMMARY" || echo "ci-cache: could not write the job summary"
fi
# Also in the log, with a prefix so no line can be read as a workflow command.
printf '%s\n' "$table" | sed 's/^/ci-cache report: /'

metric_tier=${tier:-none}
metric_tier=${metric_tier//[[:space:]]/}
printf 'ci-cache metrics: tier=%s turbo_cached=%d turbo_remote=%d turbo_attempted=%d turbo_wall_ms=%d turbo_saved_ms=%d turbo_restore_ms=%d sccache_hits=%d sccache_misses=%d sccache_avg_read_ms=%d\n' \
  "$metric_tier" "$m_turbo_cached" "$m_turbo_remote" "$m_turbo_attempted" "$m_turbo_wall_ms" "$m_turbo_saved_ms" "$m_turbo_restore_ms" \
  "$m_sccache_hits" "$m_sccache_misses" "$m_sccache_avg_read_ms"
