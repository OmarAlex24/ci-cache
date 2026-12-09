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
# Classes:  KEY    breaks an active stack's keys (sccache: path, HOME, rustc, RUSTFLAGS, CARGO_*...;
#                  GOCACHEPROG: Go version/target, CGO, GOFLAGS, paths when -trimpath is absent)
#           check  may change another stack's cache (node, turbo, go, docker, os...)
#           info   harmless (vCPU, RAM, kernel, SCCACHE_*/TURBO_* plumbing)
# Lines whose name looks like a secret are never printed; sk_/rk_ values are redacted.
# FP_FORMAT=tsv prints one `class<TAB>item<TAB>left<TAB>right` line per difference instead
# of the table (for scripts: setup/fingerprint-compare.sh).
# Exit: 0 no KEY differences, 1 at least one, 2 usage or input error.
# The skill ships an identical copy (skill/ci-cache/scripts/); `pnpm lint:sh` checks both match.
set -euo pipefail

[[ $# -eq 2 ]] || { sed -n '2,19s/^# \{0,1\}//p' "$0" >&2; exit 2; }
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
      }' "$file" |
      LC_ALL=C sed -E $'s/^\xEF\xBB\xBF//; s/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z ?//'
  else
    cat "$file"
  fi
}

# "section|label<TAB>value", one per line, secrets dropped.
normalize() {
  awk '
    # Old fingerprints (Spanish output) use `máquina` and `usuario`: map them to the English names.
    /^== / { section = substr($0, 4); if (section ~ /^m.+quina$/) section = "machine"; vars = (section ~ /^variables/); next }
    {
      if (vars) { i = index($0, "="); if (!i) next; label = substr($0, 1, i - 1); value = substr($0, i + 1) }
      else { i = index($0, ":"); if (!i) next; label = substr($0, 1, i - 1); value = substr($0, i + 1) }
      if (label == "usuario") label = "user"
      sub(/^[ \t]+/, "", value); sub(/[ \t]+$/, "", value)
      if (tolower(label) ~ /token|key|secret|passw|credential|auth/ || label ~ /^(SCCACHE_WEBDAV_ENDPOINT|TURBO_API|CI_CACHE_URL|CI_CACHE_GO_URL)$/) next
      if (value ~ /^npm (error|ERR)/ || value == "(no instalado)") value = "(not installed)"
      if (value == "(sin rust-toolchain.toml)") value = "(no rust-toolchain.toml)"
      gsub(/(sk|rk)_[A-Za-z0-9_-]+/, "<redacted>", value)
      print (vars ? "env" : section) "|" label "\t" value
    }'
}

# FP_RUST_ACTIVE/FP_GO_ACTIVE=1|0 override stack detection (the setup action passes both).
# Without them, CLI usage stays backwards compatible: Rust counts as active when neither
# wrapper variable is set; Go counts only when GOCACHEPROG is set.
rust_active() {
  if [[ -v FP_RUST_ACTIVE ]]; then [[ $FP_RUST_ACTIVE == 1 ]]; return; fi
  [[ -n ${RUSTC_WRAPPER:-} || -z ${GOCACHEPROG:-} ]]
}

go_active() {
  if [[ -v FP_GO_ACTIVE ]]; then [[ $FP_GO_ACTIVE == 1 ]]; return; fi
  [[ -n ${GOCACHEPROG:-} ]]
}

cgo_enabled() {
  local value=${FP_CGO_ENABLED-${CGO_ENABLED-}}
  if [[ -z $value ]] && command -v go >/dev/null 2>&1; then value=$(go env CGO_ENABLED 2>/dev/null); fi
  [[ $value == 1 ]]
}

trimpath_missing() {
  local flags
  if [[ -v FP_GOFLAGS ]]; then flags=$FP_GOFLAGS; else flags=${GOFLAGS-}; fi
  case " $flags " in *" -trimpath "*) return 1 ;; *) return 0 ;; esac
}

go_base_key() {
  case $1 in
    go\|go | go\|GOOS/GOARCH | go\|GOARCH_LEVEL | go\|CGO_ENABLED | env\|CGO_ENABLED | \
      go\|GOEXPERIMENT | env\|GOEXPERIMENT | go\|GOFLAGS | env\|GOFLAGS)
      return 0 ;;
    *) return 1 ;;
  esac
}

rust_key() {
  case $1 in
    *"|HOME" | rust\|* | env\|CARGO_* | env\|RUSTFLAGS | env\|RUSTDOCFLAGS | env\|RUSTC* | \
      env\|CC | env\|CXX | env\|CFLAGS | env\|CXXFLAGS | env\|LDFLAGS)
      return 0 ;;
    *) return 1 ;;
  esac
}

class() {
  local key=$1
  if [[ $key == *"|checkout" ]]; then
    if rust_active || { go_active && trimpath_missing; }; then echo KEY; else echo check; fi
    return
  fi
  if rust_key "$key"; then
    # CC also enters Go's keys when cgo is on. CXX and the C flag variables are Rust-only here.
    if rust_active || { [[ $key == "env|CC" ]] && go_active && cgo_enabled; }; then echo KEY; else echo check; fi
    return
  fi
  if go_base_key "$key"; then
    if go_active; then echo KEY; else echo check; fi
    return
  fi
  case $key in
    go\|cc)
      if go_active && cgo_enabled; then echo KEY; else echo check; fi ;;
    env\|CGO_*)
      if go_active && cgo_enabled; then echo KEY; else echo check; fi ;;
    go\|GOMODCACHE | go\|GOROOT)
      if go_active && trimpath_missing; then echo KEY; else echo check; fi ;;
    *"|vCPU / RAM" | *"|kernel" | env\|SCCACHE_* | env\|TURBO_* | *"|pnpm store" | *"|GOCACHE")
      echo info ;;
    *) echo check ;;
  esac
}

a=$(mktemp) b=$(mktemp)
trap 'rm -f "$a" "$b"' EXIT
extract "$1" | normalize | sort -u >"$a"
extract "$2" | normalize | sort -u >"$b"
[[ -s $a ]] || { echo "no fingerprint found in $1" >&2; exit 2; }
[[ -s $b ]] || { echo "no fingerprint found in $2" >&2; exit 2; }

keys=0 checks=0 infos=0
out=$(
  cut -f1 "$a" "$b" | sort -u | while IFS= read -r k; do
    va=$(awk -F'\t' -v k="$k" '$1 == k { print $2; exit }' "$a")
    vb=$(awk -F'\t' -v k="$k" '$1 == k { print $2; exit }' "$b")
    grep -q -F -x "$k"$'\t'"$va" "$a" || va="(missing)"
    grep -q -F -x "$k"$'\t'"$vb" "$b" || vb="(missing)"
    [[ $va == "$vb" ]] && continue
    printf '%s\t%s\t%s\t%s\n' "$(class "$k")" "$k" "$va" "$vb"
  done
)

if [[ ${FP_FORMAT:-} == tsv ]]; then
  [[ -z $out ]] && exit 0
  # An empty value becomes `(empty)`: `read` with IFS=tab would merge two adjacent tabs
  # and shift the columns.
  printf '%s\n' "$out" | sort -t$'\t' -k1,1 -k2,2 |
    awk 'BEGIN { FS = OFS = "\t" } { for (i = 3; i <= 4; i++) if ($i == "") $i = "(empty)"; print }'
  if printf '%s\n' "$out" | grep -q '^KEY'$'\t'; then exit 1; fi
  exit 0
fi
if [[ -z $out ]]; then
  echo "fingerprints match: nothing in them should make the cache miss"
  exit 0
fi
printf '%-5s  %-34s  %-30s  %s\n' class item "${FP_LEFT:-sandbox}" "${FP_RIGHT:-ci}"
while IFS=$'\t' read -r c k va vb; do
  printf '%-5s  %-34s  %-30s  %s\n' "$c" "${k/|//}" "${va:0:60}" "${vb:0:60}"
  case $c in KEY) keys=$((keys + 1)) ;; check) checks=$((checks + 1)) ;; *) infos=$((infos + 1)) ;; esac
done < <(printf '%s\n' "$out" | sort -t$'\t' -k1,1 -k2,2)
echo
echo "$keys KEY, $checks check, $infos info difference(s)"
if ((keys > 0)); then
  echo "Each KEY line makes the active cache miss: align the sandbox with CI (references/rust.md or references/go.md)."
  exit 1
fi
