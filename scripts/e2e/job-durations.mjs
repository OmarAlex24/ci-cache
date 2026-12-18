#!/usr/bin/env node
// Tests scripts/job-durations.sh (and that the skill's copy is the same file) against a fake
// `gh` that serves canned runs, jobs (with labels/runner_group/steps/conclusion) and job logs:
// no GitHub API call, no quota spent.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { check, ROOT, run } from "./lib.mjs";

const SCRIPT = join(ROOT, "scripts", "job-durations.sh");
const work = mkdtempSync(join(tmpdir(), "ci-cache-durations-e2e-"));
const bin = join(work, "bin");
mkdirSync(bin);

// Before 2026-10-01: ci takes 700-760 s (median 740, p25-p75 720-750); since: 480-520 s (median 500, p25-p75 490-510).
// lint takes 60 s throughout. A failed run where ci failed and an in-progress run are ignored;
// a failed run where ci SUCCEEDED (unrelated job failed) is included when --job ci is set (unless --run-success).
const runs = [];
const jobs = {};
const jobLogs = {};
let id = 1000;
let jobIdSeq = 90000;

function addRun(
  createdAt,
  ciSeconds,
  {
    conclusion = "success",
    status = "completed",
    ciConclusion,
    labels = ["boat-large", "linux"],
    runnerName = "runner-1",
    buildStepSec = 200,
    cacheMetricsLine = null,
    extraJobs = [],
  } = {},
) {
  const runId = ++id;
  runs.push({ databaseId: runId, createdAt, event: "pull_request", headBranch: `b${runId}`, conclusion, status });
  const start = Date.parse(createdAt) + 30_000;
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
  const makeJob = (name, seconds, jConcl, jLabels, jRunner, steps = []) => {
    const jid = ++jobIdSeq;
    return {
      id: jid,
      name,
      conclusion: jConcl,
      runner_name: jRunner,
      runner_group_name: "Default",
      labels: jLabels,
      started_at: iso(start),
      completed_at: iso(start + seconds * 1000),
      steps,
    };
  };
  const ciSteps = [
    { name: "Checkout", started_at: iso(start), completed_at: iso(start + 10_000), conclusion: "success" },
    { name: "Turbo build", started_at: iso(start + 10_000), completed_at: iso(start + (10 + buildStepSec) * 1000), conclusion: "success" },
  ];
  const ciJob = makeJob("ci", ciSeconds, ciConclusion ?? conclusion, labels, runnerName, ciSteps);
  if (cacheMetricsLine) jobLogs[ciJob.id] = cacheMetricsLine;
  const lintJob = makeJob("lint", 60, conclusion, labels, runnerName, []);
  const extras = extraJobs.map((e) => makeJob(e.name, e.seconds, e.conclusion, labels, runnerName, []));
  // A pseudo-job without a runner (an API-created check run) must not count.
  jobs[runId] = {
    jobs: [ciJob, lintJob, ...extras, { id: ++jobIdSeq, name: "check", runner_name: null, started_at: null, completed_at: null }],
  };
}

for (const [day, s, stepS] of [
  ["2026-09-20", 700, 300],
  ["2026-09-22", 740, 340],
  ["2026-09-24", 760, 360],
  ["2026-09-26", 720, 320],
  ["2026-09-28", 750, 350],
]) {
  addRun(`${day}T10:00:00Z`, s, {
    buildStepSec: stepS,
    cacheMetricsLine: "2026-09-20T10:12:00Z ci-cache metrics: tier=rama turbo_cached=2 turbo_remote=1 turbo_attempted=10 turbo_wall_ms=1000 turbo_saved_ms=500 turbo_restore_ms=100 sccache_hits=0 sccache_misses=0 sccache_avg_read_ms=0\n",
  });
}
for (const [day, s, stepS] of [
  ["2026-10-02", 500, 100],
  ["2026-10-04", 480, 80],
  ["2026-10-06", 520, 120],
  ["2026-10-08", 490, 90],
  ["2026-10-10", 510, 110],
]) {
  addRun(`${day}T10:00:00Z`, s, {
    buildStepSec: stepS,
    cacheMetricsLine: "2026-10-02T10:08:00Z ci-cache metrics: tier=rama turbo_cached=9 turbo_remote=8 turbo_attempted=10 turbo_wall_ms=500 turbo_saved_ms=5000 turbo_restore_ms=100 sccache_hits=0 sccache_misses=0 sccache_avg_read_ms=0\n",
  });
}
addRun("2026-10-11T10:00:00Z", 9999, { conclusion: "failure", ciConclusion: "failure" });
addRun("2026-10-12T10:00:00Z", 9999, { conclusion: "", status: "in_progress" });
// Run where ci succeeded (450 s) but an unrelated job failed -> included for --job ci unless --run-success!
addRun("2026-10-13T10:00:00Z", 450, {
  conclusion: "failure",
  ciConclusion: "success",
  buildStepSec: 70,
  extraJobs: [{ name: "flaky-e2e", seconds: 30, conclusion: "failure" }],
});
runs.reverse(); // gh lists newest first
writeFileSync(join(work, "runs.json"), JSON.stringify(runs));
writeFileSync(join(work, "jobs.json"), JSON.stringify(jobs));
writeFileSync(join(work, "logs.json"), JSON.stringify(jobLogs));

// Separate dataset for runner migration warning test (Boat -> InstaBox across 2026-10-01)
const migRuns = [];
const migJobs = {};
for (const [idx, day] of ["2026-09-20", "2026-09-22", "2026-09-24", "2026-09-26", "2026-09-28"].entries()) {
  const rid = 5000 + idx;
  migRuns.push({ databaseId: rid, createdAt: `${day}T10:00:00Z`, event: "pull_request", headBranch: `m${rid}`, conclusion: "success", status: "completed" });
  migJobs[rid] = {
    jobs: [{ id: 80000 + idx, name: "ci", conclusion: "success", runner_name: `boat-${idx}`, labels: ["boat-large"], started_at: `${day}T10:00:30Z`, completed_at: `${day}T10:10:30Z`, steps: [] }],
  };
}
for (const [idx, day] of ["2026-10-02", "2026-10-04", "2026-10-06", "2026-10-08", "2026-10-10"].entries()) {
  const rid = 5100 + idx;
  migRuns.push({ databaseId: rid, createdAt: `${day}T10:00:00Z`, event: "pull_request", headBranch: `m${rid}`, conclusion: "success", status: "completed" });
  migJobs[rid] = {
    jobs: [{ id: 81000 + idx, name: "ci", conclusion: "success", runner_name: `instabox-${idx}`, labels: ["instabox-large"], started_at: `${day}T10:00:30Z`, completed_at: `${day}T10:05:30Z`, steps: [] }],
  };
}
migRuns.reverse();
writeFileSync(join(work, "mig-runs.json"), JSON.stringify(migRuns));
writeFileSync(join(work, "mig-jobs.json"), JSON.stringify(migJobs));

const FAKE = `#!/usr/bin/env bash
# Fake gh: logs argv; serves runs/jobs/logs JSON; applies --created (including A..B) and --jq like gh.
set -u
printf '%s\\n' "$*" >>"$FAKE_LOG"
RUNS_FILE="\${FAKE_RUNS:-$FAKE_DIR/runs.json}"
JOBS_FILE="\${FAKE_JOBS:-$FAKE_DIR/jobs.json}"
LOGS_FILE="\${FAKE_LOGS:-$FAKE_DIR/logs.json}"
jqexpr="" created="" limit=20
if [ "$1 $2" = "api rate_limit" ]; then
  echo '{"resources":{"core":{"limit":5000,"remaining":'"\${FAKE_REMAINING:-4999}"',"reset":1794929432,"used":1}}}' | jq -r "$4"; exit 0
fi
if [ "$1 $2" = "run list" ]; then
  while [ $# -gt 0 ]; do case $1 in --jq) jqexpr=$2; shift 2 ;; --created) created=$2; shift 2 ;; --limit) limit=$2; shift 2 ;; *) shift ;; esac; done
  if [[ $created == *".."* ]]; then
    lo=\${created%%..*}
    hi=\${created#*..}
    hi_cmp="\${hi}T23:59:59Z"
    [[ $hi == *T* ]] && hi_cmp="$hi"
    jq --arg lo "$lo" --arg hi "$hi_cmp" --argjson n "$limit" '
      map(select(.createdAt >= $lo and .createdAt <= $hi)) | .[:$n]' "$RUNS_FILE" | jq -r "$jqexpr"
  else
    op=\${created%%[0-9]*}; date=\${created#"$op"}
    jq --arg op "$op" --arg d "$date" --argjson n "$limit" '
      map(select($op == "" or ($op == "<" and .createdAt < $d) or ($op == "<=" and .createdAt <= ($d + "T23:59:59Z")) or ($op == ">=" and .createdAt >= $d))) | .[:$n]' "$RUNS_FILE" | jq -r "$jqexpr"
  fi
  exit 0
fi
case $2 in
  repos/*/commits/*) [ "\${2##*/}" = abc1234 ] || { echo '{"message":"No commit found"}' >&2; exit 1; }
    echo '{"commit":{"committer":{"date":"2026-10-01T00:00:00Z"}}}' | jq -r "$4" ;;
  repos/*/actions/runs/*/attempts/1/jobs*) r=\${2#*/runs/}; r=\${r%%/*}; jq --arg r "$r" '.[$r]' "$JOBS_FILE" ;;
  repos/*/actions/jobs/*/logs) j=\${2#*/jobs/}; j=\${j%%/*}; jq -r --arg j "$j" '.[$j] // ""' "$LOGS_FILE" ;;
  *) echo "fake gh: unexpected call: $*" >&2; exit 9 ;;
esac
`;
writeFileSync(join(bin, "gh"), FAKE);
chmodSync(join(bin, "gh"), 0o755);

async function durations(args, env = {}) {
  const log = join(work, "calls.log");
  writeFileSync(log, "");
  const r = await run("bash", [SCRIPT, ...args], { env: { PATH: `${bin}:${process.env.PATH}`, FAKE_LOG: log, FAKE_DIR: work, ...env } });
  return { ...r, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

try {
  console.log("0. the skill keeps an identical copy");
  const copy = await run("cmp", [SCRIPT, join(ROOT, "skill", "ci-cache", "scripts", "job-durations.sh")]);
  check(copy.code === 0, "skill/ci-cache/scripts/job-durations.sh == scripts/job-durations.sh");

  console.log("1. default mode with --job: job-level conclusion filtering vs --run-success, plus IQR & labels");
  let r = await durations(["acme/widgets", "--job", "ci"]);
  check(r.code === 0, `exits 0${r.code ? `: ${r.stderr}` : ""}`);
  let rows = r.stdout.split("\n").filter((l) => /^\d+\t/.test(l));
  check(rows.length === 11 && rows.every((l) => l.split("\t")[4] === "ci"), "includes the run whose ci job succeeded despite flaky-e2e failing (11 total)");
  check(rows[0].split("\t")[7] === "boat-large,linux", "column 8 carries joined runner labels");

  r = await durations(["acme/widgets", "--job", "ci", "--run-success"]);
  rows = r.stdout.split("\n").filter((l) => /^\d+\t/.test(l));
  check(rows.length === 10, "--run-success restores strict run-level conclusion == success (10 runs)");
  check(r.stdout.includes("ci: n=10 median=610 s (10.2 min) min=480 max=760 p25-p75=502-735 s") || r.stdout.includes("ci: n=10 median=610 s (10.2 min) min=480 max=760 p25-p75=503-735 s"), `median & p25-p75 reported (got: ${r.stdout})`);

  console.log("2. --compare <date>: deterministic sorted table with p25-p75");
  r = await durations(["acme/widgets", "--compare", "2026-10-01"]);
  check(r.code === 0, `exits 0${r.code ? `: ${r.stderr}` : ""}`);
  const table = r.stdout;
  check(table.startsWith("First-attempt job duration, median, before vs since 2026-10-01 (workflow `ci.yml`, successful runs only, first attempts):"), "heading with cut-off and filters");
  check(table.includes("| Job | Before | After | Change |\n| --- | ---: | ---: | ---: |"), "markdown table");
  check(table.includes("| `ci` | 12.3 min (n=5, p25–p75 12.0 min–12.5 min, 11.7 min–12.7 min) | 8.3 min (n=5, p25–p75 8.2 min–8.5 min, 8.0 min–8.7 min) | -32 % |"), `ci: 740 s -> 500 s, -32% with IQR (got:\n${table})`);
  check(table.includes("| `lint` | 1.0 min (n=5, p25–p75 1.0 min–1.0 min, 1.0 min–1.0 min) | 1.0 min (n=5, p25–p75 1.0 min–1.0 min, 1.0 min–1.0 min) | +0 % |"), "lint unchanged");
  check(table.indexOf("| `ci` |") < table.indexOf("| `lint` |"), "deterministic alphabetical sort");
  check(!table.includes("WARNING:"), "no runner migration warning when labels are identical");
  check(r.calls.some((c) => c.includes("--created <2026-10-01")), "lists before with --created <date");
  check(r.calls.some((c) => c.includes("--created >=2026-10-01")), "lists after with --created >=date");

  console.log("3. --since / --until, --step, --with-cache, --by-runner, and --runner");
  r = await durations([
    "acme/widgets",
    "--job",
    "ci",
    "--run-success",
    "--since",
    "2026-09-22",
    "--until",
    "2026-10-08",
    "--compare",
    "2026-10-01",
    "--step",
    "Turbo build",
    "--with-cache",
    "--by-runner",
  ]);
  check(r.code === 0, `rich flags exit 0${r.code ? `: ${r.stderr}` : ""}`);
  check(r.calls.some((c) => c.includes("--created 2026-09-22..2026-10-01")), "--since bounds before with $since..$cut");
  check(r.calls.some((c) => c.includes("--created 2026-10-01..2026-10-08")), "--until bounds after with $cut..$until");
  check(r.stdout.includes("| `ci [boat-large,linux]` |"), "--by-runner stratifies by job x runner labels");
  check(r.stdout.includes("Cache (Before → After)") && r.stdout.includes("20.0% (rama) → 90.0% (rama)"), "--with-cache parses ci-cache metrics median hit rate & tier");
  check(r.stdout.includes("Step durations matching `Turbo build`:") && r.stdout.includes("`ci [boat-large,linux] / Turbo build`"), "--step reports matching step durations with 0 extra API calls");

  const filtered = await durations(["acme/widgets", "--runner", "boat-large", "--since", "2026-10-01", "--until", "2026-10-10"]);
  check(filtered.code === 0 && filtered.calls.some((c) => c.includes("--created 2026-10-01..2026-10-10")), "--since + --until without --compare passes --created $since..$until");
  const nomatch = await durations(["acme/widgets", "--runner", "nonexistent-runner"]);
  check(nomatch.code !== 0, "--runner filters out non-matching runners");

  console.log("4. --compare emits loud warning when runner labels change (e.g. Boat -> InstaBox)");
  r = await durations(["acme/widgets", "--job", "ci", "--compare", "2026-10-01"], {
    FAKE_RUNS: join(work, "mig-runs.json"),
    FAKE_JOBS: join(work, "mig-jobs.json"),
  });
  check(r.code === 0, "migration compare exits 0");
  check(
    r.stdout.includes("> **WARNING:** runner labels changed between before and after for `ci` (`boat-large` -> `instabox-large`)") &&
      r.stderr.includes("WARNING: runner labels changed between before and after for 'ci': [boat-large] -> [instabox-large]"),
    "warns loudly on both stdout and stderr when runner labels change",
  );

  console.log("5. --compare <commit>, small samples, and quota");
  r = await durations(["acme/widgets", "--job", "ci", "--run-success", "--compare", "abc1234"]);
  check(r.code === 0 && r.stdout.includes("before vs since abc1234 (2026-10-01T00:00:00Z)") && r.stdout.includes("| `ci` | 12.3 min"), "resolves commit");
  r = await durations(["acme/widgets", "--compare", "deadbee"]);
  check(r.code !== 0 && r.stderr.includes("could not resolve commit deadbee"), "unknown commit fails clearly");
  r = await durations(["acme/widgets", "--compare", "last week"]);
  check(r.code !== 0 && r.stderr.includes("--compare takes a date"), "bad --compare fails clearly");
  r = await durations(["acme/widgets", "--job", "ci", "--run-success", "--compare", "2026-10-01", "--limit", "4"]);
  check(r.code === 0 && /\| -?\d+ % \* \|/.test(r.stdout) && r.stdout.includes("fewer than 5 runs on one side"), `small sample is starred (got: ${r.stdout})`);
  r = await durations(["acme/widgets", "--compare", "2026-10-01"], { FAKE_REMAINING: "40" });
  check(r.code !== 0 && r.stderr.includes("needs ~43 API calls and only 40 are left"), "refuses when quota cannot cover it");
  check(!r.calls.some((c) => c.startsWith("run list")), "and makes no other call");

  console.log("e2e job-durations: OK");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
}
