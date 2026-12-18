#!/usr/bin/env node
// End-to-end proof for /v1/archive and the zero-dependency sandbox CLI against wrangler dev.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { check, mintSession, ROOT, run, startWorker } from "./lib.mjs";

const REPO = "acme/e2e-archive";
const REPO_ID = 555000444;
const BRANCH = "feature/archive-e2e";
const CLI = join(ROOT, "scripts", "ci-cache-archive.mjs");

// A 5 MiB test part size keeps multipart small while satisfying R2's non-final minimum.
const worker = await startWorker({ vars: { ARCHIVE_SINGLE_MAX_BYTES: "5242880", ARCHIVE_PART_BYTES: "5242880" } });
const work = mkdtempSync(join(tmpdir(), "ci-cache-archive-e2e-"));

function write(file, data) {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, data);
}

function sha(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function shaBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function request(token, pathName, options = {}) {
  const headers = new Headers(options.headers ?? {});
  headers.set("authorization", `Bearer ${token}`);
  return fetch(`${worker.url}${pathName}`, { ...options, headers });
}

async function jsonRequest(token, pathName, body, options = {}) {
  const response = await request(token, pathName, {
    method: options.method ?? "POST",
    ...options,
    headers: { "content-type": "application/json", ...options.headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { response, body: text ? JSON.parse(text) : {} };
}

async function cli(name, args, home, workspace, token, extra = {}) {
  const result = await run(process.execPath, [CLI, ...args], {
    cwd: workspace,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      RUNNER_TEMP: join(home, "runner-temp"),
      CI_CACHE_URL: worker.url,
      CI_CACHE_TOKEN: token,
      CI_CACHE_ARCHIVE_PART_BYTES: "5242880",
      ...extra,
    },
  });
  check(result.code === 0, `${name} exits 0${result.code ? `: ${result.stderr}` : ""}`);
  return result;
}

try {
  console.log("1. single-shot save and cross-HOME/cross-WORKSPACE restore through the sandbox CLI");
  const home1 = join(work, "home-one");
  const ws1 = join(home1, "repo"); // Boat shape: the workspace is inside HOME.
  mkdirSync(ws1, { recursive: true });
  write(join(ws1, "dist/app.js"), "single-shot archive\n");
  write(join(home1, ".cache/tool/config"), "home cache\n");
  const token = await mintSession({ repoId: REPO_ID, repo: REPO, tier: "rama", branch: BRANCH, kind: "sandbox" });
  let r = await cli("single save", [
    "save", "--key", "linux-small-abc", "--path", "dist", "--path", "~/.cache/tool", "--workspace", ws1,
  ], home1, ws1, token);
  check(r.stdout.includes("saved"), "single-shot save reports saved");

  rmSync(join(ws1, "dist"), { recursive: true, force: true });
  rmSync(join(home1, ".cache/tool"), { recursive: true, force: true });
  const home2 = join(work, "home-two");
  const ws2 = join(home2, "different-repo-path");
  mkdirSync(ws2, { recursive: true });
  r = await cli("single restore", [
    "restore", "--key", "linux-small-abc", "--path", "dist", "--path", "~/.cache/tool", "--workspace", ws2,
  ], home2, ws2, token);
  check(r.stdout.includes("restored"), "restore reports restored");
  check(readFileSync(join(ws2, "dist/app.js"), "utf8") === "single-shot archive\n", "workspace content restored in a different workspace");
  check(readFileSync(join(home2, ".cache/tool/config"), "utf8") === "home cache\n", "HOME content restored in a different HOME");

  console.log("2. restore-keys prefix hit");
  r = await cli("prefix restore", [
    "restore", "--key", "linux-small-def", "--restore-keys", "linux-small-", "--path", "dist", "--workspace", ws2,
  ], home2, ws2, token);
  check(r.stdout.includes("restored") && r.stdout.includes("linux-small-abc"), "newest matching prefix restores linux-small-abc");

  console.log("3. the GitHub Action restore writes the documented output keys");
  const githubOutput = join(work, "github-output");
  const githubState = join(work, "github-state");
  const githubSummary = join(work, "github-summary");
  r = await run(process.execPath, [join(ROOT, "cache", "restore.mjs")], {
    cwd: ws2,
    env: {
      PATH: process.env.PATH,
      HOME: home2,
      RUNNER_TEMP: join(home2, "runner-temp"),
      CI_CACHE_URL: worker.url,
      CI_CACHE_TOKEN: token,
      INPUT_KEY: "linux-small-abc",
      INPUT_PATH: "dist",
      INPUT_URL: worker.url,
      INPUT_AUDIENCE: "ci-cache",
      GITHUB_OUTPUT: githubOutput,
      GITHUB_STATE: githubState,
      GITHUB_STEP_SUMMARY: githubSummary,
    },
  });
  check(r.code === 0, `cache/restore.mjs exits 0${r.code ? `: ${r.stderr}` : ""}`);
  const outputLines = readFileSync(githubOutput, "utf8").trim().split("\n");
  for (const line of ["cache-hit=true", "cache-primary-key=linux-small-abc", "cache-matched-key=linux-small-abc", "cache-tier=rama"]) {
    check(outputLines.includes(line), `$GITHUB_OUTPUT contains exact line ${line}`);
  }
  check(!readFileSync(githubOutput, "utf8").includes("cache-matchedKey"), "$GITHUB_OUTPUT never uses the camelCase matched-key typo");

  console.log("4. multipart save/restore above the single-shot threshold");
  const randomFile = join(ws1, "node_modules/blob.bin");
  write(randomFile, randomBytes(6 * 1024 * 1024));
  const before = sha(randomFile);
  r = await cli("multipart save", ["save", "--key", "linux-big-abc", "--path", "node_modules", "--workspace", ws1], home1, ws1, token);
  check(r.stdout.includes("saved"), "multipart save reports saved");
  rmSync(join(ws1, "node_modules"), { recursive: true, force: true });
  await cli("multipart restore", ["restore", "--key", "linux-big-abc", "--path", "node_modules", "--workspace", ws1], home1, ws1, token);
  check(sha(randomFile) === before, "multipart restore verifies and reconstructs every byte");
  const jsonl = join(home1, "runner-temp", "ci-cache", "archives.jsonl");
  check(existsSync(jsonl) && readFileSync(jsonl, "utf8").includes('"action":"save"'), "the CLI records archive JSONL diagnostics");

  console.log("5. a three-part multipart blob deduplicates key-b with partSize and restores verified");
  const partSize = 5 * 1024 * 1024;
  const multipartBytes = randomBytes(10 * 1024 * 1024 + 1);
  const multipartSha = shaBytes(multipartBytes);
  const multipartPartSha256s = [];
  for (let start = 0; start < multipartBytes.length; start += partSize) {
    multipartPartSha256s.push(shaBytes(multipartBytes.subarray(start, Math.min(multipartBytes.length, start + partSize))));
  }
  check(multipartPartSha256s.length === 3, "the multipart regression really uses three parts");
  const uploadBody = {
    size: multipartBytes.length,
    sha256: multipartSha,
    partSha256s: multipartPartSha256s,
  };
  let created = await jsonRequest(token, "/v1/archive/uploads", { key: "multipart-key-a", ...uploadBody });
  check(created.response.status === 200 && created.body.status === "ready", "multipart key-a upload initiation succeeds");
  check(created.body.mode === "multipart" && created.body.partSize === partSize && created.body.partCount === 3, "multipart key-a uses three server parts");
  const uploadToken = created.body.uploadToken;
  const parts = [];
  for (const [index] of multipartPartSha256s.entries()) {
    const start = index * partSize;
    const part = multipartBytes.subarray(start, Math.min(multipartBytes.length, start + partSize));
    const partResponse = await request(token, `/v1/archive/uploads/parts/${index + 1}`, {
      method: "PUT",
      headers: { "content-length": String(part.length), "x-upload-token": uploadToken },
      body: part,
    });
    check(partResponse.status === 200, `multipart part ${index + 1} uploads`);
    parts.push(await partResponse.json());
  }
  const complete = await jsonRequest(token, "/v1/archive/uploads/complete", { parts }, { headers: { "x-upload-token": uploadToken } });
  check(complete.response.status === 201, "multipart key-a completes and commits");

  created = await jsonRequest(token, "/v1/archive/uploads", { key: "key-b", ...uploadBody });
  check(created.response.status === 200 && created.body.status === "deduplicated", "key-b deduplicates the exact same multipart bytes");
  const resolved = await jsonRequest(token, "/v1/archive/resolve", { key: "key-b" });
  check(resolved.response.status === 200 && resolved.body.hit === true, "key-b resolves");
  check(resolved.body.partSize === partSize, "key-b resolve returns the original exact partSize");
  check(JSON.stringify(resolved.body.partSha256s) === JSON.stringify(multipartPartSha256s), "key-b resolve returns the original part hashes");
  const restored = Buffer.alloc(multipartBytes.length);
  for (const [index, expected] of multipartPartSha256s.entries()) {
    const start = index * partSize;
    const end = Math.min(multipartBytes.length, start + partSize) - 1;
    const chunk = await request(token, `/v1/archive/blobs/${resolved.body.source}/${resolved.body.blobId}`, { headers: { range: `bytes=${start}-${end}` } });
    check(chunk.status === 206, `key-b chunk ${index + 1} downloads with 206`);
    const chunkBytes = Buffer.from(await chunk.arrayBuffer());
    check(shaBytes(chunkBytes) === expected, `key-b chunk ${index + 1} passes SHA-256 verification`);
    chunkBytes.copy(restored, start);
  }
  check(shaBytes(restored) === multipartSha, "key-b reconstructed payload passes full SHA-256 verification");

  console.log("6. main-ro save degrades to a warning and exit 0");
  const roToken = await mintSession({ repoId: REPO_ID, repo: REPO, tier: "main-ro", branch: "main", kind: "ci" });
  r = await cli("main-ro save", ["save", "--key", "readonly", "--path", "dist", "--workspace", ws2], home2, ws2, roToken);
  check((r.stderr + r.stdout).includes("warning"), "main-ro save is skipped as a cache warning");

  console.log("7. an offline Worker is a graceful cache miss, never a failing build");
  r = await cli("offline restore", ["restore", "--key", "linux-small-abc", "--path", "dist", "--workspace", ws2], home2, ws2, token, {
    CI_CACHE_URL: "http://127.0.0.1:9",
  });
  check((r.stderr + r.stdout).includes("warning"), "offline restore exits 0 with a warning");
  r = await cli("offline save", ["save", "--key", "offline", "--path", "dist", "--workspace", ws2], home2, ws2, token, {
    CI_CACHE_URL: "http://127.0.0.1:9",
  });
  check((r.stderr + r.stdout).includes("warning"), "offline save exits 0 with a warning");

  console.log("8. CLI reads per-checkout env file first and ignores expired tokens");
  const envHome = join(work, "env-home");
  const envRepo = join(envHome, "repo");
  mkdirSync(join(envRepo, ".git"), { recursive: true });
  const realEnvRepo = realpathSync(envRepo);
  const envHash16 = createHash("sha256").update(realEnvRepo).digest("hex").slice(0, 16);
  const expiredToken = await mintSession({ repoId: REPO_ID, repo: REPO, tier: "rama", branch: BRANCH, kind: "sandbox", ttlSeconds: -60 });
  write(join(envHome, ".ci-cache.env"), `export CI_CACHE_URL='${worker.url}'\nexport CI_CACHE_TOKEN='${expiredToken}'\n`);
  write(join(envHome, ".ci-cache", "envs", `${envHash16}.env`), `_cce_dir='${realEnvRepo}'\nexport CI_CACHE_URL='${worker.url}'\nexport CI_CACHE_TOKEN='${token}'\n`);
  r = await run(process.execPath, [CLI, "restore", "--key", "linux-small-abc", "--path", "dist", "--workspace", envRepo], {
    cwd: envRepo,
    env: { PATH: process.env.PATH, HOME: envHome, RUNNER_TEMP: join(envHome, "runner-temp") },
  });
  check(r.code === 0 && r.stdout.includes("restored"), "CLI uses per-checkout env file when ~/.ci-cache.env is expired");
  write(join(envHome, ".ci-cache", "envs", `${envHash16}.env`), `_cce_dir='${realEnvRepo}'\nexport CI_CACHE_URL='${worker.url}'\nexport CI_CACHE_TOKEN='${expiredToken}'\n`);
  r = await run(process.execPath, [CLI, "restore", "--key", "linux-small-abc", "--path", "dist", "--workspace", envRepo, "--strict"], {
    cwd: envRepo,
    env: { PATH: process.env.PATH, HOME: envHome, RUNNER_TEMP: join(envHome, "runner-temp") },
  });
  check(r.code === 1 && r.stderr.includes("no CI_CACHE_TOKEN"), "CLI --strict rejects an expired per-checkout token");

  console.log("e2e archive: OK");
} finally {
  await worker.stop();
  rmSync(work, { recursive: true, force: true });
}
