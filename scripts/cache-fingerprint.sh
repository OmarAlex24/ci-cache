#!/usr/bin/env bash
# Prints everything that goes into the cache keys (path, user, toolchains, flags).
# Run it in a sandbox and in a CI step, save both outputs and compare them with
# `fingerprint-diff.sh`: every differing KEY line is a reason for the cache to miss.
#
#   Sandbox:  bash cache-fingerprint.sh > sandbox.txt
#   CI:       - run: bash cache-fingerprint.sh   (and copy the output from the log to ci.txt)
#   bash fingerprint-diff.sh sandbox.txt ci.txt
set -u

# Capture stdout first so WARNING lines on stderr never overwrite a tool's version; fall
# back to combined output only when stdout is empty (e.g. tools that write version to stderr).
v() {
  command -v "$1" >/dev/null 2>&1 || { echo "(not installed)"; return; }
  local out
  out=$("$@" 2>/dev/null | head -1)
  if [[ -z $out ]]; then
    out=$("$@" 2>&1 | head -1)
  fi
  printf '%s\n' "${out:-(not installed)}"
}

detect_libc() {
  local out="" ver=""
  if command -v ldd >/dev/null 2>&1; then
    out=$(ldd --version 2>&1 | head -2 || true)
    if printf '%s' "$out" | grep -qiE 'glibc|gnu libc'; then
      ver=$(printf '%s\n' "$out" | head -1 | sed -nE 's/.* ([0-9]+\.[0-9]+([.0-9]*)?).*/\1/p')
      if [[ -n $ver ]]; then echo "glibc $ver"; else echo "glibc"; fi
      return 0
    elif printf '%s' "$out" | grep -qi 'musl'; then
      ver=$(printf '%s\n' "$out" | sed -nE 's/^[Vv]ersion[[:space:]]+([0-9]+\.[0-9]+([.0-9]*)?).*/\1/p' | head -1)
      if [[ -n $ver ]]; then echo "musl $ver"; else echo "musl"; fi
      return 0
    fi
  fi
  if command -v getconf >/dev/null 2>&1; then
    out=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
    if [[ -n $out ]]; then echo "$out"; return 0; fi
  fi
  echo "(unknown)"
}

find_rust_toolchain_file() {
  local d=$PWD
  while :; do
    if [[ -r $d/rust-toolchain.toml ]]; then printf '%s\n' "$d/rust-toolchain.toml"; return 0; fi
    if [[ -r $d/rust-toolchain ]]; then printf '%s\n' "$d/rust-toolchain"; return 0; fi
    [[ $d == / || -z $d ]] && break
    d=${d%/*}
    [[ -n $d ]] || d=/
  done
  return 1
}

parse_rust_pin() {
  local file=$1 pin=""
  pin=$(sed -nE 's/^[[:space:]]*channel[[:space:]]*=[[:space:]]*["'\'']([^"'\'']+)["'\''].*/\1/p' "$file" | head -1)
  if [[ -z $pin && ${file##*/} == rust-toolchain ]]; then
    pin=$(sed -nE '/^[[:space:]]*(#|$)/d; s/^[[:space:]]+//; s/[[:space:]]+$//; p; q' "$file")
  fi
  printf '%s\n' "$pin"
}

# Never let rustc/cargo trigger a rustup toolchain download on non-Rust or fresh runners:
# when rustc is a rustup proxy and a toolchain pin is active, check the local toolchains
# directory on disk (via `rustup show home`, which never downloads) and invoke the installed
# binary directly, or report the missing pin without running rustc.
probe_rust() {
  rustc_out="(not installed)"
  rust_host=""
  cargo_out="(not installed)"
  local rustc_bin rustup_bin rustup_home tc_dir="" pin="" pin_file="" is_rustup=0 matched_tc="" cand=""

  rustc_bin=$(command -v rustc 2>/dev/null || true)
  rustup_bin=$(command -v rustup 2>/dev/null || true)
  if [[ -z $rustc_bin ]]; then
    cargo_out=$(v cargo -V)
    return 0
  fi

  if [[ -n $rustup_bin ]]; then
    if [[ $(dirname "$rustc_bin") == "$(dirname "$rustup_bin")" || $rustc_bin -ef $rustup_bin || $rustc_bin == "${CARGO_HOME:-$HOME/.cargo}/bin/rustc" ]]; then
      is_rustup=1
    fi
  fi

  if ((is_rustup)); then
    if [[ -n ${RUSTUP_TOOLCHAIN:-} ]]; then
      pin=$RUSTUP_TOOLCHAIN
    elif pin_file=$(find_rust_toolchain_file); then
      pin=$(parse_rust_pin "$pin_file")
    fi
    if [[ -n $pin ]]; then
      rustup_home=$(rustup show home 2>/dev/null || printf '%s' "${RUSTUP_HOME:-$HOME/.rustup}")
      tc_dir=$rustup_home/toolchains
      if [[ -d $tc_dir ]]; then
        if [[ -x $tc_dir/$pin/bin/rustc ]]; then
          matched_tc=$tc_dir/$pin
        else
          for cand in "$tc_dir/$pin"-*; do
            if [[ -x $cand/bin/rustc ]]; then
              matched_tc=$cand
              break
            fi
          done
        fi
      fi
      if [[ -n $matched_tc ]]; then
        rustc_out=$(v "$matched_tc/bin/rustc" -V)
        rust_host=$("$matched_tc/bin/rustc" -vV 2>/dev/null | awk '/host/ {print $2}')
        if [[ -x $matched_tc/bin/cargo ]]; then
          cargo_out=$(v "$matched_tc/bin/cargo" -V)
        else
          cargo_out=$(v cargo -V)
        fi
      else
        rustc_out="(not installed: rust-toolchain.toml pin missing)"
        rust_host=""
        cargo_out="(not installed: rust-toolchain.toml pin missing)"
      fi
      return 0
    fi
  fi

  rustc_out=$(v rustc -V)
  rust_host=$(rustc -vV 2>/dev/null | awk '/host/ {print $2}')
  cargo_out=$(v cargo -V)
}

# Exact environment variable names declared in root turbo.json / turbo.jsonc globalEnv or tasks.*.env.
extract_turbo_env_names() {
  local cfg_file=""
  if [[ -r turbo.json ]]; then
    cfg_file=turbo.json
  elif [[ -r turbo.jsonc ]]; then
    cfg_file=turbo.jsonc
  else
    return 0
  fi

  if command -v node >/dev/null 2>&1; then
    # shellcheck disable=SC2016 # $1 is a JS RegExp replacement, not a shell variable
    node -e '
const fs = require("fs");
try {
  const raw = fs.readFileSync(process.argv[1], "utf8");
  const stripped = raw
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === "\"" ? m : ""))
    .replace(/,(\s*[}\]])/g, "$1");
  const cfg = JSON.parse(stripped);
  const names = new Set();
  const add = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const x of arr) {
      if (typeof x === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(x)) names.add(x);
    }
  };
  add(cfg.globalEnv);
  for (const map of [cfg.tasks, cfg.pipeline]) {
    if (map && typeof map === "object") {
      for (const task of Object.values(map)) {
        if (task && typeof task === "object") add(task.env);
      }
    }
  }
  for (const name of [...names].sort()) console.log(name);
} catch {}' "$cfg_file" 2>/dev/null
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, re, sys
try:
  raw = open(sys.argv[1], encoding="utf-8").read()
  stripped = re.sub(r"\"(?:\\.|[^\"\\])*\"|//[^\r\n]*|/\*[\s\S]*?\*/", lambda m: m.group(0) if m.group(0).startswith("\"") else "", raw)
  stripped = re.sub(r",(\s*[}\]])", r"\1", stripped)
  cfg = json.loads(stripped)
  names = set()
  def add(arr):
    if isinstance(arr, list):
      for x in arr:
        if isinstance(x, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", x):
          names.add(x)
  add(cfg.get("globalEnv"))
  for key in ("tasks", "pipeline"):
    m = cfg.get(key)
    if isinstance(m, dict):
      for task in m.values():
        if isinstance(task, dict):
          add(task.get("env"))
  for name in sorted(names):
    print(name)
except Exception:
  pass' "$cfg_file" 2>/dev/null
  elif command -v jq >/dev/null 2>&1; then
    jq -r '[(.globalEnv // [])[], ((.tasks // .pipeline // {})[]?.env // [])[]]
      | map(select(type == "string" and test("^[A-Za-z_][A-Za-z0-9_]*$")))
      | unique[]' "$cfg_file" 2>/dev/null || true
  fi
}

probe_docker() {
  docker_out="(not installed)"
  buildx_out="(not installed)"
  command -v docker >/dev/null 2>&1 || return 0
  if [[ -z ${DOCKER_HOST:-} && ! -S /var/run/docker.sock ]]; then
    docker_out="(daemon unavailable)"
  elif command -v timeout >/dev/null 2>&1; then
    docker_out=$(timeout 2 docker version --format '{{.Server.Version}}' 2>/dev/null | head -1)
    [[ -n $docker_out ]] || docker_out="(daemon unavailable)"
  else
    docker_out=$(docker version --format '{{.Server.Version}}' 2>/dev/null | head -1)
    [[ -n $docker_out ]] || docker_out="(daemon unavailable)"
  fi
  if command -v timeout >/dev/null 2>&1; then
    buildx_out=$(timeout 2 docker buildx version 2>/dev/null | head -1)
    if [[ -z $buildx_out ]]; then
      buildx_out=$(timeout 2 docker buildx version 2>&1 | head -1)
    fi
    [[ -n $buildx_out ]] || buildx_out="(not installed)"
  else
    buildx_out=$(v docker buildx version)
  fi
}

fingerprint() {
  local os_name="unknown" mem_info="?"
  if [[ -r /etc/os-release ]]; then
    os_name=$(. /etc/os-release && echo "${PRETTY_NAME:-unknown}")
  else
    os_name=$(uname -s 2>/dev/null || echo "unknown")
  fi
  if [[ -r /proc/meminfo ]]; then
    mem_info=$(awk '/MemTotal/ {printf "%.1f GB", $2/1048576}' /proc/meminfo)
  fi

  echo "== machine"
  echo "user:         $(id -un) uid=$(id -u)"
  echo "HOME:         $HOME"
  echo "checkout:     $(pwd -P)"
  echo "os:           $os_name"
  echo "arch:         $(uname -m)"
  echo "kernel:       $(uname -r)"
  echo "libc:         $(detect_libc)"
  echo "vCPU / RAM:   $(nproc 2>/dev/null || echo '?') / $mem_info"

  echo "== rust"
  local rustc_out rust_host cargo_out toolchain_text
  probe_rust
  if [[ -r rust-toolchain.toml ]]; then
    toolchain_text=$(tr '\n' ' ' <rust-toolchain.toml)
  else
    toolchain_text='(no rust-toolchain.toml)'
  fi
  echo "rustc:        $rustc_out"
  echo "host:         $rust_host"
  echo "cargo:        $cargo_out"
  echo "sccache:      $(v sccache --version)"
  echo "toolchain:    $toolchain_text"
  echo "RUSTFLAGS:    ${RUSTFLAGS-}"
  echo "CARGO_INCREMENTAL: ${CARGO_INCREMENTAL-}"
  echo "CARGO_HOME:   ${CARGO_HOME:-$HOME/.cargo}"

  echo "== node"
  local node_ver node_major npm_ver pnpm_ver yarn_ver bun_ver pkg_mgr_decl engines_node pkg_mgr pm_name pm_raw pm_major turbo_json turbo_ver
  node_ver=$(v node -v)
  node_major="(not installed)"
  if [[ $node_ver =~ ^(v[0-9]+) ]]; then
    node_major=${BASH_REMATCH[1]}
  fi
  npm_ver=$(v npm -v)
  pnpm_ver=$(v pnpm -v)
  yarn_ver=$(v yarn -v)
  bun_ver=$(v bun -v)

  pkg_mgr_decl=""
  engines_node=""
  if [[ -r package.json ]]; then
    if command -v jq >/dev/null 2>&1; then
      {
        IFS= read -r pkg_mgr_decl || true
        IFS= read -r engines_node || true
      } < <(jq -r '[((.packageManager | strings) // ""), ((.engines | objects | .node | strings) // "")][]' package.json 2>/dev/null)
    elif command -v node >/dev/null 2>&1; then
      {
        IFS= read -r pkg_mgr_decl || true
        IFS= read -r engines_node || true
      } < <(node -e 'const fs=require("fs");try{const p=JSON.parse(fs.readFileSync("package.json","utf8"));console.log(typeof p.packageManager==="string"?p.packageManager:"");console.log(p.engines&&typeof p.engines.node==="string"?p.engines.node:"");}catch{}' 2>/dev/null)
    elif command -v python3 >/dev/null 2>&1; then
      {
        IFS= read -r pkg_mgr_decl || true
        IFS= read -r engines_node || true
      } < <(python3 -c 'import json
try:
 d=json.load(open("package.json"))
 print(d.get("packageManager") if isinstance(d.get("packageManager"),str) else "")
 e=d.get("engines")
 print(e.get("node") if isinstance(e,dict) and isinstance(e.get("node"),str) else "")
except Exception: pass' 2>/dev/null)
    fi
  fi

  pkg_mgr="(none)"
  pm_name=""
  if [[ -n $pkg_mgr_decl ]]; then
    pkg_mgr=$pkg_mgr_decl
    pm_name=${pkg_mgr_decl%%@*}
  elif [[ -f pnpm-lock.yaml ]]; then
    pkg_mgr=pnpm; pm_name=pnpm
  elif [[ -f yarn.lock ]]; then
    pkg_mgr=yarn; pm_name=yarn
  elif [[ -f bun.lock || -f bun.lockb ]]; then
    pkg_mgr=bun; pm_name=bun
  elif [[ -f package-lock.json || -f npm-shrinkwrap.json ]]; then
    pkg_mgr=npm; pm_name=npm
  fi

  pm_major="(none)"
  if [[ -n $pm_name ]]; then
    pm_raw=""
    case $pm_name in
      pnpm) pm_raw=$pnpm_ver ;;
      npm)  pm_raw=$npm_ver ;;
      yarn) pm_raw=$yarn_ver ;;
      bun)  pm_raw=$bun_ver ;;
    esac
    if [[ $pm_raw =~ ^v?([0-9]+) ]]; then
      pm_major="${pm_name}@${BASH_REMATCH[1]}"
    else
      pm_major="${pm_name}@(not installed)"
    fi
  fi

  turbo_json="absent"
  if [[ -f turbo.json || -f turbo.jsonc ]]; then
    turbo_json="present"
  elif [[ -n $(find . -maxdepth 3 \( -name node_modules -o -name .git -o -name target \) -prune -o \( -name turbo.json -o -name turbo.jsonc \) -type f -print -quit 2>/dev/null) ]]; then
    turbo_json="present"
  fi

  turbo_ver="(not installed)"
  if [[ -x ./node_modules/.bin/turbo ]]; then
    turbo_ver=$(v ./node_modules/.bin/turbo --version)
  elif command -v turbo >/dev/null 2>&1; then
    turbo_ver=$(v turbo --version)
  fi

  echo "node:         $node_ver"
  echo "node_major:   $node_major"
  echo "npm:          $npm_ver"
  echo "pnpm:         $pnpm_ver"
  echo "yarn:         $yarn_ver"
  echo "bun:          $bun_ver"
  echo "package_manager: $pkg_mgr"
  echo "pm_major:     $pm_major"
  echo "turbo.json:   $turbo_json"
  echo "turbo:        $turbo_ver"
  echo "pnpm store:   $(pnpm store path 2>/dev/null || echo '-')"
  if [[ -n $engines_node ]]; then
    echo "engines.node: $engines_node"
  fi

  echo "== go"
  local goos=- goarch=- goamd64=- goarm64=- goarm=- goriscv64=- goarch_level=- cgo_enabled=-
  local goexperiment=- goflags=- gomodcache=- goroot=- gocache=- gowork=- go_ver="(not installed)"
  if command -v go >/dev/null 2>&1; then
    go_ver=$(GOTOOLCHAIN=local v go version)
    {
      IFS= read -r goos || goos=-
      IFS= read -r goarch || goarch=-
      IFS= read -r goamd64 || goamd64=-
      IFS= read -r goarm64 || goarm64=-
      IFS= read -r goarm || goarm=-
      IFS= read -r goriscv64 || goriscv64=-
      IFS= read -r cgo_enabled || cgo_enabled=-
      IFS= read -r goexperiment || goexperiment=-
      IFS= read -r goflags || goflags=-
      IFS= read -r gomodcache || gomodcache=-
      IFS= read -r goroot || goroot=-
      IFS= read -r gocache || gocache=-
      IFS= read -r gowork || gowork=-
    } < <(GOTOOLCHAIN=local go env GOOS GOARCH GOAMD64 GOARM64 GOARM GORISCV64 CGO_ENABLED GOEXPERIMENT GOFLAGS GOMODCACHE GOROOT GOCACHE GOWORK 2>/dev/null)
    case $goarch in
      amd64) goarch_level=$goamd64 ;;
      arm64) goarch_level=$goarm64 ;;
      arm) goarch_level=$goarm ;;
      riscv64) goarch_level=$goriscv64 ;;
      *) goarch_level=- ;;
    esac
  fi
  echo "go:           $go_ver"
  echo "GOOS/GOARCH:  $goos/$goarch"
  echo "GOARCH_LEVEL: $goarch_level"
  echo "CGO_ENABLED:  $cgo_enabled"
  echo "GOEXPERIMENT: $goexperiment"
  echo "GOFLAGS:      $goflags"
  echo "GOMODCACHE:   $gomodcache"
  echo "GOROOT:       $goroot"
  echo "GOCACHE:      $gocache"
  echo "GOWORK:       $gowork"
  if [[ $cgo_enabled == 1 ]]; then echo "cc:           $(v cc --version)"; fi

  echo "== python"
  echo "python:       $(v python3 -V)"
  echo "uv:           $(v uv --version)"

  echo "== docker"
  local docker_out buildx_out
  probe_docker
  echo "docker:       $docker_out"
  echo "buildx:       $buildx_out"

  local turbo_env_lines="" te_name te_val
  while IFS= read -r te_name; do
    [[ -n $te_name ]] || continue
    case $te_name in
      SCCACHE_WEBDAV_ENDPOINT | TURBO_API | CI_CACHE_*) continue ;;
    esac
    te_val=${!te_name:-}
    [[ -n $te_val ]] || continue
    if printf '%s' "$te_name" | grep -qiE 'token|key|secret|passw|credential|auth'; then
      turbo_env_lines+="$te_name: <set>"$'\n'
    else
      te_val=${te_val%%$'\n'*}
      turbo_env_lines+="$te_name: $te_val"$'\n'
    fi
  done < <(extract_turbo_env_names)
  if [[ -n $turbo_env_lines ]]; then
    echo "== turbo_env"
    printf '%s' "$turbo_env_lines"
  fi

  echo "== variables that go into the keys"
  # Never secrets: drops every line whose name or value mentions a token, key, secret,
  # password, credential or auth, plus ci-cache endpoint URLs (kept secret on public repos);
  # sk_/rk_ values and user:password@ in URLs are redacted below.
  # ci-cache-env.sh uploads this output to the Worker (PUT /v1/fingerprint).
  {
    env | grep -E '^(CARGO_|RUST|SCCACHE_|TURBO_|GO(OS|ARCH|AMD64|ARM|ARM64|RISCV64|386|EXPERIMENT|FLAGS|MODCACHE|ROOT|PATH|CACHE|CACHEPROG|TOOLCHAIN|WORK|PROXY|PRIVATE|NOSUMDB|SUMDB|FIPS140)=|CGO_|CC=|CXX=|CFLAGS|CXXFLAGS|LDFLAGS|NODE_OPTIONS=|NODE_ENV=|CI=|NODE_VERSION=|TZ=|LANG=|LC_ALL=|FORCE_COLOR=|COREPACK_ENABLE_STRICT=)' |
      grep -viE 'token|key|secret|passw|credential|auth|^(SCCACHE_WEBDAV_ENDPOINT|TURBO_API|CI_CACHE_URL|CI_CACHE_GO_URL)=' || true
    if [[ -n ${TURBO_REMOTE_CACHE_SIGNATURE_KEY:-} ]]; then
      echo "TURBO_REMOTE_CACHE_SIGNATURE_KEY=<set>"
    fi
  } | LC_ALL=C sort
}

# Every line (RUSTFLAGS, GOFLAGS and turbo_env values too) goes through the redaction.
fingerprint | sed -E 's#://[^/@[:space:]]+@#://<redacted>@#g; s/(sk|rk)_[A-Za-z0-9_-]+/<redacted>/g'
