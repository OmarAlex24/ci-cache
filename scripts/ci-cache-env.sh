#!/usr/bin/env bash
# Sets up the CI cache in a sandbox (any machine where an agent builds, with a sandbox key):
# requests a session from the Worker with the sandbox key and the current git branch, and
# writes the exports to ~/.ci-cache.env (plus ~/.ci-cache/envs/<hash>.env when inside a git
# checkout and CI_CACHE_ENV_FILE is unset).
#
#   CI_CACHE_URL=https://ci-cache.<your-subdomain>.workers.dev \
#   CI_CACHE_SANDBOX_KEY=sk_... \
#   bash ci-cache-env.sh [repo directory]      # defaults to the current one
#   source ~/.ci-cache.env                     # in every shell that builds
#
# Sourcing ~/.ci-cache.env renews the session first, by running this script again, when
# the repo's branch changed (`git switch`), the caller is in a sibling worktree, or the
# token expires within 15 minutes. That needs CI_CACHE_SANDBOX_KEY (or per-repo
# CI_CACHE_SANDBOX_KEY_<REPO>) and CI_CACHE_URL (or the one recorded) in the environment
# and this script where it ran. If HEAD is detached or the checkout was deleted, `source`
# unsets the session variables and returns 0 cleanly. If renewal fails, `source` says why,
# unsets the session variables and returns non-zero: builds then run without the remote
# cache, never on the old branch's session. CI_CACHE_NO_REFRESH=1 turns renewal off. The
# file never holds the key.
#
# Optional variables:
#   CI_CACHE_BRANCH         branch to use (if HEAD is detached or you want another one);
#                           the file then keeps that branch and only renews on expiry
#   CI_CACHE_BASE_BRANCH    optional base branch hint sent to POST /v1/session
#   CI_CACHE_ENV_FILE       where to write the exports (default ~/.ci-cache.env)
#   CI_CACHE_RENEWAL_TIMEOUT  seconds cap for a renewal (set by ci-cache-hook.sh)
#   CI_CACHE_FINGERPRINT=false  don't upload the cache fingerprint (see below)
#   CI_CACHE_FINGERPRINT_SCRIPT path to cache-fingerprint.sh (default: next to this script)
#   CI_CACHE_PARITY_CHECK=false don't fetch CI's fingerprint to warn about KEY mismatches
#   CI_CACHE_DIFF_SCRIPT        path to fingerprint-diff.sh (default: next to this script)
#
# Exit codes:
#   0  session written
#   1  error (missing config, network failure, 401/5xx, etc.)
#   3  policy or context skip (detached HEAD, 403 branch/owner rejection, origin mismatch)
#
# After the session it runs cache-fingerprint.sh in the checkout, with the exports loaded,
# and uploads it (PUT /v1/fingerprint) so the branch's CI can compare it with its own and
# warn about the exact line that makes the cache miss. A failed upload is a warning: the
# exports are already written and the script still succeeds.
#
# A sandbox key always gets the branch tier (`rama`) or read-only `main-ro`: what is
# written here never reaches main/. Never prints the key or the token.
set -euo pipefail

fail() {
  echo "ci-cache: $*" >&2
  exit 1
}

skip_fail() {
  echo "ci-cache: $*" >&2
  exit 3
}

warn() {
  echo "ci-cache: warning: $*" >&2
}

# Text field of a flat JSON object. jq if available; otherwise sed (the Worker's response
# is compact JSON and its values contain no escaped quotes).
json_field() {
  local field=$1 file=$2
  if command -v jq >/dev/null 2>&1; then
    jq -r --arg f "$field" '.[$f] // empty' "$file"
  else
    sed -n "s/.*\"$field\":\"\\([^\"]*\\)\".*/\\1/p" "$file"
  fi
}

json_escape() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  printf '%s' "$s"
}

# A value inside single quotes in the env file.
sq() { printf "'%s'" "${1//\'/\'\\\'\'}"; }

to_lower() {
  local LC_ALL=C
  if ((BASH_VERSINFO[0] >= 4)); then
    printf '%s' "${1,,}"
  elif command -v tr >/dev/null 2>&1; then
    printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
  else
    printf '%s' "$1"
  fi
}

# Matches connect-sandbox.sh: uppercased, every character outside A-Z0-9 replaced with _.
to_slug() {
  local LC_ALL=C s
  if ((BASH_VERSINFO[0] >= 4)); then
    s=${1^^}
    printf '%s' "${s//[^A-Z0-9]/_}"
  elif command -v tr >/dev/null 2>&1; then
    printf '%s' "$1" | tr '[:lower:]' '[:upper:]' | tr -c 'A-Z0-9' '_'
  else
    printf '%s' "$1"
  fi
}

# SHA-256 hex of a string without trailing newline; empty if no hash tool is on PATH.
hash_path() {
  local h=""
  if command -v sha256sum >/dev/null 2>&1; then
    read -r h _ < <(printf '%s' "$1" | sha256sum)
  elif command -v shasum >/dev/null 2>&1; then
    read -r h _ < <(printf '%s' "$1" | shasum -a 256)
  elif command -v openssl >/dev/null 2>&1; then
    read -r h _ < <(printf '%s' "$1" | openssl dgst -sha256 -r)
  fi
  printf '%s' "$h"
}

# Extracts owner/repo from a GitHub origin URL (https, http, ssh, git@, git://).
# Returns 1 for non-GitHub remotes (such as local bare repos).
parse_github_origin() {
  local raw=$1 rest="" host=""
  [[ -n $raw ]] || return 1
  raw=${raw%/}
  raw=${raw%.git}
  case $raw in
    https://* | http://* | ssh://* | git://*)
      rest=${raw#*://}
      host=${rest%%/*}
      rest=${rest#*/}
      host=${host##*@}
      host=${host%%:*}
      ;;
    *:*)
      host=${raw%%:*}
      rest=${raw#*:}
      host=${host##*@}
      ;;
    *) return 1 ;;
  esac
  case $host in
    [Gg][Ii][Tt][Hh][Uu][Bb].[Cc][Oo][Mm]) ;;
    *) return 1 ;;
  esac
  if [[ $rest =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
    printf '%s' "$rest"
    return 0
  fi
  return 1
}

dir=${1:-.}
dir_abs=$(cd "$dir" && pwd -P) || fail "no directory $dir"

# Canonicalize to the git toplevel when inside a git repo so invoking from a subdirectory
# resolves go.mod, rust-toolchain.toml, cache-fingerprint.sh checkout:, and per-checkout
# env/socket hashes identically across the whole worktree.
git_root=""
gitdir=""
git_common_dir=""
origin_repo=""
if command -v git >/dev/null 2>&1; then
  git_root=$(git -C "$dir_abs" rev-parse --show-toplevel 2>/dev/null || true)
  if [[ -n $git_root ]]; then
    dir_abs=$(cd "$git_root" && pwd -P) || fail "no directory $git_root"
    gitdir=$(git -C "$dir_abs" rev-parse --absolute-git-dir 2>/dev/null || true)
    if [[ -z $gitdir ]]; then
      gitdir=$(git -C "$dir_abs" rev-parse --git-dir 2>/dev/null || true)
      case $gitdir in
        '' | /*) ;;
        *) gitdir=$dir_abs/$gitdir ;;
      esac
    fi
    if [[ -n $gitdir && -d $gitdir ]]; then
      gitdir=$(cd "$gitdir" && pwd -P)
    fi
    git_common_dir=$(git -C "$dir_abs" rev-parse --git-common-dir 2>/dev/null || true)
    case $git_common_dir in
      '' | /*) ;;
      *) git_common_dir=$dir_abs/$git_common_dir ;;
    esac
    if [[ -n $git_common_dir && -d $git_common_dir ]]; then
      git_common_dir=$(cd "$git_common_dir" && pwd -P)
    fi
    origin_url=$(git -C "$dir_abs" remote get-url origin 2>/dev/null || true)
    origin_repo=$(parse_github_origin "$origin_url" || true)
  fi
fi

url=${CI_CACHE_URL:-}
key=""
if [[ -n $origin_repo ]]; then
  key_var_full="CI_CACHE_SANDBOX_KEY_$(to_slug "$origin_repo")"
  key_var_short="CI_CACHE_SANDBOX_KEY_$(to_slug "${origin_repo#*/}")"
  if [[ $key_var_full =~ ^[A-Za-z_][A-Za-z0-9_]*$ && -n ${!key_var_full:-} ]]; then
    key=${!key_var_full}
  elif [[ $key_var_short =~ ^[A-Za-z_][A-Za-z0-9_]*$ && -n ${!key_var_short:-} ]]; then
    key=${!key_var_short}
  fi
fi
if [[ -z $key ]]; then
  key=${CI_CACHE_SANDBOX_KEY:-}
fi

explicit_env_file=0
if [[ -n ${CI_CACHE_ENV_FILE:-} ]]; then
  explicit_env_file=1
  env_file=$CI_CACHE_ENV_FILE
else
  env_file=$HOME/.ci-cache.env
fi

[[ -n $url ]] || fail "CI_CACHE_URL is not set"
[[ -n $key ]] || fail "CI_CACHE_SANDBOX_KEY is not set"
[[ $key == sk_* ]] || fail "CI_CACHE_SANDBOX_KEY does not look like a sandbox key (sk_...)"
url=${url%/}

branch=${CI_CACHE_BRANCH:-}
head_branch=""
pinned=0
if [[ -n $branch ]]; then
  pinned=1
else
  head_branch=$(git -C "$dir_abs" symbolic-ref --quiet --short HEAD 2>/dev/null) ||
    skip_fail "HEAD is detached in $dir_abs: check out a branch or set CI_CACHE_BRANCH"
  branch=$head_branch
  # If @{push} resolves to a distinct non-main remote branch (local branch pushed to a
  # different PR head_ref), use that branch name so sandbox and CI hit the same tier.
  # Never use @{upstream}, which commonly points to origin/main.
  push_ref=$(git -C "$dir_abs" rev-parse --abbrev-ref --symbolic-full-name '@{push}' 2>/dev/null || true)
  if [[ $push_ref == */* ]]; then
    push_branch=${push_ref#*/}
    if [[ -n $push_branch && $push_branch != main && $push_branch != master && $push_branch != "$head_branch" ]]; then
      branch=$push_branch
    fi
  fi
fi

body="{\"branch\":\"$(json_escape "$branch")\""
if [[ -n ${CI_CACHE_BASE_BRANCH:-} ]]; then
  body+=",\"baseBranch\":\"$(json_escape "$CI_CACHE_BASE_BRANCH")\""
fi
body+="}"

tmp=$(mktemp)
new_env=""
fp=""
ci_fp=""
fp_hdr=""
parity_tmp=""
trap 'rm -f "$tmp" ${fp:+"$fp"} ${ci_fp:+"$ci_fp"} ${fp_hdr:+"$fp_hdr"} ${parity_tmp:+"$parity_tmp"} ${new_env:+"$new_env"}' EXIT

# The key goes through stdin (-H @-) so it doesn't show up in the process list.
curl_timeout=()
if [[ ${CI_CACHE_RENEWAL_TIMEOUT:-} =~ ^[0-9]+$ && $CI_CACHE_RENEWAL_TIMEOUT -gt 0 ]]; then
  curl_timeout=(--max-time "$CI_CACHE_RENEWAL_TIMEOUT")
fi
status=$(printf 'Authorization: Bearer %s\n' "$key" | curl -sS --retry 3 "${curl_timeout[@]}" -X POST \
  -H @- -H 'content-type: application/json' -H 'X-Ci-Cache-Ro-Capable: 1' --data "$body" \
  -o "$tmp" -w '%{http_code}' "$url/v1/session") || fail "could not reach $url"
if [[ $status == 403 ]]; then
  skip_fail "POST /v1/session answered 403: $(json_field message "$tmp")"
fi
if [[ $status != 200 ]]; then
  fail "POST /v1/session answered $status: $(json_field message "$tmp")"
fi

token=$(json_field token "$tmp")
tier=$(json_field tier "$tmp")
repo=$(json_field repo "$tmp")
expires=$(json_field expiresAt "$tmp")
[[ -n $token && -n $repo ]] || fail "unexpected session response"

# Guard against multi-repo sandboxes uploading Repo B objects into Repo A's cache.
if [[ -n $origin_repo && $(to_lower "$origin_repo") != "$(to_lower "$repo")" ]]; then
  skip_fail "origin remote ($origin_repo) does not match sandbox key repo ($repo); refusing to write session"
fi

# For the renewal check in the env file: where this ran, as absolute paths.
self=${BASH_SOURCE[0]}
case $self in */*) ;; *) self=./$self ;; esac
self=$(cd "${self%/*}" && pwd -P)/${self##*/}
case $env_file in /*) ;; *) env_file=$PWD/$env_file ;; esac

# The expiry as epoch seconds: GNU date, BSD date, or 0 (unknown: no expiry check).
exp_epoch=$(date -u -d "$expires" +%s 2>/dev/null ||
  date -u -j -f '%Y-%m-%dT%H:%M:%S' "${expires%%.*}" +%s 2>/dev/null || echo 0)
[[ $exp_epoch =~ ^[0-9]+$ ]] || exp_epoch=0

dir_hash=$(hash_path "$dir_abs")
dir_hash16=${dir_hash:0:16}
dir_hash8=${dir_hash:0:8}

# Per-checkout sccache Unix domain socket on Linux so concurrent worktrees never share a
# daemon, use another branch's token, or stop each other's builds.
sccache_uds=""
if [[ ${OSTYPE:-} == linux* ]] && [[ -z ${SCCACHE_SERVER_PORT:-} ]] &&
  [[ -z ${SCCACHE_SERVER_UDS:-} || ${_CI_CACHE_SET_SCCACHE_UDS:-} == 1 ]] &&
  [[ -n $dir_hash8 && -n ${HOME:-} ]]; then
  uds_candidate=$HOME/.ci-cache/s-$dir_hash8.sock
  if ((${#uds_candidate} < 104)); then
    if [[ -d $HOME/.ci-cache ]]; then
      sccache_uds=$uds_candidate
    elif command -v mkdir >/dev/null 2>&1; then
      if (umask 077 && mkdir -p "$HOME/.ci-cache" && chmod 700 "$HOME/.ci-cache"); then
        sccache_uds=$uds_candidate
      fi
    fi
  fi
fi

has_sccache=0
if command -v sccache >/dev/null 2>&1; then has_sccache=1; fi

gocache_prog="" goflags="" go_version="" go_major=0 go_minor=0 need_gotoolchain_auto=0
if command -v ci-cache-go >/dev/null 2>&1; then
  gocache_prog=$(command -v ci-cache-go)
elif [[ -x $HOME/.local/bin/ci-cache-go ]]; then
  gocache_prog=$HOME/.local/bin/ci-cache-go
fi
if [[ -n $gocache_prog ]]; then
  goflags=${GOFLAGS:-}
  case " $goflags " in
    *" -trimpath "*) ;;
    *) goflags="${goflags:+$goflags }-trimpath" ;;
  esac
  # Go before 1.24 has no stable GOCACHEPROG protocol. Decide before writing the env file
  # so the file is atomically replaced with GOTOOLCHAIN=auto already inside it.
  if [[ -f $dir_abs/go.mod && -z ${GOTOOLCHAIN:-} ]] && command -v go >/dev/null 2>&1; then
    go_version=$(GOTOOLCHAIN=local go version 2>/dev/null | sed -n 's/^go version go\([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2/p')
    if [[ $go_version =~ ^[0-9]+[[:space:]][0-9]+$ ]]; then
      go_major=${go_version%% *}
      go_minor=${go_version##* }
      if ((go_major == 1 && go_minor < 24)); then
        need_gotoolchain_auto=1
      fi
    fi
  fi
fi

# The renewal check, literally (no expansion here: it runs when the file is sourced).
# POSIX sh, and safe under set -eu, in bash, zsh and dash.
IFS= read -r -d '' renew <<'RENEW' || true
if [ -z "${_CI_CACHE_SOURCING:-}" ] && [ "${CI_CACHE_NO_REFRESH:-}" != 1 ]; then
  _cce_detached=0
  if [ "$_cce_pinned" = 0 ] && [ -z "${_CI_CACHE_REDIRECTED:-}" ] && [ -n "$_cce_commondir" ]; then
    case "$PWD/" in
      "$_cce_dir"/*) _cce_in_dir=1 ;;
      *) _cce_in_dir=0 ;;
    esac
    if [ "$_cce_in_dir" = 0 ]; then
      _cce_scan=$PWD
      _cce_cwd_top=
      while [ -n "$_cce_scan" ]; do
        if [ -e "$_cce_scan/.git" ]; then
          _cce_cwd_top=$_cce_scan
          break
        fi
        if [ "$_cce_scan" = / ]; then break; fi
        _cce_scan=${_cce_scan%/*}
        [ -n "$_cce_scan" ] || _cce_scan=/
      done
      if [ -n "$_cce_cwd_top" ]; then
        _cce_cwd_real=$(cd "$_cce_cwd_top" 2>/dev/null && pwd -P) || _cce_cwd_real=$_cce_cwd_top
        if [ "$_cce_cwd_real" != "$_cce_dir" ] && command -v git >/dev/null 2>&1; then
          _cce_cwd_common=$(git -C "$_cce_cwd_real" rev-parse --git-common-dir 2>/dev/null) || _cce_cwd_common=
          case $_cce_cwd_common in
            '' | /*) ;;
            *) _cce_cwd_common=$_cce_cwd_real/$_cce_cwd_common ;;
          esac
          if [ -n "$_cce_cwd_common" ] && [ -d "$_cce_cwd_common" ]; then
            _cce_cwd_common=$(cd "$_cce_cwd_common" 2>/dev/null && pwd -P) || :
          fi
          if [ -n "$_cce_cwd_common" ] && [ "$_cce_cwd_common" = "$_cce_commondir" ]; then
            _cce_cwd_gitdir=$(git -C "$_cce_cwd_real" rev-parse --absolute-git-dir 2>/dev/null) || _cce_cwd_gitdir=
            _cce_wt_hash=
            if [ -n "${HOME:-}" ]; then
              if command -v sha256sum >/dev/null 2>&1; then
                _cce_wt_hash=$(printf '%s' "$_cce_cwd_real" | sha256sum | sed 's/^\([0-9a-f]\{16\}\).*/\1/') || _cce_wt_hash=
              elif command -v shasum >/dev/null 2>&1; then
                _cce_wt_hash=$(printf '%s' "$_cce_cwd_real" | shasum -a 256 | sed 's/^\([0-9a-f]\{16\}\).*/\1/') || _cce_wt_hash=
              fi
            fi
            if [ -n "$_cce_wt_hash" ]; then
              _cce_wt_file=$HOME/.ci-cache/envs/$_cce_wt_hash.env
              if [ -r "$_cce_wt_file" ] && [ "$_cce_wt_file" != "$_cce_file" ]; then
                unset _cce_dir _cce_gitdir _cce_commondir _cce_branch _cce_head _cce_repo _cce_pinned _cce_exp _cce_script _cce_file _cce_url _cce_uds _cce_why _cce_now _cce_pin _cce_timeout _cce_rc _cce_detached _cce_head_line _cce_in_dir _cce_scan _cce_cwd_top _cce_cwd_real _cce_cwd_common _cce_cwd_gitdir _cce_wt_hash
                _CI_CACHE_REDIRECTED=1
                if . "$_cce_wt_file"; then
                  unset _CI_CACHE_REDIRECTED _cce_wt_file
                  return 0
                else
                  _cce_rc=$?
                  unset _CI_CACHE_REDIRECTED _cce_wt_file
                  if [ "$_cce_rc" = 3 ]; then
                    unset _cce_rc
                    return 3
                  fi
                  unset _cce_rc
                  return 1
                fi
              fi
              _cce_file=$_cce_wt_file
            fi
            _cce_dir=$_cce_cwd_real
            _cce_gitdir=$_cce_cwd_gitdir
            _cce_uds=
            _cce_why="switched worktree to $_cce_dir"
          fi
        fi
      fi
    fi
  fi
  if [ ! -d "$_cce_dir" ]; then
    echo "ci-cache: checkout $_cce_dir no longer exists; disabling remote cache for this shell" >&2
    unset TURBO_API TURBO_TOKEN TURBO_TEAM SCCACHE_WEBDAV_ENDPOINT SCCACHE_WEBDAV_TOKEN SCCACHE_WEBDAV_DISABLE_CREATE_DIR SCCACHE_WEBDAV_RW_MODE CI_CACHE_TOKEN CI_CACHE_GO_URL CI_CACHE_GO_TOKEN CI_CACHE_GO_READONLY GOCACHEPROG CI_CACHE_HOOK_DIR CI_CACHE_HOOK_BRANCH CI_CACHE_HOOK_EXP CI_CACHE_HOOK_GITDIR
    if [ "${_CI_CACHE_SET_RUSTC_WRAPPER:-}" = 1 ]; then unset RUSTC_WRAPPER _CI_CACHE_SET_RUSTC_WRAPPER; fi
    if [ "${_CI_CACHE_SET_CARGO_INCREMENTAL:-}" = 1 ]; then unset CARGO_INCREMENTAL _CI_CACHE_SET_CARGO_INCREMENTAL; fi
    if [ "${_CI_CACHE_SET_SCCACHE_UDS:-}" = 1 ]; then unset SCCACHE_SERVER_UDS _CI_CACHE_SET_SCCACHE_UDS; fi
    if [ "${_CI_CACHE_MANAGED_TURBO_CACHE:-}" = 1 ]; then unset TURBO_CACHE _CI_CACHE_MANAGED_TURBO_CACHE; fi
    if command -v sccache >/dev/null 2>&1; then
      if [ -n "$_cce_uds" ]; then SCCACHE_SERVER_UDS="$_cce_uds" sccache --stop-server >/dev/null 2>&1 || :; fi
    fi
    unset _cce_dir _cce_gitdir _cce_commondir _cce_branch _cce_head _cce_repo _cce_pinned _cce_exp _cce_script _cce_file _cce_url _cce_uds _cce_why _cce_now _cce_pin _cce_timeout _cce_rc _cce_detached _cce_head_line _cce_in_dir _cce_scan _cce_cwd_top _cce_cwd_real _cce_cwd_common _cce_cwd_gitdir _cce_wt_hash _cce_wt_file
    return 0
  fi
  if [ "$_cce_pinned" = 0 ]; then
    _cce_now=
    if [ -n "$_cce_gitdir" ] && [ -r "$_cce_gitdir/HEAD" ]; then
      _cce_head_line=
      IFS= read -r _cce_head_line <"$_cce_gitdir/HEAD" 2>/dev/null || _cce_head_line=
      case $_cce_head_line in
        'ref: refs/heads/.invalid')
          if command -v git >/dev/null 2>&1; then
            _cce_now=$(git -C "$_cce_dir" symbolic-ref --quiet --short HEAD 2>/dev/null) || _cce_now=
            if [ -z "$_cce_now" ]; then _cce_detached=1; fi
          fi
          ;;
        'ref: refs/heads/'*)
          _cce_now=${_cce_head_line#ref: refs/heads/}
          ;;
        '')
          if command -v git >/dev/null 2>&1; then
            _cce_now=$(git -C "$_cce_dir" symbolic-ref --quiet --short HEAD 2>/dev/null) || _cce_now=
            if [ -z "$_cce_now" ] && git -C "$_cce_dir" rev-parse --verify -q HEAD >/dev/null 2>&1; then
              _cce_detached=1
            fi
          fi
          ;;
        *)
          _cce_detached=1
          ;;
      esac
    elif command -v git >/dev/null 2>&1; then
      _cce_now=$(git -C "$_cce_dir" symbolic-ref --quiet --short HEAD 2>/dev/null) || _cce_now=
      if [ -z "$_cce_now" ] && git -C "$_cce_dir" rev-parse --verify -q HEAD >/dev/null 2>&1; then
        _cce_detached=1
      fi
    fi
    if [ "$_cce_detached" = 1 ]; then
      echo "ci-cache: HEAD is detached in $_cce_dir; disabling remote cache for this shell" >&2
      unset TURBO_API TURBO_TOKEN TURBO_TEAM SCCACHE_WEBDAV_ENDPOINT SCCACHE_WEBDAV_TOKEN SCCACHE_WEBDAV_DISABLE_CREATE_DIR SCCACHE_WEBDAV_RW_MODE CI_CACHE_TOKEN CI_CACHE_GO_URL CI_CACHE_GO_TOKEN CI_CACHE_GO_READONLY GOCACHEPROG CI_CACHE_HOOK_DIR CI_CACHE_HOOK_BRANCH CI_CACHE_HOOK_EXP CI_CACHE_HOOK_GITDIR
      if [ "${_CI_CACHE_SET_RUSTC_WRAPPER:-}" = 1 ]; then unset RUSTC_WRAPPER _CI_CACHE_SET_RUSTC_WRAPPER; fi
      if [ "${_CI_CACHE_SET_CARGO_INCREMENTAL:-}" = 1 ]; then unset CARGO_INCREMENTAL _CI_CACHE_SET_CARGO_INCREMENTAL; fi
      if [ "${_CI_CACHE_SET_SCCACHE_UDS:-}" = 1 ]; then unset SCCACHE_SERVER_UDS _CI_CACHE_SET_SCCACHE_UDS; fi
      if [ "${_CI_CACHE_MANAGED_TURBO_CACHE:-}" = 1 ]; then unset TURBO_CACHE _CI_CACHE_MANAGED_TURBO_CACHE; fi
      if command -v sccache >/dev/null 2>&1; then
        if [ -n "$_cce_uds" ]; then
          SCCACHE_SERVER_UDS="$_cce_uds" sccache --stop-server >/dev/null 2>&1 || :
        elif [ -n "${SCCACHE_SERVER_UDS:-}" ] || [ -n "${SCCACHE_SERVER_PORT:-}" ]; then
          sccache --stop-server >/dev/null 2>&1 || :
        fi
      fi
      unset _cce_dir _cce_gitdir _cce_commondir _cce_branch _cce_head _cce_repo _cce_pinned _cce_exp _cce_script _cce_file _cce_url _cce_uds _cce_why _cce_now _cce_pin _cce_timeout _cce_rc _cce_detached _cce_head_line _cce_in_dir _cce_scan _cce_cwd_top _cce_cwd_real _cce_cwd_common _cce_cwd_gitdir _cce_wt_hash _cce_wt_file
      return 0
    fi
    if [ -z "$_cce_why" ] && [ -n "$_cce_now" ] && [ "$_cce_now" != "${_cce_head:-$_cce_branch}" ]; then
      _cce_why="$_cce_dir is now on branch $_cce_now, not ${_cce_head:-$_cce_branch}"
    fi
  fi
  if [ -z "$_cce_why" ] && [ "$_cce_exp" -gt 0 ]; then
    if [ -n "${EPOCHSECONDS:-}" ]; then
      _cce_now=$EPOCHSECONDS
    elif [ -n "${BASH_VERSION:-}" ]; then
      printf -v _cce_now '%(%s)T' -1 2>/dev/null || _cce_now=$(date +%s 2>/dev/null || echo 0)
    elif command -v date >/dev/null 2>&1; then
      _cce_now=$(date +%s 2>/dev/null) || _cce_now=0
    else
      _cce_now=0
    fi
    case $_cce_now in '' | *[!0-9]*) _cce_now=0 ;; esac
    if [ "$_cce_now" -gt 0 ] && [ "$_cce_now" -ge $((_cce_exp - 900)) ]; then
      _cce_why="the session expires within 15 minutes"
    fi
  fi
fi
if [ -n "$_cce_why" ]; then
  echo "ci-cache: renewing the session: $_cce_why" >&2
  _cce_pin=
  if [ "$_cce_pinned" = 1 ]; then _cce_pin=$_cce_branch; fi
  _cce_timeout=${CI_CACHE_RENEWAL_TIMEOUT:-0}
  case $_cce_timeout in '' | *[!0-9]*) _cce_timeout=0 ;; esac
  _cce_rc=0
  if [ ! -r "$_cce_script" ]; then
    _cce_rc=1
  elif [ "$_cce_timeout" -gt 0 ] && command -v timeout >/dev/null 2>&1; then
    _CI_CACHE_HOOK_ACTIVE=1 _CI_CACHE_HOOK_LOCK_FD="${_CI_CACHE_HOOK_LOCK_FD:-}" CI_CACHE_URL="${CI_CACHE_URL:-${_CI_CACHE_HOOK_URL:-$_cce_url}}" CI_CACHE_SANDBOX_KEY="${_CI_CACHE_HOOK_KEY:-${CI_CACHE_SANDBOX_KEY:-}}" CI_CACHE_ENV_FILE="$_cce_file" CI_CACHE_BRANCH="$_cce_pin" timeout "$_cce_timeout" bash "$_cce_script" "$_cce_dir" >&2 || _cce_rc=$?
  else
    _CI_CACHE_HOOK_ACTIVE=1 _CI_CACHE_HOOK_LOCK_FD="${_CI_CACHE_HOOK_LOCK_FD:-}" CI_CACHE_URL="${CI_CACHE_URL:-${_CI_CACHE_HOOK_URL:-$_cce_url}}" CI_CACHE_SANDBOX_KEY="${_CI_CACHE_HOOK_KEY:-${CI_CACHE_SANDBOX_KEY:-}}" CI_CACHE_ENV_FILE="$_cce_file" CI_CACHE_BRANCH="$_cce_pin" bash "$_cce_script" "$_cce_dir" >&2 || _cce_rc=$?
  fi
  if [ "$_cce_rc" = 0 ]; then
    _CI_CACHE_SOURCING=1
    . "$_cce_file"
    unset _CI_CACHE_SOURCING
    return 0
  fi
  echo "ci-cache: could not renew the session (see above), so this shell has no ci-cache session:" >&2
  echo "ci-cache: builds won't use the remote cache. Fix it, then: bash $_cce_script $_cce_dir && . $_cce_file" >&2
  unset TURBO_API TURBO_TOKEN TURBO_TEAM SCCACHE_WEBDAV_ENDPOINT SCCACHE_WEBDAV_TOKEN SCCACHE_WEBDAV_DISABLE_CREATE_DIR SCCACHE_WEBDAV_RW_MODE CI_CACHE_TOKEN CI_CACHE_GO_URL CI_CACHE_GO_TOKEN CI_CACHE_GO_READONLY GOCACHEPROG CI_CACHE_HOOK_DIR CI_CACHE_HOOK_BRANCH CI_CACHE_HOOK_EXP CI_CACHE_HOOK_GITDIR
  if [ "${_CI_CACHE_SET_RUSTC_WRAPPER:-}" = 1 ]; then unset RUSTC_WRAPPER _CI_CACHE_SET_RUSTC_WRAPPER; fi
  if [ "${_CI_CACHE_SET_CARGO_INCREMENTAL:-}" = 1 ]; then unset CARGO_INCREMENTAL _CI_CACHE_SET_CARGO_INCREMENTAL; fi
  if [ "${_CI_CACHE_SET_SCCACHE_UDS:-}" = 1 ]; then unset SCCACHE_SERVER_UDS _CI_CACHE_SET_SCCACHE_UDS; fi
  if [ "${_CI_CACHE_MANAGED_TURBO_CACHE:-}" = 1 ]; then unset TURBO_CACHE _CI_CACHE_MANAGED_TURBO_CACHE; fi
  if command -v sccache >/dev/null 2>&1; then
    if [ -n "$_cce_uds" ]; then
      SCCACHE_SERVER_UDS="$_cce_uds" sccache --stop-server >/dev/null 2>&1 || :
    elif [ -n "${SCCACHE_SERVER_UDS:-}" ] || [ -n "${SCCACHE_SERVER_PORT:-}" ]; then
      sccache --stop-server >/dev/null 2>&1 || :
    else
      sccache --stop-server >/dev/null 2>&1 || :
    fi
  fi
  if [ "$_cce_rc" = 3 ]; then
    unset _cce_dir _cce_gitdir _cce_commondir _cce_branch _cce_head _cce_repo _cce_pinned _cce_exp _cce_script _cce_file _cce_url _cce_uds _cce_why _cce_now _cce_pin _cce_timeout _cce_rc _cce_detached _cce_head_line _cce_in_dir _cce_scan _cce_cwd_top _cce_cwd_real _cce_cwd_common _cce_cwd_gitdir _cce_wt_hash _cce_wt_file
    return 3
  fi
  unset _cce_dir _cce_gitdir _cce_commondir _cce_branch _cce_head _cce_repo _cce_pinned _cce_exp _cce_script _cce_file _cce_url _cce_uds _cce_why _cce_now _cce_pin _cce_timeout _cce_rc _cce_detached _cce_head_line _cce_in_dir _cce_scan _cce_cwd_top _cce_cwd_real _cce_cwd_common _cce_cwd_gitdir _cce_wt_hash _cce_wt_file
  return 1
fi
unset _cce_dir _cce_gitdir _cce_commondir _cce_branch _cce_head _cce_repo _cce_pinned _cce_exp _cce_script _cce_file _cce_url _cce_uds _cce_why _cce_now _cce_pin _cce_timeout _cce_rc _cce_detached _cce_head_line _cce_in_dir _cce_scan _cce_cwd_top _cce_cwd_real _cce_cwd_common _cce_cwd_gitdir _cce_wt_hash _cce_wt_file
RENEW

write_env_file() {
  local target=$1 parent=${1%/*}
  if [[ -n $parent && $parent != "$target" && ! -d $parent ]]; then
    if command -v mkdir >/dev/null 2>&1; then
      (umask 077 && mkdir -p "$parent") || fail "can't create directory $parent"
      if [[ -n ${HOME:-} && $parent == "$HOME/.ci-cache"* ]]; then
        chmod 700 "$HOME/.ci-cache" 2>/dev/null || true
        chmod 700 "$parent" 2>/dev/null || true
      fi
    fi
  fi
  umask 077
  # Written next to the old file and renamed over it: a shell that is sourcing the old one
  # (the renewal runs from inside it) keeps reading a complete file.
  new_env=$(mktemp "$target.XXXXXX") || fail "can't write next to $target"
  {
    echo "# Generated by ci-cache-env.sh: $tier session for branch $branch until $expires"
    echo "# Source it in every shell that builds. It renews the session first (by running"
    echo "# ci-cache-env.sh again) when the branch changed or the token expires within 15 min."
    echo "_cce_dir=$(sq "$dir_abs")"
    echo "_cce_gitdir=$(sq "$gitdir")"
    echo "_cce_commondir=$(sq "$git_common_dir")"
    echo "_cce_branch=$(sq "$branch")"
    echo "_cce_head=$(sq "$head_branch")"
    echo "_cce_repo=$(sq "$repo")"
    echo "_cce_pinned=$pinned"
    echo "_cce_exp=$exp_epoch"
    echo "_cce_script=$(sq "$self")"
    echo "_cce_file=$(sq "$target")"
    echo "_cce_url=$(sq "$url")"
    echo "_cce_uds=$(sq "$sccache_uds")"
    echo "_cce_why="
    printf '%s' "$renew"
    echo "export TURBO_API=$(sq "$url")"
    echo "export TURBO_TOKEN=$(sq "$token")"
    echo "export TURBO_TEAM=$(sq "${repo#*/}")"
    echo "export CI_CACHE_URL=$(sq "$url")"
    echo "export CI_CACHE_TOKEN=$(sq "$token")"
    echo "export SCCACHE_WEBDAV_ENDPOINT=$(sq "$url/dav")"
    echo "export SCCACHE_WEBDAV_TOKEN=$(sq "$token")"
    # R2 has no directories: without this sccache sends a PROPFIND before every PUT.
    echo "export SCCACHE_WEBDAV_DISABLE_CREATE_DIR=true"
    # shellcheck disable=SC2016 # literal shell expressions executed when the env file is sourced
    {
      printf '%s\n' 'if [ -z "${CARGO_INCREMENTAL+x}" ]; then export _CI_CACHE_SET_CARGO_INCREMENTAL=1; fi'
      echo "export CARGO_INCREMENTAL=0"
      if ((has_sccache)); then
        printf '%s\n' 'if [ -z "${RUSTC_WRAPPER+x}" ]; then export _CI_CACHE_SET_RUSTC_WRAPPER=1; fi'
        echo "export RUSTC_WRAPPER=sccache"
      fi
      if [[ -n $sccache_uds ]]; then
        printf '%s\n' 'if [ -z "${SCCACHE_SERVER_UDS+x}" ]; then export _CI_CACHE_SET_SCCACHE_UDS=1; fi'
        echo "export SCCACHE_SERVER_UDS=$(sq "$sccache_uds")"
      fi
      if [[ -n $gocache_prog ]]; then
        echo "export GOCACHEPROG=$(sq "$gocache_prog")"
        echo "export CI_CACHE_GO_URL=$(sq "$url")"
        echo "export CI_CACHE_GO_TOKEN=$(sq "$token")"
        echo "export GOFLAGS=$(sq "$goflags")"
      fi
      if ((need_gotoolchain_auto)); then
        echo "export GOTOOLCHAIN=auto"
      fi
      if [[ $tier == main-ro ]]; then
        printf '%s\n' 'if [ -z "${TURBO_CACHE:-}" ] || [ "${_CI_CACHE_MANAGED_TURBO_CACHE:-}" = 1 ]; then export TURBO_CACHE=local:rw,remote:r; export _CI_CACHE_MANAGED_TURBO_CACHE=1; fi'
        echo "export CI_CACHE_GO_READONLY=1"
        echo "export SCCACHE_WEBDAV_RW_MODE=READ_ONLY"
      else
        echo "unset CI_CACHE_GO_READONLY SCCACHE_WEBDAV_RW_MODE"
        printf '%s\n' 'if [ "${_CI_CACHE_MANAGED_TURBO_CACHE:-}" = 1 ]; then unset TURBO_CACHE _CI_CACHE_MANAGED_TURBO_CACHE; fi'
      fi
    }
  } >"$new_env"
  chmod 600 "$new_env"
  mv -f "$new_env" "$target"
  new_env=""
}

write_env_file "$env_file"
if ((explicit_env_file == 0)) && [[ -n $git_root && -n $dir_hash16 && -n ${HOME:-} ]] && command -v mkdir >/dev/null 2>&1; then
  per_checkout_env=$HOME/.ci-cache/envs/$dir_hash16.env
  if [[ $per_checkout_env != "$env_file" ]]; then
    write_env_file "$per_checkout_env"
  fi
fi

if ((need_gotoolchain_auto)); then
  echo "ci-cache: Go is older than 1.24; exported GOTOOLCHAIN=auto so go.mod can select a newer toolchain"
fi

# rustup uses <version>-<host> for an exact pin. When stable is exactly that version,
# rename it and leave stable as a symlink so rustup does not download the same toolchain
# twice. Strictly best-effort: read-only rustup installs are left alone.
rustup_toolchain_parity() {
  local manifest=$dir_abs/rust-toolchain.toml pin toolchains stable name suffix target version
  [[ -r $manifest ]] || return 0
  pin=$(sed -n 's/^[[:space:]]*channel[[:space:]]*=[[:space:]]*["'\'']\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)["'\''].*/\1/p' "$manifest" | head -n 1)
  [[ $pin =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 0
  toolchains=${RUSTUP_HOME:-$HOME/.rustup}/toolchains
  [[ -d $toolchains && -w $toolchains ]] || return 0
  for stable in "$toolchains"/stable-*; do
    [[ -d $stable && -w $stable ]] || continue
    name=${stable##*/}
    suffix=${name#stable-}
    [[ -n $suffix && $suffix != "$name" ]] || continue
    target=$toolchains/$pin-$suffix
    [[ -e $target ]] && continue
    version=$("$stable/bin/rustc" --version 2>/dev/null) || continue
    [[ $version == "rustc $pin "* || $version == "rustc $pin" ]] || continue
    if mv "$stable" "$target" 2>/dev/null; then
      ln -s "$pin-$suffix" "$stable" 2>/dev/null || true
      echo "ci-cache: rustup stable toolchain reused as $pin-$suffix"
    fi
  done
}
rustup_toolchain_parity || true

# The sccache server keeps the environment it started with: restart only this checkout's
# server so it picks up the new token on the next build without disturbing sibling worktrees.
if ((has_sccache)); then
  if [[ -n $sccache_uds ]]; then
    SCCACHE_SERVER_UDS="$sccache_uds" sccache --stop-server >/dev/null 2>&1 || true
  else
    sccache --stop-server >/dev/null 2>&1 || true
  fi
fi

# Best effort from here on: the session and the exports are done.
script_dir=${BASH_SOURCE[0]%/*}
if [[ $script_dir == "${BASH_SOURCE[0]}" ]]; then script_dir=.; fi

sanitize_parity() {
  local s=$1
  s=$(printf '%s' "$s" | LC_ALL=C sed -E $'s/\x1B\\[[0-9;?]*[ -/]*[@-~]//g' 2>/dev/null) || s=""
  if command -v tr >/dev/null 2>&1; then
    s=$(printf '%s' "$s" | tr -d '\000-\010\013-\037\177' 2>/dev/null) || s=""
  fi
  s=${s//"$token"/<redacted>}
  s=${s//"$key"/<redacted>}
  s=${s//"$url"/<redacted-url>}
  s=$(printf '%s' "$s" | sed -E 's#://[^/@[:space:]]+@#://<redacted>@#g; s/(sk|rk)_[A-Za-z0-9_-]+/<redacted>/g' 2>/dev/null) || s=""
  printf '%s' "$s"
}

generate_local_fingerprint() { # <out_file> <warn_on_missing: 0|1>
  local out_file=$1 warn_missing=${2:-1}
  local script=${CI_CACHE_FINGERPRINT_SCRIPT:-$script_dir/cache-fingerprint.sh}
  if [[ ! -r $script ]]; then
    if ((warn_missing)); then
      warn "$script not found: cache fingerprint not uploaded (CI can't compare it)"
    fi
    return 1
  fi
  # The environment the build sees: the exports loaded, from the checkout root.
  # cache-fingerprint.sh scopes GOTOOLCHAIN=local to its own go probes so it captures the real env.
  # shellcheck source=/dev/null
  if ! (export CI_CACHE_NO_REFRESH=1 _CI_CACHE_HOOK_ACTIVE=1 && set -a && . "$env_file" && set +a && cd "$dir_abs" && bash "$script") >"$out_file" 2>/dev/null || [[ ! -s $out_file ]]; then
    if ((warn_missing)); then
      warn "cache-fingerprint.sh failed: cache fingerprint not uploaded"
    fi
    return 1
  fi
  # cache-fingerprint.sh already drops secrets; this guard makes sure neither credential leaves.
  if grep -qF -- "$token" "$out_file" || grep -qF -- "$key" "$out_file"; then
    if ((warn_missing)); then
      warn "the fingerprint contained a credential: not uploaded"
    fi
    return 1
  fi
  return 0
}

check_parity() { # <existing_local_fp_or_empty> <quiet_stderr: 0|1>
  local existing_fp=$1 quiet=${2:-0}
  local diff_script=${CI_CACHE_DIFF_SCRIPT:-$script_dir/fingerprint-diff.sh}
  [[ -r $diff_script ]] || return 0

  local remote_fp hdr_file code source_hdr local_fp owned_local=0
  remote_fp=$(mktemp) || return 0
  ci_fp=$remote_fp
  hdr_file=$(mktemp) || { rm -f "$remote_fp"; ci_fp=""; return 0; }
  fp_hdr=$hdr_file

  code=$(printf 'Authorization: Bearer %s\n' "$token" | curl -sS --connect-timeout 3 --max-time 4 --retry 1 \
    -D "$hdr_file" -H @- -o "$remote_fp" -w '%{http_code}' "$url/v1/fingerprint" 2>/dev/null) || code=000

  if [[ $code != 200 || ! -s $remote_fp ]]; then
    rm -f "$remote_fp" "$hdr_file"
    ci_fp=""; fp_hdr=""
    return 0
  fi

  local_fp=$existing_fp
  if [[ -z $local_fp || ! -s $local_fp ]]; then
    local_fp=$(mktemp) || { rm -f "$remote_fp" "$hdr_file"; ci_fp=""; fp_hdr=""; return 0; }
    fp=$local_fp
    owned_local=1
    if ! generate_local_fingerprint "$local_fp" 0; then
      rm -f "$local_fp" "$remote_fp" "$hdr_file"
      fp=""; ci_fp=""; fp_hdr=""
      return 0
    fi
  fi

  source_hdr=$(awk -F: 'tolower($1)=="x-fingerprint-source" { v=$2; gsub(/^[ \t\r]+|[ \t\r]+$/, "", v); print v; exit }' "$hdr_file" 2>/dev/null || true)
  source_hdr=$(sanitize_parity "${source_hdr:-unknown}")
  [[ -n $source_hdr ]] || source_hdr=unknown

  local diff_out="" diff_rc=0
  diff_out=$(FP_FORMAT=tsv bash "$diff_script" "$local_fp" "$remote_fp" 2>/dev/null) || diff_rc=$?
  rm -f "$remote_fp" "$hdr_file"
  ci_fp=""; fp_hdr=""
  if ((owned_local)); then
    rm -f "$local_fp"
    fp=""
  fi
  ((diff_rc <= 1)) || return 0

  local key_count=0
  local -a key_lines=()
  local cls item sb ci_val clean_line
  while IFS=$'\t' read -r cls item sb ci_val; do
    [[ ${cls:-} == KEY ]] || continue
    key_count=$((key_count + 1))
    clean_line=$(sanitize_parity "KEY ${item/|//}: sandbox=${sb:0:120} ci=${ci_val:0:120}")
    key_lines+=("$clean_line")
  done <<<"$diff_out"

  # Write redacted parity.status atomically (mode 600) under ~/.ci-cache/.
  if [[ -n ${HOME:-} ]] && command -v mkdir >/dev/null 2>&1; then
    local status_dir=$HOME/.ci-cache status_file=$HOME/.ci-cache/parity.status
    local checked_at clean_branch status_word
    checked_at=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo "")
    clean_branch=$(sanitize_parity "$branch")
    if ((key_count > 0)); then status_word=mismatch; else status_word=match; fi
    if (umask 077 && mkdir -p "$status_dir" && chmod 700 "$status_dir") 2>/dev/null; then
      local tmp_status
      if tmp_status=$(umask 077 && mktemp "$status_dir/parity.status.XXXXXX" 2>/dev/null); then
        parity_tmp=$tmp_status
        {
          printf 'checked_at=%s\n' "$checked_at"
          printf 'branch=%s\n' "$clean_branch"
          printf 'source=%s\n' "$source_hdr"
          printf 'status=%s\n' "$status_word"
          printf 'keys=%d\n' "$key_count"
          if ((key_count > 0)); then
            printf '%s\n' "${key_lines[@]}"
          fi
        } >"$tmp_status"
        chmod 600 "$tmp_status" 2>/dev/null || true
        mv -f "$tmp_status" "$status_file" 2>/dev/null || rm -f "$tmp_status"
        parity_tmp=""
      fi
    fi
  fi

  if ((key_count > 0 && quiet == 0)); then
    warn "$key_count cache key mismatch(es) vs CI (source: $source_hdr):"
    local shown=0 line
    for line in "${key_lines[@]}"; do
      echo "ci-cache:   $line" >&2
      shown=$((shown + 1))
      if ((shown >= 5)); then break; fi
    done
    if ((key_count > 5)); then
      echo "ci-cache:   ... and $((key_count - 5)) more" >&2
    fi
    echo "ci-cache:   run: bash ~/.ci-cache/ci-cache-check.sh" >&2
  fi
  return 0
}

fingerprint_and_parity() { # <detached: 0|1>
  local detached=${1:-0}
  local want_upload=0 want_parity=0
  if [[ $tier != main-ro && ${CI_CACHE_FINGERPRINT:-true} != false ]]; then want_upload=1; fi
  if [[ ${CI_CACHE_PARITY_CHECK:-true} != false ]]; then want_parity=1; fi
  ((want_upload || want_parity)) || return 0

  if ((want_upload)); then
    local fp_file
    fp_file=$(mktemp) || { warn "could not create temporary file for cache fingerprint"; return 0; }
    fp=$fp_file
    if ! generate_local_fingerprint "$fp_file" 1; then
      rm -f "$fp_file"
      fp=""
      return 0
    fi
    local code
    code=$(printf 'Authorization: Bearer %s\n' "$token" | curl -sS --connect-timeout 3 --max-time 5 --retry 2 -X PUT \
      -H @- -H 'content-type: text/plain; charset=utf-8' --data-binary "@$fp_file" \
      -o /dev/null -w '%{http_code}' "$url/v1/fingerprint" 2>/dev/null) || code=000
    if [[ $code == 204 ]]; then
      echo "ci-cache: cache fingerprint uploaded (the branch's CI compares it with its own)"
    else
      warn "uploading the cache fingerprint answered $code: CI won't compare it"
    fi
    if ((want_parity)); then
      check_parity "$fp_file" "$detached" || true
    fi
    rm -f "$fp_file"
    fp=""
  elif ((want_parity)); then
    check_parity "" "$detached" || true
  fi
}

if [[ ($tier != main-ro && ${CI_CACHE_FINGERPRINT:-true} != false) || ${CI_CACHE_PARITY_CHECK:-true} != false ]]; then
  if [[ ${CI_CACHE_RENEWAL_TIMEOUT:-} =~ ^[0-9]+$ && $CI_CACHE_RENEWAL_TIMEOUT -gt 0 ]]; then
    # Under a hook renewal cap, detach fingerprint upload + parity check so a slow toolchain
    # probe or network blip never causes timeout(1) to kill ci-cache-env.sh and wipe a valid session.
    # Close inherited fds > 2 (such as ci-cache-hook.sh's flock fd) so locks/pipes release.
    (
      trap 'rm -f ${fp:+"$fp"} ${ci_fp:+"$ci_fp"} ${fp_hdr:+"$fp_hdr"} ${parity_tmp:+"$parity_tmp"}' EXIT
      for _fd_path in /proc/"$BASHPID"/fd/*; do
        _fd=${_fd_path##*/}
        if [[ $_fd =~ ^[0-9]+$ ]] && ((_fd > 2)); then
          eval "exec ${_fd}>&-" 2>/dev/null || true
        fi
      done
      if [[ ${_CI_CACHE_HOOK_LOCK_FD:-} =~ ^[0-9]+$ ]] && ((_CI_CACHE_HOOK_LOCK_FD > 2)); then
        eval "exec ${_CI_CACHE_HOOK_LOCK_FD}>&-" 2>/dev/null || true
      fi
      fingerprint_and_parity 1 || true
    ) </dev/null >/dev/null 2>&1 &
  else
    fingerprint_and_parity 0 || warn "fingerprint check failed"
  fi
fi

echo "ci-cache: $tier session for branch '$branch' ($repo) until $expires"
echo "ci-cache: exports in $env_file — load them with: source $env_file"
