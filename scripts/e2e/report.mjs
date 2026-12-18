#!/usr/bin/env node
// Tests report/report.sh (the report action) with fixtures taken from real output
// (turbo 2.11.10 run summaries, sccache 0.19.0 --stats-format json; sccache-warm.json is
// that same real output with larger counts and durations) and with a real turbo run that
// writes its summaries through TURBO_RUN_SUMMARY=true, as the setup action sets it.
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { check, ROOT, run } from "./lib.mjs";

const REPORT = join(ROOT, "report", "report.sh");
const FIXTURES = join(ROOT, "scripts", "e2e", "fixtures");
const TURBO = join(ROOT, "node_modules", ".bin", "turbo");
const work = mkdtempSync(join(tmpdir(), "ci-cache-report-e2e-"));

/** A job: RUNNER_TEMP with the setup action's state, a workspace and a summary file. */
function job(name, { session, fingerprint } = {}) {
  const dir = join(work, name);
  for (const d of ["temp/ci-cache", "workspace", "bin"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "summary"), "");
  if (session) {
    let content = `tier=${session.tier}\nbranch=${session.branch}\nworkdir=${join(dir, "workspace")}\n`;
    if (session.startedAtMs !== undefined) content += `started_at_ms=${session.startedAtMs}\n`;
    writeFileSync(join(dir, "temp/ci-cache/session"), content);
  }
  if (fingerprint) writeFileSync(join(dir, "temp/ci-cache/fingerprint-compare"), fingerprint);
  return dir;
}

/** A fake sccache that prints a fixture (or fails). */
function fakeSccache(dir, fixture) {
  const script = fixture
    ? `#!/bin/sh\n[ "$1" = --show-stats ] && cat '${join(FIXTURES, fixture)}'\n`
    : "#!/bin/sh\nexit 1\n";
  writeFileSync(join(dir, "bin", "sccache"), script);
  chmodSync(join(dir, "bin", "sccache"), 0o755);
}

/** Copies turbo run fixtures into workspace/.turbo/runs with an mtime relative to now. */
function turboRuns(dir, files, ageSeconds = -5) {
  const runs = join(dir, "workspace", ".turbo", "runs");
  mkdirSync(runs, { recursive: true });
  for (const file of files) {
    copyFileSync(join(FIXTURES, file), join(runs, file));
    const t = new Date(Date.now() - ageSeconds * 1000);
    utimesSync(join(runs, file), t, t);
  }
}


/** Installs ci-cache-go stats fixtures and the archive operation ledger in the job. */
function goAndArchiveFixtures(dir) {
  const stats = join(dir, "temp/ci-cache/go-stats");
  mkdirSync(stats, { recursive: true });
  copyFileSync(join(FIXTURES, "go-stats-1.json"), join(stats, "1.json"));
  copyFileSync(join(FIXTURES, "go-stats-2.json"), join(stats, "2.json"));
  copyFileSync(join(FIXTURES, "archives.jsonl"), join(dir, "temp/ci-cache/archives.jsonl"));
}

async function report(dir, { path, env = {} } = {}) {
  const r = await run("bash", [REPORT], {
    cwd: join(dir, "workspace"),
    env: {
      PATH: path ?? `${join(dir, "bin")}:${process.env.PATH}`,
      HOME: dir,
      RUNNER_TEMP: join(dir, "temp"),
      GITHUB_STEP_SUMMARY: join(dir, "summary"),
      GITHUB_WORKSPACE: join(dir, "workspace"),
      ...env,
    },
  });
  let summary = "";
  try {
    summary = readFileSync(join(dir, "summary"), "utf8");
  } catch {
    // a directory in the error case
  }
  return { ...r, summary, out: r.stdout + r.stderr };
}

/** PATH with only the tools report.sh needs (no jq): forces the python3 fallback. */
async function pathWithoutJq(dir) {
  const bin = join(dir, "bin");
  for (const tool of ["bash", "sed", "head", "find", "sort", "awk", "mktemp", "rm", "cat", "python3", "env"]) {
    const found = (await run("bash", ["-c", `command -v ${tool}`])).stdout.trim();
    symlinkSync(found, join(bin, tool));
  }
  return bin;
}

try {
  console.log("1. fixtures: sccache with hits and misses, turbo runs from this job, a fingerprint mismatch");
  let dir = job("full", { session: { tier: "rama", branch: "feature/<b>|x" }, fingerprint: "status=mismatch\nkeys=2\n" });
  fakeSccache(dir, "sccache-stats.json");
  turboRuns(dir, ["turbo-run-2.json"], 3600); // from before the setup step: ignored
  turboRuns(dir, ["turbo-run-1.json", "turbo-run-3.json"]);
  goAndArchiveFixtures(dir);
  let r = await report(dir);
  check(r.code === 0, "exits 0");
  check(r.summary.startsWith("### ci-cache\n"), "writes a ci-cache block to the job summary");
  check(r.summary.includes("| Session | `rama` (branch feature/&lt;b&gt;&#124;x) |"), "session tier and branch (escaped)");
  check(r.summary.includes("| sccache | 1 hits, 2 misses (33.3 % hit rate); no time-saved estimate (fewer than 10 compilations in this job to average) |"), "sccache: 1 hit, 2 misses, 33.3 %, and no estimate from 2 compilations");
  check(
    r.summary.includes("| Turbo | 2 of 4 tasks from cache, 0 remote / 2 local (50.0 %); 2 run(s), 276 ms wall; 339 ms of task time saved |"),
    "turbo: only this job's runs (2 of 4 from cache, 0 remote / 2 local, 276 ms wall), 339 ms saved",
  );
  check(
    r.summary.includes("<details open><summary>Turbo task breakdown (2/4 cached)</summary>") &&
      r.summary.includes("| `build` | 2/4 (50.0 %) | 0 | 2 | 2 | 0 | 533 ms | 339 ms |"),
    "turbo: expanded per-task-family breakdown table on misses",
  );
  check(
    r.summary.includes("`.turbo/*` in task inputs") &&
      r.summary.includes("0 remote hits with active session") &&
      r.summary.includes("Slowest missed tasks:"),
    "turbo: emits automatic red-flag callouts",
  );
  check(
    r.summary.includes("| Go | 11 of 14 lookups hit (78.6 %): 6 local, 5 remote, 3 misses; 15.0 MiB read, 6.0 MiB written in 5 writes; 1.2 s reading remote hits, 1 writes skipped over the size cap, 1 remote errors |"),
    "go: aggregated hits, bytes, time, skipped writes and remote errors",
  );
  check(
    r.summary.includes("| Archives | 1 exact, 1 prefix, 1 misses; restored 15.0 MiB in 2.0 s; 1 save(s) (2.0 MiB in 700 ms); source tier(s): branch+main |"),
    "archives: exact/prefix/misses, restored bytes, wall time, saves and source tiers",
  );
  check(r.summary.includes("**2 line(s) that enter the cache keys differ"), "fingerprint mismatch with the number of lines");
  check(!r.summary.includes("/tmp/sccache") && !r.out.includes("Local disk"), "never prints sccache's cache location");
  check(
    r.stdout.split("\n").every((l) => l === "" || l.startsWith("ci-cache report: ") || l.startsWith("ci-cache metrics: ")),
    "every log line is prefixed (no workflow commands)",
  );
  check(
    r.stdout.includes("ci-cache metrics: tier=rama turbo_cached=2 turbo_remote=0 turbo_attempted=4 turbo_wall_ms=276 turbo_saved_ms=339 turbo_restore_ms=0 sccache_hits=1 sccache_misses=2 sccache_avg_read_ms=0"),
    "emits machine-readable ci-cache metrics line",
  );

  console.log("2. the same without jq (python3 fallback)");
  dir = job("no-jq", { session: { tier: "rama", branch: "feature/x" }, fingerprint: "status=match\nkeys=0\n" });
  fakeSccache(dir, "sccache-stats.json");
  turboRuns(dir, ["turbo-run-1.json", "turbo-run-3.json"]);
  goAndArchiveFixtures(dir);
  r = await report(dir, { path: await pathWithoutJq(dir) });
  check(
    r.code === 0 &&
      r.summary.includes("1 hits, 2 misses (33.3 % hit rate)") &&
      r.summary.includes("2 of 4 tasks from cache, 0 remote / 2 local (50.0 %); 2 run(s), 276 ms wall; 339 ms of task time saved") &&
      r.summary.includes("| `build` | 2/4 (50.0 %) | 0 | 2 | 2 | 0 | 533 ms | 339 ms |"),
    "same numbers and task breakdown without jq",
  );
  check(r.summary.includes("11 of 14 lookups hit (78.6 %)") && r.summary.includes("1 exact, 1 prefix, 1 misses"), "same Go and archive numbers without jq");
  check(r.summary.includes("matches the sandbox's"), "fingerprint match");

  console.log("2b. a warm sccache: the time-saved estimate and avg hit read, with and without jq");
  dir = job("warm", { session: { tier: "rama", branch: "feature/x" } });
  fakeSccache(dir, "sccache-warm.json");
  r = await report(dir);
  // 90 hits × (24 s / 12 compilations) − 0.9 s reading them = 179.1 s; avg hit read = 900ms / 90 = 10ms.
  const estimate = "90 hits, 12 misses (88.2 % hit rate); est. ~2 min 59 s of compile time saved (hits × this job's average compile time over 12 compilations; summed over crates, not wall-clock); avg hit read 10 ms";
  check(r.code === 0 && r.summary.includes(`| sccache | ${estimate} |`), "hits × average compile time − hit reads and avg hit read latency");
  check(r.stdout.includes("sccache_hits=90 sccache_misses=12 sccache_avg_read_ms=10"), "metrics line includes sccache_avg_read_ms=10");
  r = await report(dir, { path: await pathWithoutJq(dir) });
  check(r.summary.includes(estimate), "the same estimate and avg hit read without jq");

  console.log("2c. ci-cache-go v1.3 wire and dropped-upload stats");
  dir = job("go-wire", { session: { tier: "rama", branch: "feature/go-wire" } });
  const goWireStats = join(dir, "temp/ci-cache/go-stats");
  mkdirSync(goWireStats, { recursive: true });
  writeFileSync(
    join(goWireStats, "1.json"),
    JSON.stringify({
      local_hits: 0,
      remote_hits: 1,
      misses: 0,
      writes: 2,
      write_skipped_large: 0,
      bytes_read: 1048576,
      bytes_written: 2097152,
      remote_errors: 0,
      remote_read_ms: 0,
      remote_writes: 1,
      remote_writes_dropped: 1,
      bytes_read_wire: 262144,
      bytes_written_wire: 524288,
    }),
  );
  r = await report(dir);
  check(
    r.code === 0 &&
      r.summary.includes(
        "| Go | 1 of 1 lookups hit (100.0 %): 0 local, 1 remote, 0 misses; 1.0 MiB read (256.0 KiB on wire), 2.0 MiB written in 2 writes (512.0 KiB on wire); 1 remote writes, 1 remote writes dropped |",
      ),
    "go: wire bytes, remote writes and dropped uploads are reported",
  );

  console.log("3. nothing to report");
  dir = job("empty");
  r = await report(dir, { path: "/usr/bin:/bin" });
  check(r.code === 0, "exits 0");
  check(r.summary.includes("no ci-cache session in this job") && r.summary.includes("sccache is not on PATH"), "says there is no session and no sccache");
  check(r.summary.includes("no turbo run summaries found") && r.summary.includes("--summarize"), "says how to get turbo summaries");
  check(r.summary.includes("not compared (fingerprint-compare off"), "fingerprint not compared");
  dir = job("idle", { session: { tier: "main", branch: "main" }, fingerprint: "status=skipped\nkeys=0\n" });
  fakeSccache(dir, "sccache-empty.json");
  r = await report(dir);
  check(r.summary.includes("no compilations went through sccache") && r.summary.includes("only on the branch tier"), "an idle sccache and a skipped comparison");

  console.log("4. failures never fail the step");
  dir = job("broken", { session: { tier: "rama", branch: "b" }, fingerprint: "status=error\n" });
  fakeSccache(dir, null);
  mkdirSync(join(dir, "workspace", ".turbo", "runs"), { recursive: true });
  writeFileSync(join(dir, "workspace", ".turbo", "runs", "bad.json"), "{not json");
  // report.sh only reads summaries newer than the setup state file; on fast filesystems
  // both writes can land in the same timestamp, so make this one unambiguously newer.
  const newerThanSetup = new Date(Date.now() + 1000);
  utimesSync(join(dir, "workspace", ".turbo", "runs", "bad.json"), newerThanSetup, newerThanSetup);
  r = await report(dir);
  check(r.code === 0 && r.summary.includes("could not read sccache's stats"), "sccache failing → a row that says so, exit 0");
  check(r.summary.includes("could not read the turbo run summaries"), "broken turbo JSON → a row that says so");
  check(r.summary.includes("could not be compared"), "fingerprint error");
  r = await report(dir, { env: { GITHUB_STEP_SUMMARY: join(dir, "temp") } });
  check(r.code === 0, "an unwritable job summary still exits 0");

  console.log("5. a real turbo run with TURBO_RUN_SUMMARY=true (what the setup action exports)");
  dir = job("real-turbo", { session: { tier: "rama", branch: "feature/real" } });
  const ws = join(dir, "workspace");
  const files = {
    "package.json": JSON.stringify({ name: "root", private: true, packageManager: "npm@10.9.2", workspaces: ["packages/*"] }),
    "turbo.json": JSON.stringify({ tasks: { build: { outputs: ["dist/**"] } } }),
    "packages/app/package.json": JSON.stringify({ name: "app", version: "1.0.0", scripts: { build: "node build.js" } }),
    "packages/app/build.js": 'require("node:fs").mkdirSync("dist", { recursive: true });\n',
    ".gitignore": "node_modules\ndist\n.turbo\n",
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(ws, path, ".."), { recursive: true });
    writeFileSync(join(ws, path), content);
  }
  await run("git", ["-C", ws, "init", "-q"]);
  await run("git", ["-C", ws, "add", "-A"]);
  await run("git", ["-C", ws, "-c", "user.email=e2e@local", "-c", "user.name=e2e", "commit", "-q", "-m", "x"]);
  const turboEnv = { ...process.env, TURBO_RUN_SUMMARY: "true", TURBO_TELEMETRY_DISABLED: "1", TURBO_NO_UPDATE_NOTIFIER: "1", DO_NOT_TRACK: "1" };
  await new Promise((resolve) => setTimeout(resolve, 1100)); // run summaries strictly newer than the state file
  for (let i = 0; i < 2; i++) {
    const t = await run(TURBO, ["run", "build"], { cwd: ws, env: turboEnv });
    check(t.code === 0, `turbo run build #${i + 1} succeeds`);
  }
  // A PATH without sccache: the host's real sccache server must not be touched.
  r = await report(dir, { path: await pathWithoutJq(dir) });
  check(
    r.code === 0 && /\| Turbo \| 1 of 2 tasks from cache, 0 remote \/ 1 local \(50\.0 %\); 2 run\(s\), [0-9.]+ (ms|s) wall(; [0-9.]+ (ms|s) of task time saved)? \|/.test(r.summary),
    "counts the real run summaries: 1 of 2 from cache (and the time saved, when turbo measured any)",
  );

  console.log("6. multi-family Turbo breakdown, red flags (cache:false, loose, remote restore), started_at_ms, and 100% cached collapse");
  dir = job("rich-turbo", { session: { tier: "rama", branch: "feature/rich", startedAtMs: 2000000 } });
  const richRunsDir = join(dir, "workspace", ".turbo", "runs");
  mkdirSync(richRunsDir, { recursive: true });
  // Stale run with startTime < started_at_ms (must be excluded even with newer mtime!).
  writeFileSync(
    join(richRunsDir, "0-stale.json"),
    JSON.stringify({
      envMode: "strict",
      execution: { cached: 1, attempted: 1, startTime: 1000000, endTime: 1000500 },
      tasks: [{ taskId: "old#build", task: "build", cache: { status: "HIT", source: "LOCAL", timeSaved: 500 }, execution: { startTime: 1000000, endTime: 1000100 } }],
    }),
  );
  // Noise inside node_modules (must be pruned by find!).
  mkdirSync(join(dir, "workspace", "node_modules", "pkg", ".turbo", "runs"), { recursive: true });
  writeFileSync(join(dir, "workspace", "node_modules", "pkg", ".turbo", "runs", "noise.json"), "{bad json inside node_modules");
  // Active run with remote hit, cacheable miss, uncacheable task, loose envMode.
  writeFileSync(
    join(richRunsDir, "1-active.json"),
    JSON.stringify({
      envMode: "loose",
      execution: { cached: 1, attempted: 3, startTime: 2001000, endTime: 2004500 },
      tasks: [
        {
          taskId: "app#typecheck",
          task: "typecheck",
          cache: { status: "HIT", source: "REMOTE", local: false, remote: true, timeSaved: 5000 },
          resolvedTaskDefinition: { cache: true },
          execution: { startTime: 2001000, endTime: 2001400 },
          inputs: { "index.ts": "aaa" },
        },
        {
          taskId: "app#test",
          task: "test",
          cache: { status: "MISS", local: false, remote: false, timeSaved: 0 },
          resolvedTaskDefinition: { cache: true },
          execution: { startTime: 2001400, endTime: 2003400 },
          inputs: { "index.test.ts": "bbb" },
        },
        {
          taskId: "app#deploy-dry",
          task: "deploy-dry",
          cache: { status: "MISS", local: false, remote: false, timeSaved: 0 },
          resolvedTaskDefinition: { cache: false },
          execution: { startTime: 2003400, endTime: 2004500 },
          inputs: {},
        },
      ],
    }),
  );
  const richJq = await report(dir);
  const richPy = await report(dir, { path: await pathWithoutJq(dir) });
  check(
    richJq.code === 0 &&
      richJq.summary.includes("1 of 3 tasks from cache, 1 remote / 0 local (33.3 %); 1 run(s), 3.5 s wall; 5.0 s of task time saved; 400 ms remote restore"),
    "rich Turbo row includes remote/local split, wall time, saved time, and remote restore overhead (and excludes stale startTime + node_modules)",
  );
  check(
    richJq.summary.includes("| `test` | 0/1 (0.0 %) | 0 | 0 | 1 | 0 | 2.0 s | 0 ms |") &&
      richJq.summary.includes("| `deploy-dry` | 0/1 (0.0 %) | 0 | 0 | 0 | 1 | 1.1 s | 0 ms |") &&
      richJq.summary.includes("| `typecheck` | 1/1 (100.0 %) | 1 | 0 | 0 | 0 | 0 ms | 5.0 s |"),
    "per-task-family breakdown sorted by miss wall time with uncacheable count",
  );
  check(
    richJq.summary.includes("Uncacheable tasks (`cache: false`):") &&
      richJq.summary.includes("`app#deploy-dry`") &&
      richJq.summary.includes("`envMode: loose`:") &&
      !richJq.summary.includes("0 remote hits with active session"),
    "red flags show cache:false and loose envMode without false 0-remote-hit warning",
  );
  check(richJq.stdout.includes("turbo_cached=1 turbo_remote=1 turbo_attempted=3 turbo_wall_ms=3500 turbo_saved_ms=5000 turbo_restore_ms=400"), "metrics line matches rich Turbo stats");
  check(richPy.summary.includes("| `test` | 0/1 (0.0 %) | 0 | 0 | 1 | 0 | 2.0 s | 0 ms |") && richPy.summary.includes("`envMode: loose`:"), "python3 fallback matches jq rich Turbo breakdown");

  // 100% cached run collapses the breakdown details block.
  const allHitDir = job("all-hit", { session: { tier: "rama", branch: "feature/all-hit", startedAtMs: 2000000 } });
  mkdirSync(join(allHitDir, "workspace", ".turbo", "runs"), { recursive: true });
  writeFileSync(
    join(allHitDir, "workspace", ".turbo", "runs", "hit.json"),
    JSON.stringify({
      envMode: "strict",
      execution: { cached: 1, attempted: 1, startTime: 2001000, endTime: 2001200 },
      tasks: [{ taskId: "app#lint", task: "lint", cache: { status: "HIT", source: "REMOTE", local: false, remote: true, timeSaved: 900 }, resolvedTaskDefinition: { cache: true }, execution: { startTime: 2001000, endTime: 2001200 } }],
    }),
  );
  r = await report(allHitDir);
  check(r.summary.includes("<details><summary>Turbo task breakdown (1/1 — 100% cached)</summary>"), "100% cached run collapses breakdown (<details> without open)");

  console.log("7. extra sccache stats (timeouts, read/write errors) with jq and python3");
  dir = job("sccache-errors", { session: { tier: "rama", branch: "feature/sc-err" } });
  const scErrJson = JSON.parse(readFileSync(join(FIXTURES, "sccache-warm.json"), "utf8"));
  scErrJson.stats.cache_timeouts = 2;
  scErrJson.stats.cache_read_errors = 3;
  scErrJson.stats.cache_write_errors = 1;
  writeFileSync(join(dir, "sccache-err.json"), JSON.stringify(scErrJson));
  writeFileSync(join(dir, "bin", "sccache"), `#!/bin/sh\n[ "$1" = --show-stats ] && cat '${join(dir, "sccache-err.json")}'\n`);
  chmodSync(join(dir, "bin", "sccache"), 0o755);
  r = await report(dir);
  check(
    r.summary.includes("2 cache timeout(s); 3 cache read error(s); 1 cache write error(s)"),
    "surfaces non-zero sccache timeouts and read/write errors (jq)",
  );
  r = await report(dir, { path: await pathWithoutJq(dir) });
  check(
    r.summary.includes("2 cache timeout(s); 3 cache read error(s); 1 cache write error(s)"),
    "surfaces non-zero sccache timeouts and read/write errors (python3)",
  );

  console.log("8. late-job toolchain drift check re-diffs against sandbox and uploads true CI fingerprint");
  let uploadedBody = "";
  let uploadCount = 0;
  const mockServer = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "PUT" && req.url === "/v1/fingerprint") {
        uploadCount += 1;
        uploadedBody = Buffer.concat(chunks).toString("utf8");
        return res.writeHead(204).end();
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const mockUrl = `http://127.0.0.1:${mockServer.address().port}`;
  try {
    dir = job("drift", { session: { tier: "rama", branch: "feature/drift" }, fingerprint: "status=match\nkeys=0\n" });
    writeFileSync(
      join(dir, "temp/ci-cache/ci-fingerprint.txt"),
      "== machine\narch:         x86_64\n== node\nnode_major:   v20\npm_major:     pnpm@9\nturbo.json:   present\nturbo:        (not installed)\n",
    );
    writeFileSync(
      join(dir, "temp/ci-cache/sandbox-fingerprint.txt"),
      "== machine\narch:         x86_64\n== node\nnode_major:   v22\npm_major:     pnpm@10\nturbo.json:   present\nturbo:        2.11.10\n",
    );
    const driftScripts = join(dir, "scripts");
    mkdirSync(driftScripts);
    writeFileSync(
      join(driftScripts, "cache-fingerprint.sh"),
      "#!/usr/bin/env bash\nprintf '== machine\\narch:         x86_64\\n== node\\nnode_major:   v24\\npm_major:     pnpm@10\\nturbo.json:   present\\nturbo:        2.11.10\\n'\n",
    );
    chmodSync(join(driftScripts, "cache-fingerprint.sh"), 0o755);
    copyFileSync(join(ROOT, "scripts", "fingerprint-diff.sh"), join(driftScripts, "fingerprint-diff.sh"));
    chmodSync(join(driftScripts, "fingerprint-diff.sh"), 0o755);

    r = await report(dir, {
      env: {
        CI_CACHE_SCRIPTS: driftScripts,
        CI_CACHE_URL: mockUrl,
        CI_CACHE_TOKEN: "fake-session-token",
      },
    });
    check(r.code === 0, "drift check exits 0");
    check(
      r.stdout.includes("::warning title=ci-cache toolchain drift::") && r.stdout.includes("node_major (v20 -> v24)"),
      "emits toolchain drift ::warning",
    );
    check(
      r.stdout.includes("::warning title=ci-cache cache key mismatch::node_major: sandbox=v22 ci=v24"),
      "emits real late-job KEY mismatch ::warning",
    );
    check(
      r.summary.includes("**1 line(s) that enter the cache keys differ from the sandbox's** (detected at report time after toolchain drift") &&
        r.summary.includes("| node_major | v22 | v24 |"),
      "updates summary fingerprint row from false match to mismatch with table",
    );
    check(uploadCount === 1 && uploadedBody.includes("node_major:   v24"), "uploads late-job CI fingerprint to Worker on rama");
    check(!r.stdout.includes(mockUrl) && !r.stdout.includes("fake-session-token"), "never logs Worker URL or token");

    // main-ro must NOT upload late-job fingerprint.
    uploadCount = 0;
    const roDir = job("drift-ro", { session: { tier: "main-ro", branch: "main" }, fingerprint: "status=skipped\nkeys=0\n" });
    writeFileSync(join(roDir, "temp/ci-cache/ci-fingerprint.txt"), "== machine\narch: x86_64\n== node\nnode_major: v20\n");
    r = await report(roDir, {
      env: { CI_CACHE_SCRIPTS: driftScripts, CI_CACHE_URL: mockUrl, CI_CACHE_TOKEN: "fake-session-token" },
    });
    check(r.code === 0 && uploadCount === 0, "main-ro does not PUT late-job CI fingerprint");
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }

  console.log("9. sanitized Turbo digest PUT /v1/fingerprint/turbo and cross-side miss attribution (all 6 causality levels)");
  let uploadedTurboDigest = null;
  let turboPutCount = 0;
  let sandboxDigestToServe = null;
  const turboServer = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "PUT" && req.url === "/v1/fingerprint/turbo") {
        turboPutCount += 1;
        uploadedTurboDigest = Buffer.concat(chunks).toString("utf8");
        return res.writeHead(204).end();
      }
      if (req.method === "GET" && req.url === "/v1/fingerprint/turbo") {
        if (!sandboxDigestToServe) return res.writeHead(404).end();
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(sandboxDigestToServe));
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((resolve) => turboServer.listen(0, "127.0.0.1", resolve));
  const turboServerUrl = `http://127.0.0.1:${turboServer.address().port}`;
  try {
    // 9a. Sanitization + causality levels (1) never ran, (4) dep cascade, (5) task env drift, (6) package inputs drift
    dir = job("turbo-attrib", { session: { tier: "rama", branch: "feature/attrib", startedAtMs: 2000000 } });
    const runsDir = join(dir, "workspace", ".turbo", "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(
      join(runsDir, "run.json"),
      JSON.stringify({
        turboVersion: "2.11.10",
        envMode: "strict",
        frameworkInference: true,
        user: "sensitive-user-name",
        repoPath: "/secret/local/repo/path",
        scmState: { sha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555" },
        globalCacheInputs: {
          files: { "package.json": "11112222333344445555666677778888" },
          hashOfExternalDependencies: "abcdef0123456789abcdef",
          hashOfInternalDependencies: "",
          environmentVariables: {
            configured: ["PUBLIC_ENV=raw-nonsecret-value", "MY_API_SECRET=super-secret-value-999"],
            inferred: [],
          },
        },
        execution: { cached: 0, attempted: 4, startTime: 2001000, endTime: 2009000 },
        tasks: [
          {
            taskId: "pkg-a#build",
            task: "build",
            hash: "ci-hash-a",
            command: "secret-cmd --flag",
            cliArguments: ["--secret-arg"],
            expandedOutputs: ["dist/secret.js"],
            logFile: "packages/a/.turbo/turbo-build.log",
            dependencies: [],
            inputs: { "src/a.ts": "ci-file-hash-a" },
            environmentVariables: { configured: ["TASK_FLAG=ci-only-val", "STRIPE_KEY=sk_live_never_leak"], inferred: [] },
            resolvedTaskDefinition: { cache: true },
            cache: { status: "MISS", local: false, remote: false, timeSaved: 0 },
            execution: { startTime: 2001000, endTime: 2004000 },
          },
          {
            taskId: "pkg-b#build",
            task: "build",
            hash: "ci-hash-b",
            dependencies: ["pkg-a#build"],
            inputs: { "src/b.ts": "same-b" },
            environmentVariables: { configured: [], inferred: [] },
            resolvedTaskDefinition: { cache: true },
            cache: { status: "MISS", local: false, remote: false, timeSaved: 0 },
            execution: { startTime: 2004000, endTime: 2006000 },
          },
          {
            taskId: "pkg-c#build",
            task: "build",
            hash: "ci-hash-c",
            dependencies: [],
            inputs: { "src/c.ts": "ci-modified-c" },
            environmentVariables: { configured: [], inferred: [] },
            resolvedTaskDefinition: { cache: true },
            cache: { status: "MISS", local: false, remote: false, timeSaved: 0 },
            execution: { startTime: 2006000, endTime: 2007500 },
          },
          {
            taskId: "pkg-d#test",
            task: "test",
            hash: "ci-hash-d",
            dependencies: [],
            inputs: { "src/d.ts": "same-d" },
            environmentVariables: { configured: [], inferred: [] },
            resolvedTaskDefinition: { cache: true },
            cache: { status: "MISS", local: false, remote: false, timeSaved: 0 },
            execution: { startTime: 2007500, endTime: 2009000 },
          },
        ],
      }),
    );

    // First run once without sandbox digest to inspect uploaded CI digest, then synthesize matching sandbox digest.
    r = await report(dir, { env: { CI_CACHE_URL: turboServerUrl, CI_CACHE_TOKEN: "tok-turbo-123" } });
    check(r.code === 0 && turboPutCount === 1 && uploadedTurboDigest !== null, "uploads sanitized CI Turbo digest on rama");
    check(
      !uploadedTurboDigest.includes("sensitive-user-name") &&
        !uploadedTurboDigest.includes("/secret/local/repo/path") &&
        !uploadedTurboDigest.includes("secret-cmd") &&
        !uploadedTurboDigest.includes("secret-arg") &&
        !uploadedTurboDigest.includes("dist/secret.js") &&
        !uploadedTurboDigest.includes("turbo-build.log") &&
        !uploadedTurboDigest.includes("super-secret-value-999") &&
        !uploadedTurboDigest.includes("raw-nonsecret-value") &&
        !uploadedTurboDigest.includes("ci-only-val") &&
        !uploadedTurboDigest.includes("sk_live_never_leak"),
      "sanitized digest strips user/repoPath/command/cliArguments/expandedOutputs/logFile and never stores raw env values or secrets",
    );
    const ciDigest = JSON.parse(uploadedTurboDigest);
    check(
      ciDigest.v === 1 &&
        ciDigest.global.envConfigured.MY_API_SECRET === "<redacted-set>" &&
        /^[0-9a-f]{16}$/.test(ciDigest.global.envConfigured.PUBLIC_ENV) &&
        ciDigest.tasks["pkg-a#build"].envConfigured.STRIPE_KEY === "<redacted-set>",
      "redacts secret env keys to <redacted-set> and truncates non-secret hashes to 16 hex chars",
    );

    // Now serve a sandbox digest differing in task env (pkg-a), dep cascade (pkg-b), inputs (pkg-c), missing task (pkg-d)
    sandboxDigestToServe = structuredClone(ciDigest);
    sandboxDigestToServe.tasks["pkg-a#build"].hash = "sb-hash-a";
    sandboxDigestToServe.tasks["pkg-a#build"].envConfigured.TASK_FLAG = "0000000000000000";
    sandboxDigestToServe.tasks["pkg-b#build"].hash = "sb-hash-b";
    sandboxDigestToServe.tasks["pkg-c#build"].hash = "sb-hash-c";
    sandboxDigestToServe.tasks["pkg-c#build"].inputsHash = "ffffffffffffffff";
    delete sandboxDigestToServe.tasks["pkg-d#test"];

    r = await report(dir, { env: { CI_CACHE_URL: turboServerUrl, CI_CACHE_TOKEN: "tok-turbo-123" } });
    check(
      r.code === 0 &&
        r.summary.includes("#### Turbo miss root causes vs sandbox") &&
        r.summary.includes("| `pkg-a#build` |") &&
        r.summary.includes("task env drift (TASK_FLAG)") &&
        r.summary.includes("upstream dependency cascade (pkg-a#build)") &&
        r.summary.includes("package file input drift") &&
        r.summary.includes("sandbox never ran task"),
      `classifies tasks across causality levels (1,4,5,6) (got:\n${r.summary})`,
    );

    // 9b. Causality level (3): global env/file drift
    sandboxDigestToServe = structuredClone(ciDigest);
    sandboxDigestToServe.global.envConfigured.PUBLIC_ENV = "9999999999999999";
    sandboxDigestToServe.tasks["pkg-a#build"].hash = "sb-hash-a";
    r = await report(dir, { env: { CI_CACHE_URL: turboServerUrl, CI_CACHE_TOKEN: "tok-turbo-123" } });
    check(r.summary.includes("global drift: global env: PUBLIC_ENV"), "classifies global env drift naming exact env var");

    // 9c. Causality level (2): commit/rebase SHA drift
    sandboxDigestToServe = structuredClone(ciDigest);
    sandboxDigestToServe.scmSha = "1111000022223333444455556666777788889999";
    sandboxDigestToServe.tasks["pkg-a#build"].hash = "sb-hash-a";
    r = await report(dir, { env: { CI_CACHE_URL: turboServerUrl, CI_CACHE_TOKEN: "tok-turbo-123" } });
    check(r.summary.includes("commit/rebase SHA drift (sandbox 1111000 vs ci aaaa111)"), "classifies commit/rebase SHA drift");

    // 9d. main-ro MUST NOT PUT /v1/fingerprint/turbo
    turboPutCount = 0;
    const roTurbo = job("turbo-ro", { session: { tier: "main-ro", branch: "main", startedAtMs: 2000000 } });
    mkdirSync(join(roTurbo, "workspace", ".turbo", "runs"), { recursive: true });
    copyFileSync(join(runsDir, "run.json"), join(roTurbo, "workspace", ".turbo", "runs", "run.json"));
    r = await report(roTurbo, { env: { CI_CACHE_URL: turboServerUrl, CI_CACHE_TOKEN: "tok-turbo-123" } });
    check(r.code === 0 && turboPutCount === 0, "main-ro never PUTs /v1/fingerprint/turbo");
  } finally {
    await new Promise((resolve) => turboServer.close(resolve));
  }

  console.log("e2e report: OK");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
}
