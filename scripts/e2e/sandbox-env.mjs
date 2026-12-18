#!/usr/bin/env node
// Tests scripts/ci-cache-env.sh against `wrangler dev` with a test sandbox key
// (generated here and passed to the Worker with --var SANDBOX_KEYS).
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { check, ROOT, run, startWorker } from "./lib.mjs";

const SCRIPT = join(ROOT, "scripts", "ci-cache-env.sh");
const CHECK_SCRIPT = join(ROOT, "scripts", "ci-cache-check.sh");
const REPO = "acme/e2e-sandbox";
const REPO_ID = 555000111;

const key = `sk_${randomBytes(24).toString("base64url")}`;
const hash = createHash("sha256").update(key).digest("hex");
// A second key, bound to the branches agent/* (SANDBOX_KEYS `branches`).
const boundKey = `sk_${randomBytes(24).toString("base64url")}`;
const boundHash = createHash("sha256").update(boundKey).digest("hex");
const worker = await startWorker({
  vars: {
    SANDBOX_KEYS: JSON.stringify({
      [hash]: { repoId: REPO_ID, repo: REPO, label: "e2e" },
      [boundHash]: { repoId: REPO_ID, repo: REPO, label: "agents", branches: ["agent/*"] },
    }),
  },
});
const work = mkdtempSync(join(tmpdir(), "ci-cache-sandbox-e2e-"));

const claims = (token) => JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString());

/** Runs the script as the sandbox would and loads the exports file in a clean bash. */
async function sandboxEnv({ dir, home, extraEnv = {}, path = process.env.PATH }) {
  const env = {
    PATH: path,
    HOME: home,
    CI_CACHE_URL: worker.url,
    CI_CACHE_SANDBOX_KEY: key,
    SCCACHE_SERVER_PORT: "4999",
    ...extraEnv,
  };
  const result = await run("bash", [SCRIPT, dir], { env });
  const file = extraEnv.CI_CACHE_ENV_FILE ?? join(home, ".ci-cache.env");
  let loaded = {};
  if (result.code === 0) {
    const dump = await run("bash", ["-c", `set -a; source "${file}"; env`], { env: { PATH: path } });
    loaded = Object.fromEntries(
      dump.stdout
        .split("\n")
        .filter((line) => /^(TURBO_|SCCACHE_|CARGO_|RUSTC_|CI_CACHE_|GOFLAGS|GOCACHEPROG|GOTOOLCHAIN)/.test(line))
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
  }
  return { ...result, file, loaded, output: result.stdout + result.stderr };
}

try {
  const repoDir = join(work, "repo");
  mkdirSync(repoDir);
  const git = (...args) => run("git", ["-C", repoDir, ...args]);
  await git("init", "-q", "-b", "feature/sandbox-e2e");
  await git("-c", "user.email=e2e@local", "-c", "user.name=e2e", "commit", "-q", "--allow-empty", "-m", "x");
  const home = join(work, "home");
  mkdirSync(home);

  console.log("1. branch feature/sandbox-e2e");
  let r = await sandboxEnv({ dir: repoDir, home });
  check(r.code === 0, `the script exits cleanly (${r.output.trim().split("\n").at(-2) ?? ""})`);
  check(!r.output.includes(key) && !r.output.includes(r.loaded.TURBO_TOKEN ?? "###"), "doesn't print the key or the token");
  check((statSync(r.file).mode & 0o777) === 0o600, "~/.ci-cache.env ends up with mode 600");
  check(r.loaded.TURBO_API === worker.url && r.loaded.TURBO_TEAM === "e2e-sandbox", "exports TURBO_API and TURBO_TEAM (repo name)");
  check(r.loaded.SCCACHE_WEBDAV_ENDPOINT === `${worker.url}/dav` && r.loaded.SCCACHE_WEBDAV_TOKEN === r.loaded.TURBO_TOKEN, "exports SCCACHE_WEBDAV_*");
  check(r.loaded.CARGO_INCREMENTAL === "0", "exports CARGO_INCREMENTAL=0");
  check(r.loaded.SCCACHE_WEBDAV_DISABLE_CREATE_DIR === "true", "exports SCCACHE_WEBDAV_DISABLE_CREATE_DIR=true");
  check(r.loaded.RUSTC_WRAPPER === "sccache", "exports RUSTC_WRAPPER=sccache (sccache is installed)");
  check(
    JSON.stringify(claims(r.loaded.TURBO_TOKEN)).includes('"tier":"rama","branch":"feature/sandbox-e2e","kind":"sandbox"'),
    "the token is rama (branch) tier for feature/sandbox-e2e, kind sandbox",
  );
  const status = await fetch(`${worker.url}/v8/artifacts/status`, { headers: { authorization: `Bearer ${r.loaded.TURBO_TOKEN}` } });
  check(status.status === 200, "the token works against /v8/artifacts/status");
  const put = await fetch(`${worker.url}/dav/0/1/2/abc`, {
    method: "PUT",
    body: "x",
    headers: { authorization: `Bearer ${r.loaded.SCCACHE_WEBDAV_TOKEN}` },
  });
  check(put.status === 201, "and against /dav (PUT)");

  console.log("2. branch named main");
  await git("checkout", "-q", "-b", "main");
  r = await sandboxEnv({ dir: repoDir, home });
  check(
    r.code === 0 && claims(r.loaded.TURBO_TOKEN).tier === "main-ro" && claims(r.loaded.TURBO_TOKEN).branch === "main",
    "ro-capable sandbox on main gets main-ro tier (no dead rama writes)",
  );
  check(
    r.loaded.TURBO_CACHE === "local:rw,remote:r" && r.loaded.SCCACHE_WEBDAV_RW_MODE === "READ_ONLY",
    "exports read-only client guards on main-ro",
  );
  const putMain = await fetch(`${worker.url}/dav/0/1/2/main-ro-denied`, {
    method: "PUT",
    body: "x",
    headers: { authorization: `Bearer ${r.loaded.SCCACHE_WEBDAV_TOKEN}` },
  });
  check(putMain.status === 403, "main-ro sandbox token cannot write to /dav");
  const legacyMain = await fetch(`${worker.url}/v1/session`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ branch: "main" }),
  });
  const legacyJson = await legacyMain.json();
  check(legacyMain.status === 200 && legacyJson.tier === "rama", "legacy sandbox without X-Ci-Cache-Ro-Capable keeps rama under auto");

  console.log("3. detached HEAD");
  await git("checkout", "-q", "--detach");
  r = await sandboxEnv({ dir: repoDir, home });
  check(r.code !== 0 && r.output.includes("CI_CACHE_BRANCH"), "fails and suggests CI_CACHE_BRANCH");
  r = await sandboxEnv({ dir: repoDir, home, extraEnv: { CI_CACHE_BRANCH: 'branch "odd"' } });
  check(r.code !== 0 && r.output.includes("400"), "an invalid branch (with a space) returns 400");
  r = await sandboxEnv({ dir: repoDir, home, extraEnv: { CI_CACHE_BRANCH: 'branch"with-quotes', CI_CACHE_ENV_FILE: join(work, "other.env") } });
  check(r.code === 0 && claims(r.loaded.TURBO_TOKEN).branch === 'branch"with-quotes', "CI_CACHE_BRANCH and CI_CACHE_ENV_FILE work (escaped quotes)");

  console.log("4. without jq (sed fallback)");
  const bin = join(work, "bin");
  mkdirSync(bin);
  for (const tool of ["bash", "curl", "git", "sed", "mktemp", "rm", "chmod", "env", "mv"]) {
    const found = (await run("bash", ["-c", `command -v ${tool}`])).stdout.trim();
    symlinkSync(found, join(bin, tool));
  }
  await git("checkout", "-q", "feature/sandbox-e2e");
  r = await sandboxEnv({ dir: repoDir, home, path: bin });
  check(r.code === 0 && claims(r.loaded.TURBO_TOKEN).branch === "feature/sandbox-e2e", "works without jq");
  check(r.loaded.RUSTC_WRAPPER === undefined, "without sccache on PATH it doesn't export RUSTC_WRAPPER");

  console.log("5. bad key");
  const before = readFileSync(join(home, ".ci-cache.env"), "utf8");
  r = await sandboxEnv({ dir: repoDir, home, extraEnv: { CI_CACHE_SANDBOX_KEY: "sk_bad" } });
  check(r.code !== 0 && r.output.includes("401"), "fails with 401");
  check(readFileSync(join(home, ".ci-cache.env"), "utf8") === before, "doesn't touch the existing exports file");
  r = await sandboxEnv({ dir: repoDir, home, extraEnv: { CI_CACHE_SANDBOX_KEY: "" } });
  check(r.code !== 0 && r.output.includes("CI_CACHE_SANDBOX_KEY"), "without a key it fails with a clear message");

  console.log("6. sourcing ~/.ci-cache.env renews the session by itself");
  const file = join(home, ".ci-cache.env");
  r = await sandboxEnv({ dir: repoDir, home });
  check(r.code === 0, "a fresh session on feature/sandbox-e2e");
  check(!readFileSync(file, "utf8").includes(key), "the env file never holds the sandbox key");
  /** Sources the file in `shell` with `set -eu` from a directory outside the repo. */
  async function source({ shell = "bash", env = {}, pre = "" } = {}) {
    const strict = shell === "zsh" ? "setopt nounset errexit" : "set -eu";
    const script = `${strict}; ${pre} rc=0; . "${file}" || rc=$?; echo "rc=$rc token=\${TURBO_TOKEN:-} leftover=\${_cce_dir:-}\${_cce_why:-}"`;
    const out = await run(shell, ["-c", script], {
      cwd: work,
      env: { PATH: process.env.PATH, HOME: home, CI_CACHE_SANDBOX_KEY: key, SCCACHE_SERVER_PORT: "4999", ...env },
    });
    const m = /rc=(\d+) token=(\S*) leftover=(\S*)/.exec(out.stdout) ?? [];
    return { ...out, rc: Number(m[1] ?? -1), token: m[2] ?? "", leftover: m[3] ?? "" };
  }
  let s = await source({ pre: "set -o pipefail;" });
  check(s.code === 0 && s.rc === 0 && s.stderr === "" && claims(s.token).branch === "feature/sandbox-e2e", "same branch, fresh token: silent, under set -euo pipefail, from outside the repo");
  check(s.leftover === "", "leaves no helper variable behind");
  const first = s.token;

  await git("checkout", "-q", "-b", "feature/switched");
  s = await source();
  check(s.rc === 0 && s.stderr.includes("renewing the session") && s.stderr.includes("now on branch feature/switched"), "after git switch: renews and says why");
  check(claims(s.token).branch === "feature/switched" && s.token !== first, "the new token is for the new branch");
  check(!s.stdout.includes(key) && !s.stderr.includes(key) && !s.stderr.includes(s.token), "prints neither the key nor the token");
  s = await source();
  check(s.rc === 0 && s.stderr === "" && claims(s.token).branch === "feature/switched", "the next source is silent again");

  const renewed = s.token;
  // Session tokens are deterministic within one expiry second: wait long enough for
  // the next one, or a correct renewal can mint the byte-identical token and look like no renewal.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  writeFileSync(file, readFileSync(file, "utf8").replace(/_cce_exp=\d+/, "_cce_exp=1000"));
  s = await source();
  check(s.rc === 0 && s.stderr.includes("expires within 15 minutes") && s.token !== renewed && claims(s.token).branch === "feature/switched", "an expired token is renewed on the same branch");
  check(Number(/_cce_exp=(\d+)/.exec(readFileSync(file, "utf8"))?.[1]) > Date.now() / 1000, "and the file records the new expiry");

  s = await source({ env: { CI_CACHE_NO_REFRESH: "1" }, pre: "git -C '" + repoDir + "' checkout -q -b feature/no-refresh;" });
  check(s.rc === 0 && s.stderr === "" && claims(s.token).branch === "feature/switched", "CI_CACHE_NO_REFRESH=1 turns the renewal off");

  s = await source({ env: { CI_CACHE_SANDBOX_KEY: "sk_bad", TURBO_TOKEN: "stale" } });
  check(s.code === 0 && s.rc === 1 && s.stderr.includes("401") && s.stderr.includes("could not renew the session"), "a failed renewal: source returns 1 and says why (401)");
  check(s.token === "" && s.leftover === "", "and the old session is not left exported");
  s = await source({ env: { CI_CACHE_SANDBOX_KEY: "" } });
  check(s.rc === 1 && s.stderr.includes("CI_CACHE_SANDBOX_KEY is not set"), "without the key in the environment: a clear message");

  const shells = [];
  for (const sh of ["zsh", "dash", "sh"]) if ((await run("bash", ["-c", `command -v ${sh}`])).code === 0) shells.push(sh);
  for (const sh of shells) {
    await git("checkout", "-q", "-b", `feature/${sh}`);
    s = await source({ shell: sh });
    check(s.rc === 0 && claims(s.token).branch === `feature/${sh}` && s.leftover === "", `${sh}: renews after a switch, with nounset and errexit`);
  }
  if (!shells.includes("zsh")) console.log("  (no zsh here: not tested in zsh)");

  await git("checkout", "-q", "--detach");
  r = await sandboxEnv({ dir: repoDir, home, extraEnv: { CI_CACHE_BRANCH: "pinned/branch" } });
  s = await source({ pre: "git -C '" + repoDir + "' checkout -q feature/switched;" });
  check(r.code === 0 && s.rc === 0 && s.stderr === "" && claims(s.token).branch === "pinned/branch", "a branch pinned with CI_CACHE_BRANCH is kept: no renewal on a switch");

  console.log("7. ci-cache-go exports");
  const goHome = join(work, "go-home");
  mkdirSync(join(goHome, ".local", "bin"), { recursive: true });
  const buildGo = await run("go", ["build", "-trimpath", "-o", join(goHome, ".local", "bin", "ci-cache-go"), "."], {
    cwd: join(ROOT, "cmd", "ci-cache-go"),
    env: { ...process.env, GOTOOLCHAIN: process.env.GOTOOLCHAIN || "go1.24.2", CGO_ENABLED: "0" },
  });
  check(buildGo.code === 0, "ci-cache-go builds for the sandbox env test");
  writeFileSync(join(repoDir, "go.mod"), "module example.com/sandboxe2e\n\ngo 1.24\n");
  await git("checkout", "-q", "-B", "feature/go-exports");
  r = await sandboxEnv({ dir: repoDir, home: goHome, extraEnv: { GOFLAGS: "-mod=mod" } });
  check(r.code === 0, "ci-cache-env.sh exits cleanly with ci-cache-go installed");
  check(r.loaded.CI_CACHE_URL === worker.url && r.loaded.CI_CACHE_TOKEN === r.loaded.TURBO_TOKEN, "exports the protocol-neutral session");
  check(r.loaded.GOCACHEPROG === join(goHome, ".local", "bin", "ci-cache-go"), "exports GOCACHEPROG from ~/.local/bin");
  check(r.loaded.CI_CACHE_GO_URL === worker.url && r.loaded.CI_CACHE_GO_TOKEN === r.loaded.TURBO_TOKEN, "exports the Go remote and token");
  check(r.loaded.GOFLAGS === "-mod=mod -trimpath", "appends -trimpath while respecting GOFLAGS");
  const systemGo = parseInt((await run("go", ["version"])).stdout.match(/go1\.(\d+)/)?.[1] ?? "99", 10);
  if (systemGo < 24) check(r.loaded.GOTOOLCHAIN === "auto", "Go <1.24 with go.mod exports GOTOOLCHAIN=auto");

  console.log("8. a key bound to branch patterns");
  r = await sandboxEnv({ dir: repoDir, home, extraEnv: { CI_CACHE_SANDBOX_KEY: boundKey, CI_CACHE_BRANCH: "agent/fix-1" } });
  check(r.code === 0 && claims(r.loaded.TURBO_TOKEN).branch === "agent/fix-1" && claims(r.loaded.TURBO_TOKEN).tier === "rama", "a matching branch gets a rama session");
  r = await sandboxEnv({ dir: repoDir, home, extraEnv: { CI_CACHE_SANDBOX_KEY: boundKey, CI_CACHE_BRANCH: "main" } });
  check(r.code === 3 && r.output.includes("answered 403") && !r.output.includes(boundKey), "another branch fails loudly with 403 (exit 3, no backoff), without printing the key");

  console.log("9. subdirectory canonicalization, per-checkout env file, and per-checkout sccache UDS");
  const subDir = join(repoDir, "packages", "sub");
  mkdirSync(subDir, { recursive: true });
  await git("checkout", "-q", "-B", "feature/subdir-uds");
  const udsHome = join(work, "uds-home");
  mkdirSync(udsHome);
  const realRepo = realpathSync(repoDir);
  const repoHash = createHash("sha256").update(realRepo).digest("hex");
  r = await sandboxEnv({ dir: subDir, home: udsHome, extraEnv: { SCCACHE_SERVER_PORT: "" } });
  check(r.code === 0, "invoking from a subdirectory exits 0");
  const perCheckoutFile = join(udsHome, ".ci-cache", "envs", `${repoHash.slice(0, 16)}.env`);
  check(existsSync(perCheckoutFile) && (statSync(perCheckoutFile).mode & 0o777) === 0o600, "writes per-checkout env file under ~/.ci-cache/envs/<hash16>.env (mode 600)");
  check((statSync(join(udsHome, ".ci-cache", "envs")).mode & 0o777) === 0o700, "~/.ci-cache/envs is mode 700");
  const perCheckoutContent = readFileSync(perCheckoutFile, "utf8");
  check(perCheckoutContent.includes(`_cce_dir='${realRepo}'`), "canonicalizes _cce_dir to the git toplevel");
  check(perCheckoutContent.includes(`_cce_gitdir='${join(realRepo, ".git")}'`), "records precomputed _cce_gitdir");
  check(perCheckoutContent.includes(`_cce_repo='${REPO}'`), "records _cce_repo");
  if (process.platform === "linux") {
    const expectedUds = join(udsHome, ".ci-cache", `s-${repoHash.slice(0, 8)}.sock`);
    check(r.loaded.SCCACHE_SERVER_UDS === expectedUds && expectedUds.length < 108, "exports short per-checkout SCCACHE_SERVER_UDS on Linux");
  }

  console.log("10. git worktrees isolation and deleted worktree handling");
  const wtHome = join(work, "wt-home");
  mkdirSync(wtHome);
  const wtDir = join(work, "repo-wt");
  await git("checkout", "-q", "main");
  await git("worktree", "add", "-q", "-b", "feat/worktree", wtDir);
  const realWt = realpathSync(wtDir);
  const wtHash = createHash("sha256").update(realWt).digest("hex");
  // Main checkout writes ~/.ci-cache.env (branch main) and envs/<hashMain>.env.
  r = await sandboxEnv({ dir: repoDir, home: wtHome, extraEnv: { SCCACHE_SERVER_PORT: "" } });
  check(r.code === 0 && claims(r.loaded.TURBO_TOKEN).branch === "main", "main checkout gets branch main");
  const mainEnvBefore = readFileSync(join(wtHome, ".ci-cache.env"), "utf8");
  // Start a sibling sccache server on main's UDS (if sccache is available on Linux) to prove worktree renewal doesn't kill it.
  let mainUdsStarted = false;
  if (process.platform === "linux" && r.loaded.SCCACHE_SERVER_UDS) {
    const started = await run("sccache", ["--start-server"], { env: { PATH: process.env.PATH, HOME: wtHome, SCCACHE_SERVER_UDS: r.loaded.SCCACHE_SERVER_UDS } });
    mainUdsStarted = started.code === 0;
  }
  // Sourcing ~/.ci-cache.env from the sibling worktree redirects to feat/worktree's own env file!
  const wtSource = await run(
    "bash",
    ["-eu", "-c", `. "${join(wtHome, ".ci-cache.env")}"; echo "tok=$TURBO_TOKEN uds=\${SCCACHE_SERVER_UDS:-}"`],
    { cwd: wtDir, env: { PATH: process.env.PATH, HOME: wtHome, CI_CACHE_SANDBOX_KEY: key } },
  );
  const wtMatch = /tok=(\S+) uds=(\S*)/.exec(wtSource.stdout) ?? [];
  check(wtSource.code === 0 && claims(wtMatch[1] ?? "").branch === "feat/worktree", "sourcing ~/.ci-cache.env in sibling worktree gets feat/worktree, never main");
  check(readFileSync(join(wtHome, ".ci-cache.env"), "utf8") === mainEnvBefore, "sibling worktree does not overwrite main's ~/.ci-cache.env");
  check(existsSync(join(wtHome, ".ci-cache", "envs", `${wtHash.slice(0, 16)}.env`)), "sibling worktree writes its own per-checkout env file");
  if (process.platform === "linux") {
    check(wtMatch[2] && wtMatch[2] !== r.loaded.SCCACHE_SERVER_UDS, "sibling worktree gets its own distinct SCCACHE_SERVER_UDS");
    if (mainUdsStarted) {
      const alive = await run("sccache", ["--show-stats"], { env: { PATH: process.env.PATH, HOME: wtHome, SCCACHE_SERVER_UDS: r.loaded.SCCACHE_SERVER_UDS } });
      check(alive.code === 0, "worktree renewal does not stop main checkout's sccache daemon");
      await run("sccache", ["--stop-server"], { env: { PATH: process.env.PATH, HOME: wtHome, SCCACHE_SERVER_UDS: r.loaded.SCCACHE_SERVER_UDS } });
    }
    if (wtMatch[2]) await run("sccache", ["--stop-server"], { env: { PATH: process.env.PATH, HOME: wtHome, SCCACHE_SERVER_UDS: wtMatch[2] } });
  }
  // Deleted worktree does not loop or fail renewal.
  const wtEnvFile = join(wtHome, ".ci-cache", "envs", `${wtHash.slice(0, 16)}.env`);
  await git("worktree", "remove", "--force", wtDir);
  const deletedOut = await run(
    "bash",
    [
      "-eu",
      "-c",
      `export TURBO_TOKEN=stale RUSTC_WRAPPER=sccache _CI_CACHE_SET_RUSTC_WRAPPER=1 CARGO_INCREMENTAL=0 _CI_CACHE_SET_CARGO_INCREMENTAL=1; rc=0; . "${wtEnvFile}" || rc=$?; echo "rc=$rc tok=\${TURBO_TOKEN:-} rw=\${RUSTC_WRAPPER:-} ci=\${CARGO_INCREMENTAL:-} left=\${_cce_dir:-}"`,
    ],
    { cwd: work, env: { PATH: process.env.PATH, HOME: wtHome, CI_CACHE_SANDBOX_KEY: key } },
  );
  check(
    deletedOut.code === 0 && deletedOut.stdout.trim() === "rc=0 tok= rw= ci= left=",
    `deleted worktree clears managed vars cleanly with rc=0 (got ${JSON.stringify(deletedOut.stdout.trim())})`,
  );

  console.log("11. detached HEAD clears session and managed vars cleanly");
  await git("checkout", "-q", "-B", "feature/will-detach");
  const detEnv = join(work, "det.env");
  r = await sandboxEnv({ dir: repoDir, home, extraEnv: { CI_CACHE_ENV_FILE: detEnv } });
  check(r.code === 0, "fresh session before detach");
  await git("checkout", "-q", "--detach", "HEAD");
  const detManaged = await run(
    "bash",
    [
      "-eu",
      "-c",
      `export TURBO_TOKEN=stale RUSTC_WRAPPER=sccache _CI_CACHE_SET_RUSTC_WRAPPER=1 CARGO_INCREMENTAL=0 _CI_CACHE_SET_CARGO_INCREMENTAL=1; rc=0; . "${detEnv}" || rc=$?; echo "rc=$rc tok=\${TURBO_TOKEN:-} rw=\${RUSTC_WRAPPER:-} ci=\${CARGO_INCREMENTAL:-}"`,
    ],
    { cwd: work, env: { PATH: process.env.PATH, HOME: home, CI_CACHE_SANDBOX_KEY: key } },
  );
  check(detManaged.code === 0 && detManaged.stdout.trim() === "rc=0 tok= rw= ci=", "detached HEAD unsets token and managed RUSTC_WRAPPER/CARGO_INCREMENTAL with rc=0");
  const detCustom = await run(
    "bash",
    [
      "-eu",
      "-c",
      `export TURBO_TOKEN=stale RUSTC_WRAPPER=/custom/wrap; rc=0; . "${detEnv}" || rc=$?; echo "rc=$rc tok=\${TURBO_TOKEN:-} rw=\${RUSTC_WRAPPER:-}"`,
    ],
    { cwd: work, env: { PATH: process.env.PATH, HOME: home, CI_CACHE_SANDBOX_KEY: key } },
  );
  check(detCustom.code === 0 && detCustom.stdout.trim() === "rc=0 tok= rw=/custom/wrap", "detached HEAD preserves user-set RUSTC_WRAPPER");

  console.log("12. @{push} remote branch resolution");
  const bareDir = join(work, "bare.git");
  await run("git", ["init", "-q", "--bare", bareDir]);
  const pushRepo = join(work, "push-repo");
  mkdirSync(pushRepo);
  const pgit = (...args) => run("git", ["-C", pushRepo, ...args]);
  await pgit("init", "-q", "-b", "main");
  await pgit("-c", "user.email=e2e@local", "-c", "user.name=e2e", "commit", "-q", "--allow-empty", "-m", "x");
  await pgit("remote", "add", "origin", bareDir);
  await pgit("push", "-q", "-u", "origin", "main");
  await pgit("checkout", "-q", "-b", "local-wip");
  await pgit("push", "-q", "origin", "local-wip:refs/heads/feat/pr-head");
  await pgit("config", "push.default", "upstream");
  await pgit("branch", "--set-upstream-to=origin/feat/pr-head");
  const pushEnvFile = join(work, "push.env");
  r = await sandboxEnv({ dir: pushRepo, home, extraEnv: { CI_CACHE_ENV_FILE: pushEnvFile } });
  check(r.code === 0 && claims(r.loaded.TURBO_TOKEN).branch === "feat/pr-head", "@{push} resolves to feat/pr-head when local branch pushes to a different PR branch");
  const pushResrc = await run("bash", ["-eu", "-c", `. "${pushEnvFile}"; echo "ok"`], {
    cwd: pushRepo,
    env: { PATH: process.env.PATH, HOME: home, CI_CACHE_SANDBOX_KEY: key },
  });
  check(pushResrc.code === 0 && pushResrc.stderr === "", "re-sourcing on local-wip does not spuriously renew");
  // When @{push} points to origin/main, must NOT use main!
  await pgit("branch", "--set-upstream-to=origin/main");
  r = await sandboxEnv({ dir: pushRepo, home, extraEnv: { CI_CACHE_ENV_FILE: pushEnvFile } });
  check(r.code === 0 && claims(r.loaded.TURBO_TOKEN).branch === "local-wip", "@{push} pointing to origin/main is ignored (keeps local-wip)");

  console.log("13. per-repo sandbox key lookup and repo-origin mismatch guard");
  await git("checkout", "-q", "feature/sandbox-e2e");
  await git("remote", "add", "origin", "https://GitHub.com/ACME/E2E-Sandbox.git");
  const perRepoEnv = join(work, "per-repo.env");
  r = await sandboxEnv({
    dir: repoDir,
    home,
    extraEnv: { CI_CACHE_ENV_FILE: perRepoEnv, CI_CACHE_SANDBOX_KEY: "sk_wrong_fallback", CI_CACHE_SANDBOX_KEY_E2E_SANDBOX: key },
  });
  check(r.code === 0 && claims(r.loaded.TURBO_TOKEN).repo === REPO, "per-repo CI_CACHE_SANDBOX_KEY_<REPO> wins over generic fallback and matches case-insensitively");
  const perRepoBefore = readFileSync(perRepoEnv, "utf8");
  await git("remote", "set-url", "origin", "git@github.com:other-org/wrong-repo.git");
  r = await sandboxEnv({ dir: repoDir, home, extraEnv: { CI_CACHE_ENV_FILE: perRepoEnv } });
  check(r.code === 3 && r.output.includes("does not match sandbox key repo"), "origin mismatch fails loudly with exit 3");
  check(readFileSync(perRepoEnv, "utf8") === perRepoBefore, "origin mismatch does not overwrite existing env file");
  await git("remote", "remove", "origin");

  console.log("14. main-ro client pre-positioning, X-Ci-Cache-Ro-Capable, CI_CACHE_BASE_BRANCH, and decoupled fingerprint");
  let mockTier = "main-ro";
  let lastSessionReq = null;
  let mockFpCalls = 0;
  let mockFpGets = 0;
  let mockCiFingerprint = "";
  const mockServer = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/v1/session") {
        lastSessionReq = { headers: req.headers, body: JSON.parse(bodyText) };
        const exp = Math.floor(Date.now() / 1000) + 3600;
        const payload = Buffer.from(JSON.stringify({ v: 1, repoId: REPO_ID, repo: REPO, tier: mockTier, branch: lastSessionReq.body.branch, kind: "sandbox", exp })).toString("base64url");
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            token: `${payload}.${"a".repeat(43)}`,
            expiresAt: new Date(exp * 1000).toISOString(),
            repoId: REPO_ID,
            repo: REPO,
            tier: mockTier,
            branch: lastSessionReq.body.branch,
            kind: "sandbox",
          }),
        );
        return;
      }
      if (req.method === "PUT" && req.url === "/v1/fingerprint") {
        mockFpCalls += 1;
        res.writeHead(204).end();
        return;
      }
      if (req.method === "GET" && req.url === "/v1/fingerprint") {
        mockFpGets += 1;
        if (mockCiFingerprint) {
          res.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "x-fingerprint-kind": "ci",
            "x-fingerprint-source": "main",
            "last-modified": "Fri, 18 Dec 2026 20:00:00 GMT",
          }).end(mockCiFingerprint);
          return;
        }
        res.writeHead(404).end();
        return;
      }
      if (req.method === "GET" && req.url === "/v8/artifacts/status") {
        res.writeHead(200, { "content-type": "application/json" }).end('{"status":"enabled"}');
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const mockUrl = `http://127.0.0.1:${mockServer.address().port}`;
  try {
    const roEnv = join(work, "ro.env");
    r = await sandboxEnv({
      dir: repoDir,
      home,
      extraEnv: { CI_CACHE_URL: mockUrl, CI_CACHE_ENV_FILE: roEnv, CI_CACHE_BASE_BRANCH: "main" },
    });
    check(r.code === 0, "main-ro session exits 0");
    check(lastSessionReq?.headers["x-ci-cache-ro-capable"] === "1", "sends X-Ci-Cache-Ro-Capable: 1 header");
    check(lastSessionReq?.body?.baseBranch === "main", "includes baseBranch in POST /v1/session body");
    check(mockFpCalls === 0, "skips upload_fingerprint on main-ro");
    check(
      r.loaded.TURBO_CACHE === "local:rw,remote:r" && r.loaded.CI_CACHE_GO_READONLY === "1" && r.loaded.SCCACHE_WEBDAV_RW_MODE === "READ_ONLY",
      "exports TURBO_CACHE, CI_CACHE_GO_READONLY=1, and SCCACHE_WEBDAV_RW_MODE=READ_ONLY on main-ro",
    );
    // Respects user-preset TURBO_CACHE on main-ro.
    const customRo = await run("bash", ["-eu", "-c", `export TURBO_CACHE=local:rw; . "${roEnv}"; echo "tc=$TURBO_CACHE mg=\${_CI_CACHE_MANAGED_TURBO_CACHE:-}"`], {
      cwd: work,
      env: { PATH: process.env.PATH, HOME: home },
    });
    check(customRo.code === 0 && customRo.stdout.trim() === "tc=local:rw mg=", "does not overwrite user-set TURBO_CACHE on main-ro");
    // Switching back to writable rama clears read-only vars and managed TURBO_CACHE.
    mockTier = "rama";
    const rwEnv = join(work, "rw.env");
    r = await sandboxEnv({ dir: repoDir, home, extraEnv: { CI_CACHE_URL: mockUrl, CI_CACHE_ENV_FILE: rwEnv } });
    check(r.code === 0 && mockFpCalls === 1, "rama session uploads fingerprint");
    const transition = await run(
      "bash",
      [
        "-eu",
        "-c",
        `. "${roEnv}"; . "${rwEnv}"; echo "tc=\${TURBO_CACHE:-} mg=\${_CI_CACHE_MANAGED_TURBO_CACHE:-} go=\${CI_CACHE_GO_READONLY:-} sc=\${SCCACHE_WEBDAV_RW_MODE:-}"`,
      ],
      { cwd: work, env: { PATH: process.env.PATH, HOME: home } },
    );
    check(transition.code === 0 && transition.stdout.trim() === "tc= mg= go= sc=", "transitioning from main-ro to rama unsets read-only vars and managed TURBO_CACHE");
    // Decoupled slow fingerprint under CI_CACHE_RENEWAL_TIMEOUT does not block renewal.
    const slowFp = join(work, "slow-fp.sh");
    writeFileSync(slowFp, "#!/usr/bin/env bash\nsleep 4\necho '== machine'\n", { mode: 0o755 });
    const t0 = Date.now();
    r = await sandboxEnv({
      dir: repoDir,
      home,
      extraEnv: { CI_CACHE_URL: mockUrl, CI_CACHE_ENV_FILE: rwEnv, CI_CACHE_RENEWAL_TIMEOUT: "2", CI_CACHE_FINGERPRINT_SCRIPT: slowFp },
    });
    const elapsed = Date.now() - t0;
    check(r.code === 0 && elapsed < 1500, `detached fingerprint under renewal timeout finishes fast (${elapsed} ms)`);

    console.log("15. main-ro parity check, CI_CACHE_PARITY_CHECK=false, and ci-cache-check.sh static repo lint");
    mockTier = "main-ro";
    mockFpCalls = 0;
    mockFpGets = 0;
    mockCiFingerprint = "== machine\narch:         x86_64\n== node\nnode_major:   v99\nturbo.json:   present\nturbo:        2.11.10\n";
    const roParityHome = join(work, "ro-parity-home");
    mkdirSync(roParityHome);
    r = await sandboxEnv({ dir: repoDir, home: roParityHome, extraEnv: { CI_CACHE_URL: mockUrl } });
    check(r.code === 0 && mockFpCalls === 0 && mockFpGets === 1, "main-ro skips PUT but still performs proactive GET parity check");
    check(
      r.stderr.includes("KEY node/node_major:") && r.stderr.includes("ci=v99") && existsSync(join(roParityHome, ".ci-cache", "parity.status")),
      "main-ro parity check warns on KEY mismatch and writes ~/.ci-cache/parity.status",
    );
    mockFpGets = 0;
    r = await sandboxEnv({ dir: repoDir, home: roParityHome, extraEnv: { CI_CACHE_URL: mockUrl, CI_CACHE_PARITY_CHECK: "false" } });
    check(r.code === 0 && mockFpGets === 0, "CI_CACHE_PARITY_CHECK=false skips GET /v1/fingerprint");

    // Static repo lint via ci-cache-check.sh: Turbo signature/CI/gitignore + Rust + Go -trimpath.
    const lintRepo = join(work, "lint-repo");
    mkdirSync(lintRepo);
    await run("git", ["-C", lintRepo, "init", "-q", "-b", "feat/lint"]);
    writeFileSync(
      join(lintRepo, "turbo.json"),
      JSON.stringify({ remoteCache: { signature: true }, globalEnv: ["CI", "NODE_ENV"], tasks: { build: {} } }),
    );
    writeFileSync(join(lintRepo, "Cargo.toml"), "[package]\nname = \"x\"\nversion = \"0.1.0\"\n");
    writeFileSync(join(lintRepo, "go.mod"), "module example.com/lint\n\ngo 1.24\n");
    const lintCheck = await run("bash", [CHECK_SCRIPT, lintRepo, "--json"], {
      cwd: lintRepo,
      env: { PATH: process.env.PATH, HOME: roParityHome, CI_CACHE_ENV_FILE: join(roParityHome, ".ci-cache.env") },
    });
    const lintJson = JSON.parse(lintCheck.stdout);
    const warningsText = lintJson.lint.warnings.join("\n");
    check(
      lintCheck.code === 0 &&
        warningsText.includes("remoteCache.signature") &&
        warningsText.includes("hashes CI") &&
        warningsText.includes(".turbo is not ignored") &&
        warningsText.includes("without rust-toolchain.toml") &&
        warningsText.includes("-trimpath"),
      `ci-cache-check.sh surfaces static Turbo/Rust/Go lint warnings (got ${JSON.stringify(lintJson.lint.warnings)})`,
    );
    check(!lintCheck.stdout.includes(mockUrl) && !lintCheck.stdout.includes(key), "ci-cache-check.sh never leaks Worker URL or sandbox key");
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }

  console.log("e2e ci-cache-env.sh: OK");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  if (process.env.VERBOSE) console.error(worker.log());
  process.exitCode = 1;
} finally {
  await worker.stop();
  if (!process.env.KEEP) {
    await run("chmod", ["-R", "u+rwX", work]).catch(() => {});
    rmSync(work, { recursive: true, force: true });
  }
}
