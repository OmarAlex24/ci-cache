#!/usr/bin/env node
// Tests scripts/ci-cache-hook.sh through BASH_ENV against `wrangler dev`: silent loading,
// one serialized renewal on a branch switch, parsing Boat's secrets file without executing
// it, the wrapped command's exit status, renewal backoff when the Worker is unreachable,
// and the renewal timeout. The test key and session tokens never appear in its output.
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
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
const boundKey = `sk_${randomBytes(24).toString("base64url")}`;
const boundHash = createHash("sha256").update(boundKey).digest("hex");
const worker = await startWorker({
  vars: {
    SANDBOX_KEYS: JSON.stringify({
      [hash]: { repoId: REPO_ID, repo: REPO, label: "hook-e2e" },
      [boundHash]: { repoId: REPO_ID, repo: REPO, label: "agents", branches: ["agent/*"] },
    }),
  },
});
const work = mkdtempSync(join(tmpdir(), "ci-cache-hook-e2e-"));
const claims = (token) => JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString());
const envPathFor = (homeDir, checkoutDir) => {
  const real = realpathSync(checkoutDir);
  const h = createHash("sha256").update(real).digest("hex").slice(0, 16);
  return join(homeDir, ".ci-cache", "envs", `${h}.env`);
};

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
  let r = await hookRun(["-c", '[[ -n $CI_CACHE_URL && -z ${CI_CACHE_SANDBOX_KEY:-} ]] && echo ${TURBO_API:+set}']);
  check(r.code === 0 && r.stdout === "set\n" && r.stderr === "", "loads TURBO_API and CI_CACHE_URL silently without exporting CI_CACHE_SANDBOX_KEY");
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
  r = await hookRun([
    "-c",
    '! declare -F _ci_cache_hook_main >/dev/null && ! declare -F _ci_cache_hook_impl >/dev/null && [[ -z ${CI_CACHE_HOOK_LOADED:-} && -z ${_CI_CACHE_HOOK_ACTIVE:-} && -n ${CI_CACHE_HOOK_DIR:-} && ${CI_CACHE_HOOK_BRANCH:-} == feature/hook-start && ${CI_CACHE_HOOK_EXP:-} =~ ^[0-9]+$ && -n ${CI_CACHE_HOOK_GITDIR:-} ]]',
  ]);
  check(r.code === 0 && r.stdout === "" && r.stderr === "", "leaves only the lightweight state markers, no sticky CI_CACHE_HOOK_LOADED or helper functions/vars");

  console.log("2b. auto-init writes per-checkout env file under ~/.ci-cache/envs/");
  const autoHome = join(work, "auto-home");
  mkdirSync(join(autoHome, ".ci-cache"), { recursive: true });
  copyFileSync(SCRIPT, join(autoHome, ".ci-cache", "ci-cache-env.sh"));
  copyFileSync(join(ROOT, "scripts", "cache-fingerprint.sh"), join(autoHome, ".ci-cache", "cache-fingerprint.sh"));
  const autoPerCheckout = envPathFor(autoHome, repoDir);
  r = await hookRun(["-c", 'echo "${TURBO_API:+set}|${CI_CACHE_SANDBOX_KEY:-}"'], { home: autoHome, cwd: repoDir });
  check(r.code === 0 && r.stdout === "set|\n" && r.stderr === "", "the first shell in the checkout bootstraps silently without exporting CI_CACHE_SANDBOX_KEY");
  check(existsSync(autoPerCheckout) && (statSync(autoPerCheckout).mode & 0o777) === 0o600, "auto-init writes ~/.ci-cache/envs/<hash16>.env (mode 600)");
  check(!existsSync(join(autoHome, ".ci-cache.env")), "auto-init does not race on global ~/.ci-cache.env");
  check(readFileSync(autoPerCheckout, "utf8").includes("feature/hook-start"), "the bootstrapped session uses the checkout's branch");
  const disabledHome = join(work, "auto-disabled-home");
  mkdirSync(join(disabledHome, ".ci-cache"), { recursive: true });
  copyFileSync(SCRIPT, join(disabledHome, ".ci-cache", "ci-cache-env.sh"));
  r = await hookRun(["-c", "exit 0"], { home: disabledHome, cwd: repoDir, extraEnv: ["CI_CACHE_AUTO_INIT=0"] });
  check(r.code === 0 && r.stdout === "" && r.stderr === "" && !existsSync(envPathFor(disabledHome, repoDir)), "CI_CACHE_AUTO_INIT=0 disables auto-init");
  const detachedHome = join(work, "auto-detached-home");
  mkdirSync(join(detachedHome, ".ci-cache"), { recursive: true });
  copyFileSync(SCRIPT, join(detachedHome, ".ci-cache", "ci-cache-env.sh"));
  await git("checkout", "-q", "--detach", "HEAD");
  r = await hookRun(["-c", "exit 0"], { home: detachedHome, cwd: repoDir });
  check(r.code === 0 && !existsSync(envPathFor(detachedHome, repoDir)) && !existsSync(`${envPathFor(detachedHome, repoDir)}.hook-backoff`), "a detached HEAD does not auto-init or write a backoff file");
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

  console.log("3b. worktree isolation & parallel worktrees (feat/a, feat/b, main)");
  const wtHome = join(work, "wt-hook-home");
  mkdirSync(join(wtHome, ".ci-cache"), { recursive: true });
  copyFileSync(SCRIPT, join(wtHome, ".ci-cache", "ci-cache-env.sh"));
  copyFileSync(join(ROOT, "scripts", "cache-fingerprint.sh"), join(wtHome, ".ci-cache", "cache-fingerprint.sh"));
  await git("checkout", "-q", "-B", "main");
  const wtA = join(work, "wt-a");
  const wtB = join(work, "wt-b");
  await git("worktree", "add", "-q", "-b", "feat/a", wtA);
  await git("worktree", "add", "-q", "-b", "feat/b", wtB);
  const wtResults = await Promise.all([
    hookRun(["-c", 'echo "$TURBO_TOKEN|${SCCACHE_SERVER_UDS:-}"'], { home: wtHome, cwd: repoDir }),
    hookRun(["-c", 'echo "$TURBO_TOKEN|${SCCACHE_SERVER_UDS:-}"'], { home: wtHome, cwd: wtA }),
    hookRun(["-c", 'echo "$TURBO_TOKEN|${SCCACHE_SERVER_UDS:-}"'], { home: wtHome, cwd: wtB }),
    hookRun(["-c", 'echo "$TURBO_TOKEN|${SCCACHE_SERVER_UDS:-}"'], { home: wtHome, cwd: wtA }),
    hookRun(["-c", 'echo "$TURBO_TOKEN|${SCCACHE_SERVER_UDS:-}"'], { home: wtHome, cwd: wtB }),
  ]);
  check(wtResults.every((one) => one.code === 0 && one.stderr === ""), "concurrent main + feat/a + feat/b hook runs exit 0 silently");
  const parsedWt = wtResults.map((one) => {
    const [tok, uds] = one.stdout.trim().split("|");
    return { branch: claims(tok).branch, uds };
  });
  check(
    parsedWt[0].branch === "main" &&
      parsedWt[1].branch === "feat/a" &&
      parsedWt[2].branch === "feat/b" &&
      parsedWt[3].branch === "feat/a" &&
      parsedWt[4].branch === "feat/b",
    "each worktree gets strictly its own branch token and never writes feat/* into main",
  );
  if (process.platform === "linux") {
    check(
      parsedWt[0].uds && parsedWt[1].uds && parsedWt[2].uds && new Set([parsedWt[0].uds, parsedWt[1].uds, parsedWt[2].uds]).size === 3,
      "each worktree gets its own isolated SCCACHE_SERVER_UDS socket",
    );
  }
  check(
    existsSync(envPathFor(wtHome, repoDir)) && existsSync(envPathFor(wtHome, wtA)) && existsSync(envPathFor(wtHome, wtB)),
    "each worktree has its own per-checkout env file",
  );

  console.log("3c. non-sticky hook refreshes child shell after git checkout -b and worktree cd");
  const chain = await hookRun(
    [
      "-c",
      `
      t1=$TURBO_TOKEN
      git checkout -q -b feat/child-switched
      t2=$(bash -c 'printf "%s" "$TURBO_TOKEN"')
      t3=$(cd "${wtB}" && bash -c 'printf "%s" "$TURBO_TOKEN"')
      printf '%s|%s|%s\n' "$t1" "$t2" "$t3"
      `,
    ],
    { home: wtHome, cwd: wtA },
  );
  check(chain.code === 0 && chain.stderr === "", "nested child shells run silently");
  const [t1, t2, t3] = chain.stdout.trim().split("|");
  check(
    claims(t1).branch === "feat/a" && claims(t2).branch === "feat/child-switched" && claims(t3).branch === "feat/b",
    "child bash refreshes token on git checkout -b and when cd-ing to another worktree",
  );

  console.log("3d. 0-fork, 0-lock pure-Bash fast path (verified with empty PATH)");
  const fastChild = await hookRun(
    [
      "-c",
      'PATH="" /usr/bin/bash -c \'printf "%s|%s\\n" "$TURBO_TOKEN" "$CI_CACHE_HOOK_BRANCH"\'',
    ],
    { home: wtHome, cwd: wtB },
  );
  check(
    fastChild.code === 0 && fastChild.stderr === "" && claims(fastChild.stdout.trim().split("|")[0]).branch === "feat/b" && fastChild.stdout.trim().split("|")[1] === "feat/b",
    "child shell in same checkout+branch completes with PATH='' (0 external forks, 0 locks)",
  );
  // Warm ~/.ci-cache.env onto main first, then verify a fresh shell loads it with PATH="".
  r = await hookRun(["-c", "true"]);
  check(r.code === 0 && r.stderr === "", "warms ~/.ci-cache.env onto main");
  const fastFresh = await run(
    "env",
    ["-i", `HOME=${home}`, "PATH=", `BASH_ENV=${HOOK}`, `CI_CACHE_HOOK_SECRETS_FILE=${secretsFile}`, "/usr/bin/bash", "-c", 'printf "%s|%s\\n" "$TURBO_TOKEN" "$CI_CACHE_HOOK_BRANCH"'],
    { cwd: work },
  );
  check(
    fastFresh.code === 0 && fastFresh.stderr === "" && claims(fastFresh.stdout.trim().split("|")[0]).branch === "main" && fastFresh.stdout.trim().split("|")[1] === "main",
    "fresh shell with warm ~/.ci-cache.env completes with PATH='' (0 external forks, 0 locks)",
  );

  console.log("3e. detached HEAD and deleted worktree clear cache vars without backoff");
  const detachChain = await hookRun(
    [
      "-c",
      `
      git checkout -q --detach HEAD
      bash -c 'printf "tok=%s rw=%s ci=%s hd=%s\\n" "\${TURBO_TOKEN:-}" "\${RUSTC_WRAPPER:-}" "\${CARGO_INCREMENTAL:-}" "\${CI_CACHE_HOOK_DIR:-}"'
      `,
    ],
    { home: wtHome, cwd: wtA },
  );
  check(detachChain.code === 0 && detachChain.stderr === "" && detachChain.stdout.trim() === "tok= rw= ci= hd=", "detached HEAD child clears session and managed vars silently");
  check(!existsSync(`${envPathFor(wtHome, wtA)}.hook-backoff`), "detached HEAD writes no backoff file");

  // Deleted worktree referenced by ~/.ci-cache.env clears session without renewal or backoff.
  const delWt = join(work, "wt-deleted");
  await git("worktree", "add", "-q", "-b", "feat/to-delete", delWt);
  const delHome = join(work, "del-home");
  mkdirSync(delHome);
  const delInit = await run("bash", [SCRIPT, delWt], {
    env: { PATH: process.env.PATH, HOME: delHome, CI_CACHE_URL: proxyUrl, CI_CACHE_SANDBOX_KEY: key, SCCACHE_SERVER_PORT: "4999" },
  });
  check(delInit.code === 0, "temp worktree session created");
  await git("worktree", "remove", "--force", delWt);
  rmSync(attemptsFile, { force: true });
  const delRes = await hookRun(["-c", 'printf "tok=%s\\n" "${TURBO_TOKEN:-}"'], { home: delHome, cwd: work, extraEnv: withTimeoutLog });
  check(delRes.code === 0 && delRes.stdout.trim() === "tok=" && delRes.stderr === "", "deleted worktree clears session silently");
  check(renewalAttempts() === 0 && !existsSync(join(delHome, ".ci-cache.env.hook-backoff")), "deleted worktree triggers 0 renewal attempts and writes no backoff");

  console.log("3f. no backoff on 403 or origin mismatch, and per-repo key lookup from secrets file");
  // 403 branch-pattern key: skips silently with no backoff.
  const boundHome = join(work, "bound-home");
  mkdirSync(join(boundHome, ".ci-cache"), { recursive: true });
  copyFileSync(SCRIPT, join(boundHome, ".ci-cache", "ci-cache-env.sh"));
  const boundSecrets = join(work, "bound-secrets.env");
  writeFileSync(boundSecrets, `export CI_CACHE_URL="${proxyUrl}"\nexport CI_CACHE_SANDBOX_KEY='${boundKey}'\n`, { mode: 0o600 });
  r = await hookRun(["-c", 'printf "tok=%s\\n" "${TURBO_TOKEN:-}"'], { home: boundHome, cwd: repoDir, secretsFile: boundSecrets });
  check(r.code === 0 && r.stdout.trim() === "tok=" && r.stderr === "", "403 branch rejection skips silently with no token");
  check(!existsSync(`${envPathFor(boundHome, repoDir)}.hook-backoff`), "403 branch rejection writes no backoff file");

  // Repo-origin mismatch: Repo B skips silently, unsets inherited Repo A vars, writes no env/backoff.
  const repoB = join(work, "repo-b");
  mkdirSync(repoB);
  await run("git", ["-C", repoB, "init", "-q", "-b", "feat/repo-b"]);
  await run("git", ["-C", repoB, "-c", "user.email=e2e@local", "-c", "user.name=e2e", "commit", "-q", "--allow-empty", "-m", "x"]);
  await run("git", ["-C", repoB, "remote", "add", "origin", "https://github.com/other/repo-b.git"]);
  const mismatchChain = await hookRun(
    ["-c", `cd "${repoB}" && bash -c 'printf "tok=%s\\n" "\${TURBO_TOKEN:-}"'`],
    { home: wtHome, cwd: wtB },
  );
  check(mismatchChain.code === 0 && mismatchChain.stderr === "" && mismatchChain.stdout.trim() === "tok=", "entering mismatched Repo B clears inherited Repo A token silently");
  check(!existsSync(envPathFor(wtHome, repoB)) && !existsSync(`${envPathFor(wtHome, repoB)}.hook-backoff`), "repo-origin mismatch writes neither env file nor backoff file");

  // Per-repo key lookup in secrets file (CI_CACHE_SANDBOX_KEY_E2E_HOOK wins over wrong fallback, never exported).
  await git("remote", "add", "origin", "https://github.com/acme/e2e-hook.git");
  const perRepoSecrets = join(work, "per-repo-secrets.env");
  writeFileSync(
    perRepoSecrets,
    `export CI_CACHE_URL="${proxyUrl}"\nexport CI_CACHE_SANDBOX_KEY='sk_wrong_default'\nexport CI_CACHE_SANDBOX_KEY_E2E_HOOK='${key}'\n`,
    { mode: 0o600 },
  );
  const perRepoHome = join(work, "per-repo-home");
  mkdirSync(join(perRepoHome, ".ci-cache"), { recursive: true });
  copyFileSync(SCRIPT, join(perRepoHome, ".ci-cache", "ci-cache-env.sh"));
  r = await hookRun(
    ["-c", 'printf "%s|%s|%s\\n" "$TURBO_TOKEN" "${CI_CACHE_SANDBOX_KEY:-}" "${CI_CACHE_SANDBOX_KEY_E2E_HOOK:-}"'],
    { home: perRepoHome, cwd: repoDir, secretsFile: perRepoSecrets },
  );
  check(r.code === 0 && r.stderr === "", "per-repo key from secrets file initializes silently");
  const [prTok, prDef, prSpecific] = r.stdout.trim().split("|");
  check(claims(prTok).repo === REPO && prDef === "" && prSpecific === "", "uses CI_CACHE_SANDBOX_KEY_E2E_HOOK and never exports either key");
  await git("remote", "remove", "origin");

  console.log("3g. slow fingerprint during hook renewal does not trigger timeout or backoff");
  const slowFp = join(work, "hook-slow-fp.sh");
  writeFileSync(slowFp, "#!/usr/bin/env bash\nsleep 6\necho '== machine'\n", { mode: 0o755 });
  await git("checkout", "-q", "-b", "feature/slow-fp-hook");
  const slowT0 = Date.now();
  r = await hookRun(["-c", 'printf "%s\\n" "$TURBO_TOKEN"'], {
    home: wtHome,
    cwd: repoDir,
    extraEnv: [`CI_CACHE_FINGERPRINT_SCRIPT=${slowFp}`],
  });
  const slowElapsed = Date.now() - slowT0;
  check(
    r.code === 0 && r.stderr === "" && claims(r.stdout.trim()).branch === "feature/slow-fp-hook" && slowElapsed < 3000,
    `slow fingerprint is detached from renewal timeout (${slowElapsed} ms)`,
  );
  check(!existsSync(`${envPathFor(wtHome, repoDir)}.hook-backoff`), "slow fingerprint writes no backoff file");

  // Clean up temporary worktrees before stopping worker.
  await git("worktree", "remove", "--force", wtA);
  await git("worktree", "remove", "--force", wtB);

  console.log("4. unreachable Worker: consecutive commands back off per-branch");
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
  check(/^[0-9]+\tfeature\/hook-down$/.test(backoff), `the failure time and branch are recorded next to the env file (got ${JSON.stringify(backoff)})`);
  log = await readLog(home);
  check(log.includes("renewal is backing off") && !log.includes(key), "the backoff is logged without the key");

  // Switching to a different branch ignores the old branch's backoff immediately.
  await git("checkout", "-q", "-b", "feature/hook-down-2");
  rmSync(attemptsFile, { force: true });
  r = await hookRun(["-c", "exit 0"], { extraEnv: withTimeoutLog });
  check(r.code === 0 && renewalAttempts() === 1, "switching branches ignores the previous branch's backoff immediately");
  const backoff2 = readFileSync(`${envFile}.hook-backoff`, "utf8").trim();
  check(/^[0-9]+\tfeature\/hook-down-2$/.test(backoff2), "records the new branch in the backoff file");

  console.log("5. a hanging renewal and hanging auto-init are capped");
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
  // Hanging auto-init is also capped by timeout 5.
  const hangAutoHome = join(work, "hang-auto-home");
  mkdirSync(join(hangAutoHome, ".ci-cache"), { recursive: true });
  copyFileSync(SCRIPT, join(hangAutoHome, ".ci-cache", "ci-cache-env.sh"));
  const autoStart = Date.now();
  r = await hookRun(["-c", "exit 0"], { home: hangAutoHome, cwd: repoDir });
  const autoElapsed = Date.now() - autoStart;
  check(r.code === 0 && r.stdout === "" && r.stderr === "" && autoElapsed < 8000, `hanging auto-init is also capped (${autoElapsed} ms)`);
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
