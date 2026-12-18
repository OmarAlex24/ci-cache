#!/usr/bin/env bash
# Main step of setup/action.yml. Reads its inputs from INPUT_* (see action.yml).
# Never prints tokens: they are masked with ::add-mask:: before any other output.
set -euo pipefail

# SHA-256 of the official sccache tarballs for the default version
# (https://github.com/mozilla/sccache/releases/tag/v0.19.0, verified against the .sha256 files).
DEFAULT_SCCACHE_VERSION=0.19.0
DEFAULT_SCCACHE_SHA256_X86_64=aa73c7270c997894038c0d8f0d297865f57569e1687883322bc431713d4bb9dd
DEFAULT_SCCACHE_SHA256_AARCH64=3e47fc4a71b1ddd1b4294a0de9d34498922fdf41e3cd0bda5df3954e3d6deb9d
DEFAULT_GOCACHE_VERSION=1.3.0

fail() {
  echo "::error title=ci-cache::$*"
  exit 1
}

now_ms() {
  local ts
  ts=$(date +%s%3N 2>/dev/null || true)
  if [[ $ts =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$ts"
  else
    printf '%s000\n' "$(date +%s)"
  fi
}

setup_start_ms=$(now_ms)

# Reads a text field from a flat JSON object (jq if available; otherwise python3).
json_field() {
  local field=$1 file=$2
  if command -v jq >/dev/null 2>&1; then
    jq -r --arg f "$field" '.[$f] // empty' "$file"
  else
    python3 -c 'import json,sys; v=json.load(open(sys.argv[2])).get(sys.argv[1]); print("" if v is None else v)' "$field" "$file"
  fi
}

url=${INPUT_URL%/}
audience=${INPUT_AUDIENCE:-ci-cache}
# Mask the Worker's URL and host before anything can print them (curl's errors name the
# host alone). GitHub already masks it when it comes from secrets.CI_CACHE_URL; this also
# covers a URL passed as a variable or literally, and the bare host.
host=${url#*://}
host=${host%%/*}
host=${host%%:*}
for value in "$url" "$host"; do
  if [[ -n $value && $value != *[[:space:]]* ]]; then echo "::add-mask::$value"; fi
done
[[ $url =~ ^https?://[^[:space:]]+$ ]] || fail "invalid input url (empty? a Dependabot run without the CI_CACHE_URL secret?)"
[[ -n ${GITHUB_ENV:-} && -n ${GITHUB_OUTPUT:-} && -n ${GITHUB_REPOSITORY:-} ]] || fail "this must run inside GitHub Actions"
if [[ -z ${ACTIONS_ID_TOKEN_REQUEST_URL:-} || -z ${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-} ]]; then
  fail "no OIDC token: add 'permissions: id-token: write' to the job"
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# 1. GitHub OIDC token with the Worker's audience.
# Bearer tokens go via stdin (-H @-) so they never appear in process argv.
session_start_ms=$(now_ms)
printf 'Authorization: bearer %s\n' "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" | curl -fsS --retry 3 \
  --connect-timeout 5 --max-time 15 -G \
  -H @- \
  --data-urlencode "audience=$audience" \
  "$ACTIONS_ID_TOKEN_REQUEST_URL" -o "$tmp/oidc.json" || fail "could not request the OIDC token from GitHub"
oidc=$(json_field value "$tmp/oidc.json")
[[ -n $oidc ]] || fail "GitHub did not return an OIDC token"
echo "::add-mask::$oidc"

# 2. Session on the Worker. The Worker decides the tier from the OIDC token.
status=$(printf 'Authorization: Bearer %s\n' "$oidc" | curl -sS --retry 3 \
  --connect-timeout 5 --max-time 15 -X POST \
  -H @- \
  -o "$tmp/session.json" -w '%{http_code}' "$url/v1/session") || fail "could not reach $url"
if [[ $status != 200 ]]; then
  fail "POST /v1/session answered $status: $(json_field message "$tmp/session.json" 2>/dev/null || true)"
fi
session_ms=$(( $(now_ms) - session_start_ms ))
token=$(json_field token "$tmp/session.json")
[[ -n $token ]] || fail "session response without a token"
echo "::add-mask::$token"
tier=$(json_field tier "$tmp/session.json")
branch=$(json_field branch "$tmp/session.json")
expires=$(json_field expiresAt "$tmp/session.json")

repo_name=${GITHUB_REPOSITORY#*/}
{
  echo "TURBO_API=$url"
  echo "TURBO_TOKEN=$token"
  # PR 2's universal cache clients reuse this session. The values are masked above.
  echo "CI_CACHE_URL=$url"
  echo "CI_CACHE_TOKEN=$token"
  # turbo requires a team; the Worker ignores it (the prefix comes from the token).
  echo "TURBO_TEAM=$repo_name"
  # On a 403 turbo turns off the remote cache for the whole run: main-ro uses it read-only.
  if [[ $tier == main-ro && -z ${TURBO_CACHE:-} ]]; then echo "TURBO_CACHE=local:rw,remote:r"; fi
  # Bound Turbo remote cache stalls unless the workflow configured its own timeouts.
  if [[ -z ${TURBO_REMOTE_CACHE_TIMEOUT:-} ]]; then echo "TURBO_REMOTE_CACHE_TIMEOUT=15"; fi
  if [[ -z ${TURBO_REMOTE_CACHE_UPLOAD_TIMEOUT:-} ]]; then echo "TURBO_REMOTE_CACHE_UPLOAD_TIMEOUT=30"; fi
  # Run summaries (.turbo/runs/*.json) for the report action, without changing the user's
  # command (the same as --summarize). Not if the job already sets it.
  if [[ ${INPUT_TURBO_SUMMARY:-true} == true && -z ${TURBO_RUN_SUMMARY:-} ]]; then echo "TURBO_RUN_SUMMARY=true"; fi
} >>"$GITHUB_ENV"
echo "ci-cache: session $tier (branch $branch) until $expires"

# Lazy auto-detection: only walk the workspace when an input actually asks for `auto`,
# pruning heavy directories instead of descending into them.
# -print -quit instead of `| grep -q`: with pipefail, find's SIGPIPE would give a false negative.
want_mount=${INPUT_MOUNT_WORKDIR:-auto}
want_sccache=${INPUT_SCCACHE:-auto}
want_gocache=${INPUT_GOCACHE:-false}

has_rust=false
if [[ $want_mount == auto || $want_sccache == auto ]]; then
  if [[ -n $(find "$GITHUB_WORKSPACE" -maxdepth 3 \
    -path '*/node_modules' -prune -o -path '*/target' -prune -o -path '*/.git' -prune -o \
    -name Cargo.toml -print -quit) ]]; then
    has_rust=true
  fi
fi
has_go=false
if [[ $want_gocache == auto ]]; then
  if [[ -n $(find "$GITHUB_WORKSPACE" -maxdepth 3 \
    -path '*/node_modules' -prune -o -path '*/target' -prune -o -path '*/.git' -prune -o \
    -name go.mod -print -quit) ]]; then
    has_go=true
  fi
fi

# 3. Working directory: the path the sandboxes build in (workdir-path; by default
#    /home/user/<repo>, Boat's), so that sccache keys (which include the path) match.
#    true: mount or fail.  auto (default): mount when there is a Cargo.toml, on Linux, with
#    passwordless sudo; otherwise, or if mounting fails, build in GITHUB_WORKSPACE.
workdir=$GITHUB_WORKSPACE
target=${INPUT_WORKDIR_PATH:-/home/user/$repo_name}
target=${target%/}
if [[ $target != /* || $target == *..* || $target =~ [[:space:]] || $target == / ]]; then
  echo "::warning title=ci-cache::workdir-path must be an absolute path without '..' or spaces; using /home/user/$repo_name"
  target=/home/user/$repo_name
fi
mount_workdir() { # <strict: true|false>
  local strict=$1
  skip() {
    if $strict; then fail "$*"; fi
    echo "ci-cache: mount-workdir auto: $*; building in $GITHUB_WORKSPACE"
  }
  if mountpoint -q "$target" 2>/dev/null; then
    local target_id ws_id
    target_id=$(stat -c '%d:%i' "$target" 2>/dev/null || true)
    ws_id=$(stat -c '%d:%i' "$GITHUB_WORKSPACE" 2>/dev/null || true)
    if [[ -n $target_id && $target_id == "$ws_id" ]]; then
      echo "ci-cache: $target is already mounted"
      workdir=$target
      return 0
    fi
    echo "::warning title=ci-cache::$target is already mounted to a different directory; building in $GITHUB_WORKSPACE"
    return 0
  fi
  local sudo=(sudo)
  if ! $strict; then sudo=(sudo -n); fi
  "${sudo[@]}" mkdir -p "$target" || { skip "could not create $target"; return 0; }
  if [[ -n $("${sudo[@]}" ls -A "$target") ]]; then skip "$target exists and is not empty"; return 0; fi
  "${sudo[@]}" mount --bind "$GITHUB_WORKSPACE" "$target" || { skip "mount --bind failed"; return 0; }
  echo "ci-cache: checkout mounted at $target"
  workdir=$target
}
case $want_mount in
  true) mount_workdir true ;;
  auto)
    if ! $has_rust; then
      echo "ci-cache: mount-workdir auto: no Cargo.toml, building in $GITHUB_WORKSPACE"
    elif [[ $(uname -s) != Linux ]]; then
      echo "ci-cache: mount-workdir auto: not Linux, building in $GITHUB_WORKSPACE"
    elif ! sudo -n true 2>/dev/null; then
      echo "ci-cache: mount-workdir auto: no passwordless sudo, building in $GITHUB_WORKSPACE"
    else
      mount_workdir false
    fi
    ;;
  false) ;;
  *) echo "::warning title=ci-cache::mount-workdir must be auto, true or false; not mounting" ;;
esac

# 4. sccache if there is Rust.
if [[ $want_sccache == auto ]]; then want_sccache=$has_rust; fi
if [[ $want_sccache == true ]]; then
  version=${INPUT_SCCACHE_VERSION:-$DEFAULT_SCCACHE_VERSION}
  [[ $(uname -s) == Linux ]] || fail "installing sccache is only supported on Linux"
  case $(uname -m) in
    x86_64 | amd64) arch=x86_64 default_sha=$DEFAULT_SCCACHE_SHA256_X86_64 ;;
    aarch64 | arm64) arch=aarch64 default_sha=$DEFAULT_SCCACHE_SHA256_AARCH64 ;;
    *) fail "unsupported architecture: $(uname -m)" ;;
  esac
  sha=${INPUT_SCCACHE_SHA256:-}
  if [[ -z $sha ]]; then
    [[ $version == "$DEFAULT_SCCACHE_VERSION" ]] || fail "sccache-version $version requires sccache-sha256"
    sha=$default_sha
  fi
  [[ $sha =~ ^[0-9a-f]{64}$ ]] || fail "invalid sccache-sha256"

  dest=${RUNNER_TOOL_CACHE:-$HOME/.local/share}/sccache/$version/$arch
  if [[ -x $dest/sccache ]]; then
    echo "ci-cache: sccache $version already installed in $dest"
  else
    name=sccache-v$version-$arch-unknown-linux-musl
    curl -fsSL --retry 3 --connect-timeout 5 --max-time 60 -o "$tmp/$name.tar.gz" \
      "https://github.com/mozilla/sccache/releases/download/v$version/$name.tar.gz" || fail "could not download sccache $version"
    echo "$sha  $tmp/$name.tar.gz" | sha256sum -c --quiet - || fail "the sccache SHA-256 does not match"
    tar -xzf "$tmp/$name.tar.gz" -C "$tmp"
    mkdir -p "$dest"
    install -m 0755 "$tmp/$name/sccache" "$dest/sccache"
  fi
  echo "$dest" >>"$GITHUB_PATH"
  # If the remote cache fails the check the sccache server runs at startup, the server
  # doesn't start and every rustc exits with an error: the run would turn red instead of
  # just slower. So it is started here and, if that fails, it is not enabled.
  sccache_env=(
    "SCCACHE_WEBDAV_ENDPOINT=$url/dav"
    "SCCACHE_WEBDAV_TOKEN=$token"
    "SCCACHE_WEBDAV_DISABLE_CREATE_DIR=true"
    "SCCACHE_IDLE_TIMEOUT=${SCCACHE_IDLE_TIMEOUT:-0}"
  )
  if [[ $tier == main-ro ]]; then
    sccache_env+=("SCCACHE_WEBDAV_RW_MODE=READ_ONLY")
  fi
  if env "${sccache_env[@]}" "$dest/sccache" --start-server >/dev/null 2>&1; then
    {
      echo "RUSTC_WRAPPER=sccache"
      echo "SCCACHE_WEBDAV_ENDPOINT=$url/dav"
      echo "SCCACHE_WEBDAV_TOKEN=$token"
      # R2 has no directories: without this sccache sends a PROPFIND before every PUT.
      echo "SCCACHE_WEBDAV_DISABLE_CREATE_DIR=true"
      if [[ -z ${SCCACHE_IDLE_TIMEOUT:-} ]]; then echo "SCCACHE_IDLE_TIMEOUT=0"; fi
      if [[ $tier == main-ro ]]; then echo "SCCACHE_WEBDAV_RW_MODE=READ_ONLY"; fi
      # sccache doesn't cache incremental compilation.
      echo "CARGO_INCREMENTAL=0"
    } >>"$GITHUB_ENV"
    echo "ci-cache: sccache $version ready"
  else
    echo "::warning::ci-cache: sccache did not start against the remote cache; this run builds without sccache"
  fi
fi


# 5. ci-cache-go (GOCACHEPROG), opt-in. Installation and startup problems only disable Go
# caching; they never fail the job.
sha256_of_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

go_is_modern() {
  command -v go >/dev/null 2>&1 || return 1
  local version major minor
  version=$(go version 2>/dev/null | sed -n 's/^go version go\([0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1)
  [[ $version =~ ^([0-9]+)\.([0-9]+)$ ]] || return 1
  major=${BASH_REMATCH[1]}
  minor=${BASH_REMATCH[2]}
  ((major > 1 || (major == 1 && minor >= 24)))
}

gocache_platform() {
  case $(uname -s) in
    Linux) goos=linux ;;
    Darwin) goos=darwin ;;
    *) return 1 ;;
  esac
  case $(uname -m) in
    x86_64 | amd64) goarch=amd64 ;;
    aarch64 | arm64) goarch=arm64 ;;
    *) return 1 ;;
  esac
}

install_gocache_release() { # <version> <dest>
  local version=$1 dest=$2 goos goarch asset sha actual
  gocache_platform || return 1
  asset=ci-cache-go_${version}_${goos}_${goarch}.tar.gz
  sha=${INPUT_GOCACHE_SHA256:-}
  if [[ -z $sha ]]; then
    curl -fsSL --retry 3 --connect-timeout 5 --max-time 15 -o "$tmp/gocache-SHA256SUMS" \
      "https://github.com/OmarAlex24/ci-cache/releases/download/v$version/SHA256SUMS" || return 1
    sha=$(awk -v asset="$asset" '$2 == asset { print $1 }' "$tmp/gocache-SHA256SUMS" | head -n 1)
  fi
  [[ $sha =~ ^[0-9a-fA-F]{64}$ ]] || return 1
  curl -fsSL --retry 3 --connect-timeout 5 --max-time 60 -o "$tmp/$asset" \
    "https://github.com/OmarAlex24/ci-cache/releases/download/v$version/$asset" || return 1
  actual=$(sha256_of_file "$tmp/$asset")
  [[ ${actual,,} == "${sha,,}" ]] || return 1
  mkdir -p "$tmp/gocache-release"
  tar -xzf "$tmp/$asset" -C "$tmp/gocache-release" || return 1
  [[ -f $tmp/gocache-release/ci-cache-go ]] || return 1
  mkdir -p "$dest"
  install -m 0755 "$tmp/gocache-release/ci-cache-go" "$dest/ci-cache-go"
}

install_gocache_build() { # <dest>
  local dest=$1 source_dir="$GITHUB_ACTION_PATH/../cmd/ci-cache-go"
  command -v go >/dev/null 2>&1 || return 1
  [[ -f $source_dir/go.mod ]] || return 1
  mkdir -p "$dest"
  (cd "$source_dir" && CGO_ENABLED=0 go build -trimpath -o "$dest/ci-cache-go" .)
}

case $want_gocache in
  auto) want_gocache=$has_go ;;
  true | false) ;;
  *)
    echo "::warning title=ci-cache::gocache must be false, true or auto; Go caching is disabled"
    want_gocache=false
    ;;
esac
if [[ $want_gocache == true ]]; then
  if ! go_is_modern; then
    echo "::warning title=ci-cache::ci-cache-go needs Go 1.24 or newer; Go caching is disabled"
  else
    go_version=${INPUT_GOCACHE_VERSION:-$DEFAULT_GOCACHE_VERSION}
    [[ $go_version =~ ^[0-9A-Za-z.+_-]+$ ]] || go_version=$DEFAULT_GOCACHE_VERSION
    goarch=unknown
    goos=unknown
    gocache_platform 2>/dev/null || true
    go_dest=${RUNNER_TOOL_CACHE:-$HOME/.local/share}/ci-cache-go/$go_version/$goos-$goarch
    case ${INPUT_GOCACHE_SOURCE:-release} in
      release) install_cmd=(install_gocache_release "$go_version" "$go_dest") ;;
      build) install_cmd=(install_gocache_build "$go_dest") ;;
      *)
        echo "::warning title=ci-cache::gocache-source must be release or build; Go caching is disabled"
        install_cmd=()
        ;;
    esac
    if ((${#install_cmd[@]})) && { [[ -x $go_dest/ci-cache-go ]] || "${install_cmd[@]}" >"$tmp/gocache-install.log" 2>&1; }; then
      stats_dir=${RUNNER_TEMP:-$HOME/.cache}/ci-cache/go-stats
      mkdir -p "$stats_dir" 2>/dev/null || true
      {
        echo "GOCACHEPROG=$go_dest/ci-cache-go"
        echo "CI_CACHE_GO_URL=$url"
        echo "CI_CACHE_GO_TOKEN=$token"
        echo "CI_CACHE_GO_STATS_DIR=$stats_dir"
        if [[ $tier == main-ro ]]; then echo "CI_CACHE_GO_READONLY=1"; fi
      } >>"$GITHUB_ENV"
      if [[ ${INPUT_GOCACHE_TRIMPATH:-true} == true ]]; then
        goflags=${GOFLAGS:-}
        case " $goflags " in
          *" -trimpath "*) ;;
          *) echo "GOFLAGS=${goflags:+$goflags }-trimpath" >>"$GITHUB_ENV" ;;
        esac
      fi
      echo "ci-cache: ci-cache-go ready ($go_version, ${INPUT_GOCACHE_SOURCE:-release})"
    else
      echo "::warning title=ci-cache::could not install ci-cache-go; this run builds without the remote Go cache"
    fi
  fi
fi

{
  echo "tier=$tier"
  echo "branch=$branch"
  echo "expires-at=$expires"
  echo "workdir=$workdir"
} >>"$GITHUB_OUTPUT"

# For the report action (report/): what this session was, and since when (the file's
# mtime and started_at_ms mark which turbo run summaries belong to this job). Internal, not a contract.
if [[ -n ${RUNNER_TEMP:-} ]] && mkdir -p "$RUNNER_TEMP/ci-cache" 2>/dev/null; then
  printf 'tier=%s\nbranch=%s\nworkdir=%s\nstarted_at_ms=%s\n' "$tier" "$branch" "$workdir" "$setup_start_ms" >"$RUNNER_TEMP/ci-cache/session"
fi

total_ms=$(( $(now_ms) - setup_start_ms ))
echo "ci-cache: setup complete in ${total_ms}ms (session ${session_ms}ms)"
