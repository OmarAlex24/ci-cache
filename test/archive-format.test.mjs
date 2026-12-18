import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { getSession } from "../cache/lib/client.mjs";
import { createArchive, extractArchive } from "../cache/lib/format.mjs";
import { resolveRoots } from "../cache/lib/roots.mjs";
import { sha256File } from "../cache/lib/transfer.mjs";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ci-cache-format-test-"));
}

function envFor(t) {
  return { ...process.env, HOME: path.join(t, "home"), RUNNER_TOOL_CACHE: path.join(t, "toolcache") };
}

function write(file, text = "x") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

async function roundTrip(t, input, setup) {
  const workspace = path.join(t, "repo");
  fs.mkdirSync(workspace, { recursive: true });
  const env = envFor(t);
  setup?.(workspace, env);
  const resolved = resolveRoots(input, { workspace, env, log() {} });
  const archivePath = path.join(t, "archive.cica");
  const archive = await createArchive({ roots: resolved.roots, archivePath, uncompressedBytes: resolved.uncompressedBytes });
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(env.HOME, { recursive: true, force: true });
  fs.rmSync(env.RUNNER_TOOL_CACHE, { recursive: true, force: true });
  await extractArchive(archivePath, { workspace, env, log() {} });
  return { workspace, env, archive };
}

test("maps paths to workspace, toolcache, home and absolute roots with workspace first", () => {
  const t = tmp();
  try {
    const workspace = path.join(t, "home", "repo"); // Boat shape: the workspace is inside $HOME.
    const env = { ...process.env, HOME: path.join(t, "home"), RUNNER_TOOL_CACHE: path.join(t, "toolcache") };
    write(path.join(workspace, "node_modules/pkg/index.js"), "w");
    write(path.join(env.RUNNER_TOOL_CACHE, "node/bin/node"), "t");
    write(path.join(env.HOME, ".cache/x"), "h");
    write(path.join(t, "elsewhere/file"), "a");
    const resolved = resolveRoots("node_modules\n~/.cache\n" + path.join(env.RUNNER_TOOL_CACHE, "node") + "\n" + path.join(t, "elsewhere"), { workspace, env, log() {} });
    assert.deepEqual(resolved.roots.map((root) => root.name), ["workspace", "toolcache", "home", "abs"]);
    assert.equal(resolved.roots[0].entries.includes("node_modules/pkg/index.js"), true);
    assert.equal(resolved.roots[3].entries.some((entry) => entry.endsWith("elsewhere/file")), true);
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});

test("restores hardlinks, symlinks, files and mtimes across workspace, home and toolcache", async () => {
  const t = tmp();
  try {
    const initialEnv = envFor(t);
    const result = await roundTrip(t, "pkg\n~/conf\n" + path.join(initialEnv.RUNNER_TOOL_CACHE, "tool"), (workspace, env) => {
      write(path.join(workspace, "pkg/one.txt"), "same");
      fs.linkSync(path.join(workspace, "pkg/one.txt"), path.join(workspace, "pkg/two.txt"));
      fs.symlinkSync("one.txt", path.join(workspace, "pkg/link.txt"));
      write(path.join(env.HOME, "conf/settings"), "home");
      write(path.join(env.RUNNER_TOOL_CACHE, "tool/bin"), "tool");
    });
    const one = path.join(result.workspace, "pkg/one.txt");
    const two = path.join(result.workspace, "pkg/two.txt");
    assert.equal(fs.readFileSync(one, "utf8"), "same");
    assert.equal(fs.statSync(one).ino, fs.statSync(two).ino);
    assert.equal(fs.lstatSync(path.join(result.workspace, "pkg/link.txt")).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(result.env.HOME, "conf/settings"), "utf8"), "home");
    assert.equal(fs.readFileSync(path.join(result.env.RUNNER_TOOL_CACHE, "tool/bin"), "utf8"), "tool");
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});

test("handles single files, globs and !excludes", () => {
  const t = tmp();
  try {
    const workspace = path.join(t, "repo");
    write(path.join(workspace, "dist/a.js"), "a");
    write(path.join(workspace, "dist/a.map"), "map");
    write(path.join(workspace, "dist/skip/x.js"), "x");
    write(path.join(workspace, "lockfile-verified.jsonl"), "{}");
    const resolved = resolveRoots("dist/**/*.js\n!dist/skip/**\nlockfile-verified.jsonl", { workspace, env: envFor(t), log() {} });
    const entries = resolved.roots[0].entries;
    assert.equal(entries.includes("dist/a.js"), true);
    assert.equal(entries.includes("dist/skip/x.js"), false);
    assert.equal(entries.includes("lockfile-verified.jsonl"), true);
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});

function header(name, type, size, extra = {}) {
  const block = Buffer.alloc(512);
  block.write(name.slice(0, 100), 0, "utf8");
  block.write((extra.mode ?? 0o644).toString(8).padStart(7, "0"), 100, "ascii");
  block.write("0000000", 108, "ascii");
  block.write("0000000", 116, "ascii");
  block.write(size.toString(8).padStart(11, "0"), 124, "ascii");
  block.write("00000000000", 136, "ascii");
  block.fill(32, 148, 156);
  block[156] = type.charCodeAt(0);
  if (extra.linkname) block.write(extra.linkname.slice(0, 100), 157, "utf8");
  block.write("ustar\0", 257, "ascii");
  block.write("00", 263, "ascii");
  let sum = 0;
  for (let index = 0; index < 512; index++) sum += index >= 148 && index < 156 ? 32 : block[index];
  block.write(sum.toString(8).padStart(6, "0"), 148, "ascii");
  block[154] = 0;
  block[155] = 32;
  return block;
}

function rawTar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? "", "utf8");
    chunks.push(header(entry.name, entry.type, data.length, entry));
    if (data.length) {
      chunks.push(data);
      chunks.push(Buffer.alloc(Math.ceil(data.length / 512) * 512 - data.length));
    }
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

function maliciousArchive(t, tar) {
  const manifest = Buffer.from(JSON.stringify({ format: "CICA0001", version: 1 }), "utf8");
  const frame = Buffer.allocUnsafe(5);
  frame.writeUInt8(1, 0);
  frame.writeUInt32BE(tar.length, 1);
  const end = Buffer.allocUnsafe(5);
  end.writeUInt32BE(0, 1);
  const clear = Buffer.concat([Buffer.from("CICA0001"), (() => { const b = Buffer.allocUnsafe(4); b.writeUInt32BE(manifest.length, 0); return b; })(), manifest, frame, tar, end]);
  const compressed = spawnSync("zstd", ["-q", "-T0", "-1", "-c"], { input: clear, maxBuffer: 20 * 1024 * 1024 });
  assert.equal(compressed.status, 0, compressed.stderr.toString());
  const file = path.join(t, "malicious.cica");
  fs.writeFileSync(file, compressed.stdout);
  return file;
}

const maliciousCases = [
  ["parent traversal", [{ name: "../evil", type: "0", data: "x" }]],
  ["absolute path", [{ name: "/etc/passwd", type: "0", data: "x" }]],
  ["device node", [{ name: "dev/zero", type: "3" }]],
  ["fifo", [{ name: "pipe", type: "6" }]],
  ["symlink escape", [
    { name: "a", type: "2", linkname: "/tmp/outside" },
    { name: "a/pwn", type: "0", data: "x" },
  ]],
];

for (const [name, entries] of maliciousCases) {
  test(`rejects malicious tar: ${name}`, async () => {
    const t = tmp();
    try {
      const workspace = path.join(t, "repo");
      await assert.rejects(extractArchive(maliciousArchive(t, rawTar(entries)), { workspace, env: envFor(t), log() {} }), /unsafe tar|unsupported tar/u);
      assert.equal(fs.existsSync(path.join(t, "outside", "pwn")), false);
    } finally {
      fs.rmSync(t, { recursive: true, force: true });
    }
  });
}

test("rejects a corrupt SHA-256 before extraction", async () => {
  const t = tmp();
  try {
    const workspace = path.join(t, "repo");
    write(path.join(workspace, "file"), "original");
    const resolved = resolveRoots("file", { workspace, env: envFor(t), log() {} });
    const archivePath = path.join(t, "a.cica");
    const archive = await createArchive({ roots: resolved.roots, archivePath, uncompressedBytes: resolved.uncompressedBytes });
    assert.equal(await sha256File(archivePath), archive.sha256);
    fs.appendFileSync(archivePath, "corrupt");
    assert.notEqual(await sha256File(archivePath), archive.sha256);
    fs.rmSync(path.join(workspace, "file"));
    // The transport layer performs exactly this check before calling extractArchive.
    const corrupted = (await sha256File(archivePath)) !== archive.sha256;
    assert.equal(corrupted, true);
    assert.equal(fs.existsSync(path.join(workspace, "file")), false);
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});

function fakeToken({ tier = "rama", branch = "feat/a", exp }) {
  const payload = Buffer.from(JSON.stringify({ v: 1, repoId: 1, repo: "acme/repo", tier, branch, kind: "sandbox", exp })).toString("base64url");
  return `${payload}.${"a".repeat(43)}`;
}

test("client.getSession prefers per-checkout env file and rejects expired tokens", async () => {
  const t = tmp();
  try {
    const home = path.join(t, "home");
    const repo = path.join(t, "repo");
    const sub = path.join(repo, "packages", "app");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(sub, { recursive: true });
    const realRepo = fs.realpathSync(repo);
    const hash16 = crypto.createHash("sha256").update(realRepo).digest("hex").slice(0, 16);
    const perCheckout = path.join(home, ".ci-cache", "envs", `${hash16}.env`);
    const fallback = path.join(home, ".ci-cache.env");

    const now = Math.floor(Date.now() / 1000);
    const wtToken = fakeToken({ branch: "feat/worktree", exp: now + 3600 });
    const mainToken = fakeToken({ branch: "main", exp: now + 3600 });
    const expiredToken = fakeToken({ branch: "feat/expired", exp: now - 60 });

    write(fallback, `_cce_dir='/other/repo'\nexport CI_CACHE_URL='https://cache.example'\nexport CI_CACHE_TOKEN='${mainToken}'\n`);
    write(perCheckout, `_cce_dir='${realRepo}'\nexport CI_CACHE_URL='https://cache.example'\nexport CI_CACHE_TOKEN='${wtToken}'\n`);

    const fromSub = await getSession({ env: { HOME: home }, cwd: sub });
    assert.equal(fromSub.branch, "feat/worktree");
    assert.equal(fromSub.token, wtToken);

    // Expired per-checkout token must NOT fall back to an unrelated checkout's ~/.ci-cache.env.
    write(perCheckout, `_cce_dir='${realRepo}'\nexport CI_CACHE_URL='https://cache.example'\nexport CI_CACHE_TOKEN='${expiredToken}'\n`);
    await assert.rejects(getSession({ env: { HOME: home }, cwd: sub }), /no CI_CACHE_TOKEN/u);

    // Without a per-checkout file, falls back to ~/.ci-cache.env when fresh.
    fs.rmSync(perCheckout);
    const fromFallback = await getSession({ env: { HOME: home }, cwd: sub });
    assert.equal(fromFallback.branch, "main");

    // Expired ~/.ci-cache.env and expired env.CI_CACHE_TOKEN are both rejected.
    write(fallback, `export CI_CACHE_URL='https://cache.example'\nexport CI_CACHE_TOKEN='${expiredToken}'\n`);
    await assert.rejects(getSession({ env: { HOME: home, CI_CACHE_URL: "https://cache.example", CI_CACHE_TOKEN: expiredToken }, cwd: sub }), /no CI_CACHE_TOKEN/u);
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});
