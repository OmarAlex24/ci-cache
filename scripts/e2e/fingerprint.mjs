#!/usr/bin/env node
// Sandbox vs CI fingerprint comparison, end to end against `wrangler dev`:
// ci-cache-env.sh (sandbox key) uploads the sandbox's cache fingerprint, then
// setup/fingerprint-compare.sh (the setup action's step, with a branch-tier CI session
// for the same branch) downloads it and compares it with its own.
// The CI session is signed with .dev.vars' SESSION_SECRET: real OIDC only exists in Actions.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { check, mintSession, ROOT, run, startWorker } from "./lib.mjs";

const ENV_SCRIPT = join(ROOT, "scripts", "ci-cache-env.sh");
const FP_SCRIPT = join(ROOT, "scripts", "cache-fingerprint.sh");
const CHECK_SCRIPT = join(ROOT, "scripts", "ci-cache-check.sh");
const COMPARE = join(ROOT, "setup", "fingerprint-compare.sh");
const REPO = "acme/e2e-fingerprint";
const REPO_ID = 555000222;
const BRANCH = "feature/fingerprint-e2e";

const key = `sk_${randomBytes(24).toString("base64url")}`;
const hash = createHash("sha256").update(key).digest("hex");
const worker = await startWorker({
  vars: { SANDBOX_KEYS: JSON.stringify({ [hash]: { repoId: REPO_ID, repo: REPO, label: "e2e" } }) },
});
const work = mkdtempSync(join(tmpdir(), "ci-cache-fingerprint-e2e-"));
// Sandbox and CI share the checkout path and HOME, as with mount-workdir on a Boat runner.
const checkout = join(work, "repo");
const home = join(work, "home");
mkdirSync(checkout);
mkdirSync(home);
// Provide a minimal sccache stub if sccache is not installed on this host so ci-cache-env.sh
// exports RUSTC_WRAPPER=sccache identically to a Rust sandbox/CI runner.
let testPath = process.env.PATH ?? "";
const hasSccache = testPath.split(":").some((dir) => dir && existsSync(join(dir, "sccache")));
if (!hasSccache) {
  const stubBin = join(work, "bin");
  mkdirSync(stubBin);
  const stub = join(stubBin, "sccache");
  writeFileSync(stub, '#!/usr/bin/env bash\nif [ "${1:-}" = "--version" ]; then echo "sccache 0.10.0"; fi\nexit 0\n');
  chmodSync(stub, 0o755);
  testPath = `${stubBin}:${testPath}`;
}
const base = { PATH: testPath, HOME: home, SCCACHE_SERVER_PORT: "4998", LANG: "C" };

/** The sandbox: ci-cache-env.sh with RUSTFLAGS; returns its output and the loaded exports. */
async function sandbox(rustflags, extraEnv = {}) {
  const env = { ...base, CI_CACHE_URL: worker.url, CI_CACHE_SANDBOX_KEY: key, RUSTFLAGS: rustflags, ...extraEnv };
  const r = await run("bash", [ENV_SCRIPT, checkout], { env, cwd: checkout });
  const dump = await run("bash", ["-c", `set -a; source "${home}/.ci-cache.env"; env`], { env: { PATH: base.PATH } });
  const exports = Object.fromEntries(
    dump.stdout
      .split("\n")
      .filter((l) => /^(TURBO_|SCCACHE_|CARGO_|RUSTC_)/.test(l))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  return { ...r, out: r.stdout + r.stderr, exports };
}

/** The setup action's compare step, with the environment the session step leaves behind. */
// `rustflags: undefined` leaves RUSTFLAGS unset (spawn drops undefined values). CI uses sccache
// (RUSTC_WRAPPER) unless `wrapper` is null, whatever the host has installed.
async function ci({ name, rustflags, exports, tier = "rama", branch = BRANCH, kind = "ci", wrapper = "sccache", extraEnv = {} }) {
  const dir = join(work, name);
  mkdirSync(dir);
  for (const f of ["summary", "output"]) writeFileSync(join(dir, f), "");
  const token = await mintSession({ repoId: REPO_ID, repo: REPO, tier, branch, kind });
  const env = {
    ...base,
    ...exports,
    TURBO_API: worker.url,
    TURBO_TOKEN: token,
    SCCACHE_WEBDAV_TOKEN: token,
    RUSTFLAGS: rustflags,
    RUSTC_WRAPPER: wrapper ?? undefined,
    INPUT_TIER: tier,
    INPUT_BRANCH: branch,
    GITHUB_STEP_SUMMARY: join(dir, "summary"),
    GITHUB_OUTPUT: join(dir, "output"),
    RUNNER_TEMP: dir,
    ...extraEnv,
  };
  const r = await run("bash", [COMPARE], { env, cwd: checkout });
  const out = r.stdout + r.stderr;
  return {
    ...r,
    out,
    token,
    warnings: r.stdout.split("\n").filter((l) => l.startsWith("::warning")),
    summary: readFileSync(join(dir, "summary"), "utf8"),
    output: readFileSync(join(dir, "output"), "utf8"),
    state: (() => {
      try {
        return readFileSync(join(dir, "ci-cache", "fingerprint-compare"), "utf8");
      } catch {
        return "";
      }
    })(),
  };
}

try {
  const git = (...args) => run("git", ["-C", checkout, ...args]);
  await git("init", "-q", "-b", BRANCH);
  await git("-c", "user.email=e2e@local", "-c", "user.name=e2e", "commit", "-q", "--allow-empty", "-m", "x");

  console.log("1. the sandbox uploads its fingerprint (RUSTFLAGS=-D warnings)");
  const sb = await sandbox("-D warnings");
  check(sb.code === 0, "ci-cache-env.sh exits cleanly");
  check(sb.out.includes("cache fingerprint uploaded"), "it says the fingerprint was uploaded");
  check(!sb.out.includes(key) && !sb.out.includes(sb.exports.TURBO_TOKEN), "doesn't print the key or the token");
  const ciToken = await mintSession({ repoId: REPO_ID, repo: REPO, tier: "rama", branch: BRANCH, kind: "ci" });
  const stored = await fetch(`${worker.url}/v1/fingerprint`, { headers: { authorization: `Bearer ${ciToken}` } });
  const text = await stored.text();
  check(stored.status === 200 && stored.headers.get("x-fingerprint-kind") === "sandbox", "the branch's CI can read it");
  check(text.includes("RUSTFLAGS=-D warnings") && text.includes(`checkout:     `), "it holds the sandbox's RUSTFLAGS and checkout");
  check(!text.includes(key) && !text.includes(sb.exports.TURBO_TOKEN), "it holds neither the sandbox key nor the session token");
  check(!/TURBO_TOKEN|SCCACHE_WEBDAV_TOKEN/.test(text), "no *_TOKEN variable at all");
  check(!/SCCACHE_WEBDAV_ENDPOINT|TURBO_API|CI_CACHE_URL|CI_CACHE_GO_URL/.test(text) && !text.includes(worker.url), "no endpoint URL variable or Worker URL in uploaded fingerprint");

  console.log("2. CI with another RUSTFLAGS");
  let r = await ci({ name: "mismatch", rustflags: "-C debuginfo=0", exports: sb.exports });
  check(r.code === 0, "the compare step exits 0");
  check(
    r.warnings.includes("::warning title=ci-cache cache key mismatch::RUSTFLAGS: sandbox=-D warnings ci=-C debuginfo=0"),
    "warns RUSTFLAGS: sandbox=-D warnings ci=-C debuginfo=0",
  );
  check(r.warnings.length === 1, `exactly one warning (got ${r.warnings.length}: vCPU, RAM, kernel... are not warnings)`);
  check(r.summary.includes("### ci-cache: sandbox vs CI fingerprint") && r.summary.includes("| RUSTFLAGS | -D warnings | -C debuginfo=0 |"), "adds a table to the job summary");
  check(r.output.includes("fingerprint-compare=mismatch") && r.state.includes("status=mismatch\nkeys=1"), "output fingerprint-compare=mismatch, state for the report");
  check(!r.out.includes(r.token) && !r.summary.includes(worker.url) && !r.out.includes(worker.url), "never prints the token or the Worker URL");

  console.log("3. CI with the same values");
  r = await ci({ name: "match", rustflags: "-D warnings", exports: sb.exports });
  check(r.code === 0 && r.warnings.length === 0, "no warnings");
  check(r.output.includes("fingerprint-compare=match") && r.summary.includes("match on every line"), "reports a match");

  console.log("4. no sandbox fingerprint for the branch");
  r = await ci({ name: "none", rustflags: "-D warnings", exports: sb.exports, branch: "feature/never-built" });
  check(r.code === 0 && r.warnings.length === 0 && r.summary === "", "silent: no warning and no summary");
  check(r.out.includes("no sandbox fingerprint for branch") && r.output.includes("fingerprint-compare=none"), "just a log line");

  console.log("5. hostile sandbox values are escaped");
  const sandboxToken = await mintSession({ repoId: REPO_ID, repo: REPO, tier: "rama", branch: "feature/hostile", kind: "sandbox" });
  const hostile = text.replace("RUSTFLAGS=-D warnings", "RUSTFLAGS=-D x%0A::error::pwned <img src=x>|`[a](b)`");
  const put = await fetch(`${worker.url}/v1/fingerprint`, { method: "PUT", body: hostile, headers: { authorization: `Bearer ${sandboxToken}` } });
  check(put.status === 204, "a sandbox fingerprint is stored with PUT");
  r = await ci({ name: "hostile", rustflags: "-D warnings", exports: sb.exports, branch: "feature/hostile" });
  check(r.warnings.length === 1 && r.warnings[0].includes("sandbox=-D x%250A::error::pwned"), "% is escaped in the workflow command");
  check(!r.stdout.split("\n").some((l) => l.startsWith("::error")), "no injected workflow command");
  check(r.summary.includes("&lt;img src=x&gt;&#124;&#96;&#91;a&#93;(b)&#96;") && !r.summary.includes("<img"), "markdown/HTML is escaped in the summary");

  console.log("6. main and main-ro");
  r = await ci({ name: "main", rustflags: "-D warnings", exports: sb.exports, tier: "main", branch: "main" });
  check(r.code === 0 && r.out.includes("CI fingerprint uploaded") && r.output.includes("fingerprint-compare=skipped"), "main uploads its fingerprint and skips the comparison");
  const sbSession = await mintSession({ repoId: REPO_ID, repo: REPO, tier: "rama", branch: "feature/new", kind: "sandbox" });
  const fromMain = await fetch(`${worker.url}/v1/fingerprint`, { headers: { authorization: `Bearer ${sbSession}` } });
  check(fromMain.status === 200 && fromMain.headers.get("x-fingerprint-source") === "main", "a sandbox on a new branch reads main's CI fingerprint");
  r = await ci({ name: "main-ro", rustflags: "-D warnings", exports: sb.exports, tier: "main-ro", branch: "main" });
  check(r.code === 0 && !r.out.includes("CI fingerprint uploaded") && r.output.includes("fingerprint-compare=skipped"), "main-ro doesn't upload");

  console.log("7. a failed upload never breaks the sandbox");
  const broken = await run("bash", [ENV_SCRIPT, checkout], {
    env: { ...base, CI_CACHE_URL: worker.url, CI_CACHE_SANDBOX_KEY: key, CI_CACHE_FINGERPRINT_SCRIPT: join(work, "missing.sh") },
    cwd: checkout,
  });
  check(broken.code === 0 && broken.stderr.includes("warning") && broken.stderr.includes("not uploaded"), "a missing cache-fingerprint.sh is a warning, exit 0");
  const off = await run("bash", [ENV_SCRIPT, checkout], {
    env: { ...base, CI_CACHE_URL: worker.url, CI_CACHE_SANDBOX_KEY: key, CI_CACHE_FINGERPRINT: "false" },
    cwd: checkout,
  });
  check(off.code === 0 && !/fingerprint (uploaded|not uploaded)/.test(off.stdout + off.stderr), "CI_CACHE_FINGERPRINT=false skips it");

  console.log("8. RUSTFLAGS set on one side only");
  r = await ci({ name: "ci-unset", rustflags: undefined, exports: sb.exports });
  check(
    r.warnings.length === 1 && r.warnings[0] === "::warning title=ci-cache cache key mismatch::RUSTFLAGS: sandbox=-D warnings ci=(missing)",
    `one warning, sandbox=-D warnings ci=(missing) (got ${JSON.stringify(r.warnings)})`,
  );
  let sb2 = await sandbox(undefined);
  check(sb2.out.includes("cache fingerprint uploaded"), "a sandbox without RUSTFLAGS uploads its fingerprint");
  r = await ci({ name: "sandbox-unset", rustflags: "-D warnings", exports: sb2.exports });
  check(
    r.warnings.length === 1 && r.warnings[0] === "::warning title=ci-cache cache key mismatch::RUSTFLAGS: sandbox=(missing) ci=-D warnings",
    `one warning, sides not swapped: sandbox=(missing) ci=-D warnings (got ${JSON.stringify(r.warnings)})`,
  );
  check(r.summary.includes("| RUSTFLAGS | (missing) | -D warnings |") && !r.summary.includes("(empty)"), "one summary row, with the right sides");
  r = await ci({ name: "unset-vs-empty", rustflags: "", exports: sb2.exports });
  check(r.warnings.length === 0 && r.output.includes("fingerprint-compare=match"), "unset and empty RUSTFLAGS are the same: no warning");

  console.log("9. CI without sccache (no RUSTC_WRAPPER, none of the sandbox's CARGO_/RUSTC_ exports)");
  sb2 = await sandbox("-D warnings");
  const turboOnly = Object.fromEntries(Object.entries(sb2.exports).filter(([k]) => !/^(CARGO_|RUSTC_)/.test(k)));
  r = await ci({ name: "no-sccache", rustflags: "-C debuginfo=0", exports: turboOnly, wrapper: null });
  check(r.code === 0 && r.warnings.length === 0, `no warnings (got ${JSON.stringify(r.warnings)})`);
  check(r.out.includes("RUSTC_WRAPPER is not set in this job"), "says why in the log");
  check(
    r.summary.includes("sccache is off in this job") && r.summary.includes("<details>") && r.summary.includes("| CARGO_INCREMENTAL | 0 | (missing) |"),
    "lists the sccache key differences under other differences",
  );
  check(r.output.includes("fingerprint-compare=match"), "the status is match (no warning raised)");

  console.log("10. Go key differences are warnings only with GOCACHEPROG");
  const sbGo = await sandbox("-D warnings", { GOFLAGS: "-mod=mod" });
  check(sbGo.code === 0 && sbGo.out.includes("cache fingerprint uploaded"), "a sandbox with GOFLAGS uploads its fingerprint");
  r = await ci({
    name: "go-key",
    rustflags: "-D warnings",
    exports: { ...sbGo.exports, GOCACHEPROG: "/bin/true" },
    wrapper: null,
    extraEnv: { GOFLAGS: "-trimpath" },
  });
  check(
    r.warnings.length === 1 && r.warnings[0] === "::warning title=ci-cache cache key mismatch::GOFLAGS: sandbox=-mod=mod ci=-trimpath",
    `GOCACHEPROG makes GOFLAGS a KEY warning (got ${JSON.stringify(r.warnings)})`,
  );
  check(!r.warnings.some((line) => line.includes("checkout")), "-trimpath keeps checkout out of the Go KEY warnings");
  r = await ci({
    name: "go-inactive",
    rustflags: "-D warnings",
    exports: sbGo.exports,
    wrapper: null,
    extraEnv: { GOFLAGS: "-trimpath" },
  });
  check(r.warnings.length === 0 && r.output.includes("fingerprint-compare=match"), "without GOCACHEPROG the same GOFLAGS difference is not a warning");

  console.log("11. Turbo/Node node_major KEY mismatch, single-run ci-fingerprint reuse, and sandbox-fingerprint save");
  const turboBranch = "feature/turbo-node-e2e";
  const sbTurboToken = await mintSession({ repoId: REPO_ID, repo: REPO, tier: "rama", branch: turboBranch, kind: "sandbox" });
  const sbTurboFp = [
    "== machine",
    "arch:         x86_64",
    "== node",
    "node:         v24.1.0",
    "node_major:   v24",
    "pm_major:     pnpm@9",
    "turbo.json:   present",
    "turbo:        2.11.10",
    "== turbo_env",
    "PUBLIC_MODE:  dev",
    "== variables that go into the keys",
    "TURBO_ENV_MODE=loose",
    "",
  ].join("\n");
  const ciTurboFp = [
    "== machine",
    "arch:         x86_64",
    "== node",
    "node:         v22.14.0",
    "node_major:   v22",
    "pm_major:     pnpm@10",
    "turbo.json:   present",
    "turbo:        (not installed)",
    "== turbo_env",
    "PUBLIC_MODE:  prod",
    "== variables that go into the keys",
    "TURBO_ENV_MODE=strict",
    "",
  ].join("\n");
  const putTurbo = await fetch(`${worker.url}/v1/fingerprint`, {
    method: "PUT",
    body: sbTurboFp,
    headers: { authorization: `Bearer ${sbTurboToken}` },
  });
  check(putTurbo.status === 204, "stored sandbox Turbo fingerprint");
  const reuseDir = join(work, "turbo-reuse");
  mkdirSync(join(reuseDir, "ci-cache"), { recursive: true });
  writeFileSync(join(reuseDir, "ci-cache", "ci-fingerprint.txt"), ciTurboFp);
  writeFileSync(join(reuseDir, "summary"), "");
  writeFileSync(join(reuseDir, "output"), "");
  // A fake scripts dir whose cache-fingerprint.sh fails if invoked: proves reuse of ci-fingerprint.txt!
  const fakeScripts = join(work, "fake-scripts");
  mkdirSync(fakeScripts);
  writeFileSync(join(fakeScripts, "cache-fingerprint.sh"), "#!/usr/bin/env bash\necho SHOULD_NOT_RUN >&2\nexit 99\n");
  chmodSync(join(fakeScripts, "cache-fingerprint.sh"), 0o755);
  writeFileSync(join(fakeScripts, "fingerprint-diff.sh"), readFileSync(join(ROOT, "scripts", "fingerprint-diff.sh")));
  chmodSync(join(fakeScripts, "fingerprint-diff.sh"), 0o755);
  const ciTurboToken = await mintSession({ repoId: REPO_ID, repo: REPO, tier: "rama", branch: turboBranch, kind: "ci" });
  const reuseRun = await run("bash", [COMPARE], {
    cwd: checkout,
    env: {
      ...base,
      CI_CACHE_URL: worker.url,
      CI_CACHE_TOKEN: ciTurboToken,
      CI_CACHE_SCRIPTS: fakeScripts,
      INPUT_TIER: "rama",
      INPUT_BRANCH: turboBranch,
      GITHUB_STEP_SUMMARY: join(reuseDir, "summary"),
      GITHUB_OUTPUT: join(reuseDir, "output"),
      RUNNER_TEMP: reuseDir,
    },
  });
  const reuseWarnings = reuseRun.stdout.split("\n").filter((l) => l.startsWith("::warning"));
  check(reuseRun.code === 0, "compare step reuses pre-generated ci-fingerprint.txt without calling cache-fingerprint.sh");
  check(
    reuseWarnings.some((w) => w.includes("node_major: sandbox=v24 ci=v22")) &&
      reuseWarnings.some((w) => w.includes("pm_major: sandbox=pnpm@9 ci=pnpm@10")) &&
      reuseWarnings.some((w) => w.includes("PUBLIC_MODE: sandbox=dev ci=prod")) &&
      reuseWarnings.some((w) => w.includes("TURBO_ENV_MODE: sandbox=loose ci=strict")),
    `warns on Turbo KEY mismatches (got ${JSON.stringify(reuseWarnings)})`,
  );
  check(!reuseWarnings.some((w) => w.includes("turbo:")), "pre-install CI turbo=(not installed) is check, not KEY warning");
  check(readFileSync(join(reuseDir, "output"), "utf8").includes("fingerprint-compare=mismatch"), "output is mismatch");
  check(
    existsSync(join(reuseDir, "ci-cache", "sandbox-fingerprint.txt")) &&
      readFileSync(join(reuseDir, "ci-cache", "sandbox-fingerprint.txt"), "utf8").includes("node_major:   v24"),
    "saves downloaded sandbox-fingerprint.txt for report.sh drift check",
  );

  console.log("12. proactive sandbox parity warning (ci-cache-env.sh) and ci-cache-check.sh doctor");
  const parityHome = join(work, "parity-home");
  mkdirSync(parityHome);
  // Upload a CI fingerprint with a different node_major + hostile ANSI escape sequence on BRANCH.
  const ciAnsiToken = await mintSession({ repoId: REPO_ID, repo: REPO, tier: "rama", branch: BRANCH, kind: "ci" });
  const ciHostileNode = [
    "== machine",
    "arch:         x86_64",
    "== node",
    "node:         v99.0.0",
    "node_major:   \x1b[31mv99\x1b[0m",
    "turbo.json:   present",
    "turbo:        2.11.10",
    "",
  ].join("\n");
  await fetch(`${worker.url}/v1/fingerprint`, {
    method: "PUT",
    body: ciHostileNode,
    headers: { authorization: `Bearer ${ciAnsiToken}` },
  });
  const parityRun = await run("bash", [ENV_SCRIPT, checkout], {
    cwd: checkout,
    env: { ...base, HOME: parityHome, CI_CACHE_URL: worker.url, CI_CACHE_SANDBOX_KEY: key },
  });
  check(parityRun.code === 0, "ci-cache-env.sh exits 0 even with parity mismatch");
  check(
    parityRun.stderr.includes("cache key mismatch") &&
      parityRun.stderr.includes("KEY node/node_major:") &&
      parityRun.stderr.includes("ci=v99") &&
      parityRun.stderr.includes("ci-cache-check.sh"),
    `stderr warns concisely about KEY mismatch (got ${JSON.stringify(parityRun.stderr)})`,
  );
  check(!parityRun.stderr.includes("\x1b["), "ANSI escape sequences are stripped from stderr parity warning");
  check(!parityRun.stderr.includes(worker.url) && !parityRun.stderr.includes(key), "parity warning leaks no URL or key");
  const parityStatusPath = join(parityHome, ".ci-cache", "parity.status");
  check(existsSync(parityStatusPath) && (statSync(parityStatusPath).mode & 0o777) === 0o600, "writes ~/.ci-cache/parity.status mode 600");
  const parityStatus = readFileSync(parityStatusPath, "utf8");
  check(
    parityStatus.includes("status=mismatch") && parityStatus.includes("KEY node/node_major:") && !parityStatus.includes("\x1b["),
    "parity.status records sanitized mismatch",
  );

  // Run ci-cache-check.sh --json --strict against the mismatch -> exit 1 + valid JSON + no secrets.
  const docStrictFail = await run("bash", [CHECK_SCRIPT, checkout, "--json", "--strict"], {
    cwd: checkout,
    env: { ...base, HOME: parityHome },
  });
  check(docStrictFail.code === 1, "ci-cache-check.sh --strict exits 1 on KEY mismatch");
  check(!docStrictFail.stdout.includes(worker.url) && !docStrictFail.stdout.includes(key), "doctor JSON never prints Worker URL or key");
  const docJson = JSON.parse(docStrictFail.stdout);
  check(
    docJson.ok === false &&
      docJson.session.ok === true &&
      docJson.session.probeStatus === 200 &&
      docJson.parity.status === "mismatch" &&
      docJson.parity.source === "branch" &&
      docJson.parity.keys >= 1 &&
      docJson.parity.differences.some((d) => d.class === "KEY" && d.item === "node|node_major" && d.hint.length > 0),
    "doctor JSON reports healthy session, live worker probe 200, and KEY mismatch with hint",
  );

  // Upload matching CI fingerprint -> doctor --strict exits 0!
  const ownFp = (await run("bash", [FP_SCRIPT], { cwd: checkout, env: { ...base, HOME: parityHome } })).stdout;
  await fetch(`${worker.url}/v1/fingerprint`, {
    method: "PUT",
    body: ownFp,
    headers: { authorization: `Bearer ${ciAnsiToken}` },
  });
  const docStrictOk = await run("bash", [CHECK_SCRIPT, checkout, "--json", "--strict"], {
    cwd: checkout,
    env: { ...base, HOME: parityHome },
  });
  const docOkJson = JSON.parse(docStrictOk.stdout);
  check(docStrictOk.code === 0 && docOkJson.ok === true && docOkJson.parity.status === "match" && docOkJson.parity.keys === 0, "ci-cache-check.sh --strict exits 0 when sandbox matches CI");

  // Test ci-cache-check.sh --upload-turbo end-to-end against real wrangler dev Worker!
  mkdirSync(join(checkout, ".turbo", "runs"), { recursive: true });
  writeFileSync(
    join(checkout, ".turbo", "runs", "sandbox-run.json"),
    JSON.stringify({
      turboVersion: "2.11.10",
      envMode: "strict",
      frameworkInference: true,
      user: "sandbox-user-strip-me",
      repoPath: checkout,
      globalCacheInputs: {
        files: { "package.json": "deadbeef1234567890" },
        environmentVariables: { configured: ["NODE_ENV=development", "API_TOKEN=secret-do-not-store"], inferred: [] },
      },
      execution: { cached: 0, attempted: 1, startTime: 1000, endTime: 2500 },
      tasks: [
        {
          taskId: "web#build",
          task: "build",
          hash: "1234abcd5678ef90",
          command: "next build --secret",
          cliArguments: ["--token=abc"],
          expandedOutputs: [".next/server"],
          logFile: "apps/web/.turbo/turbo-build.log",
          dependencies: [],
          inputs: { "index.tsx": "aaaabbbbccccdddd" },
          environmentVariables: { configured: ["PUBLIC_SITE=https://example.com", "AUTH_SECRET=topsecret"], inferred: [] },
          resolvedTaskDefinition: { cache: true },
          cache: { status: "MISS", local: false, remote: false, timeSaved: 0 },
          execution: { startTime: 1000, endTime: 2500 },
        },
      ],
    }),
  );
  const uploadRun = await run("bash", [CHECK_SCRIPT, checkout, "--json", "--upload-turbo"], {
    cwd: checkout,
    env: { ...base, HOME: parityHome },
  });
  check(uploadRun.code === 0, `ci-cache-check.sh --upload-turbo exits 0 (stderr: ${uploadRun.stderr})`);
  const uploadJson = JSON.parse(uploadRun.stdout);
  check(
    uploadJson.turboUpload?.status === "uploaded" && uploadJson.turboUpload?.httpStatus === 204 && uploadJson.turboUpload?.tasks === 1,
    `doctor --upload-turbo reports 204 uploaded (got: ${JSON.stringify(uploadJson.turboUpload)})`,
  );
  const fetchedDigestRes = await fetch(`${worker.url}/v1/fingerprint/turbo`, {
    headers: { authorization: `Bearer ${ciAnsiToken}` },
  });
  const fetchedDigestText = await fetchedDigestRes.text();
  check(
    fetchedDigestRes.status === 200 &&
      fetchedDigestRes.headers.get("x-fingerprint-kind") === "sandbox" &&
      !fetchedDigestText.includes("sandbox-user-strip-me") &&
      !fetchedDigestText.includes("secret-do-not-store") &&
      !fetchedDigestText.includes("topsecret") &&
      !fetchedDigestText.includes("https://example.com") &&
      !fetchedDigestText.includes("next build"),
    "CI GET /v1/fingerprint/turbo receives strictly sanitized v: 1 sandbox digest",
  );
  const fetchedDigest = JSON.parse(fetchedDigestText);
  check(
    fetchedDigest.v === 1 &&
      fetchedDigest.global.envConfigured.API_TOKEN === "<redacted-set>" &&
      fetchedDigest.tasks["web#build"].envConfigured.AUTH_SECRET === "<redacted-set>" &&
      /^[0-9a-f]{16}$/.test(fetchedDigest.tasks["web#build"].envConfigured.PUBLIC_SITE),
    "digest schema has v=1, <redacted-set> for secret keys, and 16-hex hashes for non-secret values",
  );

  console.log("13. cache-fingerprint.sh never triggers rustup download on missing pin and handles stderr warnings in v()");
  const pinDir = join(work, "rust-pin-test");
  const pinBin = join(pinDir, "bin");
  const pinRustupHome = join(pinDir, "rustup");
  mkdirSync(pinBin, { recursive: true });
  mkdirSync(join(pinRustupHome, "toolchains"), { recursive: true });
  writeFileSync(join(pinDir, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.75.0"\n');
  const sentinel = join(pinDir, "proxy-invoked");
  writeFileSync(join(pinBin, "rustup"), `#!/usr/bin/env bash\n[ "$1" = "show" ] && [ "$2" = "home" ] && echo "${pinRustupHome}" && exit 0\necho BAD_RUSTUP >&2; exit 99\n`);
  writeFileSync(join(pinBin, "rustc"), `#!/usr/bin/env bash\ntouch "${sentinel}"\necho "should never run" >&2\nexit 99\n`);
  writeFileSync(join(pinBin, "cargo"), `#!/usr/bin/env bash\ntouch "${sentinel}"\nexit 99\n`);
  // Stub node printing noisy warning to stderr before clean version on stdout.
  writeFileSync(join(pinBin, "node"), `#!/usr/bin/env bash\nif [ "$1" = "-v" ]; then echo "WARNING: noisy stderr" >&2; echo "v24.3.0"; exit 0; fi\nexec "${process.execPath}" "$@"\n`);
  for (const b of ["rustup", "rustc", "cargo", "node"]) chmodSync(join(pinBin, b), 0o755);

  const pinMissingOut = await run("bash", [FP_SCRIPT], {
    cwd: pinDir,
    env: { ...base, PATH: `${pinBin}:${base.PATH}`, RUSTUP_HOME: pinRustupHome },
  });
  check(!existsSync(sentinel), "unfulfilled rust-toolchain.toml pin never invokes rustup rustc/cargo proxy");
  check(
    pinMissingOut.stdout.includes("rustc:        (not installed: rust-toolchain.toml pin missing)") &&
      pinMissingOut.stdout.includes("node:         v24.3.0") &&
      pinMissingOut.stdout.includes("node_major:   v24"),
    "reports missing rust-toolchain.toml pin cleanly and ignores stderr warnings in v()",
  );

  // Now install the pinned toolchain under toolchains/ -> invokes toolchain binary directly without proxy!
  const tcBin = join(pinRustupHome, "toolchains", "1.75.0-x86_64-unknown-linux-gnu", "bin");
  mkdirSync(tcBin, { recursive: true });
  writeFileSync(join(tcBin, "rustc"), '#!/usr/bin/env bash\nif [ "$1" = "-V" ]; then echo "rustc 1.75.0 (test)"; else echo "host: x86_64-unknown-linux-gnu"; fi\n');
  writeFileSync(join(tcBin, "cargo"), '#!/usr/bin/env bash\necho "cargo 1.75.0 (test)"\n');
  chmodSync(join(tcBin, "rustc"), 0o755);
  chmodSync(join(tcBin, "cargo"), 0o755);
  const pinInstalledOut = await run("bash", [FP_SCRIPT], {
    cwd: pinDir,
    env: { ...base, PATH: `${pinBin}:${base.PATH}`, RUSTUP_HOME: pinRustupHome },
  });
  check(!existsSync(sentinel), "fulfilled rust-toolchain.toml pin invokes installed toolchain binary directly (bypasses proxy)");
  check(
    pinInstalledOut.stdout.includes("rustc:        rustc 1.75.0 (test)") &&
      pinInstalledOut.stdout.includes("host:         x86_64-unknown-linux-gnu") &&
      pinInstalledOut.stdout.includes("cargo:        cargo 1.75.0 (test)"),
    "reports exact rustc, host, and cargo when pinned toolchain is installed",
  );

  console.log("e2e fingerprint: OK");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  if (process.env.VERBOSE) console.error(worker.log());
  process.exitCode = 1;
} finally {
  await worker.stop();
  if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
}
