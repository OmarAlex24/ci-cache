#!/usr/bin/env bash
# Prints everything that goes into the cache keys (path, user, toolchains, flags).
# Run it in a Boat sandbox and in a CI step, save both outputs and compare them with
# `diff`: every differing line is a reason for the cache to miss.
#
#   Sandbox:  boat exec <id> 'cd /home/user/<repo> && bash cache-fingerprint.sh' > sandbox.txt
#   CI:       - run: bash cache-fingerprint.sh   (and copy the output from the log to ci.txt)
#   diff sandbox.txt ci.txt
set -u
v() { command -v "$1" >/dev/null 2>&1 && "$@" 2>&1 | head -1 || echo "(not installed)"; }

fingerprint() {
echo "== machine"
echo "user:         $(id -un) uid=$(id -u)"
echo "HOME:         $HOME"
echo "checkout:     $(pwd -P)"
echo "os:           $(. /etc/os-release && echo "$PRETTY_NAME")"
echo "kernel:       $(uname -r) $(uname -m)"
echo "vCPU / RAM:   $(nproc) / $(awk '/MemTotal/ {printf "%.1f GB", $2/1048576}' /proc/meminfo)"

echo "== rust"
echo "rustc:        $(v rustc -V)"
echo "host:         $(rustc -vV 2>/dev/null | awk '/host/ {print $2}')"
echo "cargo:        $(v cargo -V)"
echo "sccache:      $(v sccache --version)"
# cat keeps a missing optional manifest quiet inside the fallback pipeline.
# shellcheck disable=SC2002
echo "toolchain:    $(cat rust-toolchain.toml 2>/dev/null | tr '\n' ' ' || echo '(no rust-toolchain.toml)')"
echo "RUSTFLAGS:    ${RUSTFLAGS-}"
echo "CARGO_INCREMENTAL: ${CARGO_INCREMENTAL-}"
echo "CARGO_HOME:   ${CARGO_HOME:-$HOME/.cargo}"

echo "== node"
echo "node:         $(v node -v)"
echo "pnpm:         $(v pnpm -v)"
echo "turbo:        $(v npx --no-install turbo --version)"
echo "pnpm store:   $(pnpm store path 2>/dev/null || echo '-')"

echo "== go"
go_env() { go env "$1" 2>/dev/null || echo '-'; }
goos=-; goarch=-; goarch_level=-; cgo_enabled=-
if command -v go >/dev/null 2>&1; then
  goos=$(go env GOOS 2>/dev/null || echo '-')
  goarch=$(go env GOARCH 2>/dev/null || echo '-')
  case $goarch in
    amd64) goarch_level=$(go env GOAMD64 2>/dev/null || echo '-') ;;
    arm64) goarch_level=$(go env GOARM64 2>/dev/null || echo '-') ;;
    arm) goarch_level=$(go env GOARM 2>/dev/null || echo '-') ;;
    riscv64) goarch_level=$(go env GORISCV64 2>/dev/null || echo '-') ;;
  esac
  cgo_enabled=$(go env CGO_ENABLED 2>/dev/null || echo '-')
fi
echo "go:           $(v go version)"
echo "GOOS/GOARCH:  $goos/$goarch"
echo "GOARCH_LEVEL: $goarch_level"
echo "CGO_ENABLED:  $cgo_enabled"
echo "GOEXPERIMENT: $(go_env GOEXPERIMENT)"
echo "GOFLAGS:      $(go_env GOFLAGS)"
echo "GOMODCACHE:   $(go_env GOMODCACHE)"
echo "GOROOT:       $(go_env GOROOT)"
echo "GOCACHE:      $(go_env GOCACHE)"
if [[ $cgo_enabled == 1 ]]; then echo "cc:           $(v cc --version)"; fi

echo "== python"
echo "python:       $(v python3 -V)"
echo "uv:           $(v uv --version)"

echo "== docker"
echo "docker:       $(v docker version --format '{{.Server.Version}}')"
echo "buildx:       $(v docker buildx version)"

echo "== variables that go into the keys"
# Never secrets: drops every line whose name or value mentions a token, key, secret,
# password, credential or auth, plus ci-cache endpoint URLs (kept secret on public repos);
# sk_/rk_ values and user:password@ in URLs are redacted below.
# ci-cache-env.sh uploads this output to the Worker (PUT /v1/fingerprint).
env | grep -E '^(CARGO_|RUST|SCCACHE_|TURBO_|GO|CGO_|CC=|CXX=|CFLAGS|LDFLAGS|NODE_OPTIONS)' |
  grep -viE 'token|key|secret|passw|credential|auth|^(SCCACHE_WEBDAV_ENDPOINT|TURBO_API|CI_CACHE_URL|CI_CACHE_GO_URL)=' | sort
}

# Every line (RUSTFLAGS and GOFLAGS are printed above too) goes through the redaction.
fingerprint | sed -E 's#://[^/@[:space:]]+@#://<redacted>@#g; s/(sk|rk)_[A-Za-z0-9_-]+/<redacted>/g' 
