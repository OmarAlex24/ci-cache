#!/usr/bin/env bash
# Audit a repo before onboarding it onto ci-cache: which stacks it has, which cache steps
# its workflows use (and in what order), what would break cache-key parity (Node/Turbo/Rust/Go),
# runner fleets, and how full its GitHub Actions cache is (10 GB per repo, LRU evicted).
#
#   audit-cache.sh <repo-dir> [owner/repo] [--allowed-owners owner1,owner2]
#
# Read-only. With owner/repo it also calls the GitHub API (2 calls + cache list pages).
# --allowed-owners (or CI_CACHE_ALLOWED_OWNERS) is your Worker's ALLOWED_OWNERS; with it,
# the audit warns when the repo's owner would get a 403 from /v1/session.
set -uo pipefail

usage() { sed -n '2,11s/^# \{0,1\}//p' "$0" >&2; exit 2; }
allowed_owners=${CI_CACHE_ALLOWED_OWNERS:-}
args=()
while (($#)); do
  case $1 in
    --allowed-owners) (($# >= 2)) || usage; allowed_owners=$2; shift ;;
    --allowed-owners=*) allowed_owners=${1#*=} ;;
    -h | --help) usage ;;
    *) args+=("$1") ;;
  esac
  shift
done
[[ ${#args[@]} -ge 1 && -d ${args[0]} ]] || usage
dir=$(cd "${args[0]}" && pwd)
repo=${args[1]:-}
wf_dir=$dir/.github/workflows
note() { printf '  - %s\n' "$*"; }
warn() { printf '  ! %s\n' "$*"; }

workflows=()
if [[ -d $wf_dir ]]; then
  while IFS= read -r f; do workflows+=("$f"); done < <(find "$wf_dir" -maxdepth 1 -type f \( -name '*.yml' -o -name '*.yaml' \) | sort)
fi
# grep across the workflows, as relative file:line: text
wgrep() {
  ((${#workflows[@]})) || return 1
  grep -H -n -E "$@" "${workflows[@]}" | sed "s#^$dir/##"
}

echo "== stacks in $dir"
found=() # list of stacks for the summary
cargo=$(find "$dir" -maxdepth 3 -name Cargo.toml -not -path '*/node_modules/*' -not -path '*/target/*' | head -50)
if [[ -n $cargo ]]; then
  found+=(rust)
  note "Rust: $(printf '%s\n' "$cargo" | wc -l | tr -d ' ') Cargo.toml (depth <= 3; the setup action's sccache: auto sees them)"
  tc=$(cat "$dir/rust-toolchain.toml" "$dir/rust-toolchain" 2>/dev/null | grep -E '^\s*channel' | head -1)
  if [[ -z $tc ]]; then
    warn "no rust-toolchain(.toml) channel: sandbox and CI may run different compilers"
  elif [[ $tc =~ \"(stable|beta|nightly)\" ]]; then
    warn "toolchain floats ($tc): pin an exact version so both sides compile with the same rustc"
  else
    note "toolchain pinned: $tc"
  fi
  if [[ -f $dir/.cargo/config.toml ]] && grep -q -E 'rustflags|\[term\]' "$dir/.cargo/config.toml"; then
    note ".cargo/config.toml sets flags (shared by both sides; RUSTFLAGS in env overrides build.rustflags)"
  fi
fi

if [[ -f $dir/package.json ]]; then
  pm=npm
  [[ -f $dir/pnpm-lock.yaml ]] && pm=pnpm
  [[ -f $dir/yarn.lock ]] && pm=yarn
  [[ -f $dir/bun.lock || -f $dir/bun.lockb ]] && pm=bun

  # Node version pinning check (.nvmrc, .node-version, package.json engines.node / packageManager)
  node_pin=""
  if [[ -f $dir/.nvmrc ]]; then
    node_pin=".nvmrc=$(tr -d ' \r\n' <"$dir/.nvmrc")"
  elif [[ -f $dir/.node-version ]]; then
    node_pin=".node-version=$(tr -d ' \r\n' <"$dir/.node-version")"
  fi
  engines_node=$(grep -oE '"node"[[:space:]]*:[[:space:]]*"[^"]*"' "$dir/package.json" | head -1 || true)
  pm_field=$(grep -oE '"packageManager"[[:space:]]*:[[:space:]]*"[^"]*"' "$dir/package.json" | head -1 || true)
  if [[ -n $node_pin || -n $engines_node ]]; then
    note "Node pin: ${node_pin:-none}${engines_node:+, engines.$engines_node}${pm_field:+, $pm_field}"
  else
    warn "Node version is not pinned (.nvmrc, .node-version, or package.json engines.node): sandbox and CI may drift across Node majors"
  fi

  turbo_cfg=""
  if [[ -f $dir/turbo.json ]]; then
    turbo_cfg=$dir/turbo.json
  elif [[ -f $dir/turbo.jsonc ]]; then
    turbo_cfg=$dir/turbo.jsonc
  fi
  if [[ -n $turbo_cfg ]]; then
    found+=(turbo)
    tv=$(grep -o '"turbo": *"[^"]*"' "$dir/package.json" | head -1 || true)
    note "Turbo: $(basename "$turbo_cfg"), package manager $pm, ${tv:-turbo not pinned in the root package.json}"
    if grep -q -E '"signature"[[:space:]]*:[[:space:]]*true' "$turbo_cfg"; then
      warn "remoteCache.signature is on: sandbox and CI need the exact same TURBO_REMOTE_CACHE_SIGNATURE_KEY"
    fi
    if grep -q -E '"envMode"[[:space:]]*:[[:space:]]*"loose"' "$turbo_cfg"; then
      warn "$(basename "$turbo_cfg") sets envMode=loose: ambient env vars can bust remote cache keys; prefer strict"
    fi
    if grep -q -E '"cache"[[:space:]]*:[[:space:]]*false' "$turbo_cfg"; then
      note "$(basename "$turbo_cfg") contains tasks with cache: false (Turbo will never cache those tasks)"
    fi
    if command -v jq >/dev/null 2>&1 && [[ $turbo_cfg == *.json ]]; then
      turbo_envs=$(jq -r '[(.globalEnv // [])[], ((.tasks // .pipeline // {})[]?.env // [])[]] | unique | join(",")' "$turbo_cfg" 2>/dev/null || true)
      if [[ ",$turbo_envs," == *",CI,"* ]]; then
        warn "turbo.json hashes CI in globalEnv/env: CI sets CI=true while sandboxes usually leave it unset"
      fi
      if [[ ",$turbo_envs," == *",NODE_ENV,"* ]]; then
        warn "turbo.json hashes NODE_ENV in globalEnv/env: ensure sandbox and CI set identical NODE_ENV"
      fi
    elif grep -q -E '"CI"' "$turbo_cfg"; then
      warn "$(basename "$turbo_cfg") references \"CI\": check globalEnv/env so CI=true doesn't bust sandbox-to-CI hits"
    fi
    turbo_ignored=0
    if command -v git >/dev/null 2>&1 && git -C "$dir" rev-parse --git-dir >/dev/null 2>&1; then
      git -C "$dir" check-ignore -q .turbo 2>/dev/null && turbo_ignored=1
    elif [[ -f $dir/.gitignore ]] && grep -Eq '^[[:space:]]*/?\.turbo(/|\*)?[[:space:]]*$' "$dir/.gitignore"; then
      turbo_ignored=1
    fi
    if ((turbo_ignored == 0)); then
      warn ".turbo is not ignored in .gitignore: run logs/summaries can enter task inputs and bust cache keys"
    fi
  else
    found+=(node)
    note "Node ($pm) without turbo.json: consider ci-cache/cache@v1 portable archives for large install/tool caches (pnpm store, Playwright, generated artifacts)"
  fi
fi

go_mods=$(find "$dir" -maxdepth 3 -name go.mod -not -path '*/node_modules/*' -not -path '*/target/*' | head -20)
if [[ -n $go_mods ]]; then
  found+=(go)
  go_ver=$(grep -E '^go [0-9]+\.[0-9]+' "$(printf '%s\n' "$go_mods" | head -1)" | head -1 || true)
  note "Go: $(printf '%s\n' "$go_mods" | wc -l | tr -d ' ') go.mod (${go_ver:-no go directive}); wire ci-cache/setup with gocache: \"true\" (GOCACHEPROG, requires Go 1.24+) and GOFLAGS=-trimpath"
fi

dockerfiles=$(find "$dir" -maxdepth 4 \( -name Dockerfile -o -name '*.Dockerfile' -o -name 'Dockerfile.*' \) -not -path '*/node_modules/*' | sed "s#^$dir/##")
if [[ -n $dockerfiles ]]; then
  found+=(docker)
  note "Docker: $(printf '%s' "$dockerfiles" | tr '\n' ' ')"
  if [[ ! -f $dir/.dockerignore ]]; then
    warn "no .dockerignore: every file is in the build context, any change rebuilds the image"
  elif head -5 "$dir/.dockerignore" | grep -q -E '^\*\s*$'; then
    note ".dockerignore is an allowlist (starts with *)"
  else
    note ".dockerignore is a denylist: new root-level files (CI config dirs) enter the context"
  fi
fi
((${#found[@]})) || note "no Rust, Turbo, Go or Docker found"

echo
echo "== cache steps & runners in .github/workflows"
if ((${#workflows[@]} == 0)); then
  note "no workflows"
else
  for pattern in 'runs-on:' '/ci-cache/setup@|\.github/actions/ci-cache/setup' '/ci-cache/cache@' '/ci-cache/report@' \
    'id-token: *write' 'mount-workdir|workdir-path' 'gocache:' 'Swatinem/rust-cache' \
    'prefix-key|cache-targets|save-if' 'mozilla-actions/sccache-action|RUSTC_WRAPPER|SCCACHE_' \
    'actions/setup-node|pnpm/action-setup|actions/setup-go' \
    'actions/cache(/restore|/save)?@' 'cache: *(pnpm|npm|yarn|true)|cache-dependency-path' \
    'TURBO_(TOKEN|TEAM|API|REMOTE_ONLY|CACHE)' 'docker (buildx )?build|docker/build-push-action' \
    'cache-(from|to)|type=gha|type=registry' 'RUSTFLAGS|GOFLAGS|CARGO_[A-Z_]+:' 'head\.repo\.full_name' \
    'cancel-in-progress'; do
    hits=$(wgrep "$pattern")
    [[ -n $hits ]] || continue
    echo "  [$pattern]"
    printf '%s\n' "$hits" | sed -E 's/^/    /; s/[[:space:]]+$//' | cut -c1-160 | head -12
  done
fi

echo
echo "== checks"
# `${a[@]+...}`: bash 3.2 (macOS /bin/bash) treats an empty array as unset under set -u.
for f in ${workflows[@]+"${workflows[@]}"}; do
  rel=${f#"$dir"/}
  rc=$(grep -n 'Swatinem/rust-cache' "$f" | head -1 | cut -d: -f1)
  cc=$(grep -n -E '/ci-cache/setup@|\.github/actions/ci-cache/setup' "$f" | head -1 | cut -d: -f1)
  sn=$(grep -n -E 'actions/setup-node@|pnpm/action-setup@' "$f" | head -1 | cut -d: -f1)
  sg=$(grep -n -E 'actions/setup-go@' "$f" | head -1 | cut -d: -f1)
  if [[ -n $rc && -n $cc && $rc -lt $cc ]]; then
    warn "$rel: rust-cache (line $rc) runs before ci-cache/setup (line $cc): RUSTC_WRAPPER is not in its key"
  fi
  if [[ -n $sn && -n $cc && $sn -gt $cc ]]; then
    warn "$rel: setup-node/pnpm-setup (line $sn) runs AFTER ci-cache/setup (line $cc): move Node/pnpm setup before ci-cache/setup so setup-time fingerprint sees the real node_major/pm_major"
  fi
  if [[ -n $sg && -n $cc && $sg -gt $cc ]]; then
    warn "$rel: setup-go (line $sg) runs AFTER ci-cache/setup (line $cc): move setup-go before ci-cache/setup so Go fingerprint and GOCACHEPROG see the right Go toolchain"
  fi
  if [[ -n $rc ]] && ! grep -q -E 'cache-targets: *false' "$f"; then
    warn "$rel: rust-cache caches target/ (cache-targets is not false): a foreign target/ breaks sccache keys"
  fi
  if [[ -n $cc ]] && ! grep -q -E 'id-token: *write' "$f"; then
    warn "$rel: uses ci-cache but grants no id-token: write"
  fi
  if [[ -n $cc ]] && grep -q -E 'mount-workdir: *"?false' "$f" && [[ " ${found[*]-} " == *" rust "* ]]; then
    warn "$rel: ci-cache with mount-workdir: false: CI builds at another path than the sandboxes"
  fi
  if [[ -n $cc ]] && grep -q -E 'runs-on:.*(macos|windows)' "$f"; then
    note "$rel: non-Linux runner detected: mount-workdir skips non-Linux and caches are OS/arch-isolated"
  fi
  if [[ -n $cc ]] && ! grep -q -E '/ci-cache/report@' "$f"; then
    note "$rel: no ci-cache/report step: the job summary won't show sccache/Turbo/Go/archive hits or fingerprint & Turbo miss diagnostics"
  fi
  if grep -q -E 'TURBO_TOKEN: *\$\{\{ *secrets\.' "$f"; then
    warn "$rel: TURBO_TOKEN from a secret (Vercel?): remove it when moving to ci-cache"
  fi
  if grep -q -E 'cache-from' "$f" && ! grep -q -E 'without (it|the cache)|uncached|--no-cache|cache=\(\)' "$f"; then
    warn "$rel: docker build with a cache and no visible uncached retry (ignore-error covers only the export)"
  fi
done
# Runner fleet diversity check across workflows
if ((${#workflows[@]} > 0)); then
  runner_vals=$(grep -hE '^[[:space:]]*runs-on:' "${workflows[@]}" 2>/dev/null | sed -E 's/^[[:space:]]*runs-on:[[:space:]]*//; s/[[:space:]]*#.*$//; s/[[:space:]]+$//' | sort -u || true)
  runner_count=$(printf '%s\n' "$runner_vals" | grep -c . || true)
  if ((runner_count > 1)); then
    note "multiple runner labels across workflows ($(printf '%s' "$runner_vals" | tr '\n' ',' | sed 's/,$//')): verify R2 locality (x-ci-cache-colo / Server-Timing) and use job-durations.sh --by-runner"
  fi
fi
[[ " ${found[*]-} " == *" rust "* ]] && ! wgrep '/ci-cache/setup@|\.github/actions/ci-cache/setup' >/dev/null && note "Rust present and no ci-cache step yet: start with references/rust.md"
[[ " ${found[*]-} " == *" go "* ]] && ! wgrep 'gocache:' >/dev/null && note "Go present without gocache: \"true\" yet: see references/go.md"

if [[ -n $repo ]]; then
  echo
  echo "== GitHub ($repo)"
  owner=${repo%%/*}
  if [[ -z $allowed_owners ]]; then
    note "owner check skipped: pass --allowed-owners (or set CI_CACHE_ALLOWED_OWNERS) to your Worker's ALLOWED_OWNERS"
  else
    lower=$(printf '%s' "$owner" | tr '[:upper:]' '[:lower:]')
    allowed=$(printf '%s' "$allowed_owners" | tr '[:upper:]' '[:lower:]' | tr -d ' ')
    if [[ ",$allowed," != *",$lower,"* ]]; then
      warn "owner $owner is not in the Worker's ALLOWED_OWNERS ($allowed_owners): /v1/session will answer 403"
    else
      note "owner $owner is in the Worker's ALLOWED_OWNERS"
    fi
  fi
  if id=$(gh api "repos/$repo" --jq .id 2>/dev/null); then note "repo id: $id (the 'repo' parameter of /v1/stats)"; fi
  if usage=$(gh api "repos/$repo/actions/cache/usage" 2>/dev/null); then
    bytes=$(jq -r '.active_caches_size_in_bytes' <<<"$usage")
    count=$(jq -r '.active_caches_count' <<<"$usage")
    gb=$(awk -v b="$bytes" 'BEGIN { printf "%.2f", b / 1e9 }')
    note "Actions cache: $gb GB in $count entries (limit 10 GB per repo)"
    awk -v b="$bytes" 'BEGIN { exit !(b > 8e9) }' && warn "over ~8 GB: new entries will evict others; propose deleting stale prefixes (with the repo owner's OK)"
    list=$(gh cache list -R "$repo" --limit 1000 --json key,sizeInBytes,ref,lastAccessedAt 2>/dev/null || echo '[]')
    echo "  by key prefix (hashes stripped):"
    jq -r '.[] | [.key, .sizeInBytes] | @tsv' <<<"$list" |
      sed -E 's/-(sha256:)?[0-9a-f]{8,}[^\t]*\t/\t/' |
      awk -F'\t' '{ s[$1] += $2; n[$1]++ } END { for (k in s) printf "%10.1f MB  %4d  %s\n", s[k] / 1048576, n[k], k }' |
      sort -rn | head -12 | sed 's/^/    /'
    echo "  by ref:"
    jq -r '.[] | [.ref, .sizeInBytes] | @tsv' <<<"$list" |
      awk -F'\t' '{ s[$1] += $2; n[$1]++ } END { for (k in s) printf "%10.1f MB  %4d  %s\n", s[k] / 1048576, n[k], k }' |
      sort -rn | head -10 | sed 's/^/    /'
  else
    warn "could not read the Actions cache usage (token scope?)"
  fi
fi
