#!/usr/bin/env bash
# Step of prune/action.yml. Deletes GitHub Actions cache entries through the REST API,
# or only prints them with dry-run=true. API failures are warnings and exit 0: a cache
# problem must never turn a job red.
set -uo pipefail

# A markdown cell from text we don't control (cache keys and branch names).
md() {
  local s=${1:0:300}
  s=${s//'&'/'&amp;'}
  s=${s//'<'/'&lt;'}
  s=${s//'>'/'&gt;'}
  s=${s//'|'/'&#124;'}
  s=${s//'`'/'&#96;'}
  printf '%s' "$s"
}

log() {
  printf 'prune: %s\n' "$*"
}

warn() {
  printf '::warning title=ci-cache prune::%s\n' "$*"
}

human_bytes() { # <bytes>
  awk -v b="$1" 'BEGIN {
    if (b >= 1073741824) printf "%.2f GiB", b / 1073741824
    else if (b >= 1048576) printf "%.2f MiB", b / 1048576
    else if (b >= 1024) printf "%.1f KiB", b / 1024
    else printf "%d B", b
  }'
}

# A cache-key segment that is a content digest, not a semantic part of the key: a hex
# digest (MD5/SHA-1/SHA-256/SHA-512 lengths) or a long base64/base64url digest. Keys are
# hyphen-delimited, so a base64url digest that itself contains a hyphen is not recognized.
is_digest_segment() { # <segment>
  local s=$1
  [[ $s =~ ^[0-9a-fA-F]{32}$ || $s =~ ^[0-9a-fA-F]{40}$ || $s =~ ^[0-9a-fA-F]{64}$ || $s =~ ^[0-9a-fA-F]{128}$ ]] && return 0
  ((${#s} >= 24)) && [[ $s =~ ^[A-Za-z0-9+/_]+={0,2}$ && $s =~ [0-9A-Z+/=_] ]] && return 0
  return 1
}

# The family of a cache key: the key without its volatile trailing segments. Starting at
# the right, remove every content-digest segment; also remove a trailing numeric pair
# `<large-number>-<small-number>` (a GitHub run id plus attempt, or a calendar bucket such
# as 2026-50) and then keep removing digests. Thus:
#   node-modules-v1-Linux-X64-node-v24.23.0-pnpm-11.28.6-<sha256>
#     -> node-modules-v1-Linux-X64-node-v24.23.0-pnpm-11.28.6
#   go-quality-v1-Linux-X64-go1.27.3-data-home-<sha256>-<sha256>
#     -> go-quality-v1-Linux-X64-go1.27.3-data-home
#   golangci-lint-v1-Linux-<sha256>-2026-50 -> golangci-lint-v1-Linux
#   turbo-verificar-Linux-48153703473-1 -> turbo-verificar-Linux
# while pnpm-store-v1-… and pnpm-verified-v1-… remain different families, and semantic
# versions with dots (go-1.27.4, 1.60.0) are never removed. If stripping would leave an
# empty family, the original key is kept.
cache_family() { # <key>
  local key=$1
  local -a parts=()
  IFS='-' read -r -a parts <<< "$key"
  ((${#parts[@]} > 0)) || { printf '%s\n' "$key"; return 0; }

  local changed=1 n a b
  while ((changed)); do
    changed=0
    n=${#parts[@]}
    while ((n > 1)) && is_digest_segment "${parts[n - 1]}"; do
      unset 'parts[n - 1]'
      parts=("${parts[@]}")
      n=${#parts[@]}
      changed=1
    done
    n=${#parts[@]}
    if ((n >= 3)); then
      a=${parts[n - 2]}
      b=${parts[n - 1]}
      # Run-id/attempt pairs (48153703473-1) and year/week buckets (2026-50) are
      # cache-busting suffixes, not stable identity. Require at least one segment to remain.
      if [[ $a =~ ^[0-9]{4,}$ && $b =~ ^[0-9]{1,2}$ ]]; then
        unset 'parts[n - 1]' 'parts[n - 2]'
        parts=("${parts[@]}")
        changed=1
      fi
    fi
  done

  local family=${parts[0]-} i
  for ((i = 1; i < ${#parts[@]}; i++)); do
    family+="-${parts[i]}"
  done
  if [[ -z $family ]]; then family=$key; fi
  printf '%s\n' "$family"
}

# A field from a pull_request event payload. jq when present, python3 otherwise (both are
# standard on the Ubuntu runners; without either the caller falls back to the API).
event_field() { # number|state|head.ref|head.repo.full_name
  local field=$1 file=${GITHUB_EVENT_PATH:-}
  [[ -r $file ]] || return 0
  if command -v jq >/dev/null 2>&1; then
    case $field in
      number) jq -r '.pull_request.number // empty' "$file" 2>/dev/null ;;
      state) jq -r '.pull_request.state // empty' "$file" 2>/dev/null ;;
      head.ref) jq -r '.pull_request.head.ref // empty' "$file" 2>/dev/null ;;
      head.repo.full_name) jq -r '.pull_request.head.repo.full_name // empty' "$file" 2>/dev/null ;;
    esac
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$file" "$field" <<'PY' 2>/dev/null
import json, sys
try:
    pr = json.load(open(sys.argv[1])).get("pull_request") or {}
    value = pr
    for part in sys.argv[2].split("."):
        value = (value or {}).get(part)
    print("" if value is None else value)
except Exception:
    pass
PY
  fi
}

epoch() { # <ISO timestamp> — seconds are enough; ties use the numeric cache id.
  date -u -d "$1" +%s 2>/dev/null || printf '0\n'
}

main() {
  local mode=${INPUT_MODE:-} dry_run=${INPUT_DRY_RUN:-true} repo=${GITHUB_REPOSITORY:-}
  if [[ $mode != pr-closed && $mode != sweep ]]; then
    echo "::error title=ci-cache prune::mode must be pr-closed or sweep"
    return 1
  fi
  if [[ $dry_run != true && $dry_run != false ]]; then
    echo "::error title=ci-cache prune::dry-run must be true or false"
    return 1
  fi

  local tmp
  tmp=$(mktemp -d) || {
    warn "could not create a temporary directory; nothing was deleted"
    return 0
  }
  PRUNE_TMP=$tmp
  trap 'rm -rf -- "$PRUNE_TMP"' EXIT

  # Everything the summary needs is initialized before any API call, so even an API or
  # configuration failure leaves a job summary instead of a silent maintenance run.
  local have_before=false before_count=0 before_bytes=0
  local candidate_bytes=0 deleted_count=0 deleted_bytes=0 failed_count=0
  local scope="not decided (stopped before selection)" result="not run"
  local line id key ref size accessed reason
  local -a caches=() candidates=()
  declare -A selected_ids=()

  write_summary() {
    local selected_count=${#candidates[@]}
    local before_text="unknown" after_text="unknown" after_count after_bytes
    if [[ $have_before == true ]]; then
      before_text="$before_count entries, $(human_bytes "$before_bytes")"
      if [[ $dry_run == true ]]; then
        after_count=$((before_count - selected_count))
        after_bytes=$((before_bytes - candidate_bytes))
      else
        after_count=$((before_count - deleted_count))
        after_bytes=$((before_bytes - deleted_bytes))
      fi
      after_text="$after_count entries, $(human_bytes "$after_bytes")"
    fi

    local summary=$tmp/summary.md
    {
      echo "### GitHub Actions cache prune"
      echo
      echo "| | |"
      echo "| --- | --- |"
      echo "| Mode | \`$(md "$mode")\` |"
      echo "| Dry run | \`$dry_run\` |"
      echo "| Scope | $(md "$scope") |"
      echo "| Before | $before_text |"
      echo "| After (projected) | $after_text |"
      if [[ $dry_run == true ]]; then
        echo "| Would free | $selected_count entries, $(human_bytes "$candidate_bytes") |"
      else
        echo "| Freed | $deleted_count entries, $(human_bytes "$deleted_bytes") |"
      fi
      echo "| Result | $(md "$result") |"
      echo
      if ((selected_count == 0)); then
        echo "No cache entries selected."
      else
        echo "| Key | Ref | Size | Reason |"
        echo "| --- | --- | ---: | --- |"
        for line in "${candidates[@]}"; do
          IFS=$'\t' read -r id key ref size accessed reason <<< "$line"
          echo "| \`$(md "$key")\` | \`$(md "$ref")\` | $(human_bytes "$size") | $(md "$reason") |"
        done
      fi
      echo
    } >"$summary"
    if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
      cat "$summary" >>"$GITHUB_STEP_SUMMARY" 2>/dev/null || warn "could not write the job summary"
    fi
    sed 's/^/prune summary: /' "$summary"
  }
  finish() { # <result>
    result=$1
    write_summary
    log "$result"
  }

  if [[ ! $repo =~ ^[^/]+/[^/]+$ ]]; then
    warn "GITHUB_REPOSITORY is missing or invalid; nothing was deleted"
    finish "error: GITHUB_REPOSITORY is missing or invalid; nothing was deleted"
    return 0
  fi
  if ! command -v gh >/dev/null 2>&1; then
    warn "gh is not on PATH; nothing was deleted"
    finish "error: gh is not on PATH; nothing was deleted"
    return 0
  fi
  if [[ -z ${GH_TOKEN:-} && -z ${GITHUB_TOKEN:-} ]]; then
    warn "no GitHub token in GH_TOKEN or GITHUB_TOKEN; nothing was deleted"
    finish "error: no GitHub token; nothing was deleted"
    return 0
  fi

  # gh api --paginate/--jq output to a file. On failure nothing is deleted: mistaking an
  # open PR or a live branch for a stale one is worse than leaving the cache full.
  api_paginated() { # <label> <endpoint> <jq> <outfile>
    local label=$1 endpoint=$2 filter=$3 out=$4 detail
    if gh api --paginate "$endpoint" --jq "$filter" >"$out" 2>"$tmp/gh-error"; then
      return 0
    fi
    detail=$(head -1 "$tmp/gh-error" 2>/dev/null || true)
    warn "could not list $label${detail:+ ($detail)}; nothing was deleted"
    return 1
  }
  api_once() { # <label> <endpoint> <jq> <outfile>
    local label=$1 endpoint=$2 filter=$3 out=$4 detail
    if gh api "$endpoint" --jq "$filter" >"$out" 2>"$tmp/gh-error"; then
      return 0
    fi
    detail=$(head -1 "$tmp/gh-error" 2>/dev/null || true)
    warn "could not read $label${detail:+ ($detail)}; nothing was deleted"
    return 1
  }

  local caches_file=$tmp/caches.tsv
  if ! api_paginated "the repository caches" "repos/$repo/actions/caches?per_page=100" \
    '.actions_caches[]? | [.id, .key, .ref, .size_in_bytes, .last_accessed_at] | @tsv' "$caches_file"; then
    finish "error: could not list the repository caches; nothing was deleted"
    return 0
  fi

  mapfile -t caches <"$caches_file"
  before_count=${#caches[@]}
  have_before=true
  for line in "${caches[@]}"; do
    IFS=$'\t' read -r id key ref size accessed <<< "$line"
    before_bytes=$((before_bytes + ${size:-0}))
  done

  add_candidate() { # <cache line> <reason>
    local candidate_line=$1 reason=$2 cid csize
    IFS=$'\t' read -r cid _ _ csize _ <<< "$candidate_line"
    if [[ -z ${selected_ids[$cid]+x} ]]; then
      selected_ids[$cid]=1
      candidates+=("$candidate_line"$'\t'"$reason")
      candidate_bytes=$((candidate_bytes + ${csize:-0}))
    fi
  }

  if [[ $mode == pr-closed ]]; then
    local pr_number=${INPUT_PR_NUMBER:-} head_branch=${INPUT_HEAD_BRANCH:-}
    local event_number state head_repo
    event_number=$(event_field number)
    state=$(event_field state)
    head_repo=$(event_field head.repo.full_name)
    [[ -n $pr_number ]] || pr_number=$event_number
    if [[ -z $head_branch && -n $event_number ]]; then head_branch=$(event_field head.ref); fi
    if [[ ! $pr_number =~ ^[0-9]+$ ]]; then
      warn "pr-closed needs a pull request number (input pr-number or a pull_request event); nothing was deleted"
      finish "error: no pull request number for pr-closed; nothing was deleted"
      return 0
    fi

    # Verify closed state unless the trusted pull_request event payload already says it.
    # If neither event nor API can prove it, deleting nothing is the safe failure mode.
    if [[ $state != closed || $event_number != "$pr_number" ]]; then
      if api_once "pull request #$pr_number" "repos/$repo/pulls/$pr_number" \
        '[.state // "", .head.ref // "", .head.repo.full_name // ""] | @tsv' "$tmp/pr.tsv"; then
        IFS=$'\t' read -r state head_branch head_repo <"$tmp/pr.tsv"
      else
        finish "error: could not verify pull request #$pr_number; nothing was deleted"
        return 0
      fi
    fi
    if [[ $state != closed ]]; then
      scope="refs/pull/$pr_number/{merge,head}"
      finish "pull request #$pr_number is not closed; nothing was deleted"
      return 0
    fi

    local -A wanted_refs=(["refs/pull/$pr_number/merge"]=1 ["refs/pull/$pr_number/head"]=1)
    scope="refs/pull/$pr_number/{merge,head}"
    # Fork pull requests have no branch cache scope in this repository. Delete the head-branch
    # scope only when the event/API proves it is a branch of this repository (or the owner
    # explicitly overrides it): when a fork is deleted head.repo can be null, and guessing
    # could delete a same-named base-branch cache such as refs/heads/main.
    if [[ -n $head_branch && ( $head_repo == "$repo" || -n ${INPUT_HEAD_BRANCH:-} ) ]]; then
      wanted_refs["refs/heads/$head_branch"]=1
      scope+=" and refs/heads/$head_branch"
    fi
    for line in "${caches[@]}"; do
      IFS=$'\t' read -r id key ref size accessed <<< "$line"
      if [[ -n ${wanted_refs[$ref]+x} ]]; then
        if [[ $ref == refs/pull/* ]]; then
          add_candidate "$line" "closed pull request #$pr_number"
        else
          add_candidate "$line" "head branch of closed pull request #$pr_number"
        fi
      fi
    done
  else
    # sweep: closed/nonexistent pull-request scopes, deleted branches, and superseded
    # entries in the default branch. All three listings are required for a safe decision.
    if ! api_once "the repository metadata" "repos/$repo" '.default_branch' "$tmp/default-branch"; then
      finish "error: could not read the repository metadata; nothing was deleted"
      return 0
    fi
    if ! api_paginated "branches" "repos/$repo/branches?per_page=100" '.[].name' "$tmp/branches"; then
      finish "error: could not list branches; nothing was deleted"
      return 0
    fi
    if ! api_paginated "open pull requests" "repos/$repo/pulls?state=open&per_page=100" '.[].number' "$tmp/open-prs"; then
      finish "error: could not list open pull requests; nothing was deleted"
      return 0
    fi

    local default_branch
    default_branch=$(head -1 "$tmp/default-branch")
    if [[ -z $default_branch ]]; then
      warn "the repository metadata did not include a default branch; nothing was deleted"
      finish "error: no default branch in the repository metadata; nothing was deleted"
      return 0
    fi
    scope="stale scopes plus superseded entries on refs/heads/$default_branch"

    local -A live_branches=() open_prs=()
    local branch pr
    while IFS= read -r branch; do
      [[ -n $branch ]] && live_branches[$branch]=1
    done <"$tmp/branches"
    while IFS= read -r pr; do
      [[ -n $pr ]] && open_prs[$pr]=1
    done <"$tmp/open-prs"

    local -a default_lines=()
    local branch_name
    for line in "${caches[@]}"; do
      IFS=$'\t' read -r id key ref size accessed <<< "$line"
      if [[ $ref =~ ^refs/pull/([0-9]+)/(merge|head)$ ]]; then
        pr_number=${BASH_REMATCH[1]}
        if [[ -z ${open_prs[$pr_number]+x} ]]; then
          add_candidate "$line" "closed or missing pull request #$pr_number"
        fi
      elif [[ $ref == refs/heads/* ]]; then
        branch_name=${ref#refs/heads/}
        if [[ -z ${live_branches[$branch_name]+x} ]]; then
          add_candidate "$line" "deleted branch $branch_name"
        elif [[ $branch_name == "$default_branch" ]]; then
          default_lines+=("$line")
        fi
      fi
    done

    # In the default branch keep the most recently used cache of each family. `family` is
    # cache_family(key), documented above; entries in every other live branch are untouched.
    local -A best_epoch=() best_id=()
    local family current_epoch
    for line in "${default_lines[@]}"; do
      IFS=$'\t' read -r id key ref size accessed <<< "$line"
      family=$(cache_family "$key")
      current_epoch=$(epoch "$accessed")
      if [[ -z ${best_id[$family]+x} ]] || ((current_epoch > best_epoch[$family])) || \
        { ((current_epoch == best_epoch[$family])) && ((id > best_id[$family])); }; then
        best_epoch[$family]=$current_epoch
        best_id[$family]=$id
      fi
    done
    for line in "${default_lines[@]}"; do
      IFS=$'\t' read -r id key ref size accessed <<< "$line"
      family=$(cache_family "$key")
      if [[ ${best_id[$family]:-} != "$id" ]]; then
        add_candidate "$line" "superseded in family $family"
      fi
    done
  fi

  local selected_count=${#candidates[@]}
  log "mode=$mode dry-run=$dry_run before=$before_count entries ($(human_bytes "$before_bytes")); selected=$selected_count entries ($(human_bytes "$candidate_bytes"))"
  if ((selected_count == 0)); then
    log "nothing selected"
  fi
  for line in "${candidates[@]}"; do
    IFS=$'\t' read -r id key ref size accessed reason <<< "$line"
    if [[ $dry_run == true ]]; then
      log "would delete id=$id key=\"$key\" ref=\"$ref\" size=$(human_bytes "$size") ($size bytes) reason=\"$reason\""
    else
      log "deleting id=$id key=\"$key\" ref=\"$ref\" size=$(human_bytes "$size") ($size bytes) reason=\"$reason\""
      if gh api --method DELETE "repos/$repo/actions/caches/$id" >/dev/null 2>"$tmp/gh-error"; then
        deleted_count=$((deleted_count + 1))
        deleted_bytes=$((deleted_bytes + size))
      else
        failed_count=$((failed_count + 1))
        warn "the API did not delete cache id $id; continuing"
      fi
    fi
  done

  if [[ $dry_run == true ]]; then
    finish "dry run: nothing was deleted"
  elif ((failed_count > 0)); then
    finish "deleted $deleted_count entries; $failed_count API deletion(s) failed (warnings above)"
  else
    finish "deleted $deleted_count entries"
  fi
  # API deletion failures are deliberately not a nonzero exit. Invalid inputs returned 1
  # above; an outage or missing permission never turns this maintenance job red.
  return 0
}

if [[ ${CI_CACHE_PRUNE_NO_MAIN:-} != 1 ]]; then
  main "$@"
  exit $?
fi
