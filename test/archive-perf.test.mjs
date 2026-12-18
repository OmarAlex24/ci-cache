import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createArchive, extractArchive, FRAME_CHUNK_BYTES } from "../cache/lib/format.mjs";
import { resolveRoots } from "../cache/lib/roots.mjs";
import { restoreArchive, saveArchive, sha256File } from "../cache/lib/transfer.mjs";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ci-cache-archive-perf-"));
}

function envFor(t, extra = {}) {
  return {
    ...process.env,
    HOME: path.join(t, "home"),
    RUNNER_TOOL_CACHE: path.join(t, "toolcache"),
    RUNNER_TEMP: path.join(t, "runner-temp"),
    ...extra,
  };
}

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

function sha256Bytes(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeFakeSessionToken(tier, branch = "feat/test") {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const payload = Buffer.from(JSON.stringify({ v: 1, tier, branch, repoId: 1, kind: "sandbox", exp })).toString("base64url");
  return `${payload}.sig`;
}

function expectedPartHashes(fileBuffer, partBytes) {
  const hashes = [];
  for (let offset = 0; offset < fileBuffer.length; offset += partBytes) {
    hashes.push(sha256Bytes(fileBuffer.subarray(offset, Math.min(fileBuffer.length, offset + partBytes))));
  }
  return hashes;
}

test("streaming part hashing matches independent file chunk SHA-256 across multiple frames and part boundaries", async () => {
  const t = tmp();
  try {
    const workspace = path.join(t, "repo");
    const env = envFor(t);
    // Incompressible > 2.5 MiB payload forces multiple 1 MiB CICA frames and multiple compressed parts.
    const big = crypto.randomBytes(Math.floor(FRAME_CHUNK_BYTES * 2.5) + 12345);
    const longName = `deep/${"segment-".repeat(16)}long-file.bin`;
    write(path.join(workspace, "big.bin"), big);
    write(path.join(workspace, longName), "pax-long-path-content");
    fs.chmodSync(path.join(workspace, "big.bin"), 0o755);

    const resolved = resolveRoots("big.bin\ndeep", { workspace, env, log() {} });
    // Test multiple partBytes including tiny chunk sizes that split a single zstd chunk into several parts.
    for (const partBytes of [4096, 65536, 512 * 1024]) {
      const archivePath = path.join(t, `archive-${partBytes}.cica`);
      const archive = await createArchive({
        roots: resolved.roots,
        archivePath,
        compressionLevel: 1,
        uncompressedBytes: resolved.uncompressedBytes,
        partBytes,
      });
      const disk = fs.readFileSync(archivePath);
      assert.equal(archive.size, disk.length);
      assert.equal(archive.sha256, await sha256File(archivePath));
      assert.deepEqual(archive.partSha256s, expectedPartHashes(disk, partBytes));
      assert.ok(archive.partSha256s.length >= 2, `expected multi-part archive for partBytes=${partBytes}`);
    }

    // Round-trip extraction verifies ByteQueue in FrameReader + TarSanitizer on multi-frame + PAX entries.
    const extractWorkspace = path.join(t, "extracted");
    fs.mkdirSync(extractWorkspace, { recursive: true });
    await extractArchive(path.join(t, "archive-65536.cica"), { workspace: extractWorkspace, env, log() {} });
    assert.deepEqual(fs.readFileSync(path.join(extractWorkspace, "big.bin")), big);
    assert.equal(fs.readFileSync(path.join(extractWorkspace, longName), "utf8"), "pax-long-path-content");
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});

test("saveArchive pre-checks exists in writable tier before walking/compressing, while still saving rama on main hit", async () => {
  const t = tmp();
  const calls = [];
  let resolveReply = { hit: false };
  const server = http.createServer(async (req, res) => {
    calls.push(`${req.method} ${req.url}`);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url === "/v1/archive/resolve") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(resolveReply));
      return;
    }
    if (req.url === "/v1/archive/uploads") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "exists" }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const workspace = path.join(t, "repo");
    write(path.join(workspace, "dist/app.js"), "console.log(1)\n");

    // 1. rama exact hit on own → skips walk, compression, and /uploads!
    resolveReply = { hit: true, exactMatch: true, source: "own", tier: "rama", matchedKey: "k1" };
    calls.length = 0;
    const ramaOwn = await saveArchive({
      key: "k1",
      pathInput: "nonexistent-proves-walk-skipped",
      workspace,
      env: envFor(t, {
        CI_CACHE_URL: `http://127.0.0.1:${port}`,
        CI_CACHE_TOKEN: makeFakeSessionToken("rama"),
      }),
      log() {},
    });
    assert.equal(ramaOwn.status, "exists");
    assert.deepEqual(calls, ["POST /v1/archive/resolve"]);

    // 2. main exact hit on main → skips walk, compression, and /uploads!
    resolveReply = { hit: true, exactMatch: true, source: "main", tier: "main", matchedKey: "k2" };
    calls.length = 0;
    const mainHit = await saveArchive({
      key: "k2",
      pathInput: "nonexistent-proves-walk-skipped",
      workspace,
      env: envFor(t, {
        CI_CACHE_URL: `http://127.0.0.1:${port}`,
        CI_CACHE_TOKEN: makeFakeSessionToken("main", "main"),
      }),
      log() {},
    });
    assert.equal(mainHit.status, "exists");
    assert.deepEqual(calls, ["POST /v1/archive/resolve"]);

    // 3. rama exact hit on main (not own) → still proceeds to compress & call /uploads!
    resolveReply = { hit: true, exactMatch: true, source: "main", tier: "main", matchedKey: "k3" };
    calls.length = 0;
    const ramaMainHit = await saveArchive({
      key: "k3",
      pathInput: "dist",
      workspace,
      env: envFor(t, {
        CI_CACHE_URL: `http://127.0.0.1:${port}`,
        CI_CACHE_TOKEN: makeFakeSessionToken("rama"),
      }),
      log() {},
    });
    assert.equal(ramaMainHit.status, "exists");
    assert.deepEqual(calls, ["POST /v1/archive/resolve", "POST /v1/archive/uploads"]);
  } finally {
    server.close();
    fs.rmSync(t, { recursive: true, force: true });
  }
});

test("restoreArchive verifies SHA-256 across out-of-order chunks, retries stalled chunk timeouts, and rejects corrupt SHA-256", async () => {
  const t = tmp();
  const srcWorkspace = path.join(t, "src");
  const env = envFor(t);
  const payload = crypto.randomBytes(200 * 1024);
  write(path.join(srcWorkspace, "data.bin"), payload);
  const resolvedRoots = resolveRoots("data.bin", { workspace: srcWorkspace, env, log() {} });
  const archivePath = path.join(t, "fixture.cica");
  const partSize = 32 * 1024;
  const archive = await createArchive({
    roots: resolvedRoots.roots,
    archivePath,
    compressionLevel: 1,
    uncompressedBytes: resolvedRoots.uncompressedBytes,
    partBytes: partSize,
  });
  const blobBytes = fs.readFileSync(archivePath);
  assert.ok(archive.partSha256s.length >= 6, `expected >= 6 chunks, got ${archive.partSha256s.length}`);

  let stallFirstChunkZero = true;
  let overrideSha256 = null;
  let chunkZeroAttempts = 0;
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      // drain
    }
    if (req.url === "/v1/archive/resolve") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          hit: true,
          exactMatch: true,
          matchedKey: "perf-key",
          source: "own",
          tier: "rama",
          blobId: "0123456789abcdef",
          size: blobBytes.length,
          sha256: overrideSha256 ?? archive.sha256,
          partSha256s: overrideSha256 ? null : archive.partSha256s,
          partSize,
          uncompressedBytes: resolvedRoots.uncompressedBytes,
        }),
      );
      return;
    }
    if (req.url === "/v1/archive/blobs/own/0123456789abcdef") {
      const m = /^bytes=(\d+)-(\d+)$/u.exec(req.headers.range ?? "");
      if (!m) {
        res.writeHead(416).end();
        return;
      }
      const start = Number(m[1]);
      const end = Number(m[2]);
      const chunkIndex = Math.floor(start / partSize);
      if (chunkIndex === 0) {
        chunkZeroAttempts += 1;
        if (stallFirstChunkZero && chunkZeroAttempts === 1) {
          // Stall longer than the test transfer timeout to verify AbortSignal.timeout + retry!
          await new Promise((resolve) => setTimeout(resolve, 600));
          if (!res.destroyed) res.writeHead(500).end();
          return;
        }
      }
      // Delay earlier chunks slightly so later chunks finish out-of-order (exercises pendingBuffers + spill-to-disk).
      const delayMs = chunkIndex === 0 ? 40 : chunkIndex === 1 ? 25 : 0;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const slice = blobBytes.subarray(start, end + 1);
      res.writeHead(206, {
        "content-type": "application/octet-stream",
        "content-length": String(slice.length),
        "content-range": `bytes ${start}-${end}/${blobBytes.length}`,
      });
      res.end(slice);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const dstWorkspace = path.join(t, "dst");
    fs.mkdirSync(dstWorkspace, { recursive: true });
    const restored = await restoreArchive({
      key: "perf-key",
      workspace: dstWorkspace,
      env: envFor(t, {
        CI_CACHE_URL: `http://127.0.0.1:${port}`,
        CI_CACHE_TOKEN: makeFakeSessionToken("rama"),
        CI_CACHE_ARCHIVE_TRANSFER_TIMEOUT_MS: "200",
      }),
      log() {},
    });
    assert.equal(restored.status, "restored");
    assert.equal(chunkZeroAttempts, 2, "chunk 0 timed out once and retried cleanly");
    assert.deepEqual(fs.readFileSync(path.join(dstWorkspace, "data.bin")), payload);

    // Corrupt full SHA-256 (even without partSha256s) must refuse extraction!
    stallFirstChunkZero = false;
    overrideSha256 = "0".repeat(64);
    const badWorkspace = path.join(t, "bad");
    fs.mkdirSync(badWorkspace, { recursive: true });
    await assert.rejects(
      restoreArchive({
        key: "perf-key",
        workspace: badWorkspace,
        env: envFor(t, {
          CI_CACHE_URL: `http://127.0.0.1:${port}`,
          CI_CACHE_TOKEN: makeFakeSessionToken("rama"),
        }),
        log() {},
      }),
      /archive SHA-256 mismatch/u,
    );
    assert.equal(fs.existsSync(path.join(badWorkspace, "data.bin")), false);
  } finally {
    server.close();
    fs.rmSync(t, { recursive: true, force: true });
  }
});

test("resolveRoots uses deterministic codepoint ordering (not localeCompare)", () => {
  const t = tmp();
  try {
    const workspace = path.join(t, "repo");
    for (const name of ["z.txt", "a.txt", "B.txt", "a_1.txt", "a-1.txt"]) {
      write(path.join(workspace, "dir", name), name);
    }
    const resolved = resolveRoots("dir", { workspace, env: envFor(t), log() {} });
    // Codepoint order: '-' (45) < '.' (46) < 'B' (66) < '_' (95) < 'a' (97) < 'z' (122).
    assert.deepEqual(resolved.roots[0].entries, [
      "dir",
      "dir/B.txt",
      "dir/a-1.txt",
      "dir/a.txt",
      "dir/a_1.txt",
      "dir/z.txt",
    ]);
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});
