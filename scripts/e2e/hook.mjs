#!/usr/bin/env node
// Tests scripts/ci-cache-hook.sh through BASH_ENV against `wrangler dev`: silent loading,
// one serialized renewal on a branch switch, parsing Boat's secrets file without executing
// it, the wrapped command's exit status, renewal backoff when the Worker is unreachable,
// and the renewal timeout. The test key and session tokens never appear in its output.
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { check, ROOT, run, startWorker } from "./lib.mjs";

const SCRIPT = join(ROOT, "scripts", "ci-cache-env.sh");
const HOOK = join(ROOT, "scripts", "ci-cache-hook.sh");
const REPO = "acme/e2e-hook";
const REPO_ID = 555000222;

const key = `sk_${randomBytes(24).toString("base64url")}`;
const hash = createHash("sha256").update(key).digest("hex");
const worker = await startWorker({
  vars: {
    SANDBOX_KEYS: JSON.stringify({
      [hash]: { repoId: REPO_ID, repo: REPO, label: "hook-e2e" },
    }),
  },
});
const work = mkdtempSync(join(tmpdir(), "ci-cache-hook-e2e-"));

let workerStopped = false;
let sessionPosts = 0;
const proxy = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", async () => {
    if (req.method === "POST" && req.url === "/v1/session") sessionPosts += 1;
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (!["host", "connection", "content-length"].includes(name) && typeof value === "string") headers[name] = value;
    }
    try {
      const body = Buffer.concat(chunks);
      const upstream = await fetch(worker.url + req.url, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      });
      const response = Buffer.from(await upstream.arrayBuffer());
      const headersOut = {};
      const type = upstream.headers.get("content-type");
      if (type) headersOut["content-type"] = type;
      res.writeHead(upstream.status, headersOut).end(response);
    } catch {
      res.writeHead(502, { "content-type": "text/plain" }).end("upstream unavailable");
    }
  });
});
await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;

function hookRun(args, { home = join(work, "home"), secretsFile = join(work, "secrets.env"), extraEnv = [], cwd = work } = {}) {
  return run(
    "env",
    ["-i", `HOME=${home}`, `BASH_ENV=${HOOK}`, `CI_CACHE_HOOK_SECRETS_FILE=${secretsFile}`, ...extraEnv, "bash", ...args],
    { cwd },
  );
}

function writeSecrets(file, url, executed) {
  writeFileSync(file, `export CI_CACHE_URL="${url}"\nexport CI_CACHE_SANDBOX_KEY='${key}'\ntouch ${executed}\n`, { mode: 0o600 });
}

async function readLog(home) {
  for (let i = 0; i < 20; i++) {
    const file = join(home, ".ci-cache", "hook.log");
    if (existsSync(file)) return readFileSync(file, "utf8");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return "";
}

try {
  const repoDir = join(work, "repo");
  mkdirSync(repoDir);
  const git = (...args) => run("git", ["-C", repoDir, ...args]);
  await git("init", "-q", "-b", "feature/hook-start");
  await git("-c", "user.email=e2e@local", "-c", "user.name=e2e", "commit", "-q", "--allow-empty", "-m", "x");
  const home = join(work, "home");
  mkdirSync(home);

  const initial = await run("bash", [SCRIPT, repoDir], {
    env: { PATH: process.env.PATH, HOME: home, CI_CACHE_URL: worker.url, CI_CACHE_SANDBOX_KEY: key, SCCACHE_SERVER_PORT: "4999" },
  });
  check(initial.code === 0, "the initial ci-cache session is written");
  const envFile = join(home, ".ci-cache.env");
  check(existsSync(envFile), "~/.ci-cache.env exists");

  const secretsFile = join(work, "secrets.env");
  const executed = join(work, "secrets-were-executed");
  writeSecrets(secretsFile, proxyUrl, executed);

  // A timeout(1) shim counts renewal subprocesses without changing them. curl retries
  // inside one failed renewal, so POST counting alone cannot distinguish retries from
  // repeated hook attempts when the Worker is down.
  const bin = join(work, "bin");
  mkdirSync(bin);
  const attemptsFile = join(work, "renewal-attempts");
  writeFileSync(join(bin, "timeout"), `#!/bin/sh\nprintf x >> ${attemptsFile}\nexec /usr/bin/timeout "$@"\n`, { mode: 0o755 });
  const withTimeoutLog = [`PATH=${bin}:/usr/bin:/bin`];
  const renewalAttempts = () => (existsSync(attemptsFile) ? readFileSync(attemptsFile, "utf8").length : 0);

  console.log("1. env -i through BASH_ENV");
  let r = await hookRun(["-c", '[[ -n $CI_CACHE_URL && -n $CI_CACHE_SANDBOX_KEY ]] && echo ${TURBO_API:+set}']);
  check(r.code === 0 && r.stdout === "set\n" && r.stderr === "", "loads TURBO_API, with only `set' on stdout and nothing on stderr");
  check(!existsSync(executed), "the secrets file is parsed, never executed");

  console.log("2. missing env file, exit status, shell state");
  const emptyHome = join(work, "empty-home");
  mkdirSync(emptyHome);
  r = await hookRun(["-c", "exit 0"], { home: emptyHome });
  check(r.code === 0 && r.stdout === "" && r.stderr === "", "no env file: a silent no-op");
  r = await hookRun(["-c", "exit 37"]);
  check(r.code === 37 && r.stdout === "" && r.stderr === "", "the wrapped command's exit status is preserved");
  r = await run(
    "env",
    ["-i", `HOME=${home}`, `BASH_ENV=${HOOK}`, `CI_CACHE_HOOK_SECRETS_FILE=${secretsFile}`, "bash", "-euo", "pipefail", "-c", '[[ -o pipefail && $- == *e* && $- == *u* ]]'],
    { cwd: work },
  );
  check(r.code === 0 && r.stdout === "" && r.stderr === "", "set -e, set -u and pipefail survive the hook");
  r = await hookRun(["-c", '! declare -F _ci_cache_hook_impl >/dev/null && [[ -z ${_ci_cache_hook_run+x} && -z ${_ci_cache_hook_impl+x} && ${CI_CACHE_HOOK_LOADED:-} == 1 ]]']);
  check(r.code === 0 && r.stdout === "" && r.stderr === "", "leaves only the exported marker, no helper functions or variables");

  console.log("2b. auto-init when ~/.ci-cache.env is absent");
  const autoHome = join(work, "auto-home");
  mkdirSync(join(autoHome, ".ci-cache"), { recursive: true });
  copyFileSync(SCRIPT, join(autoHome, ".ci-cache", "ci-cache-env.sh"));
  copyFileSync(join(ROOT, "scripts", "cache-fingerprint.sh"), join(autoHome, ".ci-cache", "cache-fingerprint.sh"));
  r = await hookRun(["-c", 'echo ${TURBO_API:+set}'], { home: autoHome, cwd: repoDir });
  check(r.code === 0 && r.stdout === "set\n" && r.stderr === "", "the first shell in the checkout bootstraps and loads a session silently");
  check(existsSync(join(autoHome, ".ci-cache.env")), "auto-init writes ~/.ci-cache.env");
  check(readFileSync(join(autoHome, ".ci-cache.env"), "utf8").includes("feature/hook-start"), "the bootstrapped session uses the checkout's branch");
  const disabledHome = join(work, "auto-disabled-home");
  mkdirSync(join(disabledHome, ".ci-cache"), { recursive: true });
  copyFileSync(SCRIPT, join(disabledHome, ".ci-cache", "ci-cache-env.sh"));
  r = await hookRun(["-c", "exit 0"], { home: disabledHome, cwd: repoDir, extraEnv: ["CI_CACHE_AUTO_INIT=0"] });
  check(r.code === 0 && r.stdout === "" && r.stderr === "" && !existsSync(join(disabledHome, ".ci-cache.env")), "CI_CACHE_AUTO_INIT=0 disables auto-init");
  const detachedHome = join(work, "auto-detached-home");
  mkdirSync(join(detachedHome, ".ci-cache"), { recursive: true });
  copyFileSync(SCRIPT, join(detachedHome, ".ci-cache", "ci-cache-env.sh"));
  await git("checkout", "-q", "--detach", "HEAD");
  r = await hookRun(["-c", "exit 0"], { home: detachedHome, cwd: repoDir });
  check(r.code === 0 && !existsSync(join(detachedHome, ".ci-cache.env")), "a detached HEAD does not auto-init");
  await git("checkout", "-q", "feature/hook-start");

  console.log("3. a branch switch: one renewal across parallel commands");
  await git("checkout", "-q", "-b", "feature/hook-switched");
  const before = readFileSync(envFile, "utf8");
  sessionPosts = 0;
  rmSync(attemptsFile, { force: true });
  const parallel = await Promise.all(Array.from({ length: 8 }, () => hookRun(["-c", 'test -n "$TURBO_TOKEN"'], { extraEnv: withTimeoutLog })));
  check(parallel.every((one) => one.code === 0 && one.stdout === "" && one.stderr === ""), "8 parallel bash -c commands renew silently");
  check(sessionPosts === 1 && renewalAttempts() === 1, "exactly one renewal across the parallel commands (no recursion, no repetition)");
  const after = readFileSync(envFile, "utf8");
  check(after !== before && after.includes("feature/hook-switched"), "the env file was renewed once for the new branch");
  let log = await readLog(home);
  const token = /export TURBO_TOKEN='([^']+)'/.exec(after)?.[1] ?? "";
  check(!log.includes(key) && (token === "" || !log.includes(token)) && !log.includes("export TURBO_TOKEN"), "the hook log contains neither key, token nor env-file exports");

  console.log("4. unreachable Worker: consecutive commands back off");
  await worker.stop();
  workerStopped = true;
  await git("checkout", "-q", "-b", "feature/hook-down");
  sessionPosts = 0;
  rmSync(attemptsFile, { force: true });
  const down = [];
  for (let i = 0; i < 6; i++) down.push(await hookRun(["-c", "exit 0"], { extraEnv: withTimeoutLog }));
  check(down.every((one) => one.code === 0 && one.stdout === "" && one.stderr === ""), "6 consecutive commands stay silent and keep their exit status");
  check(renewalAttempts() === 1, "the unreachable Worker sees one renewal attempt, not 6");
  const backoff = readFileSync(`${envFile}.hook-backoff`, "utf8").trim();
  check(/^[0-9]+$/.test(backoff), "the failure time is recorded next to the env file");
  log = await readLog(home);
  check(log.includes("renewal is backing off") && !log.includes(key), "the backoff is logged without the key");

  console.log("5. a hanging renewal is capped");
  rmSync(`${envFile}.hook-backoff`, { force: true });
  await git("checkout", "-q", "-b", "feature/hook-hanging");
  let hangingPosts = 0;
  const sockets = new Set();
  const hanging = createServer((req) => {
    hangingPosts += 1;
    req.resume();
  });
  hanging.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => hanging.listen(0, "127.0.0.1", resolve));
  writeSecrets(secretsFile, `http://127.0.0.1:${hanging.address().port}`, executed);
  const started = Date.now();
  r = await hookRun(["-c", "exit 0"]);
  const elapsed = Date.now() - started;
  check(r.code === 0 && r.stdout === "" && r.stderr === "", "the hanging renewal still leaves the command silent and successful");
  check(hangingPosts === 1, "the hanging Worker sees one request");
  check(elapsed < 8000, `the renewal is capped well below a hang (${elapsed} ms)`);
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => hanging.close(resolve));

  console.log("e2e ci-cache-hook.sh: OK");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  proxy.close();
  if (!workerStopped) await worker.stop();
  if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
}
