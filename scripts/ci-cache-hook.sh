#!/usr/bin/env bash
# shellcheck shell=bash
# Loads ci-cache into every non-interactive bash that a sandbox agent starts. Point
# BASH_ENV at this file; bash sources it before each `bash -c` command. Never execute it.
#
# The file is silent by contract: it writes nothing to the command's stdout or stderr,
# does not change the command's exit status, and leaves no shell options, helper variables
# or functions behind. Diagnostics are redacted and appended to ~/.ci-cache/hook.log
# (mode 600, capped at 16 KiB). CI_CACHE_HOOK_LOADED is the one exported marker: it stops
# the renewal's own bash, turbo's task shells and every other child bash from doing the
# work again.
#
# It is a no-op when ~/.ci-cache.env (or CI_CACHE_ENV_FILE) is absent. When the sandbox
# key or URL is missing from the environment, only those two values are parsed from
# Boat's /run/ascii-secrets/env.sh (CI_CACHE_HOOK_SECRETS_FILE overrides the path); that
# file is never sourced or executed. Renewals are serialized with ~/.ci-cache.env.lock,
# are capped at 5 seconds through ci-cache-env.sh, and back off for 5 minutes after a
# failure (the timestamp is in ~/.ci-cache.env.hook-backoff).

# It needs bash 4.4 or newer (`local -`, `{fd}` redirections, `[[ -v ]]`). Older bash, such as
# macOS's /bin/bash 3.2, skips it here, before parsing the rest, so it stays silent.
((BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4))) || return 0

if [[ -z ${CI_CACHE_HOOK_LOADED:-} ]]; then
  export CI_CACHE_HOOK_LOADED=1

  # Prints the value of `export NAME=...` in $1, without evaluating anything. The last
  # assignment wins, as it would if the file were sourced. Single or double quotes around
  # the whole value are removed; nothing else is expanded.
  _ci_cache_hook_secret_value() { # <file> <name>
    local file=$1 name=$2 line raw first last value="" found=0
    [[ -r $file ]] || return 1
    while IFS= read -r line; do
      if [[ $line =~ ^[[:space:]]*export[[:space:]]+$name=(.*)$ ]]; then
        raw=${BASH_REMATCH[1]}
        raw=${raw%$'\r'}
        while [[ $raw == *[[:space:]] ]]; do raw=${raw%?}; done
        if ((${#raw} >= 2)); then
          first=${raw:0:1}
          last=${raw: -1}
          if [[ ($first == '"' && $last == '"') || ($first == "'" && $last == "'") ]]; then
            raw=${raw:1:${#raw}-2}
          fi
        fi
        value=$raw
        found=1
      fi
    done <"$file"
    ((found)) || return 1
    printf '%s' "$value"
  }

  # Redacts credentials, URLs and token shapes, then appends to the log without ever
  # letting it grow past 16 KiB. LC_ALL=C makes bash count bytes.
  _ci_cache_hook_redact() { # <log file>
    local -
    set +e +u +o pipefail +x
    local LC_ALL=C
    local log_file=$1 line secret used=0 max=16384 n
    local -a secrets=()
    for secret in "${hook_key:-}" "${hook_url:-}" "${TURBO_TOKEN:-}" "${SCCACHE_WEBDAV_TOKEN:-}" "${CI_CACHE_TOKEN:-}" "${CI_CACHE_GO_TOKEN:-}"; do
      [[ -n $secret ]] && secrets+=("$secret")
    done
    used=$(wc -c <"$log_file" 2>/dev/null) || used=0
    [[ $used =~ ^[0-9]+$ ]] || used=0
    while IFS= read -r line || [[ -n $line ]]; do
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

  # The implementation's stdout and stderr are both diagnostics: the caller redirects
  # them through the redacting log writer. This function itself must never make the
  # command fail, even when every step here fails.
  _ci_cache_hook_impl() {
    local -
    set +e +u +o pipefail +x
    local env_file backoff_file lock_file lock_fd="" locked=0 rc auto_init=0 env_script git_root git_branch
    local now=0 failed_at="" env_mtime=0 clear_timeout=0 had_timeout=0 old_timeout=""
    env_file=${CI_CACHE_ENV_FILE:-$HOME/.ci-cache.env}
    backoff_file=$env_file.hook-backoff
    lock_file=$env_file.lock

    # Disposable VMs often start a shell in the checkout before anybody has sourced the
    # env file. With the URL/key available, a readable installer copy, and a named git
    # branch, bootstrap it once here. CI_CACHE_AUTO_INIT=0 disables that recovery path.
    if [[ ! -r $env_file ]]; then
      if [[ ${CI_CACHE_AUTO_INIT:-1} != 0 && -n ${CI_CACHE_URL:-} && -n ${CI_CACHE_SANDBOX_KEY:-} ]]; then
        env_script=${CI_CACHE_ENV_SCRIPT:-$HOME/.ci-cache/ci-cache-env.sh}
        if [[ -r $env_script ]] && command -v git >/dev/null 2>&1; then
          git_root=$(git rev-parse --show-toplevel 2>/dev/null)
          git_branch=$(git -C "$git_root" symbolic-ref --quiet --short HEAD 2>/dev/null)
          [[ -n $git_root && -n $git_branch ]] && auto_init=1
        fi
      fi
      ((auto_init)) || return 0
    fi

    # Serialize sourcing because it is what runs the renewal. The wait is bounded: a
    # command must never sit behind a stuck renewal for long. Without the lock it is
    # safer for this shell to run uncached than to start a competing renewal.
    if command -v flock >/dev/null 2>&1; then
      exec {lock_fd}>>"$lock_file" || lock_fd=""
      if [[ -n $lock_fd ]]; then
        if flock -w 3 "$lock_fd" 2>/dev/null; then
          locked=1
        else
          printf '%s\n' 'ci-cache-hook: could not take the renewal lock within 3s; session not loaded'
          exec {lock_fd}>&-
          return 0
        fi
      else
        printf '%s\n' 'ci-cache-hook: could not open the renewal lock; session not loaded'
        return 0
      fi
    fi

    # A fresh failure timestamp suppresses renewal attempts for five minutes. An env
    # file newer than the timestamp means somebody already fixed it by hand.
    if [[ -r $backoff_file ]]; then
      IFS= read -r failed_at <"$backoff_file" 2>/dev/null || failed_at=""
      now=$(date +%s 2>/dev/null) || now=0
      env_mtime=$(stat -c %Y "$env_file" 2>/dev/null)
      [[ $env_mtime =~ ^[0-9]+$ ]] || env_mtime=$(stat -f %m "$env_file" 2>/dev/null)
      [[ $env_mtime =~ ^[0-9]+$ ]] || env_mtime=0
      if [[ $failed_at =~ ^[0-9]+$ ]] && ((now > 0 && now - failed_at < 300 && env_mtime <= failed_at)); then
        unset TURBO_API TURBO_TOKEN TURBO_TEAM SCCACHE_WEBDAV_ENDPOINT SCCACHE_WEBDAV_TOKEN CI_CACHE_TOKEN CI_CACHE_GO_URL CI_CACHE_GO_TOKEN GOCACHEPROG
        printf '%s\n' 'ci-cache-hook: renewal is backing off after a failure; session not loaded'
        if ((locked)); then flock -u "$lock_fd" 2>/dev/null; fi
        if [[ -n $lock_fd ]]; then exec {lock_fd}>&-; fi
        return 0
      fi
    fi

    if [[ ! -r $env_file ]]; then
      CI_CACHE_RENEWAL_TIMEOUT=5 CI_CACHE_ENV_FILE="$env_file" bash "$env_script" "$git_root"
    fi

    # The renewal is a child `bash ci-cache-env.sh` from inside the env file. This cap is
    # exported only for the source below; ci-cache-env.sh also passes it to curl.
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
      rm -f "$backoff_file" 2>/dev/null
    else
      now=$(date +%s 2>/dev/null) || now=0
      if ((now > 0)); then
        (umask 077; printf '%s\n' "$now" >"$backoff_file") 2>/dev/null
      fi
      printf '%s\n' 'ci-cache-hook: renewal failed; backing off for 300s'
    fi

    if ((locked)); then flock -u "$lock_fd" 2>/dev/null; fi
    if [[ -n $lock_fd ]]; then exec {lock_fd}>&-; fi
    return 0
  }

  _ci_cache_hook_run() {
    local -
    set +e +u +o pipefail +x
    local home env_file secrets_file value hook_url hook_key log_file
    home=${HOME:-}
    [[ -n $home ]] || return 0
    env_file=${CI_CACHE_ENV_FILE:-$home/.ci-cache.env}

    secrets_file=${CI_CACHE_HOOK_SECRETS_FILE:-/run/ascii-secrets/env.sh}
    if [[ -z ${CI_CACHE_URL:-} ]]; then
      value=$(_ci_cache_hook_secret_value "$secrets_file" CI_CACHE_URL 2>/dev/null)
      [[ -n $value ]] && export CI_CACHE_URL=$value
    fi
    if [[ -z ${CI_CACHE_SANDBOX_KEY:-} ]]; then
      value=$(_ci_cache_hook_secret_value "$secrets_file" CI_CACHE_SANDBOX_KEY 2>/dev/null)
      [[ -n $value ]] && export CI_CACHE_SANDBOX_KEY=$value
    fi
    hook_url=${CI_CACHE_URL:-}
    hook_key=${CI_CACHE_SANDBOX_KEY:-}

    log_file=$home/.ci-cache/hook.log
    mkdir -p -- "$home/.ci-cache" 2>/dev/null
    if [[ ! -e $log_file ]]; then
      (umask 077; : >"$log_file") 2>/dev/null
    fi
    chmod 600 "$log_file" 2>/dev/null

    _ci_cache_hook_impl > >(_ci_cache_hook_redact "$log_file" 2>/dev/null) 2>&1
    return 0
  }

  _ci_cache_hook_run
  unset -f _ci_cache_hook_secret_value _ci_cache_hook_redact _ci_cache_hook_impl _ci_cache_hook_run
fi
