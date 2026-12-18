// Upload/download orchestration for archive blobs, including chunked verification.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { apiFetch, apiJson, getSession } from "./client.mjs";
import { createArchive, extractArchive } from "./format.mjs";
import { resolveRoots } from "./roots.mjs";

const PART_HASH_BYTES = 32 * 1024 * 1024;
const CONCURRENCY = 4;
const CONTROL_TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 120_000;

function timeoutMs(env, name, fallback) {
  const raw = Number(env?.[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function timeoutSignal(ms) {
  return AbortSignal.timeout(ms);
}

export async function sha256File(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function sha256Buffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function mapLimit(items, limit, worker) {
  const results = Array.from({ length: items.length });
  let next = 0;
  async function run() {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

function tempBase(env = process.env) {
  return env.RUNNER_TEMP || os.tmpdir();
}

function partHashBytes(env = process.env) {
  const value = Number(env.CI_CACHE_ARCHIVE_PART_BYTES ?? PART_HASH_BYTES);
  return Number.isInteger(value) && value > 0 ? value : PART_HASH_BYTES;
}

async function recordJsonl(record, env = process.env) {
  if (!env.RUNNER_TEMP) return;
  try {
    const dir = path.join(env.RUNNER_TEMP, "ci-cache");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "archives.jsonl"), `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // Diagnostics never make a cache operation fail.
  }
}

async function finalize({ action, key, started, env, ...rest }) {
  const record = {
    action,
    key,
    matchedKey: rest.matchedKey ?? null,
    exactMatch: rest.exactMatch ?? false,
    tier: rest.tier ?? "",
    bytes: rest.bytes ?? 0,
    durationMs: Date.now() - started,
    status: rest.status ?? "error",
  };
  await recordJsonl(record, env);
  return { ...rest, ...record };
}

function parseLines(value) {
  return String(value ?? "").split(/[\r\n,]+/u).map((line) => line.trim()).filter(Boolean);
}

async function fetchWithBody(session, pathName, { method, token, body, length, extraHeaders = {}, signal }) {
  return apiFetch(session, pathName, {
    method,
    headers: { "content-length": String(length), "x-upload-token": token, ...extraHeaders },
    body,
    duplex: "half",
    ...(signal ? { signal } : {}),
  });
}

async function readPartFromHandle(handle, offset, length) {
  const buffer = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buffer, done, length - done, offset + done);
    if (bytesRead === 0) throw new Error("short read while reading an archive part");
    done += bytesRead;
  }
  return buffer;
}

async function uploadPartWithRetries(session, token, handle, partNumber, partSize, size, transferTimeout) {
  const offset = (partNumber - 1) * partSize;
  const length = Math.min(partSize, size - offset);
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const body = await readPartFromHandle(handle, offset, length);
      const response = await fetchWithBody(session, `/v1/archive/uploads/parts/${partNumber}`, {
        method: "PUT",
        token,
        body,
        length,
        signal: timeoutSignal(transferTimeout),
      });
      return await response.json();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function abortMultipart(session, token, controlTimeout) {
  try {
    await apiFetch(session, "/v1/archive/uploads", {
      method: "DELETE",
      headers: { "x-upload-token": token },
      signal: timeoutSignal(controlTimeout),
    });
  } catch {
    // Best effort: the abort-mpu-1d lifecycle rule is the backstop.
  }
}

export async function saveArchive({ key, pathInput, compressionLevel = 3, url = "", audience = "ci-cache", workspace, env = process.env, log = console.log }) {
  const started = Date.now();
  if (!key) throw new Error("key is required");
  const controlTimeout = timeoutMs(env, "CI_CACHE_ARCHIVE_CONTROL_TIMEOUT_MS", CONTROL_TIMEOUT_MS);
  const transferTimeout = timeoutMs(env, "CI_CACHE_ARCHIVE_TRANSFER_TIMEOUT_MS", TRANSFER_TIMEOUT_MS);
  let dir = null;
  let size = 0;
  try {
    const session = await getSession({ url, audience, env });
    // Pre-check whether the exact key already exists in the session's writable tier before
    // walking the filesystem and running tar + zstd.
    if (session.tier === "rama" || session.tier === "main") {
      const ownSource = session.tier === "main" ? "main" : "own";
      const existing = await apiJson(
        session,
        "/v1/archive/resolve",
        { key, restoreKeys: [], lookupOnly: true },
        { signal: timeoutSignal(controlTimeout) },
      );
      if (existing.hit === true && existing.exactMatch === true && existing.source === ownSource) {
        log("ci-cache archive: exists; no bytes compressed or uploaded");
        return finalize({ action: "save", key, started, env, status: "exists", tier: session.tier, bytes: 0 });
      }
    }
    const resolved = resolveRoots(pathInput, { workspace, env, log });
    if (resolved.roots.every((root) => root.entries.length === 0)) {
      log("ci-cache archive: no files match; skipping save");
      return finalize({ action: "save", key, started, env, status: "skipped", bytes: 0 });
    }
    fs.mkdirSync(tempBase(env), { recursive: true });
    dir = fs.mkdtempSync(path.join(tempBase(env), "ci-cache-archive-save-"));
    const archivePath = path.join(dir, "archive.cica");
    const archive = await createArchive({ roots: resolved.roots, archivePath, compressionLevel, uncompressedBytes: resolved.uncompressedBytes, partBytes: partHashBytes(env) });
    size = archive.size;
    const upload = await apiJson(
      session,
      "/v1/archive/uploads",
      {
        key,
        size: archive.size,
        sha256: archive.sha256,
        partSha256s: archive.partSha256s,
        uncompressedBytes: resolved.uncompressedBytes,
      },
      { signal: timeoutSignal(controlTimeout) },
    );
    if (upload.status === "exists" || upload.status === "deduplicated") {
      log(`ci-cache archive: ${upload.status}; no bytes uploaded`);
      return finalize({ action: "save", key, started, env, status: upload.status, tier: session.tier, bytes: 0 });
    }
    if (upload.status !== "ready") throw new Error("unexpected archive upload response");
    if (upload.mode === "single") {
      await fetchWithBody(session, "/v1/archive/uploads/single", {
        method: "PUT",
        token: upload.uploadToken,
        body: fs.createReadStream(archivePath),
        length: archive.size,
        signal: timeoutSignal(transferTimeout),
      });
    } else {
      const numbers = Array.from({ length: upload.partCount }, (_, index) => index + 1);
      const handle = await fs.promises.open(archivePath, "r");
      try {
        const parts = await mapLimit(numbers, CONCURRENCY, (partNumber) =>
          uploadPartWithRetries(session, upload.uploadToken, handle, partNumber, upload.partSize, archive.size, transferTimeout),
        );
        await apiJson(
          session,
          "/v1/archive/uploads/complete",
          { parts },
          { headers: { "x-upload-token": upload.uploadToken }, signal: timeoutSignal(controlTimeout) },
        );
      } catch (error) {
        await abortMultipart(session, upload.uploadToken, controlTimeout);
        throw error;
      } finally {
        await handle.close();
      }
    }
    log(`ci-cache archive: saved ${key} (${archive.size} bytes compressed)`);
    return finalize({ action: "save", key, started, env, status: "saved", tier: session.tier, bytes: archive.size });
  } catch (error) {
    await finalize({ action: "save", key, started, env, status: "error", bytes: size });
    throw error;
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

function availableBytes(directory) {
  const stats = fs.statfsSync(directory);
  return Number(stats.bavail) * Number(stats.bsize);
}

function chunkBounds(hit, index) {
  const count = Array.isArray(hit.partSha256s) && hit.partSha256s.length > 0 ? hit.partSha256s.length : Math.ceil(hit.size / PART_HASH_BYTES);
  const stride = Number.isInteger(hit.partSize) && hit.partSize > 0 ? hit.partSize : Math.ceil(hit.size / count);
  const start = index * stride;
  const end = Math.min(hit.size, start + stride) - 1;
  return { start, end, length: end - start + 1 };
}

async function downloadChunk(session, hit, handle, index, transferTimeout, retryHeader = false) {
  const { start, end, length } = chunkBounds(hit, index);
  const headers = { range: `bytes=${start}-${end}` };
  if (retryHeader) headers["x-archive-retry"] = "1";
  const response = await apiFetch(session, `/v1/archive/blobs/${hit.source}/${hit.blobId}`, {
    headers,
    signal: timeoutSignal(transferTimeout),
  });
  if (response.status !== 206) throw new Error(`archive chunk ${index + 1} returned status ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length !== length) throw new Error(`archive chunk ${index + 1} was truncated`);
  const expected = Array.isArray(hit.partSha256s) ? hit.partSha256s[index] : null;
  let chunkHash = null;
  if (expected) {
    chunkHash = sha256Buffer(buffer);
    if (chunkHash !== expected) throw new Error(`archive chunk ${index + 1} SHA-256 mismatch`);
  }
  let written = 0;
  while (written < buffer.length) {
    const result = await handle.write(buffer, written, buffer.length - written, start + written);
    written += result.bytesWritten;
  }
  return { buffer, chunkHash };
}

async function downloadChunkRetry(session, hit, handle, index, transferTimeout) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await downloadChunk(session, hit, handle, index, transferTimeout, attempt > 0);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export async function restoreArchive({ key, restoreKeys = [], lookupOnly = false, url = "", audience = "ci-cache", workspace, env = process.env, log = console.log }) {
  const started = Date.now();
  if (!key) throw new Error("key is required");
  const controlTimeout = timeoutMs(env, "CI_CACHE_ARCHIVE_CONTROL_TIMEOUT_MS", CONTROL_TIMEOUT_MS);
  const transferTimeout = timeoutMs(env, "CI_CACHE_ARCHIVE_TRANSFER_TIMEOUT_MS", TRANSFER_TIMEOUT_MS);
  const session = await getSession({ url, audience, env });
  const resolved = await apiJson(
    session,
    "/v1/archive/resolve",
    {
      key,
      restoreKeys: Array.isArray(restoreKeys) ? restoreKeys : parseLines(restoreKeys),
      lookupOnly,
    },
    { signal: timeoutSignal(controlTimeout) },
  );
  if (!resolved.hit) {
    log(`ci-cache archive: miss for ${key}`);
    return finalize({ action: "restore", key, started, env, status: "miss", tier: session.tier, bytes: 0, exactMatch: false, sessionTier: session.tier });
  }
  const base = { matchedKey: resolved.matchedKey, exactMatch: resolved.exactMatch === true, tier: resolved.tier, sessionTier: session.tier };
  if (lookupOnly) {
    log(`ci-cache archive: found ${resolved.matchedKey} (lookup only)`);
    return finalize({ action: "restore", key, started, env, status: "lookup", bytes: 0, ...base });
  }

  fs.mkdirSync(tempBase(env), { recursive: true });
  const dir = fs.mkdtempSync(path.join(tempBase(env), "ci-cache-archive-restore-"));
  const archivePath = path.join(dir, "archive.cica");
  try {
    const needed = Number(resolved.size) + Number(resolved.uncompressedBytes ?? 0);
    if (availableBytes(dir) < needed) throw new Error(`not enough disk space to restore the archive (${needed} bytes needed)`);
    const chunkCount = Array.isArray(resolved.partSha256s) && resolved.partSha256s.length > 0 ? resolved.partSha256s.length : Math.ceil(resolved.size / PART_HASH_BYTES);
    const chunks = Array.from({ length: chunkCount }, (_, index) => index);

    // Compute the full-archive SHA-256 incrementally in memory as chunks finish in order
    // (avoiding a redundant full re-read of the archive from disk). Out-of-order buffers are
    // bounded to CONCURRENCY entries; any overflow chunk is read back once from the open handle.
    let actual;
    const handle = await fs.promises.open(archivePath, "w+");
    try {
      if (chunkCount === 1) {
        const { buffer, chunkHash } = await downloadChunkRetry(session, resolved, handle, 0, transferTimeout);
        actual = chunkHash ?? sha256Buffer(buffer);
      } else {
        const fullHash = crypto.createHash("sha256");
        const pendingBuffers = new Map();
        const spilledToDisk = new Set();
        let nextHashIndex = 0;
        let drainChain = Promise.resolve();

        const scheduleDrain = () => {
          drainChain = drainChain.then(async () => {
            while (nextHashIndex < chunkCount) {
              if (pendingBuffers.has(nextHashIndex)) {
                const buf = pendingBuffers.get(nextHashIndex);
                pendingBuffers.delete(nextHashIndex);
                fullHash.update(buf);
                nextHashIndex += 1;
              } else if (spilledToDisk.has(nextHashIndex)) {
                const { start, length } = chunkBounds(resolved, nextHashIndex);
                const buf = await readPartFromHandle(handle, start, length);
                spilledToDisk.delete(nextHashIndex);
                fullHash.update(buf);
                nextHashIndex += 1;
              } else {
                break;
              }
            }
          });
          return drainChain;
        };

        await mapLimit(chunks, CONCURRENCY, async (index) => {
          const { buffer } = await downloadChunkRetry(session, resolved, handle, index, transferTimeout);
          if (index === nextHashIndex || pendingBuffers.size < CONCURRENCY) {
            pendingBuffers.set(index, buffer);
          } else {
            spilledToDisk.add(index);
          }
          await scheduleDrain();
        });
        await scheduleDrain();
        if (nextHashIndex !== chunkCount) throw new Error("archive restore incomplete");
        actual = fullHash.digest("hex");
      }
    } finally {
      await handle.close();
    }

    if (actual !== resolved.sha256) throw new Error("archive SHA-256 mismatch; refusing to extract");
    await extractArchive(archivePath, { workspace, env, log });
    log(`ci-cache archive: restored ${resolved.matchedKey} (${resolved.size} bytes compressed)`);
    return finalize({ action: "restore", key, started, env, status: "restored", bytes: resolved.size, ...base });
  } catch (error) {
    await finalize({ action: "restore", key, started, env, status: "error", bytes: resolved.size ?? 0, ...base });
    throw error;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function parseRestoreKeys(value) {
  return parseLines(value);
}
