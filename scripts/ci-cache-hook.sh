#!/usr/bin/env bash
# shellcheck shell=bash
# Loads ci-cache into every non-interactive bash that a sandbox agent starts. Point
# BASH_ENV at this file; bash sources it before each `bash -c` command. Never execute it.
#
# The file is silent by contract: it writes nothing to the command's stdout or stderr,
# does not change the command's exit status, and leaves no shell options, helper variables
# or functions behind. Diagnostics are redacted and appended to ~/.ci-cache/hook.log
# (mode 600, capped at 16 KiB).
#
# Lightweight exported state markers (CI_CACHE_HOOK_DIR, CI_CACHE_HOOK_BRANCH,
# CI_CACHE_HOOK_EXP, CI_CACHE_HOOK_GITDIR) let child shells in the same checkout on the
# same branch with an unexpired token return in 0 forks and 0 locks, while branch switches,
# worktree changes, detached HEAD, or repo switches refresh automatically. Recursion into
# ci-cache-env.sh is blocked via _CI_CACHE_HOOK_ACTIVE=1 passed only to that child process.
#
# Inside a git checkout (unless CI_CACHE_ENV_FILE is explicitly set), each worktree uses
# its own env, lock, and per-branch backoff files under ~/.ci-cache/envs/<hash16>.env.
# Outside a git repo it falls back to ~/.ci-cache.env. When credentials are missing from
# the environment, they are parsed from /run/ascii-secrets/env.sh (overridable via
# CI_CACHE_HOOK_SECRETS_FILE) in a single in-process loop without executing the file, and
# CI_CACHE_SANDBOX_KEY is never exported into the caller's shell.

# Needs bash 4.4 or newer (`local -`, `{fd}` redirections, `[[ -v ]]`). Older bash, such as
# macOS's /bin/bash 3.2, skips it here, before parsing the rest, so it stays silent.
((BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4))) || return 0
[[ -z ${_CI_CACHE_HOOK_ACTIVE:-} ]] || return 0

# Pure-bash read of the header metadata lines written by ci-cache-env.sh (0 forks).
# Populates caller locals: _m_dir _m_gitdir _m_branch _m_head _m_pinned _m_exp _m_uds _m_repo.
_ci_cache_hook_read_meta() { # <env_file>
  local line k v n=0
  _m_dir="" _m_gitdir="" _m_branch="" _m_head="" _m_pinned="" _m_exp="" _m_uds="" _m_repo=""
  [[ -r $1 ]] || return 1
  while IFS= read -r line && ((n < 20)); do
    ((n += 1))
    case $line in
      _cce_dir=* | _cce_gitdir=* | _cce_branch=* | _cce_head=* | _cce_pinned=* | _cce_exp=* | _cce_uds=* | _cce_repo=*)
        k=${line%%=*}
        v=${line#*=}
        if [[ $v == \'*\' ]]; then
          v=${v:1:${#v}-2}
          v=${v//\'\\\'\'/\'}
        fi
        case $k in
          _cce_dir) _m_dir=$v ;;
          _cce_gitdir) _m_gitdir=$v ;;
          _cce_branch) _m_branch=$v ;;
          _cce_head) _m_head=$v ;;
          _cce_pinned) _m_pinned=$v ;;
          _cce_exp) _m_exp=$v ;;
          _cce_uds) _m_uds=$v ;;
          _cce_repo) _m_repo=$v ;;
        esac
        ;;
    esac
  done <"$1"
  [[ -n $_m_dir && -n $_m_branch ]]
}

# Pure-bash read of <gitdir>/HEAD (0 forks). Sets caller local _head_branch.
# Returns: 0 = branch in _head_branch, 1 = detached HEAD, 2 = reftable/unreadable (need git).
_ci_cache_hook_read_head() { # <gitdir>
  local gd=$1 line=""
  _head_branch=""
  [[ -n $gd && -r $gd/HEAD ]] || return 2
  IFS= read -r line <"$gd/HEAD" 2>/dev/null || return 2
  line=${line%$'\r'}
  case $line in
    'ref: refs/heads/.invalid') return 2 ;;
    'ref: refs/heads/'*)
      _head_branch=${line#ref: refs/heads/}
      [[ -n $_head_branch ]] && return 0
      return 2
      ;;
    '') return 2 ;;
    *) return 1 ;;
  esac
}

# Pure-bash resolution of a checkout's gitdir from <toplevel>/.git (0 forks).
# Sets caller local _resolved_gitdir.
_ci_cache_hook_resolve_gitdir() { # <checkout_dir>
  local top=$1 line="" path=""
  _resolved_gitdir=""
  if [[ -d $top/.git ]]; then
    _resolved_gitdir=$top/.git
    return 0
  elif [[ -f $top/.git ]]; then
    IFS= read -r line <"$top/.git" 2>/dev/null || return 1
    line=${line%$'\r'}
    if [[ $line == 'gitdir: '* ]]; then
      path=${line#gitdir: }
      case $path in
        /*) _resolved_gitdir=$path ;;
        *) _resolved_gitdir=$top/$path ;;
      esac
      return 0
    fi
  fi
  return 1
}

# Pure-bash GitHub origin parser (0 forks). Sets caller local _origin_repo.
_ci_cache_hook_parse_origin() { # <remote_url>
  local raw=$1 rest="" host=""
  _origin_repo=""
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
    _origin_repo=$rest
    return 0
  fi
  return 1
}

# Unsets ci-cache session variables in the current shell. Only stops this checkout's own
# sccache server when $1 == 1 (never kills sibling worktrees' daemons).
_ci_cache_hook_unset_cache() { # <stop_sccache: 0|1> <uds_path>
  local stop_sc=${1:-0} uds=${2:-}
  if ((stop_sc)) && command -v sccache >/dev/null 2>&1; then
    if [[ -n $uds ]]; then
      SCCACHE_SERVER_UDS="$uds" sccache --stop-server >/dev/null 2>&1 || true
    elif [[ -n ${SCCACHE_SERVER_UDS:-} || -n ${SCCACHE_SERVER_PORT:-} ]]; then
      sccache --stop-server >/dev/null 2>&1 || true
    fi
  fi
  unset TURBO_API TURBO_TOKEN TURBO_TEAM SCCACHE_WEBDAV_ENDPOINT SCCACHE_WEBDAV_TOKEN \
    SCCACHE_WEBDAV_DISABLE_CREATE_DIR SCCACHE_WEBDAV_RW_MODE CI_CACHE_TOKEN \
    CI_CACHE_GO_URL CI_CACHE_GO_TOKEN CI_CACHE_GO_READONLY GOCACHEPROG \
    CI_CACHE_HOOK_DIR CI_CACHE_HOOK_BRANCH CI_CACHE_HOOK_EXP CI_CACHE_HOOK_GITDIR
  if [[ ${_CI_CACHE_SET_RUSTC_WRAPPER:-} == 1 ]]; then
    unset RUSTC_WRAPPER _CI_CACHE_SET_RUSTC_WRAPPER
  fi
  if [[ ${_CI_CACHE_SET_CARGO_INCREMENTAL:-} == 1 ]]; then
    unset CARGO_INCREMENTAL _CI_CACHE_SET_CARGO_INCREMENTAL
  fi
  if [[ ${_CI_CACHE_SET_SCCACHE_UDS:-} == 1 ]]; then
    unset SCCACHE_SERVER_UDS _CI_CACHE_SET_SCCACHE_UDS
  fi
  if [[ ${_CI_CACHE_MANAGED_TURBO_CACHE:-} == 1 ]]; then
    unset TURBO_CACHE _CI_CACHE_MANAGED_TURBO_CACHE
  fi
}

# Sources $1 with CI_CACHE_NO_REFRESH=1 while preserving the caller's setting.
_ci_cache_hook_source_norefresh() { # <env_file>
  local had_nr=0 old_nr=""
  if [[ -v CI_CACHE_NO_REFRESH ]]; then
    had_nr=1
    old_nr=${CI_CACHE_NO_REFRESH:-}
  fi
  CI_CACHE_NO_REFRESH=1
  # shellcheck source=/dev/null
  . "$1"
  if ((had_nr)); then
    CI_CACHE_NO_REFRESH=$old_nr
  else
    unset CI_CACHE_NO_REFRESH
  fi
}

# Resolves hook_url and hook_key for <target_dir> into caller locals hook_url / hook_key.
# Parses secrets_file in a single in-process loop without executing it or exporting the key.
_ci_cache_hook_resolve_secrets() { # <secrets_file> <target_dir>
  local secrets_file=$1 target_dir=$2
  local LC_ALL=C origin_url="" _origin_repo="" slug_full="" slug_short=""
  local key_var_full="" key_var_short=""
  local env_key_full="" env_key_short="" env_key_default=""
  local s_url="" s_key_full="" s_key_short="" s_key_default=""
  local line k raw first last
  hook_url=${CI_CACHE_URL:-}
  hook_key=""

  if [[ -n $target_dir && -d $target_dir ]] && command -v git >/dev/null 2>&1; then
    origin_url=$(git -C "$target_dir" remote get-url origin 2>/dev/null || true)
    if _ci_cache_hook_parse_origin "$origin_url"; then
      slug_full=${_origin_repo^^}
      slug_full=${slug_full//[^A-Z0-9]/_}
      slug_short=${_origin_repo#*/}
      slug_short=${slug_short^^}
      slug_short=${slug_short//[^A-Z0-9]/_}
      key_var_full=CI_CACHE_SANDBOX_KEY_$slug_full
      key_var_short=CI_CACHE_SANDBOX_KEY_$slug_short
      if [[ $key_var_full =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
        env_key_full=${!key_var_full:-}
      fi
      if [[ $key_var_short =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
        env_key_short=${!key_var_short:-}
      fi
    fi
  fi
  env_key_default=${CI_CACHE_SANDBOX_KEY:-}

  # Read secrets_file only if URL is unset or we don't yet have a per-repo key (a per-repo
  # key in secrets_file takes precedence over a generic fallback CI_CACHE_SANDBOX_KEY).
  if [[ -r $secrets_file ]] && [[ -z $hook_url || ( -z $env_key_full && -z $env_key_short ) ]]; then
    while IFS= read -r line || [[ -n $line ]]; do
      if [[ $line =~ ^[[:space:]]*export[[:space:]]+([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
        k=${BASH_REMATCH[1]}
        if [[ $k == CI_CACHE_URL || $k == CI_CACHE_SANDBOX_KEY ||
          ( -n $key_var_full && $k == "$key_var_full" ) ||
          ( -n $key_var_short && $k == "$key_var_short" ) ]]; then
          raw=${BASH_REMATCH[2]}
          raw=${raw%$'\r'}
          while [[ $raw == *[[:space:]] ]]; do raw=${raw%?}; done
          if ((${#raw} >= 2)); then
            first=${raw:0:1}
            last=${raw: -1}
            if [[ ($first == '"' && $last == '"') || ($first == "'" && $last == "'") ]]; then
              raw=${raw:1:${#raw}-2}
            fi
          fi
          if [[ $k == CI_CACHE_URL ]]; then
            s_url=$raw
          elif [[ -n $key_var_full && $k == "$key_var_full" ]]; then
            s_key_full=$raw
          elif [[ -n $key_var_short && $k == "$key_var_short" ]]; then
            s_key_short=$raw
          elif [[ $k == CI_CACHE_SANDBOX_KEY ]]; then
            s_key_default=$raw
          fi
        fi
      fi
    done <"$secrets_file"
  fi

  [[ -n $hook_url ]] || hook_url=$s_url
  if [[ -n $env_key_full ]]; then
    hook_key=$env_key_full
  elif [[ -n $env_key_short ]]; then
    hook_key=$env_key_short
  elif [[ -n $s_key_full ]]; then
    hook_key=$s_key_full
  elif [[ -n $s_key_short ]]; then
    hook_key=$s_key_short
  elif [[ -n $env_key_default ]]; then
    hook_key=$env_key_default
  else
    hook_key=$s_key_default
  fi
}

# Redacts credentials, URLs and token shapes, then appends to the log without ever
# letting it grow past 16 KiB. Defers `wc -c` until after reading the first line.
_ci_cache_hook_redact() { # <log file>
  local -
  set +e +u +o pipefail +x
  local LC_ALL=C
  local log_file=$1 line secret used=0 max=16384 n got_size=0
  local -a secrets=()
  while IFS= read -r line || [[ -n $line ]]; do
    if ((!got_size)); then
      got_size=1
      for secret in "${hook_key:-}" "${hook_url:-}" "${TURBO_TOKEN:-}" "${SCCACHE_WEBDAV_TOKEN:-}" "${CI_CACHE_TOKEN:-}" "${CI_CACHE_GO_TOKEN:-}"; do
        [[ -n $secret ]] && secrets+=("$secret")
      done
      if [[ -f $log_file ]]; then
        used=$(wc -c <"$log_file" 2>/dev/null) || used=0
        [[ $used =~ ^[0-9]+$ ]] || used=0
      fi
    fi
    for secret in "${secrets[@]}"; do
      line=${line//"$secret"/[redacted]}
    done
    while [[ $line =~ (sk|rk)_[A-Za-z0-9_-]+ ]]; do
      line=${line/${BASH_REMATCH[0]}/"${BASH_REMATCH[1]}_***"}
    done
    while [[ $line =~ [A-Za-z0-9_-]{32,}\.[A-Za-z0-9_-]{32,} ]]; do
      line=${line/${BASH_REMATCH[0]}/[redacted-token]}
    done
    while [[ $line =~ https?://[^[:space:]]+ ]]; do
      line=${line/${BASH_REMATCH[0]}/[redacted-url]}
    done
    n=$((${#line} + 1))
    if ((n > max)); then
      line=${line:0:max-1}
      n=$max
    fi
    if ((used + n > max)); then
      : >"$log_file" 2>/dev/null || return 0
      used=0
    fi
    printf '%s\n' "$line" >>"$log_file" 2>/dev/null || return 0
    used=$((used + n))
  done
}

# Slow path implementation: stdout and stderr are piped through _ci_cache_hook_redact.
# Runs in the current shell so exports and unsets take effect for the caller's command.
_ci_cache_hook_impl() {
  local -
  set +e +u +o pipefail +x
  local backoff_file=$env_file.hook-backoff lock_file=$env_file.lock env_dir
  local lock_fd="" rc=0 init_rc=0 env_script cur_branch="" is_detached=0
  local now=0 failed_at="" failed_branch="" env_mtime=0
  local clear_timeout=0 had_timeout=0 old_timeout="" head_rc=0
  local _m_dir="" _m_gitdir="" _m_branch="" _m_head="" _m_pinned="" _m_exp="" _m_uds="" _m_repo=""
  local _head_branch="" same_checkout=0
  local _CI_CACHE_HOOK_KEY="" _CI_CACHE_HOOK_URL="" _CI_CACHE_HOOK_LOCK_FD=""

  if [[ -r $env_file ]]; then
    _ci_cache_hook_read_meta "$env_file" || true
  fi

  # Deleted worktree referenced by fallback ~/.ci-cache.env: clear without backoff loop.
  if [[ -z $git_root && -r $env_file && -n $_m_dir && ! -d $_m_dir ]]; then
    _ci_cache_hook_unset_cache 1 "$_m_uds"
    printf '%s\n' "ci-cache-hook: checkout $_m_dir no longer exists; session cleared"
    return 0
  fi

  # Determine current branch / detached state for the active checkout.
  # When CI_CACHE_ENV_FILE is explicitly set and already exists, prefer its recorded checkout.
  local active_dir active_gitdir
  if [[ -n ${CI_CACHE_ENV_FILE:-} && -n $_m_dir ]]; then
    active_dir=$_m_dir
    active_gitdir=$_m_gitdir
  else
    active_dir=${git_root:-$_m_dir}
    active_gitdir=${git_dir:-$_m_gitdir}
  fi
  if [[ -n $active_dir && -d $active_dir ]]; then
    if [[ -n ${CI_CACHE_HOOK_DIR:-} && $active_dir -ef $CI_CACHE_HOOK_DIR ]]; then
      same_checkout=1
    elif [[ -n $_m_dir && $active_dir -ef $_m_dir ]]; then
      same_checkout=1
    fi
    if [[ -n $active_gitdir ]]; then
      _ci_cache_hook_read_head "$active_gitdir"
      head_rc=$?
      if ((head_rc == 0)); then
        cur_branch=$_head_branch
      elif ((head_rc == 1)); then
        is_detached=1
      elif command -v git >/dev/null 2>&1; then
        cur_branch=$(git -C "$active_dir" symbolic-ref --quiet --short HEAD 2>/dev/null) || cur_branch=""
        if [[ -z $cur_branch ]] && git -C "$active_dir" rev-parse --verify -q HEAD >/dev/null 2>&1; then
          is_detached=1
        fi
      fi
    elif command -v git >/dev/null 2>&1; then
      cur_branch=$(git -C "$active_dir" symbolic-ref --quiet --short HEAD 2>/dev/null) || cur_branch=""
      if [[ -z $cur_branch ]] && git -C "$active_dir" rev-parse --verify -q HEAD >/dev/null 2>&1; then
        is_detached=1
      fi
    fi
  fi

  # Detached HEAD (unless pinned): clear session cleanly without writing a backoff file.
  if ((is_detached)) && [[ -z ${CI_CACHE_BRANCH:-} && $_m_pinned != 1 ]]; then
    if ((same_checkout)); then
      _ci_cache_hook_unset_cache 1 "$_m_uds"
    else
      _ci_cache_hook_unset_cache 0 ""
    fi
    printf '%s\n' 'ci-cache-hook: HEAD is detached; session cleared'
    return 0
  fi

  # When the env file does not exist yet, check auto-init eligibility before creating dirs/locks.
  env_script=${CI_CACHE_ENV_SCRIPT:-$home/.ci-cache/ci-cache-env.sh}
  if [[ ! -r $env_file ]]; then
    if [[ ${CI_CACHE_AUTO_INIT:-1} == 0 || -z $hook_url || -z $hook_key || ! -r $env_script || -z $git_root || -z $cur_branch ]]; then
      if [[ -n ${CI_CACHE_HOOK_DIR:-} && -n $git_root && ! $git_root -ef $CI_CACHE_HOOK_DIR ]]; then
        _ci_cache_hook_unset_cache 0 ""
      fi
      return 0
    fi
  fi

  env_dir=${env_file%/*}
  if [[ -n $env_dir && $env_dir != "$env_file" && ! -d $env_dir ]]; then
    (umask 077 && mkdir -p -- "$env_dir" && chmod 700 -- "$env_dir") 2>/dev/null
  fi

  # Serialize renewals per checkout with a bounded wait.
  if command -v flock >/dev/null 2>&1; then
    exec {lock_fd}>>"$lock_file" || lock_fd=""
    if [[ -n $lock_fd ]]; then
      if ! flock -w 3 "$lock_fd" 2>/dev/null; then
        printf '%s\n' 'ci-cache-hook: could not take the renewal lock within 3s; session not loaded'
        exec {lock_fd}>&-
        return 0
      fi
    else
      printf '%s\n' 'ci-cache-hook: could not open the renewal lock; session not loaded'
      return 0
    fi
  fi

  # Per-branch backoff: `timestamp<TAB>branch`. Switching to another branch ignores the old
  # branch's backoff immediately. An env file newer than the failure clears the backoff too.
  if [[ -r $backoff_file ]]; then
    IFS=$'\t' read -r failed_at failed_branch <"$backoff_file" 2>/dev/null || {
      failed_at=""
      failed_branch=""
    }
    if [[ -n ${EPOCHSECONDS:-} ]]; then
      now=$EPOCHSECONDS
    else
      printf -v now '%(%s)T' -1
    fi
    if [[ -e $env_file ]]; then
      env_mtime=$(stat -c %Y "$env_file" 2>/dev/null)
      [[ $env_mtime =~ ^[0-9]+$ ]] || env_mtime=$(stat -f %m "$env_file" 2>/dev/null)
      [[ $env_mtime =~ ^[0-9]+$ ]] || env_mtime=0
    else
      env_mtime=0
    fi
    if [[ $failed_at =~ ^[0-9]+$ ]] && ((now > 0 && now - failed_at < 300 && env_mtime <= failed_at)) &&
      [[ -z $failed_branch || -z $cur_branch || $failed_branch == "$cur_branch" ]]; then
      if ((same_checkout)); then
        _ci_cache_hook_unset_cache 1 "$_m_uds"
      else
        _ci_cache_hook_unset_cache 0 ""
      fi
      printf '%s\n' 'ci-cache-hook: renewal is backing off after a failure; session not loaded'
      if [[ -n $lock_fd ]]; then exec {lock_fd}>&-; fi
      return 0
    fi
  fi

  # Auto-init under the lock (bounded by timeout 5, matching renewals).
  if [[ ! -r $env_file ]]; then
    if command -v timeout >/dev/null 2>&1; then
      _CI_CACHE_HOOK_ACTIVE=1 _CI_CACHE_HOOK_LOCK_FD="$lock_fd" \
        CI_CACHE_URL="$hook_url" CI_CACHE_SANDBOX_KEY="$hook_key" \
        CI_CACHE_RENEWAL_TIMEOUT=5 CI_CACHE_ENV_FILE="$env_file" \
        timeout 5 bash "$env_script" "$git_root"
      init_rc=$?
    else
      _CI_CACHE_HOOK_ACTIVE=1 _CI_CACHE_HOOK_LOCK_FD="$lock_fd" \
        CI_CACHE_URL="$hook_url" CI_CACHE_SANDBOX_KEY="$hook_key" \
        CI_CACHE_RENEWAL_TIMEOUT=5 CI_CACHE_ENV_FILE="$env_file" \
        bash "$env_script" "$git_root"
      init_rc=$?
    fi
    if ((init_rc == 0)) && [[ -r $env_file ]]; then
      _ci_cache_hook_source_norefresh "$env_file"
      if [[ -n ${TURBO_TOKEN:-} || -n ${CI_CACHE_TOKEN:-} ]] && _ci_cache_hook_read_meta "$env_file"; then
        export CI_CACHE_HOOK_DIR=$_m_dir
        export CI_CACHE_HOOK_BRANCH=${_m_head:-$_m_branch}
        export CI_CACHE_HOOK_EXP=$_m_exp
        export CI_CACHE_HOOK_GITDIR=$_m_gitdir
      fi
      if [[ -e $backoff_file ]]; then rm -f "$backoff_file" 2>/dev/null; fi
    elif ((init_rc == 3)); then
      _ci_cache_hook_unset_cache 0 ""
      printf '%s\n' 'ci-cache-hook: auto-init skipped (policy/origin/detached); no backoff recorded'
    else
      _ci_cache_hook_unset_cache 0 ""
      if [[ -n ${EPOCHSECONDS:-} ]]; then
        now=$EPOCHSECONDS
      else
        printf -v now '%(%s)T' -1
      fi
      if ((now > 0)); then
        (umask 077; printf '%s\t%s\n' "$now" "$cur_branch" >"$backoff_file") 2>/dev/null
      fi
      printf '%s\n' 'ci-cache-hook: renewal failed; backing off for 300s'
    fi
    if [[ -n $lock_fd ]]; then exec {lock_fd}>&-; fi
    return 0
  fi

  # Re-check inside the lock: a parallel command may have just renewed the env file.
  if _ci_cache_hook_read_meta "$env_file"; then
    if [[ -n ${EPOCHSECONDS:-} ]]; then
      now=$EPOCHSECONDS
    else
      printf -v now '%(%s)T' -1
    fi
    if [[ -d $_m_dir && $_m_exp =~ ^[0-9]+$ ]] && ((now > 0 && now < _m_exp - 900)) &&
      { [[ $_m_pinned == 1 ]] || [[ -n $cur_branch && $cur_branch == "${_m_head:-$_m_branch}" ]]; }; then
      _ci_cache_hook_source_norefresh "$env_file"
      if [[ -n ${TURBO_TOKEN:-} || -n ${CI_CACHE_TOKEN:-} ]]; then
        export CI_CACHE_HOOK_DIR=$_m_dir
        export CI_CACHE_HOOK_BRANCH=${_m_head:-$_m_branch}
        export CI_CACHE_HOOK_EXP=$_m_exp
        export CI_CACHE_HOOK_GITDIR=$_m_gitdir
      fi
      if [[ -e $backoff_file ]]; then rm -f "$backoff_file" 2>/dev/null; fi
      if [[ -n $lock_fd ]]; then exec {lock_fd}>&-; fi
      return 0
    fi
  fi

  # Pass key/url to the env file's renewal via non-exported locals so CI_CACHE_SANDBOX_KEY
  # is never leaked into the user's build shell.
  _CI_CACHE_HOOK_KEY=$hook_key
  _CI_CACHE_HOOK_URL=$hook_url
  _CI_CACHE_HOOK_LOCK_FD=$lock_fd

  if [[ ! ${CI_CACHE_RENEWAL_TIMEOUT:-} =~ ^[0-9]+$ || ${CI_CACHE_RENEWAL_TIMEOUT:-0} -eq 0 ]]; then
    if [[ -v CI_CACHE_RENEWAL_TIMEOUT ]]; then
      had_timeout=1
      old_timeout=${CI_CACHE_RENEWAL_TIMEOUT:-}
    fi
    export CI_CACHE_RENEWAL_TIMEOUT=5
    clear_timeout=1
  fi

  # shellcheck source=/dev/null
  . "$env_file"
  rc=$?

  if ((clear_timeout)); then
    if ((had_timeout)); then
      export CI_CACHE_RENEWAL_TIMEOUT=$old_timeout
    else
      unset CI_CACHE_RENEWAL_TIMEOUT
    fi
  fi

  if ((rc == 0)); then
    if [[ -n ${TURBO_TOKEN:-} || -n ${CI_CACHE_TOKEN:-} ]]; then
      if _ci_cache_hook_read_meta "$env_file"; then
        export CI_CACHE_HOOK_DIR=$_m_dir
        export CI_CACHE_HOOK_BRANCH=${_m_head:-$_m_branch}
        export CI_CACHE_HOOK_EXP=$_m_exp
        export CI_CACHE_HOOK_GITDIR=$_m_gitdir
      fi
      if [[ -e $backoff_file ]]; then rm -f "$backoff_file" 2>/dev/null; fi
    fi
  elif ((rc == 3)); then
    printf '%s\n' 'ci-cache-hook: renewal skipped (policy/origin/detached); no backoff recorded'
  else
    if [[ -n ${EPOCHSECONDS:-} ]]; then
      now=$EPOCHSECONDS
    else
      printf -v now '%(%s)T' -1
    fi
    if ((now > 0)); then
      (umask 077; printf '%s\t%s\n' "$now" "$cur_branch" >"$backoff_file") 2>/dev/null
    fi
    printf '%s\n' 'ci-cache-hook: renewal failed; backing off for 300s'
  fi

  if [[ -n $lock_fd ]]; then exec {lock_fd}>&-; fi
  return 0
}

_ci_cache_hook_main() {
  local -
  set +e +u +o pipefail +x
  local home=${HOME:-} now=0 scan cwd_git_top="" git_root="" git_dir=""
  local env_file="" hash_hex="" secrets_file log_file hook_url="" hook_key="" target_dir=""
  local _m_dir="" _m_gitdir="" _m_branch="" _m_head="" _m_pinned="" _m_exp="" _m_uds="" _m_repo=""
  local _head_branch="" _resolved_gitdir=""

  [[ -n $home ]] || return 0

  if [[ -n ${EPOCHSECONDS:-} ]]; then
    now=$EPOCHSECONDS
  else
    printf -v now '%(%s)T' -1
  fi

  # Pure-bash walk up $PWD to detect if we are inside a git checkout (0 forks).
  scan=$PWD
  while [[ -n $scan ]]; do
    if [[ -e $scan/.git ]]; then
      cwd_git_top=$scan
      break
    fi
    [[ $scan == / ]] && break
    scan=${scan%/*}
    [[ -n $scan ]] || scan=/
  done

  # Fast path A: session already loaded in this shell's environment (0 forks, 0 locks).
  if [[ -n ${CI_CACHE_HOOK_DIR:-} && -n ${CI_CACHE_HOOK_BRANCH:-} && -n ${CI_CACHE_HOOK_EXP:-} &&
    -n ${CI_CACHE_HOOK_GITDIR:-} && ( -n ${TURBO_TOKEN:-} || -n ${CI_CACHE_TOKEN:-} ) &&
    ${CI_CACHE_HOOK_EXP} =~ ^[0-9]+$ ]] && ((now > 0 && now < CI_CACHE_HOOK_EXP - 900)) &&
    [[ -d $CI_CACHE_HOOK_DIR ]]; then
    if [[ -z $cwd_git_top || $cwd_git_top -ef $CI_CACHE_HOOK_DIR ]]; then
      local fast_a_ok=1
      if [[ -n ${CI_CACHE_ENV_FILE:-} ]]; then
        if [[ ! -r $CI_CACHE_ENV_FILE || -e $CI_CACHE_ENV_FILE.hook-backoff ]] ||
          ! _ci_cache_hook_read_meta "$CI_CACHE_ENV_FILE" ||
          [[ ! $_m_dir -ef $CI_CACHE_HOOK_DIR ]]; then
          fast_a_ok=0
        fi
      fi
      if ((fast_a_ok)); then
        if [[ -n ${CI_CACHE_BRANCH:-} ]]; then
          [[ $CI_CACHE_BRANCH == "$CI_CACHE_HOOK_BRANCH" ]] && return 0
        elif _ci_cache_hook_read_head "$CI_CACHE_HOOK_GITDIR" &&
          [[ $_head_branch == "$CI_CACHE_HOOK_BRANCH" ]]; then
          return 0
        fi
      fi
    fi
  fi

  # Resolve per-checkout env_file when inside a git checkout (unless CI_CACHE_ENV_FILE is set).
  if [[ -n ${CI_CACHE_ENV_FILE:-} ]]; then
    env_file=$CI_CACHE_ENV_FILE
    if [[ -n $cwd_git_top ]]; then
      git_root=$(cd "$cwd_git_top" 2>/dev/null && pwd -P) || git_root=$cwd_git_top
      _ci_cache_hook_resolve_gitdir "$git_root" && git_dir=$_resolved_gitdir
    fi
  elif [[ -n $cwd_git_top ]]; then
    git_root=$(cd "$cwd_git_top" 2>/dev/null && pwd -P) || git_root=$cwd_git_top
    _ci_cache_hook_resolve_gitdir "$git_root" && git_dir=$_resolved_gitdir
    if command -v sha256sum >/dev/null 2>&1; then
      read -r hash_hex _ < <(printf '%s' "$git_root" | sha256sum)
    elif command -v shasum >/dev/null 2>&1; then
      read -r hash_hex _ < <(printf '%s' "$git_root" | shasum -a 256)
    elif command -v openssl >/dev/null 2>&1; then
      read -r hash_hex _ < <(printf '%s' "$git_root" | openssl dgst -sha256 -r)
    fi
    if [[ -n $hash_hex ]]; then
      env_file=$home/.ci-cache/envs/${hash_hex:0:16}.env
    else
      env_file=$home/.ci-cache.env
    fi
  else
    env_file=$home/.ci-cache.env
  fi

  # Fast path B: fresh shell, env file exists & is valid/unexpired/same-branch, no backoff
  # (0 locks, 0 mkdir/chmod/wc/rm, 0 redact subshell).
  if [[ -r $env_file && ! -e $env_file.hook-backoff ]] && _ci_cache_hook_read_meta "$env_file"; then
    if [[ -d $_m_dir && $_m_exp =~ ^[0-9]+$ ]] && ((now > 0 && now < _m_exp - 900)); then
      local fast_b_ok=0 fast_b_gitdir
      if [[ -n ${CI_CACHE_ENV_FILE:-} ]]; then
        fast_b_gitdir=$_m_gitdir
      else
        fast_b_gitdir=${git_dir:-$_m_gitdir}
      fi
      if [[ $_m_pinned == 1 ]]; then
        if [[ -z ${CI_CACHE_BRANCH:-} || $CI_CACHE_BRANCH == "$_m_branch" ]]; then
          fast_b_ok=1
        fi
      elif [[ -z ${CI_CACHE_BRANCH:-} ]] && _ci_cache_hook_read_head "$fast_b_gitdir" &&
        [[ $_head_branch == "${_m_head:-$_m_branch}" ]]; then
        fast_b_ok=1
      fi
      if ((fast_b_ok)); then
        _ci_cache_hook_source_norefresh "$env_file"
        if [[ -n ${TURBO_TOKEN:-} || -n ${CI_CACHE_TOKEN:-} ]]; then
          export CI_CACHE_HOOK_DIR=$_m_dir
          export CI_CACHE_HOOK_BRANCH=${_m_head:-$_m_branch}
          export CI_CACHE_HOOK_EXP=$_m_exp
          export CI_CACHE_HOOK_GITDIR=$_m_gitdir
        fi
        return 0
      fi
    fi
  fi

  # Outside any git repo with no env file: silent no-op without creating logs or locks.
  if [[ ! -r $env_file && -z $cwd_git_top ]]; then
    if [[ -n ${CI_CACHE_HOOK_DIR:-} && ! -d $CI_CACHE_HOOK_DIR ]]; then
      _ci_cache_hook_unset_cache 0 ""
    fi
    return 0
  fi

  # Slow path: resolve secrets in-process (never exporting the key) and run under redacted log.
  if [[ -z $_m_dir && -r $env_file ]]; then
    _ci_cache_hook_read_meta "$env_file" || true
  fi
  if [[ -n ${CI_CACHE_ENV_FILE:-} && -n $_m_dir ]]; then
    target_dir=$_m_dir
  else
    target_dir=${git_root:-$_m_dir}
  fi
  secrets_file=${CI_CACHE_HOOK_SECRETS_FILE:-/run/ascii-secrets/env.sh}
  _ci_cache_hook_resolve_secrets "$secrets_file" "$target_dir"

  log_file=$home/.ci-cache/hook.log
  if [[ ! -d $home/.ci-cache ]]; then
    (umask 077 && mkdir -p -- "$home/.ci-cache" && chmod 700 -- "$home/.ci-cache") 2>/dev/null
  fi
  if [[ ! -e $log_file ]]; then
    (umask 077 && : >"$log_file" && chmod 600 -- "$log_file") 2>/dev/null
  fi

  _ci_cache_hook_impl > >(_ci_cache_hook_redact "$log_file" 2>/dev/null) 2>&1
  return 0
}

_ci_cache_hook_main
unset -f _ci_cache_hook_main _ci_cache_hook_impl _ci_cache_hook_redact \
  _ci_cache_hook_resolve_secrets _ci_cache_hook_source_norefresh \
  _ci_cache_hook_unset_cache _ci_cache_hook_parse_origin \
  _ci_cache_hook_resolve_gitdir _ci_cache_hook_read_head _ci_cache_hook_read_meta
