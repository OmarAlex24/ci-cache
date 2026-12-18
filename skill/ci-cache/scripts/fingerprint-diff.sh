#!/usr/bin/env bash
# Compares two ci-cache fingerprints (the output of the engine's scripts/cache-fingerprint.sh)
# and says which differences break cache keys.
#
#   fingerprint-diff.sh <sandbox> <ci>
#
# Each argument is either a raw fingerprint (what cache-fingerprint.sh prints) or a whole
# job log from `gh run view <id> --log` (the block printed by the setup action is extracted;
# FP_JOB=<job name> picks the job when the log has several).
#
# Classes:  KEY    breaks an active stack's keys (machine/arch; sccache: path, HOME, rustc,
#                  RUSTFLAGS, CARGO_*...; GOCACHEPROG: Go version/target, CGO, GOFLAGS, GOWORK,
#                  paths when -trimpath is absent; Turbo: node_major, pm_major, turbo, semantic
#                  TURBO_* env vars, turbo.json globalEnv/tasks.*.env)
#           check  may change another stack's cache (inactive stacks, patch versions, docker, os...)
#           info   harmless (vCPU, RAM, kernel, SCCACHE_*/TURBO_* plumbing)
# Lines whose name looks like a secret are never printed (or shown presence-only for turbo env);
# sk_/rk_ values and URL credentials are redacted.
# FP_FORMAT=tsv prints one `class<TAB>item<TAB>left<TAB>right` line per difference instead
# of the table (for scripts: setup/fingerprint-compare.sh).
# Exit: 0 no KEY differences, 1 at least one, 2 usage or input error.
# The skill ships an identical copy (skill/ci-cache/scripts/); `pnpm lint:sh` checks both match.
set -euo pipefail

[[ $# -eq 2 ]] || { sed -n '2,22s/^# \{0,1\}//p' "$0" >&2; exit 2; }
for f in "$1" "$2"; do [[ -r $f ]] || { echo "cannot read $f" >&2; exit 2; }; done

# Raw fingerprint lines from a fingerprint file or a `gh run view --log` file.
extract() {
  local file=$1
  # The block starts at `== machine` (`== máquina` from actions pinned before the English output).
  if grep -qE $'\t.*== (machine|m.quina)' "$file"; then
    awk -F'\t' -v want="${FP_JOB:-}" '
      !found && index($0, "== m") && $0 ~ /== (machine|m.+quina)/ && (want == "" || $1 == want) { found = 1; step = $1 FS $2 }
      found {
        if (($1 FS $2) != step || index($0, "##[")) exit
        line = $0
        sub(/^[^\t]*\t[^\t]*\t/, "", line)
        print line
      }' "$file"
  else
    cat "$file"
  fi
}

# "section|label<TAB>value", one per line, BOM/CR/timestamps stripped, secrets dropped or presence-only.
normalize() {
  LC_ALL=C sed -E $'s/^\xEF\xBB\xBF//; s/\r$//; s/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z ?//' |
    awk '
      /^== / {
        section = substr($0, 4)
        if (section ~ /^m.+quina$/) section = "machine"
        if (section == "turbo env") section = "turbo_env"
        vars = (section ~ /^variables/)
        next
      }
      {
        if (vars) { i = index($0, "="); if (!i) next; label = substr($0, 1, i - 1); value = substr($0, i + 1) }
        else { i = index($0, ":"); if (!i) next; label = substr($0, 1, i - 1); value = substr($0, i + 1) }
        if (label == "usuario") label = "user"
        sub(/^[ \t]+/, "", value); sub(/[ \t]+$/, "", value)
        prefix = (vars ? "env" : section)
        lower = tolower(label)
        if (lower ~ /^(sccache_webdav_endpoint|turbo_api|ci_cache_url|ci_cache_go_url)$/) next
        if (lower ~ /token|key|secret|passw|credential|auth/) {
          if ((prefix == "env" && label == "TURBO_REMOTE_CACHE_SIGNATURE_KEY") || prefix == "turbo_env") {
            value = (value == "" ? "" : "<set>")
          } else {
            next
          }
        }
        if (value ~ /^npm (error|ERR)/ || value == "(no instalado)") value = "(not installed)"
        if (value == "(sin rust-toolchain.toml)") value = "(no rust-toolchain.toml)"
        gsub(/(sk|rk)_[A-Za-z0-9_-]+/, "<redacted>", value)
        gsub(/:\/\/[^\/@ \t]+@/, "://<redacted>@", value)
        print prefix "|" label "\t" value
      }'
}

a=$(mktemp) b=$(mktemp)
trap 'rm -f "$a" "$b"' EXIT
extract "$1" | normalize | LC_ALL=C sort -u >"$a"
extract "$2" | normalize | LC_ALL=C sort -u >"$b"
[[ -s $a ]] || { echo "no fingerprint found in $1" >&2; exit 2; }
[[ -s $b ]] || { echo "no fingerprint found in $2" >&2; exit 2; }

# Single-pass diff, stack derivation (when FP_* overrides are unset), classification,
# sorting (LC_ALL=C: KEY < check < info, then ASCII item), and label deduplication.
# Matches src/fingerprint/diff.ts 100%.
out=$(
  awk -F'\t' \
    -v has_rust="${FP_RUST_ACTIVE+1}" -v opt_rust="${FP_RUST_ACTIVE:-}" \
    -v has_go="${FP_GO_ACTIVE+1}" -v opt_go="${FP_GO_ACTIVE:-}" \
    -v has_turbo="${FP_TURBO_ACTIVE+1}" -v opt_turbo="${FP_TURBO_ACTIVE:-}" \
    -v has_cgo="${FP_CGO_ENABLED+1}" -v opt_cgo="${FP_CGO_ENABLED:-}" \
    -v has_goflags="${FP_GOFLAGS+1}" -v opt_goflags="${FP_GOFLAGS:-}" '
    function is_installed(v) {
      if (v == "" || v == "(missing)" || v == "(empty)" || v == "-") return 0
      if (substr(v, 1, 14) == "(not installed") return 0
      return 1
    }
    function has_pm(v) {
      return (v != "" && v != "(missing)" && v != "(empty)" && v != "(none)" && v != "-")
    }
    function effective(map, k1, k2,   v) {
      if (k1 in map) { v = map[k1]; if (v != "" && v != "-") return v }
      if (k2 in map) { v = map[k2]; if (v != "" && v != "-") return v }
      return ""
    }
    function is_rust_key(k) {
      if (k ~ /\|HOME$/ || k ~ /^rust\|/ || k ~ /^env\|CARGO_/) return 1
      if (k == "env|RUSTFLAGS" || k == "env|RUSTDOCFLAGS" || k == "env|RUSTUP_TOOLCHAIN" || k ~ /^env\|RUSTC/) return 1
      if (k == "env|CC" || k == "env|CXX" || k == "env|CFLAGS" || k ~ /^env\|CFLAGS_/) return 1
      if (k == "env|CXXFLAGS" || k ~ /^env\|CXXFLAGS_/ || k == "env|LDFLAGS") return 1
      return 0
    }
    function is_go_base_key(k) {
      return (k == "go|go" || k == "go|GOOS/GOARCH" || k == "go|GOARCH_LEVEL" ||
        k == "go|CGO_ENABLED" || k == "env|CGO_ENABLED" ||
        k == "go|GOEXPERIMENT" || k == "env|GOEXPERIMENT" ||
        k == "go|GOFLAGS" || k == "env|GOFLAGS" ||
        k == "go|GOWORK" || k == "env|GOWORK" || k == "env|GOTOOLCHAIN")
    }
    function is_turbo_semantic_env(k) {
      return (k == "env|TURBO_ENV_MODE" || k == "env|TURBO_FORCE" ||
        k == "env|TURBO_CACHE" || k == "env|TURBO_REMOTE_ONLY" ||
        k == "env|TURBO_FRAMEWORK_INFERENCE" || k == "env|TURBO_REMOTE_CACHE_SIGNATURE_KEY")
    }
    function classify(k, left, right) {
      if (k == "machine|arch") return "KEY"
      if (k == "machine|libc") return (rust_active || (go_active && cgo_enabled)) ? "KEY" : "check"
      if (k ~ /\|checkout$/) return (rust_active || (go_active && trimpath_missing)) ? "KEY" : "check"
      if (is_rust_key(k)) return (rust_active || (k == "env|CC" && go_active && cgo_enabled)) ? "KEY" : "check"
      if (is_go_base_key(k)) return go_active ? "KEY" : "check"
      if (k == "go|cc" || k ~ /^env\|CGO_/) return (go_active && cgo_enabled) ? "KEY" : "check"
      if (k == "go|GOMODCACHE" || k == "go|GOROOT") return (go_active && trimpath_missing) ? "KEY" : "check"
      if (k == "node|node_major") return turbo_active ? "KEY" : "check"
      if (k == "node|pm_major") return (turbo_active && has_pm(left) && has_pm(right)) ? "KEY" : "check"
      if (k == "node|turbo") return (turbo_active && is_installed(left) && is_installed(right)) ? "KEY" : "check"
      if (is_turbo_semantic_env(k) || k ~ /^turbo_env\|/) return turbo_active ? "KEY" : "check"
      if (k ~ /\|vCPU \/ RAM$/ || k ~ /\|kernel$/ || k ~ /^env\|SCCACHE_/ || k ~ /^env\|TURBO_/ || k ~ /\|pnpm store$/ || k ~ /\|GOCACHE$/) return "info"
      return "check"
    }
    NR == FNR {
      if (!($1 in A)) { A[$1] = $2; keys[$1] = 1 }
      next
    }
    {
      if (!($1 in B)) { B[$1] = $2; keys[$1] = 1 }
    }
    END {
      if (has_rust == "1") rust_active = (opt_rust == "1")
      else rust_active = (("env|RUSTC_WRAPPER" in B) && B["env|RUSTC_WRAPPER"] != "")

      if (has_go == "1") go_active = (opt_go == "1")
      else go_active = (("env|GOCACHEPROG" in B) && B["env|GOCACHEPROG"] != "")

      if (has_cgo == "1" && opt_cgo != "" && opt_cgo != "-") cgo_val = opt_cgo
      else cgo_val = effective(B, "go|CGO_ENABLED", "env|CGO_ENABLED")
      cgo_enabled = (cgo_val == "1")

      if (has_goflags == "1" && opt_goflags != "" && opt_goflags != "-") flags_val = opt_goflags
      else flags_val = effective(B, "go|GOFLAGS", "env|GOFLAGS")
      trimpath_missing = (index(" " flags_val " ", " -trimpath ") == 0)

      if (has_turbo == "1") {
        turbo_active = (opt_turbo == "1")
      } else {
        turbo_active = ( \
          (("node|turbo.json" in B) && B["node|turbo.json"] == "present") || \
          (("node|turbo.json" in A) && A["node|turbo.json"] == "present") || \
          (("node|turbo" in B) && is_installed(B["node|turbo"])) || \
          (("node|turbo" in A) && is_installed(A["node|turbo"])) \
        )
      }

      for (k in keys) {
        va = (k in A) ? A[k] : "(missing)"
        vb = (k in B) ? B[k] : "(missing)"
        if (va == vb) continue
        if ((va == "(missing)" && vb == "") || (va == "" && vb == "(missing)")) continue
        c = classify(k, va, vb)
        if (va == "") va = "(empty)"
        if (vb == "") vb = "(empty)"
        printf "%s\t%s\t%s\t%s\n", c, k, va, vb
      }
    }' "$a" "$b" |
    LC_ALL=C sort -t$'\t' -k1,1 -k2,2 |
    awk -F'\t' '{
      label = $2
      sub(/^[^|]*\|/, "", label)
      if (label in seen) next
      seen[label] = 1
      print
    }'
)

if [[ ${FP_FORMAT:-} == tsv ]]; then
  [[ -z $out ]] && exit 0
  printf '%s\n' "$out"
  if printf '%s\n' "$out" | grep -q '^KEY'$'\t'; then exit 1; fi
  exit 0
fi
if [[ -z $out ]]; then
  echo "fingerprints match: nothing in them should make the cache miss"
  exit 0
fi

keys=0 checks=0 infos=0
printf '%-5s  %-34s  %-30s  %s\n' class item "${FP_LEFT:-sandbox}" "${FP_RIGHT:-ci}"
while IFS=$'\t' read -r c k va vb; do
  printf '%-5s  %-34s  %-30s  %s\n' "$c" "${k/|//}" "${va:0:60}" "${vb:0:60}"
  case $c in KEY) keys=$((keys + 1)) ;; check) checks=$((checks + 1)) ;; *) infos=$((infos + 1)) ;; esac
done <<<"$out"
echo
echo "$keys KEY, $checks check, $infos info difference(s)"
if ((keys > 0)); then
  echo "Each KEY line makes the active cache miss: align the sandbox with CI (references/rust.md, references/go.md, or Turbo/Node setup)."
  exit 1
fi
