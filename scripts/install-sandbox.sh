#!/usr/bin/env bash
# Installs ci-cache's sandbox side into ~/.ci-cache/ on any machine where an agent builds:
# ci-cache-env.sh (the session and the exports), ci-cache-hook.sh (BASH_ENV for agent
# shells), cache-fingerprint.sh (uploaded after each session so CI can compare it),
# fingerprint-diff.sh (used for proactive sandbox-vs-CI parity warnings), ci-cache-check.sh
# (the `ci-cache doctor` CLI), the zero-dependency archive CLI and its library and, with
# --rust, the sccache installer, and with --go, the ci-cache-go installer, which it then runs.
# Every file is checked against the SHA-256 below before anything is installed.
#
#   ref=<commit SHA of OmarAlex24/ci-cache>   # pin a full SHA (or, later, a release tag)
#   curl -fsSL "https://raw.githubusercontent.com/OmarAlex24/ci-cache/$ref/scripts/install-sandbox.sh" |
#     bash -s -- --ref "$ref" [--rust] [--go]
#
#   bash scripts/install-sandbox.sh [--rust] [--go]   # from a checkout: copies its own files
#
# Options:
#   --ref <sha|tag>  the ref to download the files from; the same one as in the URL above.
#                    Not needed when run from a checkout (it copies the files next to it).
#   --rust           also install sccache (Linux x86_64/aarch64, SHA-256 checked, the same
#                    version CI uses) into ~/.local/bin
#   --go             also install ci-cache-go (the GOCACHEPROG client, SHA-256 checked)
#                    into ~/.local/bin
#   --dir <path>     where to install (default ~/.ci-cache)
#   --check-sums     (maintainers) exit 1 if the sums below don't match this checkout
#
# Env: CI_CACHE_SOURCE  base URL of the raw files (default
#      https://raw.githubusercontent.com/OmarAlex24/ci-cache; a fork's works too)
#
# Then, with CI_CACHE_URL and CI_CACHE_SANDBOX_KEY in the sandbox's environment:
#   bash ~/.ci-cache/ci-cache-env.sh && source ~/.ci-cache.env
set -euo pipefail

# SHA-256 of each file at the same commit as this script. `pnpm lint:sh` runs --check-sums,
# so a change to one of these files has to update its line here in the same commit.
SUMS='
cac090f9bd8fee874f0e88220b5d0bb9d9a8b29b5f4be1f0973fcd98bc065bdd  scripts/ci-cache-env.sh
ec4f6e90bf4edaeb8fe549c8ffe5c21c082d7f682b7ac2c75651b797478d8343  scripts/ci-cache-hook.sh
bf9e3585be160126551dfaed6664097b880e7008a55de8ffaf67612407755088  scripts/cache-fingerprint.sh
f9ffd23898a531eda3c6417680cc99a785aabe223d91e203fa12042d3d3b27dd  scripts/fingerprint-diff.sh
8816b49aec5a0a4dc040f98d5b5170f73a801e634214874b655101bb2b4a9a41  scripts/ci-cache-check.sh
be637eacfaca83efff537b10772c4108cf2147cd1ccb60072d8e2167d99469c6  scripts/ci-cache-archive.mjs
dbb6c66c46dcc13817023aac5ec07aff82de2318d38b8c442106c916c92319ec  cache/lib/action.mjs
3477dae0bc8f2d3d5604a466a20fc0f5eede67855f5032597960a4cf4bef125d  cache/lib/client.mjs
6bbd5dd7cff7833885e0ac67014a56e3aa7c148de4eadd8c5b12d377ea76137a  cache/lib/format.mjs
c2a81676b678cf8cb632c9b13f4edd9e9640a15114287182d61cb3b26febd7f9  cache/lib/roots.mjs
de24d7d09bb13922170288d2fc54b68f8423aff8c94dbb1754ee439d680bd8eb  cache/lib/transfer.mjs
6947523353bf7138b50b67bff3d8771d437a366c7f59dc0839a2e86db36a078c  skill/ci-cache/templates/sandbox-install-sccache.sh
78c85fbd9edf7d0478ab317f7e988b9d8d4ef4941ee86f757992dffb73799ee5  skill/ci-cache/templates/sandbox-install-gocache.sh
'

fail() {
  echo "ci-cache install: $*" >&2
  exit 1
}
usage() {
  sed -n '2,27s/^# \{0,1\}//p' "${BASH_SOURCE[0]}" >&2
  exit 2
}
sha256() { # <file>
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}
expected() { # <path in the repo>
  awk -v p="$1" '$2 == p { print $1 }' <<<"$SUMS"
}

ref="" rust=false go=false dest=${HOME:?}/.ci-cache check=false
while (($#)); do
  case $1 in
    --ref) ref=${2:-}; shift 2 ;;
    --rust) rust=true; shift ;;
    --go) go=true; shift ;;
    --dir) dest=${2:-}; shift 2 ;;
    --check-sums) check=true; shift ;;
    -h | --help) usage ;;
    *) echo "ci-cache install: unknown option $1" >&2; usage ;;
  esac
done
[[ -n $dest ]] || fail "--dir needs a path"

# A checkout: this script sits in <repo>/scripts/ next to the files it installs.
here=""
if [[ -f ${BASH_SOURCE[0]:-} ]]; then
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
  [[ -f $here/scripts/ci-cache-env.sh ]] || here=""
fi

if $check; then
  [[ -n $here ]] || fail "--check-sums runs from a checkout"
  bad=0
  while read -r sum path; do
    [[ -n $path ]] || continue
    actual=$(sha256 "$here/$path")
    if [[ $actual != "$sum" ]]; then
      echo "ci-cache install: $path changed: put this line in SUMS: $actual  $path" >&2
      bad=1
    fi
  done <<<"$SUMS"
  exit "$bad"
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Fetch (or copy) every file into $tmp, then verify all of them, then install: a mismatch
# installs nothing.
fetch() { # <path in the repo> <name in $tmp> (the name may keep a directory shape)
  local path=$1 name=$2
  mkdir -p "$tmp/$(dirname "$name")"
  if [[ -n $here && -z $ref ]]; then
    cp "$here/$path" "$tmp/$name"
  else
    [[ -n $ref ]] || fail "--ref <commit SHA or tag> is required when not run from a checkout"
    [[ $ref =~ ^[A-Za-z0-9._/-]+$ ]] || fail "--ref looks wrong: $ref"
    local base=${CI_CACHE_SOURCE:-https://raw.githubusercontent.com/OmarAlex24/ci-cache}
    curl -fsSL --retry 3 -o "$tmp/$name" "${base%/}/$ref/$path" || fail "could not download $path at $ref"
  fi
  local want got
  want=$(expected "$path")
  got=$(sha256 "$tmp/$name")
  [[ -n $want && $got == "$want" ]] ||
    fail "$path does not match its SHA-256 (expected ${want:-none}, got $got): nothing installed. Is --ref the same commit as this installer?"
}
fetch scripts/ci-cache-env.sh ci-cache-env.sh
fetch scripts/ci-cache-hook.sh ci-cache-hook.sh
fetch scripts/cache-fingerprint.sh cache-fingerprint.sh
fetch scripts/fingerprint-diff.sh fingerprint-diff.sh
fetch scripts/ci-cache-check.sh ci-cache-check.sh
fetch scripts/ci-cache-archive.mjs scripts/ci-cache-archive.mjs
for lib in action client format roots transfer; do
  fetch "cache/lib/$lib.mjs" "cache/lib/$lib.mjs"
done
if $rust; then fetch skill/ci-cache/templates/sandbox-install-sccache.sh install-sccache.sh; fi
if $go; then fetch skill/ci-cache/templates/sandbox-install-gocache.sh install-gocache.sh; fi

mkdir -p "$dest"
installed=""
for name in ci-cache-env.sh ci-cache-hook.sh cache-fingerprint.sh fingerprint-diff.sh ci-cache-check.sh scripts/ci-cache-archive.mjs cache/lib/action.mjs cache/lib/client.mjs cache/lib/format.mjs cache/lib/roots.mjs cache/lib/transfer.mjs install-sccache.sh install-gocache.sh; do
  [[ -f $tmp/$name ]] || continue
  mkdir -p "$dest/$(dirname "$name")"
  install -m 0755 "$tmp/$name" "$dest/$name"
  installed+=" $name"
done
cat >"$dest/ci-cache-archive.mjs" <<'WRAPPER'
#!/usr/bin/env node
import "./scripts/ci-cache-archive.mjs";
WRAPPER
chmod 0755 "$dest/ci-cache-archive.mjs"
installed+=" ci-cache-archive.mjs"
echo "ci-cache: installed in $dest:$installed (SHA-256 checked)"

if $rust; then
  bash "$dest/install-sccache.sh" || fail "installing sccache failed (above); ci-cache-env.sh still works, for Turbo only"
fi
if $go; then
  if [[ -n $here && -z $ref ]]; then
    bash "$dest/install-gocache.sh" --from-source "$here" || fail "installing ci-cache-go failed (above); ci-cache-env.sh still works, for Turbo only"
  else
    bash "$dest/install-gocache.sh" || fail "installing ci-cache-go failed (above); ci-cache-env.sh still works, for Turbo only"
  fi
fi

cat <<EOF
ci-cache: next, with CI_CACHE_URL and CI_CACHE_SANDBOX_KEY in this sandbox's environment, in the repo:
  bash $dest/ci-cache-env.sh && source ~/.ci-cache.env
then either point the agent launcher's BASH_ENV at $dest/ci-cache-hook.sh, or
'source ~/.ci-cache.env' in every shell that builds (it renews the session by itself).
EOF
