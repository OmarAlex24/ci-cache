#!/usr/bin/env bash
# Installs ci-cache-go, ci-cache's zero-dependency GOCACHEPROG client, into ~/.local/bin.
# The default is the pinned GitHub release tarball, verified against that release's
# SHA256SUMS. For pre-release testing, --from-source <dir> builds cmd/ci-cache-go from a
# checkout (or from the cmd/ci-cache-go directory itself) with the installed Go toolchain.
#
#   bash ~/.ci-cache/install-gocache.sh
#   bash ~/.ci-cache/install-gocache.sh --from-source /path/to/ci-cache
set -euo pipefail

GOCACHE_VERSION=1.3.0

dest=${CI_CACHE_BIN_DIR:-$HOME/.local/bin}
from_source=""

fail() {
  echo "ci-cache: $*" >&2
  exit 1
}
usage() {
  sed -n '2,10s/^# \{0,1\}//p' "${BASH_SOURCE[0]}" >&2
  exit 2
}
sha256_of_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

while (($#)); do
  case $1 in
    --from-source) from_source=${2:-}; shift 2 ;;
    -h | --help) usage ;;
    *) echo "ci-cache: unknown option $1" >&2; usage ;;
  esac
done

if [[ -x $dest/ci-cache-go && -z $from_source && $("$dest/ci-cache-go" --version 2>/dev/null) == "ci-cache-go $GOCACHE_VERSION" ]]; then
  exit 0
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$dest"

if [[ -n $from_source ]]; then
  source_dir=$from_source
  [[ -f $source_dir/go.mod ]] || source_dir=$source_dir/cmd/ci-cache-go
  [[ -f $source_dir/go.mod ]] || fail "--from-source must point at a ci-cache checkout or cmd/ci-cache-go"
  command -v go >/dev/null 2>&1 || fail "go is required for --from-source"
  (cd "$source_dir" && CGO_ENABLED=0 go build -trimpath -o "$tmp/ci-cache-go" .) || fail "could not build ci-cache-go"
else
  case $(uname -s) in
    Linux) goos=linux ;;
    Darwin) goos=darwin ;;
    *) fail "unsupported OS $(uname -s)" ;;
  esac
  case $(uname -m) in
    x86_64 | amd64) goarch=amd64 ;;
    aarch64 | arm64) goarch=arm64 ;;
    *) fail "unsupported architecture $(uname -m)" ;;
  esac
  asset=ci-cache-go_${GOCACHE_VERSION}_${goos}_${goarch}.tar.gz
  base=https://github.com/OmarAlex24/ci-cache/releases/download/v$GOCACHE_VERSION
  curl -fsSL --retry 3 -o "$tmp/SHA256SUMS" "$base/SHA256SUMS" || fail "could not download ci-cache-go SHA256SUMS"
  sha=$(awk -v asset="$asset" '$2 == asset { print $1 }' "$tmp/SHA256SUMS" | head -n 1)
  [[ $sha =~ ^[0-9a-fA-F]{64}$ ]] || fail "SHA256SUMS has no SHA-256 for $asset"
  curl -fsSL --retry 3 -o "$tmp/$asset" "$base/$asset" || fail "could not download ci-cache-go $GOCACHE_VERSION"
  actual=$(sha256_of_file "$tmp/$asset")
  [[ ${actual,,} == "${sha,,}" ]] || fail "ci-cache-go SHA-256 mismatch"
  tar -xzf "$tmp/$asset" -C "$tmp" || fail "could not unpack $asset"
fi

install -m 0755 "$tmp/ci-cache-go" "$dest/ci-cache-go"
command -v ci-cache-go >/dev/null 2>&1 || echo "ci-cache: add $dest to PATH" >&2
echo "ci-cache: ci-cache-go installed in $dest"
