#!/usr/bin/env bash
# Step of setup/action.yml that runs after the session step, in the workdir (so after
# mount-workdir: the checkout path is the real one) and with the exports of the session
# step already in the environment (TURBO_API, TURBO_TOKEN, RUSTC_WRAPPER, ...).
#
# 1. Reuses $RUNNER_TEMP/ci-cache/ci-fingerprint.txt (or generates it once with
#    scripts/cache-fingerprint.sh) and uploads it (PUT /v1/fingerprint; not on main-ro),
#    so sandboxes can compare against CI.
# 2. On the branch tier, concurrently downloads the sandbox fingerprint of the same branch
#    (saving it to $RUNNER_TEMP/ci-cache/sandbox-fingerprint.txt for report/report.sh) and
#    compares both with scripts/fingerprint-diff.sh. Each line that enters the active cache
#    keys (class KEY) and differs becomes a `::warning` with the exact cause, plus a block
#    in the job summary. Lines that don't change keys (vCPU, RAM, kernel...) are not warned.
#
# Inputs (env): INPUT_TIER, INPUT_BRANCH (session step outputs), TURBO_API/CI_CACHE_URL,
# TURBO_TOKEN/CI_CACHE_TOKEN.
# It never fails the job: every problem is a log line and exit 0. It never prints the
# token, and the sandbox's values only reach the log escaped, inside a ::warning.
set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
scripts=${CI_CACHE_SCRIPTS:-$here/../scripts}
url=${CI_CACHE_URL:-${TURBO_API:-}}
token=${CI_CACHE_TOKEN:-${TURBO_TOKEN:-}}
tier=${INPUT_TIER:-}
branch=${INPUT_BRANCH:-}
state=${RUNNER_TEMP:+$RUNNER_TEMP/ci-cache}

log() { echo "ci-cache: $*"; }

# Result for the job (step output `fingerprint-compare`) and for the report action.
finish() { # <status> [KEY differences]
  local status=$1 keys=${2:-0}
  if [[ -n ${GITHUB_OUTPUT:-} ]]; then echo "fingerprint-compare=$status" >>"$GITHUB_OUTPUT"; fi
  if [[ -n $state ]]; then
    mkdir -p "$state" && printf 'status=%s\nkeys=%s\n' "$status" "$keys" >"$state/fingerprint-compare"
  fi
  exit 0
}

# Workflow-command data: %, CR and LF must be escaped or the sandbox could inject commands.
command_data() {
  local s=$1
  s=${s//'%'/'%25'}
  s=${s//$'\r'/'%0D'}
  s=${s//$'\n'/'%0A'}
  printf '%s' "$s"
}

# A markdown table cell from untrusted text: no HTML, no pipes, no code spans or links.
md_cell() {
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

# Checks whether a fingerprint file indicates an active Turbo repo (matches fingerprint-diff.sh).
fp_has_turbo() { # <file>
  awk '
    /^== / { section = substr($0, 4); next }
    section == "node" {
      i = index($0, ":"); if (!i) next
      k = substr($0, 1, i - 1)
      v = substr($0, i + 1)
      sub(/^[ \t]+/, "", v); sub(/[ \t]+$/, "", v)
      if (k == "turbo.json" && v == "present") { found = 1; exit }
      if (k == "turbo" && v != "" && v != "(missing)" && v != "(empty)" && v != "-" && substr(v, 1, 14) != "(not installed" && v != "(no instalado)") { found = 1; exit }
    }
    END { exit(found ? 0 : 1) }' "$1" 2>/dev/null
}

if [[ -z $url || -z $token ]]; then
  log "no ci-cache session in this job: fingerprint not compared"
  finish skipped
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
ci_fp="$work/ci.txt"

if [[ -n $state && -s $state/ci-fingerprint.txt ]]; then
  cp "$state/ci-fingerprint.txt" "$ci_fp"
else
  bash "$scripts/cache-fingerprint.sh" >"$ci_fp" 2>/dev/null
  if [[ -s $ci_fp && -n $state ]] && mkdir -p "$state" 2>/dev/null; then
    cp "$ci_fp" "$state/ci-fingerprint.txt" 2>/dev/null || true
  fi
fi

if [[ ! -s $ci_fp ]]; then
  log "cache-fingerprint.sh printed nothing: fingerprint not compared"
  finish error
fi

# The token goes through stdin (-H @-) so it never shows up in the process list.
api() { # <method> <output file> [curl args...]
  local method=$1 out=$2 code
  shift 2
  # curl's errors stay out of the log: they name the Worker's host.
  code=$(printf 'Authorization: Bearer %s\n' "$token" |
    curl -sS --connect-timeout 5 --max-time 10 --retry 2 -X "$method" -H @- -o "$out" -w '%{http_code}' "$@" "$url/v1/fingerprint" 2>/dev/null) || true
  printf '%s' "${code:-000}"
}

if [[ $tier != rama ]]; then
  if [[ $tier != main-ro ]]; then
    put_code=$(api PUT /dev/null -H 'content-type: text/plain; charset=utf-8' --data-binary "@$ci_fp")
    if [[ $put_code == 204 ]]; then log "CI fingerprint uploaded"; else log "uploading the CI fingerprint answered $put_code"; fi
  fi
  log "tier ${tier:-unknown}: there is no sandbox fingerprint to compare with"
  finish skipped
fi

# On rama, run PUT and GET concurrently to save one cross-region RTT.
(
  api PUT /dev/null -H 'content-type: text/plain; charset=utf-8' --data-binary "@$ci_fp" >"$work/put.code"
) &
put_pid=$!

get_code=$(api GET "$work/sandbox.txt")
wait "$put_pid" 2>/dev/null || true
put_code=$(cat "$work/put.code" 2>/dev/null || echo 000)
if [[ $put_code == 204 ]]; then log "CI fingerprint uploaded"; else log "uploading the CI fingerprint answered $put_code"; fi

case $get_code in
  200) ;;
  404)
    log "no sandbox fingerprint for branch '$branch' yet: nothing to compare"
    finish none
    ;;
  *)
    log "downloading the sandbox fingerprint answered $get_code: not compared"
    finish error
    ;;
esac

if [[ -n $state ]] && mkdir -p "$state" 2>/dev/null; then
  cp "$work/sandbox.txt" "$state/sandbox-fingerprint.txt" 2>/dev/null || true
fi

rust_active=0
go_active=0
turbo_active=0
[[ -n ${RUSTC_WRAPPER:-} ]] && rust_active=1
[[ -n ${GOCACHEPROG:-} ]] && go_active=1
if fp_has_turbo "$ci_fp" || fp_has_turbo "$work/sandbox.txt"; then turbo_active=1; fi

# fingerprint-diff.sh derives effective GOFLAGS/CGO_ENABLED and turbo_active from the fingerprints,
# handles unset-vs-empty, and deduplicates section/env labels consistently with TS.
diff=$(FP_FORMAT=tsv FP_RUST_ACTIVE=$rust_active FP_GO_ACTIVE=$go_active FP_TURBO_ACTIVE=$turbo_active \
  bash "$scripts/fingerprint-diff.sh" "$work/sandbox.txt" "$ci_fp" 2>/dev/null)
rc=$?
if ((rc > 1)); then
  log "could not compare the fingerprints"
  finish error
fi

active_list=()
((rust_active)) && active_list+=("Rust/sccache")
((go_active)) && active_list+=("Go")
((turbo_active)) && active_list+=("Turbo")
active_stacks=""
if ((${#active_list[@]} > 0)); then
  active_stacks=$(printf '%s, ' "${active_list[@]}")
  active_stacks=${active_stacks%, }
fi

# KEY lines are what the active cache stacks hash. Inactive stacks' would-be key lines go
# to the "other differences" list, not to warnings.
if ((rust_active == 0 && go_active == 0 && turbo_active == 0)); then
  log "RUSTC_WRAPPER is not set in this job and neither GOCACHEPROG nor Turbo is active: cache key differences are listed in the summary, not warned"
elif ((rust_active == 0)); then
  log "RUSTC_WRAPPER is not set in this job: sccache key differences are listed in the summary, not warned"
fi

keys=0 checks=0
key_rows="" other_rows=""
while IFS=$'\t' read -r class item sandbox ci; do
  [[ -n ${class:-} ]] || continue
  label=${item#*|}
  row="| $(md_cell "$label") | $(md_cell "$sandbox") | $(md_cell "$ci") |"$'\n'
  if [[ $class == KEY ]]; then
    keys=$((keys + 1))
    echo "::warning title=ci-cache cache key mismatch::$(command_data "$label: sandbox=${sandbox:0:200} ci=${ci:0:200}")"
    key_rows+=$row
  elif [[ $class == check ]]; then
    checks=$((checks + 1))
    other_rows+=$row
  fi
done <<<"$diff"

if ((keys > 0)); then
  log "$keys line(s) that enter the cache keys differ from the sandbox's: see the warnings"
elif ((checks == 0 || rust_active == 1)); then
  log "the sandbox and CI fingerprints match on every line that enters the cache keys"
fi

if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  {
    echo "### ci-cache: sandbox vs CI fingerprint"
    echo
    if ((keys > 0)); then
      echo "**$keys line(s) that enter the cache keys differ.** CI can't reuse what the sandbox built on this branch until they match."
      if [[ -n $active_stacks ]]; then
        echo
        echo "Active cache stacks: $active_stacks."
      fi
      echo
      echo "| Item | Sandbox | CI |"
      echo "| --- | --- | --- |"
      printf '%s' "$key_rows"
    elif ((checks > 0 && rust_active == 0)); then
      if [[ -n $active_stacks ]]; then
        echo "Active cache keys ($active_stacks) match. sccache is off in this job (no RUSTC_WRAPPER), so other differences are listed below without warnings."
      else
        echo "sccache is off in this job (no RUSTC_WRAPPER) and no other cache stack is active, so the $checks difference(s) are listed below without warnings."
      fi
    else
      echo "The fingerprints match on every line that enters the cache keys."
    fi
    if [[ -n $other_rows ]]; then
      echo
      echo "<details><summary>Other differences (they don't affect active cache keys, but may affect another tool's cache)</summary>"
      echo
      echo "| Item | Sandbox | CI |"
      echo "| --- | --- | --- |"
      printf '%s' "$other_rows"
      echo
      echo "</details>"
    fi
    echo
  } >>"$GITHUB_STEP_SUMMARY"
fi

if ((keys > 0)); then finish mismatch "$keys"; fi
finish match
