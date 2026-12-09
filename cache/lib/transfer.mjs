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

async function fetchWithBody(session, pathName, { method, token, body, length, extraHeaders = {} }) {
  return apiFetch(session, pathName, {
    method,
    headers: { "content-length": String(length), "x-upload-token": token, ...extraHeaders },
    body,
    duplex: "half",
  });
}

async function readPart(file, offset, length) {
  const handle = await fs.promises.open(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(length);
    let done = 0;
    while (done < length) {
      const { bytesRead } = await handle.read(buffer, done, length - done, offset + done);
      if (bytesRead === 0) throw new Error("short read while uploading an archive part");
      done += bytesRead;
    }
    return buffer;
  } finally {
    await handle.close();
  }
}

async function uploadPartWithRetries(session, token, file, partNumber, partSize, size) {
  const offset = (partNumber - 1) * partSize;
  const length = Math.min(partSize, size - offset);
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const body = await readPart(file, offset, length);
      const response = await fetchWithBody(session, `/v1/archive/uploads/parts/${partNumber}`, {
        method: "PUT",
        token,
        body,
        length,
      });
      return await response.json();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function abortMultipart(session, token) {
  try {
    await apiFetch(session, "/v1/archive/uploads", { method: "DELETE", headers: { "x-upload-token": token } });
  } catch {
    // Best effort: the abort-mpu-1d lifecycle rule is the backstop.
  }
}

export async function saveArchive({ key, pathInput, compressionLevel = 3, url = "", audience = "ci-cache", workspace, env = process.env, log = console.log }) {
  const started = Date.now();
  if (!key) throw new Error("key is required");
  const resolved = resolveRoots(pathInput, { workspace, env, log });
  if (resolved.roots.every((root) => root.entries.length === 0)) {
    log("ci-cache archive: no files match; skipping save");
    return finalize({ action: "save", key, started, env, status: "skipped", bytes: 0 });
  }
  fs.mkdirSync(tempBase(env), { recursive: true });
  const dir = fs.mkdtempSync(path.join(tempBase(env), "ci-cache-archive-save-"));
  const archivePath = path.join(dir, "archive.cica");
  let size = 0;
  try {
    const archive = await createArchive({ roots: resolved.roots, archivePath, compressionLevel, uncompressedBytes: resolved.uncompressedBytes, partBytes: partHashBytes(env) });
    size = archive.size;
    const session = await getSession({ url, audience, env });
    const upload = await apiJson(session, "/v1/archive/uploads", {
      key,
      size: archive.size,
      sha256: archive.sha256,
      partSha256s: archive.partSha256s,
      uncompressedBytes: resolved.uncompressedBytes,
    });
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
      });
    } else {
      const numbers = Array.from({ length: upload.partCount }, (_, index) => index + 1);
      try {
        const parts = await mapLimit(numbers, CONCURRENCY, (partNumber) =>
          uploadPartWithRetries(session, upload.uploadToken, archivePath, partNumber, upload.partSize, archive.size),
        );
        await apiJson(session, "/v1/archive/uploads/complete", { parts }, { headers: { "x-upload-token": upload.uploadToken } });
      } catch (error) {
        await abortMultipart(session, upload.uploadToken);
        throw error;
      }
    }
    log(`ci-cache archive: saved ${key} (${archive.size} bytes compressed)`);
    return finalize({ action: "save", key, started, env, status: "saved", tier: session.tier, bytes: archive.size });
  } catch (error) {
    await finalize({ action: "save", key, started, env, status: "error", bytes: size });
    throw error;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function availableBytes(directory) {
  const stats = fs.statfsSync(directory);
  return Number(stats.bavail) * Number(stats.bsize);
}

async function downloadChunk(session, hit, file, index, retryHeader = false) {
  const count = Array.isArray(hit.partSha256s) && hit.partSha256s.length > 0 ? hit.partSha256s.length : Math.ceil(hit.size / PART_HASH_BYTES);
  const stride = Number.isInteger(hit.partSize) && hit.partSize > 0 ? hit.partSize : Math.ceil(hit.size / count);
  const start = index * stride;
  const end = Math.min(hit.size, start + stride) - 1;
  const length = end - start + 1;
  const headers = { range: `bytes=${start}-${end}` };
  if (retryHeader) headers["x-archive-retry"] = "1";
  const response = await apiFetch(session, `/v1/archive/blobs/${hit.source}/${hit.blobId}`, { headers });
  if (response.status !== 206) throw new Error(`archive chunk ${index + 1} returned status ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length !== length) throw new Error(`archive chunk ${index + 1} was truncated`);
  const expected = Array.isArray(hit.partSha256s) ? hit.partSha256s[index] : null;
  if (expected && sha256Buffer(buffer) !== expected) throw new Error(`archive chunk ${index + 1} SHA-256 mismatch`);
  const handle = await fs.promises.open(file, "r+");
  try {
    let written = 0;
    while (written < buffer.length) {
      const result = await handle.write(buffer, written, buffer.length - written, start + written);
      written += result.bytesWritten;
    }
  } finally {
    await handle.close();
  }
}

async function downloadChunkRetry(session, hit, file, index) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await downloadChunk(session, hit, file, index, attempt > 0);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export async function restoreArchive({ key, restoreKeys = [], lookupOnly = false, url = "", audience = "ci-cache", workspace, env = process.env, log = console.log }) {
  const started = Date.now();
  if (!key) throw new Error("key is required");
  const session = await getSession({ url, audience, env });
  const resolved = await apiJson(session, "/v1/archive/resolve", {
    key,
    restoreKeys: Array.isArray(restoreKeys) ? restoreKeys : parseLines(restoreKeys),
    lookupOnly,
  });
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
    fs.writeFileSync(archivePath, Buffer.alloc(0));
    const chunkCount = Array.isArray(resolved.partSha256s) && resolved.partSha256s.length > 0 ? resolved.partSha256s.length : Math.ceil(resolved.size / PART_HASH_BYTES);
    const chunks = Array.from({ length: chunkCount }, (_, index) => index);
    await mapLimit(chunks, CONCURRENCY, (index) => downloadChunkRetry(session, resolved, archivePath, index));
    const actual = await sha256File(archivePath);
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
