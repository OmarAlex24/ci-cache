#!/usr/bin/env bash
# ci-cache doctor: diagnoses sandbox session health, static repo cache hygiene, and live
# sandbox-vs-CI fingerprint parity.
#
#   bash ~/.ci-cache/ci-cache-check.sh [repo-dir] [--json] [--strict] [--upload-turbo]
#
# Options:
#   repo-dir        checkout to inspect (default: current directory)
#   --json          emit machine-readable JSON to stdout
#   --strict        exit 1 on any unhealthy session or KEY fingerprint mismatch
#   --upload-turbo  build & upload a sanitized v: 1 Turbo run digest from .turbo/runs/*.json
#   -h, --help      print this help
#
# Never prints Worker URLs, sandbox keys (sk_), stats keys (rk_), session tokens, or secrets.
set -euo pipefail

usage() {
  sed -n '2,14s/^# \{0,1\}//p' "${BASH_SOURCE[0]}" >&2
  exit 2
}

repo_arg=""
json_mode=0
strict_mode=0
upload_turbo=0
while (($#)); do
  case $1 in
    --json) json_mode=1; shift ;;
    --strict) strict_mode=1; shift ;;
    --upload-turbo) upload_turbo=1; shift ;;
    -h | --help) usage ;;
    -*) echo "ci-cache-check: unknown option: $1" >&2; usage ;;
    *)
      if [[ -z $repo_arg ]]; then repo_arg=$1; shift
      else echo "ci-cache-check: unexpected argument: $1" >&2; usage
      fi
      ;;
  esac
done

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
fp_script=${CI_CACHE_FINGERPRINT_SCRIPT:-$here/cache-fingerprint.sh}
diff_script=${CI_CACHE_DIFF_SCRIPT:-$here/fingerprint-diff.sh}

dir_arg=${repo_arg:-.}
dir_abs=$(cd "$dir_arg" 2>/dev/null && pwd -P) || {
  echo "ci-cache-check: directory not found: $dir_arg" >&2
  exit 2
}

git_root=""
cur_branch=""
is_detached=0
if command -v git >/dev/null 2>&1; then
  git_root=$(git -C "$dir_abs" rev-parse --show-toplevel 2>/dev/null || true)
  if [[ -n $git_root ]]; then
    dir_abs=$(cd "$git_root" && pwd -P)
    cur_branch=$(git -C "$dir_abs" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
    if [[ -z $cur_branch ]] && git -C "$dir_abs" rev-parse --verify -q HEAD >/dev/null 2>&1; then
      is_detached=1
    fi
  fi
fi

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

file_mode() {
  local m=""
  m=$(stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1" 2>/dev/null || true)
  printf '%s' "$m"
}

unquote_sq() {
  local v=$1
  if [[ $v == \'*\' && ${#v} -ge 2 ]]; then
    v=${v:1:${#v}-2}
    v=${v//\'\\\'\'/\'}
  elif [[ $v == \"*\" && ${#v} -ge 2 ]]; then
    v=${v:1:${#v}-2}
  fi
  printf '%s' "$v"
}

json_escape() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\t'/\\t}
  s=${s//$'\r'/\\r}
  s=${s//$'\n'/\\n}
  printf '"%s"' "$s"
}

redact_url=""
redact_token=""
sanitize() {
  local s=$1
  s=$(printf '%s' "$s" | LC_ALL=C sed -E $'s/\x1B\\[[0-9;?]*[ -/]*[@-~]//g' 2>/dev/null) || s=""
  if command -v tr >/dev/null 2>&1; then
    s=$(printf '%s' "$s" | tr -d '\000-\010\013-\037\177' 2>/dev/null) || s=""
  fi
  [[ -n $redact_token ]] && s=${s//"$redact_token"/<redacted>}
  [[ -n ${CI_CACHE_SANDBOX_KEY:-} ]] && s=${s//"$CI_CACHE_SANDBOX_KEY"/<redacted>}
  [[ -n $redact_url ]] && s=${s//"$redact_url"/<redacted-url>}
  s=$(printf '%s' "$s" | sed -E 's#://[^/@[:space:]]+@#://<redacted>@#g; s/(sk|rk)_[A-Za-z0-9_-]+/<redacted>/g' 2>/dev/null) || s=""
  printf '%s' "$s"
}

hint_for_item() {
  case $1 in
    machine\|arch) echo "Architecture mismatch: remote caches cannot be shared across CPU architectures." ;;
    machine\|libc) echo "libc mismatch: align container/runner base image (glibc/musl) with CI." ;;
    machine\|checkout | *\|checkout) echo "Align build path with CI (setup action mount-workdir / workdir-path)." ;;
    node\|node_major) echo "Align Node major version with CI (nvm/fnm/volta or update workflow setup-node)." ;;
    node\|pm_major) echo "Align package manager major version with CI (corepack / packageManager)." ;;
    node\|turbo) echo "Install workspace dependencies so local turbo matches CI." ;;
    turbo_env\|* | env\|TURBO_*) echo "Align Turbo-hashed env vars between sandbox and CI (avoid CI-only vars in turbo.json env)." ;;
    rust\|* | env\|RUST* | env\|CARGO_* | *\|HOME) echo "Align Rust toolchain, RUSTFLAGS, and CARGO_* env vars with the CI workflow." ;;
    go\|* | env\|GO* | env\|CGO_*) echo "Align Go version, GOFLAGS (-trimpath), GOWORK, and CGO_ENABLED with CI." ;;
    *) echo "Align this build input between sandbox and CI." ;;
  esac
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# --- 1. Session health ---------------------------------------------------------------
env_file=""
if [[ -n ${CI_CACHE_ENV_FILE:-} ]]; then
  env_file=$CI_CACHE_ENV_FILE
elif [[ -n $git_root && -n ${HOME:-} ]]; then
  dir_hash=$(hash_path "$dir_abs")
  per_checkout=$HOME/.ci-cache/envs/${dir_hash:0:16}.env
  if [[ -n $dir_hash && -e $per_checkout ]]; then
    env_file=$per_checkout
  else
    env_file=$HOME/.ci-cache.env
  fi
elif [[ -n ${HOME:-} ]]; then
  env_file=$HOME/.ci-cache.env
fi

session_ok=1
session_issues=()
session_warnings=()
env_mode=""
env_readable=0
sess_dir="" sess_branch="" sess_head="" sess_repo="" sess_pinned="0" sess_exp="0"
sess_url="" sess_token="" sess_goflags="" sess_rustc_wrapper=""
probe_status=0
expires_in=0
has_exp=0

if [[ -n $env_file && -r $env_file ]]; then
  env_readable=1
  env_mode=$(file_mode "$env_file")
  if [[ -n $env_mode && $env_mode != "600" ]]; then
    session_warnings+=("env file permissions are $env_mode (expected 600): run chmod 600 $env_file")
  fi
  # Parse metadata and exports without executing the env file (no renewal side effects).
  while IFS= read -r line || [[ -n $line ]]; do
    case $line in
      _cce_dir=*) sess_dir=$(unquote_sq "${line#*=}") ;;
      _cce_branch=*) sess_branch=$(unquote_sq "${line#*=}") ;;
      _cce_head=*) sess_head=$(unquote_sq "${line#*=}") ;;
      _cce_repo=*) sess_repo=$(unquote_sq "${line#*=}") ;;
      _cce_pinned=*) sess_pinned=${line#*=} ;;
      _cce_exp=*) sess_exp=${line#*=} ;;
      _cce_url=*) sess_url=$(unquote_sq "${line#*=}") ;;
      "export CI_CACHE_URL="*) sess_url=$(unquote_sq "${line#export CI_CACHE_URL=}") ;;
      "export TURBO_API="*) [[ -n $sess_url ]] || sess_url=$(unquote_sq "${line#export TURBO_API=}") ;;
      "export CI_CACHE_TOKEN="*) sess_token=$(unquote_sq "${line#export CI_CACHE_TOKEN=}") ;;
      "export TURBO_TOKEN="*) [[ -n $sess_token ]] || sess_token=$(unquote_sq "${line#export TURBO_TOKEN=}") ;;
      "export GOFLAGS="*) sess_goflags=$(unquote_sq "${line#export GOFLAGS=}") ;;
      "export RUSTC_WRAPPER="*) sess_rustc_wrapper=$(unquote_sq "${line#export RUSTC_WRAPPER=}") ;;
    esac
  done <"$env_file"
else
  session_ok=0
  session_issues+=("no readable session env file found (${env_file:-~/.ci-cache.env}); run bash ~/.ci-cache/ci-cache-env.sh && source ~/.ci-cache.env")
fi

# Fall back to shell environment if env file wasn't present (still never printed).
[[ -n $sess_url ]] || sess_url=${CI_CACHE_URL:-${TURBO_API:-}}
[[ -n $sess_token ]] || sess_token=${CI_CACHE_TOKEN:-${TURBO_TOKEN:-}}
sess_url=${sess_url%/}
redact_url=$sess_url
redact_token=$sess_token

if ((env_readable)); then
  if [[ -n $sess_dir && -n $git_root && ! $sess_dir -ef $dir_abs ]]; then
    session_warnings+=("env file targets $sess_dir rather than $dir_abs")
  fi
  if ((is_detached)) && [[ $sess_pinned != 1 ]]; then
    session_ok=0
    session_issues+=("HEAD is detached (check out a branch or set CI_CACHE_BRANCH)")
  elif [[ -n $cur_branch && $sess_pinned != 1 ]]; then
    expected_head=${sess_head:-$sess_branch}
    if [[ -n $expected_head && $cur_branch != "$expected_head" ]]; then
      session_ok=0
      session_issues+=("git branch ($cur_branch) differs from session branch ($expected_head); renew session")
    fi
  fi
  if [[ $sess_exp =~ ^[0-9]+$ ]] && ((sess_exp > 0)); then
    now=$(date -u +%s 2>/dev/null || echo 0)
    if [[ $now =~ ^[0-9]+$ ]] && ((now > 0)); then
      has_exp=1
      expires_in=$((sess_exp - now))
      if ((expires_in <= 0)); then
        session_ok=0
        session_issues+=("session token is expired ($((-expires_in))s ago); renew with ci-cache-env.sh")
      elif ((expires_in < 900)); then
        session_warnings+=("session token expires soon (${expires_in}s remaining)")
      fi
    fi
  fi
fi

if [[ -n $sess_url && -n $sess_token ]]; then
  probe_code=$(printf 'Authorization: Bearer %s\n' "$sess_token" |
    curl -sS --connect-timeout 3 --max-time 5 -H @- -o /dev/null -w '%{http_code}' "$sess_url/v8/artifacts/status" 2>/dev/null) || probe_code=000
  [[ $probe_code =~ ^[0-9]+$ ]] || probe_code=000
  probe_status=$probe_code
  if [[ $probe_code != 200 ]]; then
    session_ok=0
    session_issues+=("live worker status probe (/v8/artifacts/status) returned HTTP $probe_code")
  fi
else
  session_ok=0
  if ((env_readable)); then
    session_issues+=("session env file is missing URL or token")
  fi
fi

# --- 2. Static repo lint -------------------------------------------------------------
lint_warnings=()

# 2a. Turbo / JS
turbo_cfg=""
if [[ -r $dir_abs/turbo.json ]]; then
  turbo_cfg=$dir_abs/turbo.json
elif [[ -r $dir_abs/turbo.jsonc ]]; then
  turbo_cfg=$dir_abs/turbo.jsonc
fi
has_turbo=0
if [[ -n $turbo_cfg ]]; then
  has_turbo=1
elif [[ -n $(find "$dir_abs" -maxdepth 3 \( -name node_modules -o -name .git -o -name target \) -prune -o \( -name turbo.json -o -name turbo.jsonc \) -type f -print -quit 2>/dev/null) ]]; then
  has_turbo=1
fi

if ((has_turbo)); then
  if [[ -n $turbo_cfg ]]; then
    lint_findings=""
    if command -v node >/dev/null 2>&1; then
      # shellcheck disable=SC2016 # $1 is a JS RegExp replacement
      lint_findings=$(node -e '
const fs = require("fs");
try {
  const raw = fs.readFileSync(process.argv[1], "utf8");
  const stripped = raw
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === "\"" ? m : ""))
    .replace(/,(\s*[}\]])/g, "$1");
  const cfg = JSON.parse(stripped);
  if (cfg.remoteCache && cfg.remoteCache.signature === true) console.log("SIGNATURE");
  if (cfg.envMode === "loose") console.log("LOOSE_ENV");
  const envSet = new Set();
  const add = (arr) => { if (Array.isArray(arr)) for (const x of arr) if (typeof x === "string") envSet.add(x); };
  add(cfg.globalEnv);
  for (const map of [cfg.tasks, cfg.pipeline]) {
    if (map && typeof map === "object") {
      for (const task of Object.values(map)) {
        if (task && typeof task === "object") {
          add(task.env);
          if (task.envMode === "loose") console.log("LOOSE_ENV");
        }
      }
    }
  }
  if (envSet.has("CI")) console.log("ENV_CI");
  if (envSet.has("NODE_ENV")) console.log("ENV_NODE_ENV");
} catch {}' "$turbo_cfg" 2>/dev/null | sort -u || true)
    elif command -v python3 >/dev/null 2>&1; then
      lint_findings=$(python3 -c '
import json, re, sys
try:
  raw = open(sys.argv[1], encoding="utf-8").read()
  stripped = re.sub(r"\"(?:\\.|[^\"\\])*\"|//[^\r\n]*|/\*[\s\S]*?\*/", lambda m: m.group(0) if m.group(0).startswith("\"") else "", raw)
  stripped = re.sub(r",(\s*[}\]])", r"\1", stripped)
  cfg = json.loads(stripped)
  out = set()
  rc = cfg.get("remoteCache")
  if isinstance(rc, dict) and rc.get("signature") is True: out.add("SIGNATURE")
  if cfg.get("envMode") == "loose": out.add("LOOSE_ENV")
  envs = set()
  def add(arr):
    if isinstance(arr, list):
      for x in arr:
        if isinstance(x, str): envs.add(x)
  add(cfg.get("globalEnv"))
  for key in ("tasks", "pipeline"):
    m = cfg.get(key)
    if isinstance(m, dict):
      for task in m.values():
        if isinstance(task, dict):
          add(task.get("env"))
          if task.get("envMode") == "loose": out.add("LOOSE_ENV")
  if "CI" in envs: out.add("ENV_CI")
  if "NODE_ENV" in envs: out.add("ENV_NODE_ENV")
  for item in sorted(out): print(item)
except Exception:
  pass' "$turbo_cfg" 2>/dev/null || true)
    elif command -v jq >/dev/null 2>&1; then
      lint_findings=$(jq -r '
        (if .remoteCache.signature == true then "SIGNATURE" else empty end),
        (if .envMode == "loose" then "LOOSE_ENV" else empty end),
        ([(.globalEnv // [])[], ((.tasks // .pipeline // {})[]?.env // [])[]] |
          (if index("CI") then "ENV_CI" else empty end),
          (if index("NODE_ENV") then "ENV_NODE_ENV" else empty end))
      ' "$turbo_cfg" 2>/dev/null | sort -u || true)
    fi
    while IFS= read -r finding; do
      case $finding in
        SIGNATURE)
          if [[ -z ${TURBO_REMOTE_CACHE_SIGNATURE_KEY:-} ]]; then
            lint_warnings+=("turbo.json enables remoteCache.signature=true, but TURBO_REMOTE_CACHE_SIGNATURE_KEY is unset in this shell (sandbox and CI must share the signing key)")
          else
            lint_warnings+=("turbo.json enables remoteCache.signature=true: ensure sandbox and CI share the exact same TURBO_REMOTE_CACHE_SIGNATURE_KEY")
          fi
          ;;
        ENV_CI)
          lint_warnings+=("turbo.json hashes CI in globalEnv/env: CI sets CI=true while sandboxes usually leave it unset, causing cross-environment cache misses")
          ;;
        ENV_NODE_ENV)
          lint_warnings+=("turbo.json hashes NODE_ENV in globalEnv/env: ensure NODE_ENV matches between sandbox and CI")
          ;;
        LOOSE_ENV)
          lint_warnings+=("turbo.json uses envMode=loose: ambient environment variables can bust remote cache keys; prefer strict mode")
          ;;
      esac
    done <<<"$lint_findings"
  fi

  turbo_ignored=0
  if [[ -n $git_root ]] && command -v git >/dev/null 2>&1; then
    if git -C "$dir_abs" check-ignore -q .turbo 2>/dev/null; then
      turbo_ignored=1
    fi
  elif [[ -r $dir_abs/.gitignore ]] && grep -Eq '^[[:space:]]*/?\.turbo(/|\*)?[[:space:]]*$' "$dir_abs/.gitignore" 2>/dev/null; then
    turbo_ignored=1
  fi
  if ((turbo_ignored == 0)); then
    lint_warnings+=(".turbo is not ignored in .gitignore: Turbo run summaries/logs can enter task inputs and bust cache keys")
  fi
fi

# 2b. Rust
has_rust=0
if [[ -n $(find "$dir_abs" -maxdepth 3 \( -name node_modules -o -name .git -o -name target \) -prune -o -name Cargo.toml -type f -print -quit 2>/dev/null) ]]; then
  has_rust=1
fi
if ((has_rust)); then
  if [[ ! -r $dir_abs/rust-toolchain.toml && ! -r $dir_abs/rust-toolchain ]]; then
    lint_warnings+=("Cargo.toml found without rust-toolchain.toml: unpinned rustc versions can drift between sandbox and CI")
  fi
  if ! command -v sccache >/dev/null 2>&1; then
    lint_warnings+=("Cargo.toml found, but sccache is not on PATH (install with install-sandbox.sh --rust)")
  elif [[ -z ${RUSTC_WRAPPER:-} && -z $sess_rustc_wrapper ]]; then
    lint_warnings+=("Cargo.toml found, but RUSTC_WRAPPER is not set (source your ci-cache env file)")
  fi
fi

# 2c. Go
has_go=0
if [[ -n $(find "$dir_abs" -maxdepth 3 \( -name node_modules -o -name .git -o -name target \) -prune -o -name go.mod -type f -print -quit 2>/dev/null) ]]; then
  has_go=1
fi
if ((has_go)); then
  if command -v go >/dev/null 2>&1; then
    go_ver=$(GOTOOLCHAIN=local go version 2>/dev/null | sed -nE 's/^go version go([0-9]+)\.([0-9]+).*/\1 \2/p' || true)
    if [[ $go_ver =~ ^([0-9]+)[[:space:]]([0-9]+)$ ]]; then
      if ((BASH_REMATCH[1] < 1 || (BASH_REMATCH[1] == 1 && BASH_REMATCH[2] < 24))); then
        lint_warnings+=("Go ${BASH_REMATCH[1]}.${BASH_REMATCH[2]} is older than 1.24: GOCACHEPROG requires Go 1.24+")
      fi
    fi
    eff_goflags=${GOFLAGS:-$sess_goflags}
    if [[ -z $eff_goflags ]]; then
      eff_goflags=$(GOTOOLCHAIN=local go env GOFLAGS 2>/dev/null || true)
    fi
    case " $eff_goflags " in
      *" -trimpath "*) ;;
      *) lint_warnings+=("GOFLAGS does not include -trimpath: differing checkout paths between sandbox and CI will bust Go cache keys") ;;
    esac
  else
    lint_warnings+=("go.mod found, but go is not on PATH")
  fi
  if ! command -v ci-cache-go >/dev/null 2>&1 && [[ ! -x ${HOME:-}/.local/bin/ci-cache-go ]]; then
    lint_warnings+=("go.mod found, but ci-cache-go is not installed (install with install-sandbox.sh --go)")
  fi
fi

# --- 3. Live parity diff against GET /v1/fingerprint ---------------------------------
parity_status="skipped"
parity_source=""
parity_kind=""
parity_last_modified=""
parity_keys=0
parity_checks=0
parity_infos=0
diff_classes=()
diff_items=()
diff_sandboxes=()
diff_cis=()
diff_hints=()

if [[ -n $sess_url && -n $sess_token && -r $fp_script && -r $diff_script ]]; then
  fp_code=$(printf 'Authorization: Bearer %s\n' "$sess_token" |
    curl -sS --connect-timeout 3 --max-time 5 -D "$work/fp.hdr" -H @- -o "$work/ci.txt" -w '%{http_code}' "$sess_url/v1/fingerprint" 2>/dev/null) || fp_code=000
  case $fp_code in
    200)
      parity_source=$(awk -F: 'tolower($1)=="x-fingerprint-source" { v=$2; gsub(/^[ \t\r]+|[ \t\r]+$/, "", v); print v; exit }' "$work/fp.hdr" 2>/dev/null || true)
      parity_kind=$(awk -F: 'tolower($1)=="x-fingerprint-kind" { v=$2; gsub(/^[ \t\r]+|[ \t\r]+$/, "", v); print v; exit }' "$work/fp.hdr" 2>/dev/null || true)
      parity_last_modified=$(awk -F: 'tolower($1)=="last-modified" { i=index($0,":"); v=substr($0,i+1); gsub(/^[ \t\r]+|[ \t\r]+$/, "", v); print v; exit }' "$work/fp.hdr" 2>/dev/null || true)
      parity_source=$(sanitize "${parity_source:-unknown}")
      parity_kind=$(sanitize "${parity_kind:-ci}")
      parity_last_modified=$(sanitize "${parity_last_modified:-}")

      # Generate local sandbox fingerprint in the checkout with session env loaded.
      local_ok=0
      if ((env_readable)); then
        # shellcheck source=/dev/null
        if (export CI_CACHE_NO_REFRESH=1 _CI_CACHE_HOOK_ACTIVE=1 && set -a && . "$env_file" && set +a && cd "$dir_abs" && bash "$fp_script") >"$work/sandbox.txt" 2>/dev/null && [[ -s $work/sandbox.txt ]]; then
          local_ok=1
        fi
      else
        if (cd "$dir_abs" && bash "$fp_script") >"$work/sandbox.txt" 2>/dev/null && [[ -s $work/sandbox.txt ]]; then
          local_ok=1
        fi
      fi

      if ((local_ok)); then
        diff_out=""
        diff_rc=0
        diff_out=$(FP_FORMAT=tsv bash "$diff_script" "$work/sandbox.txt" "$work/ci.txt" 2>/dev/null) || diff_rc=$?
        if ((diff_rc <= 1)); then
          while IFS=$'\t' read -r c item sb ci_val; do
            [[ -n ${c:-} ]] || continue
            c=$(sanitize "$c")
            item=$(sanitize "$item")
            sb=$(sanitize "$sb")
            ci_val=$(sanitize "$ci_val")
            case $c in
              KEY) parity_keys=$((parity_keys + 1)) ;;
              check) parity_checks=$((parity_checks + 1)) ;;
              *) parity_infos=$((parity_infos + 1)) ;;
            esac
            diff_classes+=("$c")
            diff_items+=("$item")
            diff_sandboxes+=("$sb")
            diff_cis+=("$ci_val")
            diff_hints+=("$(hint_for_item "$item")")
          done <<<"$diff_out"
          if ((parity_keys > 0)); then
            parity_status="mismatch"
          else
            parity_status="match"
          fi
        else
          parity_status="error"
        fi
      else
        parity_status="error"
      fi
      ;;
    404)
      parity_status="none"
      ;;
    *)
      parity_status="error"
      ;;
  esac
fi

# --- 4. Optional sanitized Turbo digest upload (--upload-turbo) ---------------------
turbo_upload_status="skipped"
turbo_upload_tasks=0
turbo_upload_http=0
turbo_upload_note=""

build_sanitized_turbo_digest() { # <repo_dir> <out_file> <json files...>
  local repo_dir=$1 out_file=$2
  shift 2
  local scm_sha=""
  if command -v git >/dev/null 2>&1 && git -C "$repo_dir" rev-parse --verify -q HEAD >/dev/null 2>&1; then
    scm_sha=$(git -C "$repo_dir" rev-parse HEAD 2>/dev/null || true)
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$scm_sha" "$out_file" "$@" <<'PY'
import hashlib, json, re, sys

git_sha = sys.argv[1] or None
out_file = sys.argv[2]
files = sys.argv[3:]

SECRET_RE = re.compile(r"token|key|secret|passw|credential|auth|cookie|private|dsn", re.I)
HEX_RE = re.compile(r"^[0-9a-fA-F]+$")

def sha16(s):
    return hashlib.sha256(s.encode("utf-8", errors="replace")).hexdigest()[:16]

def short_hash(v):
    if not isinstance(v, str) or v == "":
        return ""
    if HEX_RE.match(v):
        return v[:16].lower()
    return sha16(v)

def sanitize_env(items):
    out = {}
    if not isinstance(items, list):
        return out
    for raw in items:
        if not isinstance(raw, str) or "=" not in raw:
            continue
        name, val = raw.split("=", 1)
        if not name:
            continue
        if SECRET_RE.search(name):
            out[name] = "<redacted-set>" if val != "" else ""
        else:
            out[name] = sha16(val) if val != "" else ""
    return dict(sorted(out.items()))

def dur(e):
    d = int((e or {}).get("endTime") or 0) - int((e or {}).get("startTime") or 0)
    return d if d > 0 else 0

runs = []
for f in files:
    try:
        with open(f, encoding="utf-8") as fp:
            runs.append(json.load(fp))
    except Exception:
        continue
runs.sort(key=lambda r: int((r.get("execution") or {}).get("startTime") or 0))
if not runs:
    sys.exit(1)

latest = runs[-1]
gci = latest.get("globalCacheInputs") or {}
genv = gci.get("environmentVariables") or {}
gfiles_raw = gci.get("files") if isinstance(gci.get("files"), dict) else {}
gfiles = {str(k): short_hash(str(v)) for k, v in sorted(gfiles_raw.items()) if isinstance(k, str)}
global_env_cfg = sanitize_env(genv.get("configured"))
global_env_inf = sanitize_env(genv.get("inferred"))
raw_global_hash = latest.get("globalHash") or gci.get("globalHash") or ""
if raw_global_hash:
    global_hash = short_hash(str(raw_global_hash))
else:
    canon = json.dumps({
        "ext": short_hash(gci.get("hashOfExternalDependencies") or ""),
        "int": short_hash(gci.get("hashOfInternalDependencies") or ""),
        "files": gfiles,
        "cfg": global_env_cfg,
        "inf": global_env_inf,
    }, sort_keys=True, separators=(",", ":"))
    global_hash = sha16(canon)

scm_from_run = None
scm_obj = latest.get("scmState") or latest.get("scm")
if isinstance(scm_obj, dict) and isinstance(scm_obj.get("sha"), str) and scm_obj.get("sha"):
    scm_from_run = scm_obj["sha"][:40]

tasks = {}
for run in runs:
    for t in (run.get("tasks") or []):
        if not isinstance(t, dict):
            continue
        tid = t.get("taskId")
        if not isinstance(tid, str) or not tid:
            continue
        cache = t.get("cache") or {}
        status = cache.get("status")
        if status not in ("HIT", "MISS"):
            status = "UNKNOWN"
        source = None
        if status == "HIT":
            if cache.get("source") == "REMOTE" or (cache.get("remote") is True and cache.get("local") is not True):
                source = "REMOTE"
            else:
                source = "LOCAL"
        rtd = t.get("resolvedTaskDefinition") or {}
        cacheable = rtd.get("cache") is not False
        inputs = t.get("inputs") if isinstance(t.get("inputs"), dict) else {}
        inputs_hash = sha16("\n".join(f"{k}={inputs[k]}" for k in sorted(inputs.keys()))) if inputs else ""
        tenv = t.get("environmentVariables") or {}
        deps = sorted({str(d) for d in (t.get("dependencies") or []) if isinstance(d, str) and d})
        tasks[tid] = {
            "hash": str(t.get("hash") or "")[:32],
            "status": status,
            "source": source,
            "cacheable": cacheable,
            "durationMs": dur(t.get("execution")),
            "hashOfExternalDependencies": short_hash(t.get("hashOfExternalDependencies") or ""),
            "inputsHash": inputs_hash,
            "inputsCount": len(inputs),
            "dependencies": deps,
            "framework": str(t.get("framework") or "")[:64],
            "envConfigured": sanitize_env(tenv.get("configured")),
            "envInferred": sanitize_env(tenv.get("inferred")),
        }

digest = {
    "v": 1,
    "turboVersion": str(latest.get("turboVersion") or "")[:32],
    "envMode": str(latest.get("envMode") or "")[:16],
    "frameworkInference": latest.get("frameworkInference") if isinstance(latest.get("frameworkInference"), bool) else None,
    "scmSha": scm_from_run or git_sha,
    "global": {
        "hash": global_hash,
        "hashOfExternalDependencies": short_hash(gci.get("hashOfExternalDependencies") or ""),
        "hashOfInternalDependencies": short_hash(gci.get("hashOfInternalDependencies") or ""),
        "files": gfiles,
        "envConfigured": global_env_cfg,
        "envInferred": global_env_inf,
    },
    "tasks": dict(sorted(tasks.items())),
}

def encode(obj):
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=True).encode("utf-8")

payload = encode(digest)
MAX_BYTES = 60 * 1024
if len(payload) > MAX_BYTES and len(digest["global"]["files"]) > 64:
    digest["global"]["files"] = dict(list(digest["global"]["files"].items())[:64])
    payload = encode(digest)
if len(payload) > MAX_BYTES:
    ordered = sorted(digest["tasks"].items(), key=lambda kv: (-kv[1]["durationMs"], kv[0]))
    kept = {}
    for tid, info in ordered:
        kept[tid] = info
        digest["tasks"] = kept
        if len(encode(digest)) > MAX_BYTES:
            del kept[tid]
            break
    digest["tasks"] = dict(sorted(kept.items()))
    payload = encode(digest)

with open(out_file, "wb") as fp:
    fp.write(payload)
print(len(digest["tasks"]))
PY
  elif command -v node >/dev/null 2>&1; then
    node - "$scm_sha" "$out_file" "$@" <<'JS'
const crypto = require("node:crypto");
const fs = require("node:fs");

const gitSha = process.argv[2] || null;
const outFile = process.argv[3];
const files = process.argv.slice(4);
const SECRET_RE = /token|key|secret|passw|credential|auth|cookie|private|dsn/i;
const HEX_RE = /^[0-9a-fA-F]+$/;

const sha16 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 16);
const shortHash = (v) => (typeof v !== "string" || v === "" ? "" : HEX_RE.test(v) ? v.slice(0, 16).toLowerCase() : sha16(v));
const sanitizeEnv = (items) => {
  const out = {};
  if (!Array.isArray(items)) return out;
  for (const raw of items) {
    if (typeof raw !== "string") continue;
    const eq = raw.indexOf("=");
    if (eq <= 0) continue;
    const name = raw.slice(0, eq);
    const val = raw.slice(eq + 1);
    out[name] = SECRET_RE.test(name) ? (val !== "" ? "<redacted-set>" : "") : (val !== "" ? sha16(val) : "");
  }
  return Object.fromEntries(Object.keys(out).sort().map((k) => [k, out[k]]));
};
const dur = (e) => {
  const d = Number(e?.endTime || 0) - Number(e?.startTime || 0);
  return d > 0 ? d : 0;
};

const runs = [];
for (const f of files) {
  try { runs.push(JSON.parse(fs.readFileSync(f, "utf8"))); } catch {}
}
runs.sort((a, b) => Number(a?.execution?.startTime || 0) - Number(b?.execution?.startTime || 0));
if (runs.length === 0) process.exit(1);

const latest = runs[runs.length - 1];
const gci = latest.globalCacheInputs || {};
const genv = gci.environmentVariables || {};
const gfilesRaw = gci.files && typeof gci.files === "object" ? gci.files : {};
const gfiles = Object.fromEntries(Object.keys(gfilesRaw).sort().map((k) => [k, shortHash(String(gfilesRaw[k]))]));
const globalEnvCfg = sanitizeEnv(genv.configured);
const globalEnvInf = sanitizeEnv(genv.inferred);
const rawGlobalHash = latest.globalHash || gci.globalHash || "";
const globalHash = rawGlobalHash
  ? shortHash(String(rawGlobalHash))
  : sha16(JSON.stringify({
      ext: shortHash(gci.hashOfExternalDependencies || ""),
      int: shortHash(gci.hashOfInternalDependencies || ""),
      files: gfiles,
      cfg: globalEnvCfg,
      inf: globalEnvInf,
    }));

const scmObj = latest.scmState || latest.scm;
const scmFromRun = scmObj && typeof scmObj.sha === "string" && scmObj.sha ? scmObj.sha.slice(0, 40) : null;

const tasks = {};
for (const run of runs) {
  for (const t of run.tasks || []) {
    if (!t || typeof t !== "object" || typeof t.taskId !== "string" || !t.taskId) continue;
    const cache = t.cache || {};
    const status = cache.status === "HIT" || cache.status === "MISS" ? cache.status : "UNKNOWN";
    let source = null;
    if (status === "HIT") {
      source = cache.source === "REMOTE" || (cache.remote === true && cache.local !== true) ? "REMOTE" : "LOCAL";
    }
    const cacheable = t.resolvedTaskDefinition?.cache !== false;
    const inputs = t.inputs && typeof t.inputs === "object" ? t.inputs : {};
    const inputKeys = Object.keys(inputs).sort();
    const inputsHash = inputKeys.length > 0 ? sha16(inputKeys.map((k) => `${k}=${inputs[k]}`).join("\n")) : "";
    const tenv = t.environmentVariables || {};
    const deps = [...new Set((t.dependencies || []).filter((d) => typeof d === "string" && d))].sort();
    tasks[t.taskId] = {
      hash: String(t.hash || "").slice(0, 32),
      status,
      source,
      cacheable,
      durationMs: dur(t.execution),
      hashOfExternalDependencies: shortHash(t.hashOfExternalDependencies || ""),
      inputsHash,
      inputsCount: inputKeys.length,
      dependencies: deps,
      framework: String(t.framework || "").slice(0, 64),
      envConfigured: sanitizeEnv(tenv.configured),
      envInferred: sanitizeEnv(tenv.inferred),
    };
  }
}

const digest = {
  v: 1,
  turboVersion: String(latest.turboVersion || "").slice(0, 32),
  envMode: String(latest.envMode || "").slice(0, 16),
  frameworkInference: typeof latest.frameworkInference === "boolean" ? latest.frameworkInference : null,
  scmSha: scmFromRun || gitSha,
  global: {
    hash: globalHash,
    hashOfExternalDependencies: shortHash(gci.hashOfExternalDependencies || ""),
    hashOfInternalDependencies: shortHash(gci.hashOfInternalDependencies || ""),
    files: gfiles,
    envConfigured: globalEnvCfg,
    envInferred: globalEnvInf,
  },
  tasks: Object.fromEntries(Object.keys(tasks).sort().map((k) => [k, tasks[k]])),
};

const MAX_BYTES = 60 * 1024;
let payload = Buffer.from(JSON.stringify(digest), "utf8");
if (payload.byteLength > MAX_BYTES && Object.keys(digest.global.files).length > 64) {
  digest.global.files = Object.fromEntries(Object.entries(digest.global.files).slice(0, 64));
  payload = Buffer.from(JSON.stringify(digest), "utf8");
}
if (payload.byteLength > MAX_BYTES) {
  const ordered = Object.entries(digest.tasks).sort((a, b) => (b[1].durationMs - a[1].durationMs) || a[0].localeCompare(b[0]));
  const kept = {};
  for (const [tid, info] of ordered) {
    kept[tid] = info;
    digest.tasks = kept;
    if (Buffer.byteLength(JSON.stringify(digest), "utf8") > MAX_BYTES) {
      delete kept[tid];
      break;
    }
  }
  digest.tasks = Object.fromEntries(Object.keys(kept).sort().map((k) => [k, kept[k]]));
  payload = Buffer.from(JSON.stringify(digest), "utf8");
}
fs.writeFileSync(outFile, payload);
console.log(Object.keys(digest.tasks).length);
JS
  else
    return 1
  fi
}

if ((upload_turbo)); then
  if [[ -z $sess_url || -z $sess_token ]]; then
    turbo_upload_status="error"
    turbo_upload_note="no active session URL/token"
  else
    turbo_run_files=()
    while IFS= read -r tf; do
      [[ -n $tf ]] && turbo_run_files+=("$tf")
    done < <(
      find "$dir_abs" -maxdepth 4 \
        \( -path '*/node_modules' -o -path '*/.git' -o -path '*/target' \) -prune \
        -o -path '*/.turbo/runs/*.json' -type f -print 2>/dev/null | sort
    )
    if ((${#turbo_run_files[@]} == 0)); then
      turbo_upload_status="none"
      turbo_upload_note="no .turbo/runs/*.json summaries found (run turbo with --summarize or TURBO_RUN_SUMMARY=true)"
    else
      digest_out="$work/turbo-digest.json"
      if task_count=$(build_sanitized_turbo_digest "$dir_abs" "$digest_out" "${turbo_run_files[@]}" 2>/dev/null) && [[ -s $digest_out ]]; then
        [[ $task_count =~ ^[0-9]+$ ]] && turbo_upload_tasks=$task_count
        # Refuse to upload if any credential or Worker URL appears anywhere in the payload.
        cred_leak=0
        if grep -qF -- "$sess_token" "$digest_out" 2>/dev/null ||
           grep -qF -- "$sess_url" "$digest_out" 2>/dev/null ||
           grep -qE '(sk|rk)_[A-Za-z0-9_-]+' "$digest_out" 2>/dev/null; then
          cred_leak=1
        fi
        if [[ -n ${CI_CACHE_SANDBOX_KEY:-} ]] && grep -qF -- "$CI_CACHE_SANDBOX_KEY" "$digest_out" 2>/dev/null; then
          cred_leak=1
        fi
        if ((cred_leak)); then
          turbo_upload_status="refused"
          turbo_upload_note="refused to upload turbo digest: credential detected in payload"
        else
          tu_code=$(printf 'Authorization: Bearer %s\n' "$sess_token" |
            curl -sS --connect-timeout 5 --max-time 8 -X PUT \
              -H @- -H 'content-type: application/json; charset=utf-8' --data-binary "@$digest_out" \
              -o /dev/null -w '%{http_code}' "$sess_url/v1/fingerprint/turbo" 2>/dev/null) || tu_code=000
          [[ $tu_code =~ ^[0-9]+$ ]] || tu_code=000
          turbo_upload_http=$tu_code
          if [[ $tu_code == 204 ]]; then
            turbo_upload_status="uploaded"
          else
            turbo_upload_status="error"
            turbo_upload_note="PUT /v1/fingerprint/turbo returned HTTP $tu_code"
          fi
        fi
      else
        turbo_upload_status="error"
        turbo_upload_note="could not parse .turbo/runs/*.json summaries"
      fi
    fi
  fi
fi

overall_ok=1
if ((session_ok == 0 || parity_keys > 0)); then
  overall_ok=0
fi

# --- Output --------------------------------------------------------------------------
if ((json_mode)); then
  printf '{\n'
  printf '  "ok": %s,\n' "$( ((overall_ok)) && echo true || echo false )"
  printf '  "repo": %s,\n' "$(json_escape "$(sanitize "$dir_abs")")"
  printf '  "session": {\n'
  printf '    "ok": %s,\n' "$( ((session_ok)) && echo true || echo false )"
  printf '    "envFile": %s,\n' "$(json_escape "$(sanitize "$env_file")")"
  printf '    "mode": %s,\n' "$( [[ -n $env_mode ]] && json_escape "$env_mode" || echo null )"
  printf '    "branch": %s,\n' "$( [[ -n $cur_branch ]] && json_escape "$(sanitize "$cur_branch")" || echo null )"
  printf '    "sessionBranch": %s,\n' "$( [[ -n $sess_branch ]] && json_escape "$(sanitize "$sess_branch")" || echo null )"
  printf '    "repo": %s,\n' "$( [[ -n $sess_repo ]] && json_escape "$(sanitize "$sess_repo")" || echo null )"
  printf '    "expiresInSeconds": %s,\n' "$( ((has_exp)) && printf '%d' "$expires_in" || echo null )"
  printf '    "probeStatus": %d,\n' "$probe_status"
  printf '    "issues": ['
  for ((i = 0; i < ${#session_issues[@]}; i++)); do
    ((i > 0)) && printf ', '
    json_escape "$(sanitize "${session_issues[i]}")"
  done
  printf '],\n'
  printf '    "warnings": ['
  for ((i = 0; i < ${#session_warnings[@]}; i++)); do
    ((i > 0)) && printf ', '
    json_escape "$(sanitize "${session_warnings[i]}")"
  done
  printf ']\n'
  printf '  },\n'
  printf '  "lint": {\n'
  printf '    "warnings": ['
  for ((i = 0; i < ${#lint_warnings[@]}; i++)); do
    ((i > 0)) && printf ', '
    json_escape "$(sanitize "${lint_warnings[i]}")"
  done
  printf ']\n'
  printf '  },\n'
  printf '  "parity": {\n'
  printf '    "status": %s,\n' "$(json_escape "$parity_status")"
  printf '    "source": %s,\n' "$( [[ -n $parity_source ]] && json_escape "$parity_source" || echo null )"
  printf '    "kind": %s,\n' "$( [[ -n $parity_kind ]] && json_escape "$parity_kind" || echo null )"
  printf '    "lastModified": %s,\n' "$( [[ -n $parity_last_modified ]] && json_escape "$parity_last_modified" || echo null )"
  printf '    "keys": %d,\n' "$parity_keys"
  printf '    "checks": %d,\n' "$parity_checks"
  printf '    "infos": %d,\n' "$parity_infos"
  printf '    "differences": ['
  for ((i = 0; i < ${#diff_items[@]}; i++)); do
    ((i > 0)) && printf ','
    printf '\n      {"class": %s, "item": %s, "sandbox": %s, "ci": %s, "hint": %s}' \
      "$(json_escape "${diff_classes[i]}")" \
      "$(json_escape "${diff_items[i]}")" \
      "$(json_escape "${diff_sandboxes[i]}")" \
      "$(json_escape "${diff_cis[i]}")" \
      "$(json_escape "${diff_hints[i]}")"
  done
  if ((${#diff_items[@]} > 0)); then printf '\n    '; fi
  printf ']\n'
  if ((upload_turbo)); then
    printf '  },\n'
    printf '  "turboUpload": {\n'
    printf '    "status": %s,\n' "$(json_escape "$turbo_upload_status")"
    printf '    "tasks": %d,\n' "$turbo_upload_tasks"
    printf '    "httpStatus": %d,\n' "$turbo_upload_http"
    printf '    "note": %s\n' "$( [[ -n $turbo_upload_note ]] && json_escape "$(sanitize "$turbo_upload_note")" || echo null )"
    printf '  }\n'
  else
    printf '  }\n'
  fi
  printf '}\n'
else
  echo "== Session"
  echo "repo:           $(sanitize "$dir_abs")"
  echo "env file:       $(sanitize "${env_file:-(none)}")${env_mode:+ (mode $env_mode)}"
  if [[ -n $cur_branch ]]; then
    echo "git branch:     $(sanitize "$cur_branch")"
  elif ((is_detached)); then
    echo "git branch:     (detached HEAD)"
  fi
  if [[ -n $sess_branch ]]; then
    echo "session branch: $(sanitize "$sess_branch")${sess_repo:+ ($sess_repo)}"
  fi
  if ((has_exp)); then
    echo "expires in:     ${expires_in}s"
  fi
  if ((probe_status > 0)); then
    echo "worker probe:   HTTP $probe_status"
  fi
  if ((session_ok)); then
    echo "status:         OK"
  else
    echo "status:         UNHEALTHY"
  fi
  for msg in "${session_issues[@]}"; do
    echo "  ERROR: $(sanitize "$msg")"
  done
  for msg in "${session_warnings[@]}"; do
    echo "  WARN:  $(sanitize "$msg")"
  done

  echo
  echo "== Repo Lint"
  if ((${#lint_warnings[@]} == 0)); then
    echo "status:         OK (no static issues found)"
  else
    for msg in "${lint_warnings[@]}"; do
      echo "  WARN:  $(sanitize "$msg")"
    done
  fi

  echo
  echo "== Parity vs CI"
  case $parity_status in
    match)
      echo "status:         MATCH (0 KEY, $parity_checks check, $parity_infos info)"
      echo "source:         $parity_source${parity_last_modified:+ (Last-Modified: $parity_last_modified)}"
      ;;
    mismatch)
      echo "status:         MISMATCH ($parity_keys KEY, $parity_checks check, $parity_infos info)"
      echo "source:         $parity_source${parity_last_modified:+ (Last-Modified: $parity_last_modified)}"
      ;;
    none)
      echo "status:         NONE (no CI fingerprint uploaded yet for this branch or main)"
      ;;
    skipped)
      echo "status:         SKIPPED (no active session or fingerprint scripts)"
      ;;
    *)
      echo "status:         ERROR (could not fetch or diff CI fingerprint)"
      ;;
  esac

  if ((parity_keys > 0 || parity_checks > 0)); then
    echo
    printf '%-5s  %-30s  %-28s  %s\n' class item sandbox ci
    for ((i = 0; i < ${#diff_items[@]}; i++)); do
      [[ ${diff_classes[i]} == info ]] && continue
      printf '%-5s  %-30s  %-28s  %s\n' \
        "${diff_classes[i]}" "${diff_items[i]/|//}" "${diff_sandboxes[i]:0:40}" "${diff_cis[i]:0:40}"
    done
  fi
  if ((parity_keys > 0)); then
    echo
    echo "Remediation hints:"
    seen_hints=$'\n'
    for ((i = 0; i < ${#diff_items[@]}; i++)); do
      [[ ${diff_classes[i]} == KEY ]] || continue
      h=${diff_hints[i]}
      if [[ $seen_hints != *$'\n'"$h"$'\n'* ]]; then
        seen_hints+="$h"$'\n'
        echo "  - $h"
      fi
    done
  fi

  if ((upload_turbo)); then
    echo
    echo "== Turbo Digest Upload"
    echo "status:         $turbo_upload_status${turbo_upload_http:+ (HTTP $turbo_upload_http)}"
    echo "tasks:          $turbo_upload_tasks"
    if [[ -n $turbo_upload_note ]]; then
      echo "note:           $(sanitize "$turbo_upload_note")"
    fi
  fi
fi

if ((strict_mode && overall_ok == 0)); then
  exit 1
fi
exit 0
