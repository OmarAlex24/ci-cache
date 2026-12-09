#!/usr/bin/env bash
# Step of report/action.yml: writes a ci-cache table to the job summary
# ($GITHUB_STEP_SUMMARY) at the end of the job:
#   - the session's tier and branch (inputs, or what the setup action left in
#     $RUNNER_TEMP/ci-cache/session);
#   - sccache hits, misses and hit rate (`sccache --show-stats --stats-format json`), and an
#     estimate of the compile time the hits saved (see sccache_saved_ms);
#   - Turbo tasks from cache vs executed, and the task time they saved (Turbo's own
#     `timeSaved`), from the run summaries this job wrote (.turbo/runs/*.json; the setup
#     action exports TURBO_RUN_SUMMARY=true);
#   - the sandbox vs CI fingerprint comparison (setup/fingerprint-compare.sh).
#
# It never fails the job: every problem becomes a row that says so, and it always exits 0.
# It never prints sccache's cache location (with WebDAV it is the Worker's URL).
set -uo pipefail
trap 'exit 0' EXIT

state=${RUNNER_TEMP:+$RUNNER_TEMP/ci-cache}

# Value of `name=` in a key=value state file.
state_value() { # <file> <name>
  [[ -r $1 ]] || return 0
  sed -n "s/^$2=//p" "$1" | head -1
}

# A markdown cell from text we don't control (the branch is the PR author's choice).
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

# `hits misses compilations compile_ms hit_read_ms` from sccache's JSON stats (counts summed
# over languages; the durations are sccache's totals, {secs, nanos}, in ms).
sccache_counts() { # <json file>
  if command -v jq >/dev/null 2>&1; then
    jq -r '.stats | def ms(d): ((d.secs // 0) * 1000 + (d.nanos // 0) / 1000000 | floor);
      [([.cache_hits.counts[]?] | add // 0), ([.cache_misses.counts[]?] | add // 0),
       (.compilations // 0), ms(.compiler_write_duration // {}), ms(.cache_read_hit_duration // {})] | @tsv' "$1"
  else
    python3 -c '
import json, sys
s = json.load(open(sys.argv[1]))["stats"]
ms = lambda d: int((d or {}).get("secs", 0) * 1000 + (d or {}).get("nanos", 0) / 1e6)
print(sum(s["cache_hits"]["counts"].values()), sum(s["cache_misses"]["counts"].values()),
      s.get("compilations", 0), ms(s.get("compiler_write_duration")), ms(s.get("cache_read_hit_duration")), sep="\t")' "$1"
  fi
}

# `cached attempted remote saved_ms` summed over turbo run summaries. saved_ms is the sum of
# each task's cache.timeSaved: Turbo's record of how long the cached task took when it ran.
turbo_counts() { # <json files...>
  if command -v jq >/dev/null 2>&1; then
    jq -rs '[(map(.execution.cached // 0) | add), (map(.execution.attempted // 0) | add),
      ([.[].tasks[]? | select(.cache.source == "REMOTE")] | length),
      ([.[].tasks[]?.cache.timeSaved // 0] | add // 0)] | @tsv' "$@"
  else
    python3 -c '
import json, sys
runs = [json.load(open(f)) for f in sys.argv[1:]]
cached = sum(r.get("execution", {}).get("cached", 0) for r in runs)
attempted = sum(r.get("execution", {}).get("attempted", 0) for r in runs)
tasks = [t for r in runs for t in r.get("tasks", [])]
remote = sum(1 for t in tasks if t.get("cache", {}).get("source") == "REMOTE")
saved = sum(t.get("cache", {}).get("timeSaved") or 0 for t in tasks)
print(cached, attempted, remote, saved, sep="\t")' "$@"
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
# time - the average time to read a hit), both from sccache's own totals. It assumes a hit
# would have compiled as long as this job's average compilation, so it needs enough
# compilations to average (MIN_COMPILATIONS); it is compile time summed over crates, not
# wall-clock (cargo compiles in parallel). Prints nothing when it can't estimate.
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
# summed over the ci-cache-go stats files ($RUNNER_TEMP/ci-cache/go-stats/*.json). The last
# four are v1.3.0 fields; they default to zero in v1.2.0 stats files.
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
# summed over $RUNNER_TEMP/ci-cache/archives.jsonl.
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

# --- session -------------------------------------------------------------------------
tier=${INPUT_TIER:-$(state_value "$state/session" tier)}
branch=${INPUT_BRANCH:-$(state_value "$state/session" branch)}
workdir=${INPUT_WORKING_DIRECTORY:-$(state_value "$state/session" workdir)}
workdir=${workdir:-${GITHUB_WORKSPACE:-$PWD}}
if [[ -n $tier ]]; then
  session_row="\`$(md "$tier")\` (branch $(md "${branch:-?}"))"
else
  session_row="no ci-cache session in this job (did the setup step run?)"
fi

# --- sccache ---------------------------------------------------------------------------
sccache_row="sccache is not on PATH"
if command -v sccache >/dev/null 2>&1; then
  tmp=$(mktemp)
  if sccache --show-stats --stats-format json >"$tmp" 2>/dev/null && counts=$(sccache_counts "$tmp" 2>/dev/null) && [[ -n $counts ]]; then
    IFS=$'\t' read -r hits misses compilations compile_ms read_ms <<<"$counts"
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
    fi
  else
    sccache_row="could not read sccache's stats (is the server still running? set SCCACHE_IDLE_TIMEOUT=0)"
  fi
  rm -f "$tmp"
fi

# --- turbo -----------------------------------------------------------------------------
# Only the summaries written during this job: newer than the setup action's state file.
turbo_row="no turbo run summaries found (the setup action exports TURBO_RUN_SUMMARY=true; with an older pin, add --summarize to turbo run)"
runs=()
newer=()
if [[ -f $state/session ]]; then newer=(-newer "$state/session"); fi
while IFS= read -r file; do runs+=("$file"); done < <(
  find "$workdir" -maxdepth 4 -path '*/.turbo/runs/*.json' -not -path '*/node_modules/*' ${newer[@]+"${newer[@]}"} 2>/dev/null | sort
)
if ((${#runs[@]} > 0)); then
  if counts=$(turbo_counts "${runs[@]}" 2>/dev/null) && [[ -n $counts ]]; then
    IFS=$'\t' read -r cached attempted remote saved_ms <<<"$counts"
    turbo_row="$cached of $attempted tasks from cache, $remote of them remote ($(percent "$cached" "$attempted")); ${#runs[@]} run(s)"
    if ((${saved_ms:-0} > 0)); then turbo_row+="; $(duration "$saved_ms") of task time saved (Turbo's timeSaved, summed over tasks)"; fi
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

# --- fingerprint -----------------------------------------------------------------------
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
)
if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  printf '%s\n' "$table" >>"$GITHUB_STEP_SUMMARY" || echo "ci-cache: could not write the job summary"
fi
# Also in the log, with a prefix so no line can be read as a workflow command.
printf '%s\n' "$table" | sed 's/^/ci-cache report: /'
