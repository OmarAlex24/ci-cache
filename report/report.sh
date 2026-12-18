#!/usr/bin/env bash
# Step of report/action.yml: writes a ci-cache table to the job summary
# ($GITHUB_STEP_SUMMARY) at the end of the job:
#   - the session's tier and branch (inputs, or what the setup action left in
#     $RUNNER_TEMP/ci-cache/session);
#   - sccache hits, misses, hit rate, average hit-read latency, timeouts/errors, and an
#     estimate of the compile time the hits saved;
#   - Turbo tasks from cache vs executed (remote vs local, wall duration, timeSaved,
#     remote restore overhead), plus a per-task-family breakdown table and red-flag callouts;
#   - Go (ci-cache-go) and Archive cache stats;
#   - the sandbox vs CI fingerprint comparison, plus a late-job toolchain drift check if
#     toolchains changed after ci-cache/setup;
#   - one secret-free machine-readable `ci-cache metrics:` line for job-durations.sh.
#
# It never fails the job: every problem becomes a row that says so, and it always exits 0.
# It never prints sccache's cache location (with WebDAV it is the Worker's URL) or tokens.
set -uo pipefail
tmp_files=()
cleanup() {
  if ((${#tmp_files[@]} > 0)); then rm -f "${tmp_files[@]}" 2>/dev/null || true; fi
  exit 0
}
trap cleanup EXIT

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
scripts=${CI_CACHE_SCRIPTS:-$here/../scripts}
state=${RUNNER_TEMP:+$RUNNER_TEMP/ci-cache}

# Value of `name=` in a key=value state file.
state_value() { # <file> <name>
  [[ -r $1 ]] || return 0
  sed -n "s/^$2=//p" "$1" | head -1
}

# Workflow-command data: %, CR and LF must be escaped.
command_data() {
  local s=$1
  s=${s//'%'/'%25'}
  s=${s//$'\r'/'%0D'}
  s=${s//$'\n'/'%0A'}
  printf '%s' "$s"
}

# A markdown cell from text we don't control (branch names, task names, remote fingerprints).
md() {
  local s=${1:0:200}
  s=${s//'&'/'&amp;'}
  s=${s//'<'/'&lt;'}
  s=${s//'>'/'&gt;'}
  s=${s//'|'/'&#124;'}
  s=${s//'`'/'&#96;'}
  s=${s//'['/'&#91;'}
  s=${s//']'/'&#93;'}
  printf '%s' "$s"
}

# Extracts one normalized value from a fingerprint file (`== section` / `label: value`).
fp_field() { # <file> <section> <label>
  awk -v want_sec="$2" -v want_lbl="$3" '
    /^== / { sec = substr($0, 4); next }
    sec == want_sec {
      i = index($0, ":"); if (!i) next
      lbl = substr($0, 1, i - 1)
      if (lbl != want_lbl) next
      v = substr($0, i + 1)
      sub(/^[ \t]+/, "", v); sub(/[ \t]+$/, "", v)
      if (v == "(no instalado)") v = "(not installed)"
      print v
      exit
    }' "$1" 2>/dev/null
}

# `hits misses compilations compile_ms hit_read_ms timeouts read_errors write_errors`
# from sccache's JSON stats.
sccache_counts() { # <json file>
  if command -v jq >/dev/null 2>&1; then
    jq -r '.stats | def ms(d): ((d.secs // 0) * 1000 + (d.nanos // 0) / 1000000 | floor);
      [([.cache_hits.counts[]?] | add // 0), ([.cache_misses.counts[]?] | add // 0),
       (.compilations // 0), ms(.compiler_write_duration // {}), ms(.cache_read_hit_duration // {}),
       (.cache_timeouts // 0), (.cache_read_errors // 0), (.cache_write_errors // 0)] | @tsv' "$1"
  else
    python3 -c '
import json, sys
s = json.load(open(sys.argv[1]))["stats"]
ms = lambda d: int((d or {}).get("secs", 0) * 1000 + (d or {}).get("nanos", 0) / 1e6)
print(sum(s["cache_hits"]["counts"].values()), sum(s["cache_misses"]["counts"].values()),
      s.get("compilations", 0), ms(s.get("compiler_write_duration")), ms(s.get("cache_read_hit_duration")),
      s.get("cache_timeouts", 0), s.get("cache_read_errors", 0), s.get("cache_write_errors", 0), sep="\t")' "$1"
  fi
}

# Analyzes turbo run summaries and emits structured TSV records:
#   SUMMARY       runs cached attempted remote local wall_ms saved_ms restore_ms uncacheable_total dot_turbo_tasks loose_runs
#   FAMILY        family cached attempted remote local misses uncacheable miss_wall_ms saved_ms
#   UNCACHEABLE   taskId    (up to 5)
#   SLOWEST_MISS  taskId dur_ms (up to 5)
turbo_analyze() { # <min_start_ms> <json files...>
  local min_start=$1
  shift
  if command -v jq >/dev/null 2>&1; then
    jq -rs --argjson min_start "$min_start" '
      def dur(e): ((e.endTime // 0) - (e.startTime // 0) | if . > 0 then . else 0 end);
      def is_hit: (.cache.status == "HIT");
      def is_remote: (is_hit and ((.cache.source == "REMOTE") or ((.cache.remote == true) and (.cache.local != true))));
      def is_local: (is_hit and (is_remote | not));
      def is_uncacheable: (.resolvedTaskDefinition.cache == false);
      def fam: ((.task // "") | if . != "" then . else ((.taskId // "unknown") | sub("^[^#]*#"; "")) end);
      def has_dot_turbo: ((.inputs // {}) | keys | any(test("(^|/)\\.turbo(/|$)")));

      (map(select($min_start <= 0 or ((.execution.startTime // 0) >= $min_start)))) as $runs |
      ([$runs[].tasks[]?]) as $tasks |
      ($runs | length) as $run_count |
      ([$runs[].execution.cached // 0] | add // 0) as $cached |
      ([$runs[].execution.attempted // 0] | add // 0) as $attempted |
      ([$tasks[] | select(is_remote)] | length) as $remote |
      ([$tasks[] | select(is_local)] | length) as $local |
      ([$runs[] | dur(.execution // {})] | add // 0) as $wall_ms |
      ([$tasks[].cache.timeSaved // 0] | add // 0) as $saved_ms |
      ([$tasks[] | select(is_remote) | dur(.execution // {})] | add // 0) as $restore_ms |
      ([$tasks[] | select(is_uncacheable)] | length) as $uncacheable_total |
      ([$tasks[] | select(has_dot_turbo)] | length) as $dot_turbo_tasks |
      ([$runs[] | select((.envMode == "loose") or ((.tasks // []) | any(.envMode == "loose")))] | length) as $loose_runs |

      (["SUMMARY", $run_count, $cached, $attempted, $remote, $local, $wall_ms, $saved_ms, $restore_ms, $uncacheable_total, $dot_turbo_tasks, $loose_runs] | @tsv),

      (
        $tasks | group_by(fam) | map({
          family: (.[0] | fam),
          cached: ([.[] | select(is_hit)] | length),
          attempted: length,
          remote: ([.[] | select(is_remote)] | length),
          local: ([.[] | select(is_local)] | length),
          misses: ([.[] | select((is_hit | not) and (is_uncacheable | not))] | length),
          uncacheable: ([.[] | select(is_uncacheable)] | length),
          miss_wall_ms: ([.[] | select(is_hit | not) | dur(.execution // {})] | add // 0),
          saved_ms: ([.[].cache.timeSaved // 0] | add // 0)
        }) | sort_by([-.miss_wall_ms, -.misses, .family])[] |
        ["FAMILY", .family, .cached, .attempted, .remote, .local, .misses, .uncacheable, .miss_wall_ms, .saved_ms] | @tsv
      ),

      (
        [$tasks[] | select(is_uncacheable) | (.taskId // fam)] | unique[:5][] |
        ["UNCACHEABLE", .] | @tsv
      ),

      (
        [$tasks[] | select(is_hit | not) | { id: (.taskId // fam), d: dur(.execution // {}) }] |
        sort_by([-.d, .id])[:5][] |
        ["SLOWEST_MISS", .id, .d] | @tsv
      )
    ' "$@"
  else
    python3 -c '
import json, re, sys

min_start = int(sys.argv[1])
raw_runs = [json.load(open(f)) for f in sys.argv[2:]]
runs = [r for r in raw_runs if min_start <= 0 or (r.get("execution") or {}).get("startTime", 0) >= min_start]
tasks = [t for r in runs for t in (r.get("tasks") or [])]

def dur(e):
    d = int((e or {}).get("endTime") or 0) - int((e or {}).get("startTime") or 0)
    return d if d > 0 else 0

def is_hit(t):
    return (t.get("cache") or {}).get("status") == "HIT"

def is_remote(t):
    c = t.get("cache") or {}
    return is_hit(t) and (c.get("source") == "REMOTE" or (c.get("remote") is True and c.get("local") is not True))

def is_local(t):
    return is_hit(t) and not is_remote(t)

def is_uncacheable(t):
    return (t.get("resolvedTaskDefinition") or {}).get("cache") is False

def fam(t):
    name = t.get("task") or ""
    if name:
        return name
    tid = t.get("taskId") or "unknown"
    return tid.split("#", 1)[1] if "#" in tid else tid

dot_turbo_re = re.compile(r"(^|/)\.turbo(/|$)")
def has_dot_turbo(t):
    inputs = t.get("inputs") or {}
    return isinstance(inputs, dict) and any(dot_turbo_re.search(k) for k in inputs.keys())

cached = sum(int((r.get("execution") or {}).get("cached") or 0) for r in runs)
attempted = sum(int((r.get("execution") or {}).get("attempted") or 0) for r in runs)
remote = sum(1 for t in tasks if is_remote(t))
local = sum(1 for t in tasks if is_local(t))
wall_ms = sum(dur(r.get("execution")) for r in runs)
saved_ms = sum(int((t.get("cache") or {}).get("timeSaved") or 0) for t in tasks)
restore_ms = sum(dur(t.get("execution")) for t in tasks if is_remote(t))
uncacheable_total = sum(1 for t in tasks if is_uncacheable(t))
dot_turbo_tasks = sum(1 for t in tasks if has_dot_turbo(t))
loose_runs = sum(1 for r in runs if r.get("envMode") == "loose" or any(t.get("envMode") == "loose" for t in (r.get("tasks") or [])))

print("SUMMARY", len(runs), cached, attempted, remote, local, wall_ms, saved_ms, restore_ms, uncacheable_total, dot_turbo_tasks, loose_runs, sep="\t")

by_fam = {}
for t in tasks:
    f = fam(t)
    row = by_fam.setdefault(f, {"family": f, "cached": 0, "attempted": 0, "remote": 0, "local": 0, "misses": 0, "uncacheable": 0, "miss_wall_ms": 0, "saved_ms": 0})
    row["attempted"] += 1
    if is_hit(t):
        row["cached"] += 1
        if is_remote(t):
            row["remote"] += 1
        else:
            row["local"] += 1
    else:
        if is_uncacheable(t):
            row["uncacheable"] += 1
        else:
            row["misses"] += 1
        row["miss_wall_ms"] += dur(t.get("execution"))
    row["saved_ms"] += int((t.get("cache") or {}).get("timeSaved") or 0)

for row in sorted(by_fam.values(), key=lambda x: (-x["miss_wall_ms"], -x["misses"], x["family"])):
    print("FAMILY", row["family"], row["cached"], row["attempted"], row["remote"], row["local"], row["misses"], row["uncacheable"], row["miss_wall_ms"], row["saved_ms"], sep="\t")

unc = sorted({(t.get("taskId") or fam(t)) for t in tasks if is_uncacheable(t)})[:5]
for tid in unc:
    print("UNCACHEABLE", tid, sep="\t")

missed = [{"id": (t.get("taskId") or fam(t)), "d": dur(t.get("execution"))} for t in tasks if not is_hit(t)]
for m in sorted(missed, key=lambda x: (-x["d"], x["id"]))[:5]:
    print("SLOWEST_MISS", m["id"], m["d"], sep="\t")
' "$min_start" "$@"
  fi
}

# Builds a sanitized v: 1 Turbo run digest JSON from .turbo/runs/*.json files.
# Never stores raw env values (secret-named keys -> "<redacted-set>", others -> 16-hex SHA-256),
# and strips user, repoPath, command, cliArguments, expandedOutputs, and logFile.
turbo_digest_build() { # <workdir> <min_start_ms> <out_file> <json files...>
  local workdir_arg=$1 min_start=$2 out_file=$3
  shift 3
  local scm_sha=""
  if command -v git >/dev/null 2>&1 && git -C "$workdir_arg" rev-parse --verify -q HEAD >/dev/null 2>&1; then
    local head_sha head2_sha
    head_sha=$(git -C "$workdir_arg" rev-parse HEAD 2>/dev/null || true)
    scm_sha=$head_sha
    if [[ ${GITHUB_EVENT_NAME:-} == pull_request ]]; then
      head2_sha=$(git -C "$workdir_arg" rev-parse --verify -q HEAD^2 2>/dev/null || true)
      if [[ -n $head2_sha ]]; then
        local t1 t2
        t1=$(git -C "$workdir_arg" rev-parse 'HEAD^{tree}' 2>/dev/null || true)
        t2=$(git -C "$workdir_arg" rev-parse 'HEAD^2^{tree}' 2>/dev/null || true)
        if [[ -n $t1 && $t1 == "$t2" ]]; then
          scm_sha=$head2_sha
        fi
      fi
    fi
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$min_start" "$scm_sha" "$out_file" "$@" <<'PY'
import hashlib, json, re, sys

min_start = int(sys.argv[1])
git_sha = sys.argv[2] or None
out_file = sys.argv[3]
files = sys.argv[4:]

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

raw_runs = []
for f in files:
    with open(f, encoding="utf-8") as fp:
        raw_runs.append(json.load(fp))

runs = [r for r in raw_runs if min_start <= 0 or int((r.get("execution") or {}).get("startTime") or 0) >= min_start]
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
        if inputs:
            inputs_canon = "\n".join(f"{k}={inputs[k]}" for k in sorted(inputs.keys()))
            inputs_hash = sha16(inputs_canon)
        else:
            inputs_hash = ""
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
    # Keep missed tasks first, then slowest tasks, until safely under 60 KiB.
    ordered = sorted(
        digest["tasks"].items(),
        key=lambda kv: (0 if (kv[1]["status"] != "HIT" and kv[1]["cacheable"]) else 1, -kv[1]["durationMs"], kv[0]),
    )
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
PY
  elif command -v node >/dev/null 2>&1; then
    node - "$min_start" "$scm_sha" "$out_file" "$@" <<'JS'
const crypto = require("node:crypto");
const fs = require("node:fs");

const minStart = Number(process.argv[2] || 0);
const gitSha = process.argv[3] || null;
const outFile = process.argv[4];
const files = process.argv.slice(5);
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

const rawRuns = files.map((f) => JSON.parse(fs.readFileSync(f, "utf8")));
const runs = rawRuns
  .filter((r) => minStart <= 0 || Number(r?.execution?.startTime || 0) >= minStart)
  .sort((a, b) => Number(a?.execution?.startTime || 0) - Number(b?.execution?.startTime || 0));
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
  const ordered = Object.entries(digest.tasks).sort((a, b) => {
    const am = a[1].status !== "HIT" && a[1].cacheable ? 0 : 1;
    const bm = b[1].status !== "HIT" && b[1].cacheable ? 0 : 1;
    return am - bm || b[1].durationMs - a[1].durationMs || a[0].localeCompare(b[0]);
  });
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
JS
  else
    return 1
  fi
}

# Classifies missed cacheable CI tasks against a sandbox v: 1 Turbo digest in causality order:
#   (1) sandbox never ran task
#   (2) commit/rebase SHA drift
#   (3) global hash/version/env/file/lockfile drift (naming exact differing env var/file)
#   (4) upstream dependency cascade
#   (5) task env drift (or task external deps / framework drift)
#   (6) package file input drift
# Emits TSV: `TASK\ttaskId\tdurationMs\tcause` (up to 10 slowest) and optional `MORE\tcount`.
turbo_miss_causes() { # <ci_digest_json> <sandbox_digest_json>
  local ci_file=$1 sb_file=$2
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$ci_file" "$sb_file" <<'PY'
import json, sys

with open(sys.argv[1], encoding="utf-8") as fp:
    ci = json.load(fp)
with open(sys.argv[2], encoding="utf-8") as fp:
    sb = json.load(fp)
if not isinstance(ci, dict) or not isinstance(sb, dict) or ci.get("v") != 1 or sb.get("v") != 1:
    sys.exit(1)

ci_tasks = ci.get("tasks") if isinstance(ci.get("tasks"), dict) else {}
sb_tasks = sb.get("tasks") if isinstance(sb.get("tasks"), dict) else {}
missed = [
    (tid, t) for tid, t in ci_tasks.items()
    if isinstance(t, dict) and t.get("status") != "HIT" and t.get("cacheable") is not False
]
if not missed:
    sys.exit(0)

def map_diffs(a, b):
    a = a if isinstance(a, dict) else {}
    b = b if isinstance(b, dict) else {}
    return sorted({k for k in set(a.keys()) | set(b.keys()) if a.get(k, "") != b.get(k, "")})

def fmt_list(items, cap=6):
    if len(items) <= cap:
        return ", ".join(items)
    return ", ".join(items[:cap]) + f" (+{len(items) - cap} more)"

ci_g = ci.get("global") if isinstance(ci.get("global"), dict) else {}
sb_g = sb.get("global") if isinstance(sb.get("global"), dict) else {}

global_diffs = []
if (sb.get("turboVersion") or "") != (ci.get("turboVersion") or ""):
    global_diffs.append(f"turboVersion ({sb.get('turboVersion') or '?'} vs {ci.get('turboVersion') or '?'})")
if (sb.get("envMode") or "") != (ci.get("envMode") or ""):
    global_diffs.append(f"envMode ({sb.get('envMode') or '?'} vs {ci.get('envMode') or '?'})")
if sb.get("frameworkInference") is not None and ci.get("frameworkInference") is not None and sb.get("frameworkInference") != ci.get("frameworkInference"):
    global_diffs.append(f"frameworkInference ({sb.get('frameworkInference')} vs {ci.get('frameworkInference')})")
genv_diff = sorted(set(map_diffs(sb_g.get("envConfigured"), ci_g.get("envConfigured"))) | set(map_diffs(sb_g.get("envInferred"), ci_g.get("envInferred"))))
if genv_diff:
    global_diffs.append("global env: " + fmt_list(genv_diff))
gfiles_diff = map_diffs(sb_g.get("files"), ci_g.get("files"))
if gfiles_diff:
    global_diffs.append("global files: " + fmt_list(gfiles_diff))
if (sb_g.get("hashOfExternalDependencies") or "") != (ci_g.get("hashOfExternalDependencies") or ""):
    global_diffs.append("lockfile / global external deps")
if (sb_g.get("hashOfInternalDependencies") or "") != (ci_g.get("hashOfInternalDependencies") or ""):
    global_diffs.append("global internal deps")
if not global_diffs and (sb_g.get("hash") or "") != (ci_g.get("hash") or ""):
    global_diffs.append("global hash")

ci_sha = ci.get("scmSha") or ""
sb_sha = sb.get("scmSha") or ""
sha_drift = bool(ci_sha and sb_sha and ci_sha != sb_sha)

def classify(tid, ct):
    if tid not in sb_tasks or not isinstance(sb_tasks[tid], dict):
        return "sandbox never ran task"
    st = sb_tasks[tid]
    if ct.get("hash") and ct.get("hash") == st.get("hash"):
        return "same task hash as sandbox (not found in remote cache)"
    if sha_drift:
        return f"commit/rebase SHA drift (sandbox {sb_sha[:7]} vs ci {ci_sha[:7]})"
    if global_diffs:
        return "global drift: " + "; ".join(global_diffs)
    deps = [d for d in (ct.get("dependencies") or []) if isinstance(d, str)]
    cascaded = [
        d for d in deps
        if d in ci_tasks and (d not in sb_tasks or ci_tasks[d].get("hash") != sb_tasks[d].get("hash"))
    ]
    if cascaded:
        return "upstream dependency cascade (" + fmt_list(sorted(cascaded), 4) + ")"
    tenv_diff = sorted(set(map_diffs(st.get("envConfigured"), ct.get("envConfigured"))) | set(map_diffs(st.get("envInferred"), ct.get("envInferred"))))
    if tenv_diff:
        return "task env drift (" + fmt_list(tenv_diff) + ")"
    if (st.get("hashOfExternalDependencies") or "") != (ct.get("hashOfExternalDependencies") or ""):
        return "task external deps drift"
    if (st.get("framework") or "") != (ct.get("framework") or ""):
        return f"framework drift ({st.get('framework') or 'none'} vs {ct.get('framework') or 'none'})"
    if (st.get("inputsHash") or "") != (ct.get("inputsHash") or "") or st.get("inputsCount") != ct.get("inputsCount"):
        return f"package file input drift (inputsHash differs; sandbox {st.get('inputsCount', 0)} vs ci {ct.get('inputsCount', 0)} files)"
    return "task hash differs (compare turbo --dry=json)"

missed.sort(key=lambda kv: (-int(kv[1].get("durationMs") or 0), kv[0]))
for tid, ct in missed[:10]:
    cause = classify(tid, ct).replace("\t", " ").replace("\n", " ")
    print("TASK", tid, int(ct.get("durationMs") or 0), cause, sep="\t")
if len(missed) > 10:
    print("MORE", len(missed) - 10, sep="\t")
PY
  elif command -v node >/dev/null 2>&1; then
    node - "$ci_file" "$sb_file" <<'JS'
const fs = require("node:fs");
const ci = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const sb = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
if (!ci || !sb || ci.v !== 1 || sb.v !== 1) process.exit(1);

const ciTasks = ci.tasks && typeof ci.tasks === "object" ? ci.tasks : {};
const sbTasks = sb.tasks && typeof sb.tasks === "object" ? sb.tasks : {};
const missed = Object.entries(ciTasks).filter(([, t]) => t && t.status !== "HIT" && t.cacheable !== false);
if (missed.length === 0) process.exit(0);

const mapDiffs = (a, b) => {
  const oa = a && typeof a === "object" ? a : {};
  const ob = b && typeof b === "object" ? b : {};
  return [...new Set([...Object.keys(oa), ...Object.keys(ob)])]
    .filter((k) => (oa[k] || "") !== (ob[k] || ""))
    .sort();
};
const fmtList = (items, cap = 6) =>
  items.length <= cap ? items.join(", ") : `${items.slice(0, cap).join(", ")} (+${items.length - cap} more)`;

const ciG = ci.global || {};
const sbG = sb.global || {};
const globalDiffs = [];
if ((sb.turboVersion || "") !== (ci.turboVersion || "")) globalDiffs.push(`turboVersion (${sb.turboVersion || "?"} vs ${ci.turboVersion || "?"})`);
if ((sb.envMode || "") !== (ci.envMode || "")) globalDiffs.push(`envMode (${sb.envMode || "?"} vs ${ci.envMode || "?"})`);
if (sb.frameworkInference != null && ci.frameworkInference != null && sb.frameworkInference !== ci.frameworkInference) {
  globalDiffs.push(`frameworkInference (${sb.frameworkInference} vs ${ci.frameworkInference})`);
}
const genvDiff = [...new Set([...mapDiffs(sbG.envConfigured, ciG.envConfigured), ...mapDiffs(sbG.envInferred, ciG.envInferred)])].sort();
if (genvDiff.length > 0) globalDiffs.push(`global env: ${fmtList(genvDiff)}`);
const gfilesDiff = mapDiffs(sbG.files, ciG.files);
if (gfilesDiff.length > 0) globalDiffs.push(`global files: ${fmtList(gfilesDiff)}`);
if ((sbG.hashOfExternalDependencies || "") !== (ciG.hashOfExternalDependencies || "")) globalDiffs.push("lockfile / global external deps");
if ((sbG.hashOfInternalDependencies || "") !== (ciG.hashOfInternalDependencies || "")) globalDiffs.push("global internal deps");
if (globalDiffs.length === 0 && (sbG.hash || "") !== (ciG.hash || "")) globalDiffs.push("global hash");

const ciSha = ci.scmSha || "";
const sbSha = sb.scmSha || "";
const shaDrift = Boolean(ciSha && sbSha && ciSha !== sbSha);

function classify(tid, ct) {
  const st = sbTasks[tid];
  if (!st || typeof st !== "object") return "sandbox never ran task";
  if (ct.hash && ct.hash === st.hash) return "same task hash as sandbox (not found in remote cache)";
  if (shaDrift) return `commit/rebase SHA drift (sandbox ${sbSha.slice(0, 7)} vs ci ${ciSha.slice(0, 7)})`;
  if (globalDiffs.length > 0) return `global drift: ${globalDiffs.join("; ")}`;
  const deps = Array.isArray(ct.dependencies) ? ct.dependencies : [];
  const cascaded = deps.filter((d) => ciTasks[d] && (!sbTasks[d] || ciTasks[d].hash !== sbTasks[d].hash)).sort();
  if (cascaded.length > 0) return `upstream dependency cascade (${fmtList(cascaded, 4)})`;
  const tenvDiff = [...new Set([...mapDiffs(st.envConfigured, ct.envConfigured), ...mapDiffs(st.envInferred, ct.envInferred)])].sort();
  if (tenvDiff.length > 0) return `task env drift (${fmtList(tenvDiff)})`;
  if ((st.hashOfExternalDependencies || "") !== (ct.hashOfExternalDependencies || "")) return "task external deps drift";
  if ((st.framework || "") !== (ct.framework || "")) return `framework drift (${st.framework || "none"} vs ${ct.framework || "none"})`;
  if ((st.inputsHash || "") !== (ct.inputsHash || "") || st.inputsCount !== ct.inputsCount) {
    return `package file input drift (inputsHash differs; sandbox ${st.inputsCount ?? 0} vs ci ${ct.inputsCount ?? 0} files)`;
  }
  return "task hash differs (compare turbo --dry=json)";
}

missed.sort((a, b) => (Number(b[1].durationMs || 0) - Number(a[1].durationMs || 0)) || a[0].localeCompare(b[0]));
for (const [tid, ct] of missed.slice(0, 10)) {
  const cause = classify(tid, ct).replace(/[\t\r\n]+/g, " ");
  console.log(["TASK", tid, Number(ct.durationMs || 0), cause].join("\t"));
}
if (missed.length > 10) console.log(["MORE", missed.length - 10].join("\t"));
JS
  else
    return 1
  fi
}

# Milliseconds as "850 ms", "12.3 s" or "4 min 05 s".
duration() { # <ms>
  awk -v ms="$1" 'BEGIN {
    if (ms < 1000) printf "%d ms", ms
    else if (ms < 60000) printf "%.1f s", ms / 1000
    else { s = int(ms / 1000 + 0.5); printf "%d min %02d s", int(s / 60), s % 60 } }'
}

# An ESTIMATE of the compile time sccache's hits saved: hits x (the job's average compile
# time - the average time to read a hit), both from sccache's own totals.
MIN_COMPILATIONS=10
sccache_saved() { # <hits> <compilations> <compile_ms> <hit_read_ms>
  local hits=$1 compilations=$2 compile_ms=$3 read_ms=$4
  ((hits > 0 && compilations >= MIN_COMPILATIONS)) || return 0
  awk -v h="$hits" -v c="$compilations" -v cm="$compile_ms" -v rm="$read_ms" 'BEGIN {
    saved = h * (cm / c - rm / h); if (saved > 0) printf "%d", saved }'
}

percent() { # <part> <total>
  awk -v p="$1" -v t="$2" 'BEGIN { if (t > 0) printf "%.1f %%", 100 * p / t; else printf "n/a" }'
}

# `local_hits remote_hits misses writes skipped_large bytes_read bytes_written remote_errors remote_read_ms
#  remote_writes remote_writes_dropped bytes_read_wire bytes_written_wire`
go_counts() { # <json files...>
  if command -v jq >/dev/null 2>&1; then
    jq -rs 'def total($f): [.[].[$f]? // 0] | add // 0;
      [total("local_hits"), total("remote_hits"), total("misses"), total("writes"), total("write_skipped_large"),
       total("bytes_read"), total("bytes_written"), total("remote_errors"), total("remote_read_ms"),
       total("remote_writes"), total("remote_writes_dropped"), total("bytes_read_wire"), total("bytes_written_wire")] | @tsv' "$@"
  else
    python3 -c '
import json, sys
rows = [json.load(open(f)) for f in sys.argv[1:]]
def total(name): return sum(int(r.get(name) or 0) for r in rows)
print(*(total(n) for n in ("local_hits", "remote_hits", "misses", "writes", "write_skipped_large", "bytes_read", "bytes_written", "remote_errors", "remote_read_ms", "remote_writes", "remote_writes_dropped", "bytes_read_wire", "bytes_written_wire")), sep="\t")' "$@"
  fi
}

# `exact prefix misses lookup_only errors restore_bytes restore_ms save_count save_bytes save_ms tiers`
archive_counts() { # <jsonl file>
  if command -v jq >/dev/null 2>&1; then
    jq -rs 'def hits: map(select(.action == "restore" and (.status == "restored" or .status == "lookup")));
      [(hits | map(select(.exactMatch == true)) | length), (hits | map(select(.exactMatch != true)) | length),
       (map(select(.action == "restore" and .status == "miss")) | length),
       (map(select(.action == "restore" and .status == "lookup")) | length),
       (map(select(.status == "error")) | length),
       (map(select(.action == "restore" and .status == "restored") | .bytes // 0) | add // 0),
       (map(select(.action == "restore") | .durationMs // 0) | add // 0),
       (map(select(.action == "save")) | length),
       (map(select(.action == "save") | .bytes // 0) | add // 0),
       (map(select(.action == "save") | .durationMs // 0) | add // 0),
       ([hits[].tier? | select(. != "")] | unique | join("+"))] | @tsv' "$1"
  else
    python3 -c '
import json, sys
rows = [json.loads(line) for line in open(sys.argv[1]) if line.strip()]
hits = [r for r in rows if r.get("action") == "restore" and r.get("status") in ("restored", "lookup")]
restores = [r for r in rows if r.get("action") == "restore"]
saves = [r for r in rows if r.get("action") == "save"]
print(sum(1 for r in hits if r.get("exactMatch") is True), sum(1 for r in hits if r.get("exactMatch") is not True),
      sum(1 for r in restores if r.get("status") == "miss"), sum(1 for r in restores if r.get("status") == "lookup"),
      sum(1 for r in rows if r.get("status") == "error"),
      sum(int(r.get("bytes") or 0) for r in restores if r.get("status") == "restored"),
      sum(int(r.get("durationMs") or 0) for r in restores), len(saves),
      sum(int(r.get("bytes") or 0) for r in saves), sum(int(r.get("durationMs") or 0) for r in saves),
      "+".join(sorted({str(r.get("tier")) for r in hits if r.get("tier")})), sep="\t")' "$1"
  fi
}

# Bytes as KiB/MiB/GiB, compactly.
bytes_human() { # <bytes>
  awk -v b="$1" 'BEGIN {
    if (b >= 1073741824) printf "%.1f GiB", b / 1073741824
    else if (b >= 1048576) printf "%.1f MiB", b / 1048576
    else if (b >= 1024) printf "%.1f KiB", b / 1024
    else printf "%d B", b }'
}

# Machine-readable metrics defaults (always integers).
m_turbo_cached=0 m_turbo_remote=0 m_turbo_attempted=0
m_turbo_wall_ms=0 m_turbo_saved_ms=0 m_turbo_restore_ms=0
m_sccache_hits=0 m_sccache_misses=0 m_sccache_avg_read_ms=0

# --- session -------------------------------------------------------------------------
tier=${INPUT_TIER:-$(state_value "$state/session" tier)}
branch=${INPUT_BRANCH:-$(state_value "$state/session" branch)}
workdir=${INPUT_WORKING_DIRECTORY:-$(state_value "$state/session" workdir)}
workdir=${workdir:-${GITHUB_WORKSPACE:-$PWD}}
started_at_ms=$(state_value "$state/session" started_at_ms)
[[ $started_at_ms =~ ^[0-9]+$ ]] || started_at_ms=0
if [[ -n $tier ]]; then
  session_row="\`$(md "$tier")\` (branch $(md "${branch:-?}"))"
else
  session_row="no ci-cache session in this job (did the setup step run?)"
fi

# --- sccache ---------------------------------------------------------------------------
sccache_row="sccache is not on PATH"
if command -v sccache >/dev/null 2>&1; then
  tmp=$(mktemp)
  tmp_files+=("$tmp")
  if sccache --show-stats --stats-format json >"$tmp" 2>/dev/null && counts=$(sccache_counts "$tmp" 2>/dev/null) && [[ -n $counts ]]; then
    IFS=$'\t' read -r hits misses compilations compile_ms read_ms timeouts read_errors write_errors <<<"$counts"
    m_sccache_hits=${hits:-0}
    m_sccache_misses=${misses:-0}
    if ((hits > 0 && read_ms > 0)); then
      m_sccache_avg_read_ms=$(awk -v r="$read_ms" -v h="$hits" 'BEGIN { printf "%d", int(r / h + 0.5) }')
    fi
    if ((hits + misses == 0)); then
      sccache_row="no compilations went through sccache"
    else
      sccache_row="$hits hits, $misses misses ($(percent "$hits" $((hits + misses))) hit rate)"
      saved=$(sccache_saved "$hits" "${compilations:-0}" "${compile_ms:-0}" "${read_ms:-0}")
      if [[ -n $saved ]]; then
        sccache_row+="; est. ~$(duration "$saved") of compile time saved (hits × this job's average compile time over $compilations compilations; summed over crates, not wall-clock)"
      elif ((hits > 0)); then
        sccache_row+="; no time-saved estimate (fewer than $MIN_COMPILATIONS compilations in this job to average)"
      fi
      if ((hits > 0 && read_ms > 0)); then
        sccache_row+="; avg hit read $(duration "$m_sccache_avg_read_ms")"
      fi
      ((${timeouts:-0} > 0)) && sccache_row+="; $timeouts cache timeout(s)"
      ((${read_errors:-0} > 0)) && sccache_row+="; $read_errors cache read error(s)"
      ((${write_errors:-0} > 0)) && sccache_row+="; $write_errors cache write error(s)"
    fi
  else
    sccache_row="could not read sccache's stats (is the server still running? set SCCACHE_IDLE_TIMEOUT=0)"
  fi
fi

# --- turbo -----------------------------------------------------------------------------
# Only the summaries written during this job: prune heavy dirs, and filter by started_at_ms
# when recorded or by `mtime >= session_mtime` (`! session -nt file`) to avoid the 1s race.
turbo_row="no turbo run summaries found (the setup action exports TURBO_RUN_SUMMARY=true; with an older pin, add --summarize to turbo run)"
turbo_breakdown=""
turbo_redflags=""
turbo_causes=""
runs=()
while IFS= read -r file; do
  [[ -n $file ]] || continue
  if ((started_at_ms > 0)); then
    runs+=("$file")
  elif [[ -f $state/session ]]; then
    if [[ ! $state/session -nt $file ]]; then runs+=("$file"); fi
  else
    runs+=("$file")
  fi
done < <(
  find "$workdir" -maxdepth 4 \
    \( -path '*/node_modules' -o -path '*/.git' -o -path '*/target' \) -prune \
    -o -path '*/.turbo/runs/*.json' -type f -print 2>/dev/null | sort
)
if ((${#runs[@]} > 0)); then
  if analysis=$(turbo_analyze "$started_at_ms" "${runs[@]}" 2>/dev/null) && [[ -n $analysis ]]; then
    runs_count=0 cached=0 attempted=0 remote=0 local_hits=0 wall_ms=0 saved_ms=0 restore_ms=0
    uncacheable_total=0 dot_turbo_tasks=0 loose_runs=0
    family_rows="" uncacheable_list=() slowest_list=()
    while IFS=$'\t' read -r rec f1 f2 f3 f4 f5 f6 f7 f8 f9 f10 f11; do
      case $rec in
        SUMMARY)
          runs_count=$f1 cached=$f2 attempted=$f3 remote=$f4 local_hits=$f5
          wall_ms=$f6 saved_ms=$f7 restore_ms=$f8 uncacheable_total=$f9
          dot_turbo_tasks=$f10 loose_runs=$f11
          ;;
        FAMILY)
          family_rows+="| \`$(md "$f1")\` | $f2/$f3 ($(percent "$f2" "$f3")) | $f4 | $f5 | $f6 | $f7 | $(duration "$f8") | $(duration "$f9") |"$'\n'
          ;;
        UNCACHEABLE)
          uncacheable_list+=("\`$(md "$f1")\`")
          ;;
        SLOWEST_MISS)
          slowest_list+=("\`$(md "$f1")\` ($(duration "$f2"))")
          ;;
      esac
    done <<<"$analysis"

    if ((runs_count > 0)); then
      m_turbo_cached=$cached
      m_turbo_remote=$remote
      m_turbo_attempted=$attempted
      m_turbo_wall_ms=$wall_ms
      m_turbo_saved_ms=$saved_ms
      m_turbo_restore_ms=$restore_ms

      turbo_row="$cached of $attempted tasks from cache, $remote remote / $local_hits local ($(percent "$cached" "$attempted")); $runs_count run(s), $(duration "$wall_ms") wall"
      if ((saved_ms > 0)); then turbo_row+="; $(duration "$saved_ms") of task time saved"; fi
      if ((restore_ms > 0)); then turbo_row+="; $(duration "$restore_ms") remote restore"; fi

      if [[ -n $family_rows ]]; then
        if ((cached < attempted)); then
          turbo_breakdown="<details open><summary>Turbo task breakdown ($cached/$attempted cached)</summary>"$'\n\n'
        else
          turbo_breakdown="<details><summary>Turbo task breakdown ($cached/$attempted — 100% cached)</summary>"$'\n\n'
        fi
        turbo_breakdown+="| Task | Cached | Remote | Local | Misses | Uncacheable | Miss wall | Time saved |"$'\n'
        turbo_breakdown+="| --- | --- | --- | --- | --- | --- | --- | --- |"$'\n'
        turbo_breakdown+="$family_rows"$'\n'"</details>"$'\n'
      fi

      flags=()
      if ((uncacheable_total > 0)); then
        joined_unc=$(printf '%s, ' "${uncacheable_list[@]}")
        flags+=("- **Uncacheable tasks (\`cache: false\`):** $uncacheable_total task(s)${joined_unc:+ (${joined_unc%, })} — Turbo never caches them.")
      fi
      if ((dot_turbo_tasks > 0)); then
        flags+=("- **\`.turbo/*\` in task inputs:** $dot_turbo_tasks task(s) hashed \`.turbo/\` files — add \`.turbo\` to \`.gitignore\` so run logs don't bust cache keys.")
      fi
      if ((loose_runs > 0)); then
        flags+=("- **\`envMode: loose\`:** $loose_runs run(s) used loose env mode — ambient environment variables can silently bust remote cache keys; prefer \`strict\`.")
      fi
      if [[ -n $tier ]] && ((attempted > 0 && remote == 0)); then
        flags+=("- **0 remote hits with active session:** $attempted task(s) ran with 0 remote hits (normal on a brand-new branch; otherwise check fingerprint mismatches).")
      fi
      if ((${#slowest_list[@]} > 0)); then
        joined_slow=$(printf '%s, ' "${slowest_list[@]}")
        flags+=("- **Slowest missed tasks:** ${joined_slow%, }.")
      fi
      if ((${#flags[@]} > 0)); then
        turbo_redflags="#### Turbo diagnostics"$'\n\n'
        for flag in "${flags[@]}"; do
          turbo_redflags+="$flag"$'\n'
        done
      fi

      # Build sanitized v: 1 Turbo digest, upload (tier != main-ro), and attribute misses vs sandbox (tier == rama).
      turbo_api_url=${CI_CACHE_URL:-${TURBO_API:-}}
      turbo_api_url=${turbo_api_url%/}
      turbo_api_token=${CI_CACHE_TOKEN:-${TURBO_TOKEN:-}}
      if [[ -n $turbo_api_url && -n $turbo_api_token ]]; then
        ci_digest_file=$(mktemp)
        tmp_files+=("$ci_digest_file")
        if turbo_digest_build "$workdir" "$started_at_ms" "$ci_digest_file" "${runs[@]}" 2>/dev/null && [[ -s $ci_digest_file ]]; then
          if [[ $tier != main-ro ]]; then
            # Refuse to upload if any credential or URL somehow appeared in the digest.
            if ! grep -qF -- "$turbo_api_token" "$ci_digest_file" 2>/dev/null &&
               ! grep -qF -- "$turbo_api_url" "$ci_digest_file" 2>/dev/null &&
               ! grep -qE '(sk|rk)_[A-Za-z0-9_-]+' "$ci_digest_file" 2>/dev/null; then
              printf 'Authorization: Bearer %s\n' "$turbo_api_token" |
                curl -sS --connect-timeout 5 --max-time 8 -X PUT \
                  -H @- -H 'content-type: application/json; charset=utf-8' --data-binary "@$ci_digest_file" \
                  -o /dev/null "$turbo_api_url/v1/fingerprint/turbo" 2>/dev/null || true
            fi
          fi
          if [[ $tier == rama ]] && ((cached < attempted)); then
            sb_digest_file=$(mktemp)
            tmp_files+=("$sb_digest_file")
            sb_code=$(printf 'Authorization: Bearer %s\n' "$turbo_api_token" |
              curl -sS --connect-timeout 5 --max-time 8 -H @- -o "$sb_digest_file" -w '%{http_code}' \
                "$turbo_api_url/v1/fingerprint/turbo" 2>/dev/null) || sb_code=000
            if [[ $sb_code == 200 && -s $sb_digest_file ]]; then
              cause_tsv=$(turbo_miss_causes "$ci_digest_file" "$sb_digest_file" 2>/dev/null || true)
              if [[ -n $cause_tsv ]]; then
                cause_rows="" more_missed=0
                while IFS=$'\t' read -r crec cf1 cf2 cf3; do
                  case $crec in
                    TASK) cause_rows+="| \`$(md "$cf1")\` | $(duration "${cf2:-0}") | $(md "$cf3") |"$'\n' ;;
                    MORE) more_missed=${cf1:-0} ;;
                  esac
                done <<<"$cause_tsv"
                if [[ -n $cause_rows ]]; then
                  turbo_causes="#### Turbo miss root causes vs sandbox"$'\n\n'
                  turbo_causes+="| Task | Duration | Root cause |"$'\n'
                  turbo_causes+="| --- | --- | --- |"$'\n'
                  turbo_causes+="$cause_rows"
                  if ((more_missed > 0)); then
                    turbo_causes+=$'\n'"_…and $more_missed more missed cacheable task(s)._"$'\n'
                  fi
                fi
              fi
            fi
          fi
        fi
      fi
    fi
  else
    turbo_row="could not read the turbo run summaries"
  fi
fi

# --- go --------------------------------------------------------------------------------
go_row="no ci-cache-go stats files found (GOCACHEPROG was not set, or no go command ran)"
go_files=()
while IFS= read -r file; do go_files+=("$file"); done < <(find "$state/go-stats" -maxdepth 1 -type f -name '*.json' 2>/dev/null | sort)
if ((${#go_files[@]} > 0)); then
  if counts=$(go_counts "${go_files[@]}" 2>/dev/null) && [[ -n $counts ]]; then
    IFS=$'\t' read -r local_hits remote_hits misses writes skipped_large bytes_read bytes_written remote_errors remote_read_ms remote_writes remote_writes_dropped bytes_read_wire bytes_written_wire <<<"$counts"
    lookups=$((local_hits + remote_hits + misses))
    if ((lookups == 0)); then
      go_row="no Go cache lookups in ${#go_files[@]} process(es)"
    else
      hits=$((local_hits + remote_hits))
      read_part="$(bytes_human "$bytes_read") read"
      ((bytes_read_wire > 0)) && read_part+=" ($(bytes_human "$bytes_read_wire") on wire)"
      write_part="$(bytes_human "$bytes_written") written in $writes writes"
      ((bytes_written_wire > 0)) && write_part+=" ($(bytes_human "$bytes_written_wire") on wire)"
      go_row="$hits of $lookups lookups hit ($(percent "$hits" "$lookups")): $local_hits local, $remote_hits remote, $misses misses; $read_part, $write_part"
      details=()
      ((remote_writes > 0)) && details+=("$remote_writes remote writes")
      ((remote_writes_dropped > 0)) && details+=("$remote_writes_dropped remote writes dropped")
      ((remote_read_ms > 0)) && details+=("$(duration "$remote_read_ms") reading remote hits")
      ((skipped_large > 0)) && details+=("$skipped_large writes skipped over the size cap")
      ((remote_errors > 0)) && details+=("$remote_errors remote errors")
      if ((${#details[@]} > 0)); then
        joined_details=$(printf '%s, ' "${details[@]}")
        go_row+="; ${joined_details%, }"
      fi
    fi
  else
    go_row="could not read the ci-cache-go stats files"
  fi
elif [[ -n ${GOCACHEPROG:-} ]]; then
  go_row="GOCACHEPROG is set, but no ci-cache-go stats files exist yet"
fi

# --- archives ---------------------------------------------------------------------------
archives_row="no archive cache operations in this job"
archives_log="$state/archives.jsonl"
if [[ -s $archives_log ]]; then
  if counts=$(archive_counts "$archives_log" 2>/dev/null) && [[ -n $counts ]]; then
    IFS=$'\t' read -r exact prefix misses lookup_only errors restore_bytes restore_ms save_count save_bytes save_ms tiers <<<"$counts"
    parts=("$exact exact")
    ((prefix > 0)) && parts+=("$prefix prefix")
    ((lookup_only > 0)) && parts+=("$lookup_only lookup-only")
    parts+=("$misses misses")
    ((errors > 0)) && parts+=("$errors errors")
    joined_parts=$(printf '%s, ' "${parts[@]}")
    archives_row="${joined_parts%, }"
    ((restore_bytes > 0)) && archives_row+="; restored $(bytes_human "$restore_bytes") in $(duration "$restore_ms")"
    if ((save_count > 0)); then
      archives_row+="; $save_count save(s) ($(bytes_human "$save_bytes") in $(duration "$save_ms"))"
    fi
    [[ -n $tiers ]] && archives_row+="; source tier(s): $tiers"
  else
    archives_row="could not read archives.jsonl"
  fi
fi

# --- fingerprint + late-job toolchain drift check --------------------------------------
status=$(state_value "$state/fingerprint-compare" status)
keys=$(state_value "$state/fingerprint-compare" keys)
case $status in
  match) fingerprint_row="matches the sandbox's on every line that enters the cache keys" ;;
  mismatch) fingerprint_row="**${keys:-?} line(s) that enter the cache keys differ from the sandbox's**: see the warnings and the table above" ;;
  none) fingerprint_row="no sandbox fingerprint for this branch" ;;
  skipped) fingerprint_row="not compared (only on the branch tier)" ;;
  error) fingerprint_row="could not be compared (see the setup step's log)" ;;
  *) fingerprint_row="not compared (fingerprint-compare off, or an older setup action)" ;;
esac

drift_section=""
if [[ -n $state && -s $state/ci-fingerprint.txt && -r $scripts/cache-fingerprint.sh ]]; then
  late_fp=$(mktemp)
  tmp_files+=("$late_fp")
  if (cd "$workdir" && bash "$scripts/cache-fingerprint.sh") >"$late_fp" 2>/dev/null && [[ -s $late_fp ]]; then
    drift_items=()
    for pair in "node|node_major" "node|pm_major" "node|turbo" "go|go" "rust|rustc"; do
      sec=${pair%%|*}
      lbl=${pair#*|}
      before_v=$(fp_field "$state/ci-fingerprint.txt" "$sec" "$lbl")
      after_v=$(fp_field "$late_fp" "$sec" "$lbl")
      if [[ $before_v != "$after_v" && (-n $before_v || -n $after_v) ]]; then
        drift_items+=("$lbl (${before_v:-(missing)} -> ${after_v:-(missing)})")
      fi
    done

    if ((${#drift_items[@]} > 0)); then
      drift_summary=$(printf '%s, ' "${drift_items[@]}")
      drift_summary=${drift_summary%, }
      echo "::warning title=ci-cache toolchain drift::$(command_data "Toolchains changed after ci-cache/setup: $drift_summary. Move setup-node/setup-go/rust-toolchain before ci-cache/setup.")"
      drift_section="#### Toolchain drift detected"$'\n\n'
      drift_section+="Toolchains changed between \`ci-cache/setup\` and job end: $(md "$drift_summary"). Move \`setup-node\`/\`setup-go\`/\`rust-toolchain\` before \`ci-cache/setup\`."$'\n'

      if [[ -s $state/sandbox-fingerprint.txt && -r $scripts/fingerprint-diff.sh ]]; then
        late_diff=$(FP_FORMAT=tsv bash "$scripts/fingerprint-diff.sh" "$state/sandbox-fingerprint.txt" "$late_fp" 2>/dev/null)
        late_rc=$?
        if ((late_rc <= 1)); then
          late_keys=0
          late_rows=""
          while IFS=$'\t' read -r c item sb_val ci_val; do
            [[ ${c:-} == KEY ]] || continue
            late_keys=$((late_keys + 1))
            lbl=${item#*|}
            echo "::warning title=ci-cache cache key mismatch::$(command_data "$lbl: sandbox=${sb_val:0:200} ci=${ci_val:0:200}")"
            late_rows+="| $(md "$lbl") | $(md "$sb_val") | $(md "$ci_val") |"$'\n'
          done <<<"$late_diff"
          if ((late_keys > 0)); then
            fingerprint_row="**$late_keys line(s) that enter the cache keys differ from the sandbox's** (detected at report time after toolchain drift; see table below)"
            drift_section+=$'\n'"| Item | Sandbox | CI (job end) |"$'\n'
            drift_section+="| --- | --- | --- |"$'\n'
            drift_section+="$late_rows"
          elif [[ $status == mismatch ]]; then
            fingerprint_row="matches the sandbox's at job end after toolchain setup (setup-time snapshot differed)"
          fi
        fi
      fi

      api_url=${CI_CACHE_URL:-${TURBO_API:-}}
      api_token=${CI_CACHE_TOKEN:-${TURBO_TOKEN:-}}
      if [[ $tier != main-ro && -n $api_url && -n $api_token ]]; then
        if ! grep -qF -- "$api_token" "$late_fp" 2>/dev/null; then
          printf 'Authorization: Bearer %s\n' "$api_token" |
            curl -sS --connect-timeout 5 --max-time 10 --retry 1 -X PUT \
              -H @- -H 'content-type: text/plain; charset=utf-8' --data-binary "@$late_fp" \
              -o /dev/null "$api_url/v1/fingerprint" 2>/dev/null || true
        fi
      fi
    fi
  fi
fi

table=$(
  echo "### ci-cache"
  echo
  echo "| | |"
  echo "| --- | --- |"
  echo "| Session | $session_row |"
  echo "| sccache | $sccache_row |"
  echo "| Turbo | $turbo_row |"
  echo "| Go | $go_row |"
  echo "| Archives | $archives_row |"
  echo "| Fingerprint vs sandbox | $fingerprint_row |"
  echo
  if [[ -n $turbo_breakdown ]]; then
    printf '%s\n' "$turbo_breakdown"
  fi
  if [[ -n $turbo_redflags ]]; then
    printf '%s\n' "$turbo_redflags"
  fi
  if [[ -n $turbo_causes ]]; then
    printf '%s\n' "$turbo_causes"
  fi
  if [[ -n $drift_section ]]; then
    printf '%s\n' "$drift_section"
  fi
)
if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  printf '%s\n' "$table" >>"$GITHUB_STEP_SUMMARY" || echo "ci-cache: could not write the job summary"
fi
# Also in the log, with a prefix so no line can be read as a workflow command.
printf '%s\n' "$table" | sed 's/^/ci-cache report: /'

metric_tier=${tier:-none}
metric_tier=${metric_tier//[[:space:]]/}
printf 'ci-cache metrics: tier=%s turbo_cached=%d turbo_remote=%d turbo_attempted=%d turbo_wall_ms=%d turbo_saved_ms=%d turbo_restore_ms=%d sccache_hits=%d sccache_misses=%d sccache_avg_read_ms=%d\n' \
  "$metric_tier" "$m_turbo_cached" "$m_turbo_remote" "$m_turbo_attempted" "$m_turbo_wall_ms" "$m_turbo_saved_ms" "$m_turbo_restore_ms" \
  "$m_sccache_hits" "$m_sccache_misses" "$m_sccache_avg_read_ms"
