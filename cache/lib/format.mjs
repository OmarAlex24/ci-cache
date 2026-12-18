// CICA0001 framing, zstd compression and safe tar extraction. Zero dependencies; Node 24+.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";

import { ROOT_IDS, findWorkspace } from "./roots.mjs";

export const ARCHIVE_MAGIC = "CICA0001";
export const FRAME_CHUNK_BYTES = 1024 * 1024;
const MAX_METADATA_PAYLOAD = 1024 * 1024;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

let hasZstdBinaryCache;
function hasZstdBinary() {
  if (hasZstdBinaryCache === undefined) {
    const result = spawnSync("zstd", ["--version"], { stdio: "ignore" });
    hasZstdBinaryCache = result.status === 0;
  }
  return hasZstdBinaryCache;
}

function compressionLevel(value) {
  const level = Number(value ?? 3);
  if (!Number.isInteger(level) || level < 1 || level > 6) throw new Error("compression-level must be an integer in 1..6");
  return level;
}

function writeAsync(stream, chunk) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    stream.once("error", onError);
    stream.write(chunk, (error) => {
      stream.off("error", onError);
      if (error) reject(error);
      else resolve();
    });
  });
}

function endAsync(stream) {
  return new Promise((resolve, reject) => {
    stream.end((error) => (error ? reject(error) : resolve()));
  });
}

function childExit(child, stderrChunks = []) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.on("close", (code) => {
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (code === 0) resolve();
      else reject(new Error(stderr || `${child.spawnfile} exited with status ${code}`));
    });
  });
}

function zstdCompressor(level) {
  if (hasZstdBinary()) {
    const child = spawn("zstd", ["-q", "-T0", `-${level}`, "-c"], { stdio: ["pipe", "pipe", "pipe"] });
    const stderr = [];
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    return { input: child.stdin, output: child.stdout, done: childExit(child, stderr), binary: true };
  }
  const stream = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: level } });
  return { input: stream, output: stream, done: Promise.resolve(), binary: false };
}

function frameHeader(rootId, length) {
  const header = Buffer.allocUnsafe(5);
  header.writeUInt8(rootId, 0);
  header.writeUInt32BE(length, 1);
  return header;
}

/** O(1)-amortized chunk queue avoiding quadratic Buffer.concat during streaming framing/parsing. */
class ByteQueue {
  constructor() {
    this.chunks = [];
    this.head = 0;
    this.headOffset = 0;
    this.length = 0;
  }

  push(chunk) {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.length += chunk.length;
  }

  /** Consumes exactly `size` bytes as a contiguous Buffer (zero-copy when within one chunk). */
  take(size) {
    if (size === 0) return Buffer.alloc(0);
    const first = this.chunks[this.head];
    const avail = first.length - this.headOffset;
    if (avail >= size) {
      const out =
        this.headOffset === 0 && size === first.length
          ? first
          : first.subarray(this.headOffset, this.headOffset + size);
      this.headOffset += size;
      this.length -= size;
      if (this.headOffset === first.length) {
        this.chunks[this.head] = null;
        this.head += 1;
        this.headOffset = 0;
        this.compact();
      }
      return out;
    }
    const out = Buffer.allocUnsafe(size);
    let written = 0;
    while (written < size) {
      const current = this.chunks[this.head];
      const currentAvail = current.length - this.headOffset;
      const copyLen = Math.min(size - written, currentAvail);
      current.copy(out, written, this.headOffset, this.headOffset + copyLen);
      written += copyLen;
      this.headOffset += copyLen;
      this.length -= copyLen;
      if (this.headOffset === current.length) {
        this.chunks[this.head] = null;
        this.head += 1;
        this.headOffset = 0;
      }
    }
    this.compact();
    return out;
  }

  /** Consumes up to `maxBytes` from the head chunk without copying. */
  takeChunk(maxBytes) {
    const first = this.chunks[this.head];
    const avail = first.length - this.headOffset;
    const size = Math.min(maxBytes, avail);
    const out =
      this.headOffset === 0 && size === first.length
        ? first
        : first.subarray(this.headOffset, this.headOffset + size);
    this.headOffset += size;
    this.length -= size;
    if (this.headOffset === first.length) {
      this.chunks[this.head] = null;
      this.head += 1;
      this.headOffset = 0;
      this.compact();
    }
    return out;
  }

  /** Consumes and returns all remaining slices without copying. */
  drainAll() {
    const out = [];
    while (this.head < this.chunks.length) {
      const current = this.chunks[this.head];
      out.push(this.headOffset === 0 ? current : current.subarray(this.headOffset));
      this.chunks[this.head] = null;
      this.head += 1;
      this.headOffset = 0;
    }
    this.chunks.length = 0;
    this.head = 0;
    this.length = 0;
    return out;
  }

  compact() {
    if (this.head === this.chunks.length) {
      this.chunks.length = 0;
      this.head = 0;
      this.headOffset = 0;
    } else if (this.head >= 64 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }
}

/** Creates a CICA0001 archive at archivePath and returns its bytes, SHA-256 and frame manifest. */
export async function createArchive({ roots, archivePath, compressionLevel: levelInput = 3, uncompressedBytes = 0, partBytes = 32 * 1024 * 1024 }) {
  const level = compressionLevel(levelInput);
  const manifest = {
    format: ARCHIVE_MAGIC,
    version: 1,
    compression: "zstd",
    compressionLevel: level,
    createdAt: new Date().toISOString(),
    uncompressedBytes,
    roots: roots.map((root) => ({ id: root.id, name: root.name, entries: root.entries.length, files: root.fileCount, bytes: root.bytes })),
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest), "utf8");
  const compressor = zstdCompressor(level);
  const output = fs.createWriteStream(archivePath);
  const piped = pipeline(compressor.output, output);
  const hashState = { full: crypto.createHash("sha256"), parts: [] };
  let partRemaining = partBytes;
  let partHasBytes = false;
  let partHash = crypto.createHash("sha256");
  compressor.output.on("data", (chunk) => {
    hashState.full.update(chunk);
    let offset = 0;
    while (offset < chunk.length) {
      const take = Math.min(partRemaining, chunk.length - offset);
      partHash.update(offset === 0 && take === chunk.length ? chunk : chunk.subarray(offset, offset + take));
      partHasBytes = true;
      offset += take;
      partRemaining -= take;
      if (partRemaining === 0) {
        hashState.parts.push(partHash.digest("hex"));
        partHash = crypto.createHash("sha256");
        partRemaining = partBytes;
        partHasBytes = false;
      }
    }
  });

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-cache-tar-list-"));
  try {
    await writeAsync(compressor.input, Buffer.concat([Buffer.from(ARCHIVE_MAGIC, "utf8"), (() => { const b = Buffer.allocUnsafe(4); b.writeUInt32BE(manifestBytes.length, 0); return b; })(), manifestBytes]));
    for (const root of roots) {
      if (root.entries.length === 0) continue;
      const listFile = path.join(tempDir, `root-${root.id}.lst`);
      fs.writeFileSync(listFile, Buffer.concat(root.entries.map((entry) => Buffer.concat([Buffer.from(entry, "utf8"), Buffer.from([0])]))));
      const stderr = [];
      const tar = spawn("tar", ["--format=pax", "--numeric-owner", "--no-recursion", "--null", "-T", listFile, "-cf", "-"], {
        cwd: root.root,
        stdio: ["ignore", "pipe", "pipe"],
      });
      tar.stderr.on("data", (chunk) => stderr.push(chunk));
      const exited = childExit(tar, stderr);
      const pending = new ByteQueue();
      for await (const chunk of tar.stdout) {
        pending.push(chunk);
        while (pending.length >= FRAME_CHUNK_BYTES) {
          await writeAsync(compressor.input, frameHeader(root.id, FRAME_CHUNK_BYTES));
          let remaining = FRAME_CHUNK_BYTES;
          while (remaining > 0) {
            const slice = pending.takeChunk(remaining);
            remaining -= slice.length;
            await writeAsync(compressor.input, slice);
          }
        }
      }
      if (pending.length > 0) {
        await writeAsync(compressor.input, frameHeader(root.id, pending.length));
        for (const slice of pending.drainAll()) {
          await writeAsync(compressor.input, slice);
        }
      }
      await exited;
    }
    await writeAsync(compressor.input, frameHeader(0, 0));
    await endAsync(compressor.input);
    await piped;
    await compressor.done;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  if (partHasBytes) {
    hashState.parts.push(partHash.digest("hex"));
  }
  const size = fs.statSync(archivePath).size;
  return { archivePath, size, sha256: hashState.full.digest("hex"), partSha256s: hashState.parts, manifest, uncompressedBytes };
}

function tarString(block, start, length) {
  const end = block.indexOf(0, start);
  return block.toString("utf8", start, end === -1 || end > start + length ? start + length : end);
}

function parseOctal(block, start, length) {
  const raw = tarString(block, start, length).trim();
  if (!/^[0-7]*$/u.test(raw)) throw new Error("invalid octal field in tar header");
  return raw === "" ? 0 : Number.parseInt(raw, 8);
}

function tarChecksum(block) {
  let sum = 0;
  for (let index = 0; index < 512; index++) sum += index >= 148 && index < 156 ? 32 : block[index];
  return sum;
}

function writeOctal(block, start, length, value) {
  const text = value.toString(8).padStart(length - 1, "0").slice(-(length - 1));
  block.fill(0, start, start + length);
  block.write(text, start, "ascii");
}

function finishChecksum(block) {
  block.fill(32, 148, 156);
  const sum = tarChecksum(block);
  const text = sum.toString(8).padStart(6, "0");
  block.fill(0, 148, 156);
  block.write(text, 148, "ascii");
  block[154] = 0;
  block[155] = 32;
}

function parsePaxPayload(payload) {
  const out = new Map();
  let offset = 0;
  while (offset < payload.length) {
    const space = payload.indexOf(32, offset);
    if (space === -1) break;
    const length = Number(payload.toString("ascii", offset, space));
    if (!Number.isSafeInteger(length) || length < 3 || offset + length > payload.length) throw new Error("invalid PAX record length");
    const record = payload.toString("utf8", space + 1, offset + length - 1);
    const equals = record.indexOf("=");
    if (equals > 0) out.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return out;
}

function normalizeEntryName(name, label = "path") {
  if (!name || name.includes("\0")) throw new Error(`unsafe tar ${label}`);
  const slashes = name.replaceAll("\\", "/");
  if (slashes.startsWith("/")) throw new Error(`unsafe tar ${label}: absolute path`);
  const parts = slashes.split("/");
  if (parts.some((part) => part === "..")) throw new Error(`unsafe tar ${label}: parent traversal`);
  const normalized = parts.filter((part) => part !== "" && part !== ".").join("/");
  if (!normalized) throw new Error(`unsafe tar ${label}: empty path`);
  return normalized;
}

function parentParts(name) {
  const parts = normalizeEntryName(name).split("/");
  const parents = [];
  for (let index = 1; index < parts.length; index++) parents.push(parts.slice(0, index).join("/"));
  return parents;
}

class TarSanitizer extends Transform {
  constructor(rootName) {
    super();
    this.rootName = rootName;
    this.queue = new ByteQueue();
    this.state = "header";
    this.payloadRemaining = 0;
    this.metaHeader = null;
    this.metaType = "";
    this.metaSize = 0;
    this.pendingPath = null;
    this.pendingLink = null;
    this.globalPath = null;
    this.globalLink = null;
    this.symlinks = new Set();
  }

  _transform(chunk, _encoding, callback) {
    this.queue.push(chunk);
    try {
      this.process();
      callback();
    } catch (error) {
      callback(error);
    }
  }

  _flush(callback) {
    try {
      if (this.state !== "eof" && (this.queue.length !== 0 || this.state !== "header")) throw new Error("truncated tar stream");
      callback();
    } catch (error) {
      callback(error);
    }
  }

  process() {
    for (;;) {
      if (this.state === "eof") {
        for (const slice of this.queue.drainAll()) this.push(slice);
        return;
      }
      if (this.state === "payload") {
        if (this.queue.length === 0) return;
        const slice = this.queue.takeChunk(this.payloadRemaining);
        this.push(slice);
        this.payloadRemaining -= slice.length;
        if (this.payloadRemaining === 0) this.state = "header";
        continue;
      }
      if (this.state === "meta") {
        const padded = Math.ceil(this.metaSize / 512) * 512;
        if (this.queue.length < padded) return;
        const rawMeta = this.queue.take(padded);
        const payload = rawMeta.subarray(0, this.metaSize);
        this.readMetadata(this.metaType, payload);
        this.push(this.metaHeader);
        this.push(rawMeta);
        this.metaHeader = null;
        this.state = "header";
        continue;
      }
      if (this.queue.length < 512) return;
      const header = Buffer.from(this.queue.take(512));
      if (header.every((byte) => byte === 0)) {
        this.push(header);
        this.state = "eof";
        continue;
      }
      this.processHeader(header);
    }
  }

  readMetadata(type, payload) {
    if (type === "L" || type === "K") {
      const text = payload.toString("utf8").replace(/\0+$/u, "");
      if (type === "L") this.pendingPath = text;
      else this.pendingLink = text;
      return;
    }
    const records = parsePaxPayload(payload);
    const pathValue = records.get("path");
    const linkValue = records.get("linkpath");
    if (type === "g") {
      if (pathValue !== undefined) this.globalPath = pathValue;
      if (linkValue !== undefined) this.globalLink = linkValue;
    } else {
      if (pathValue !== undefined) this.pendingPath = pathValue;
      if (linkValue !== undefined) this.pendingLink = linkValue;
    }
  }

  processHeader(header) {
    const stored = parseOctal(header, 148, 8);
    if (stored !== tarChecksum(header)) throw new Error("invalid tar header checksum");
    const size = parseOctal(header, 124, 12);
    const mode = parseOctal(header, 100, 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = tarString(header, 345, 155);
    const rawName = prefix ? `${prefix}/${tarString(header, 0, 100)}` : tarString(header, 0, 100);
    const rawLink = tarString(header, 157, 100);

    if (type === "x" || type === "g" || type === "L" || type === "K") {
      if (size > MAX_METADATA_PAYLOAD) throw new Error("oversized tar metadata entry");
      this.metaHeader = header;
      this.metaType = type;
      this.metaSize = size;
      this.state = "meta";
      return;
    }

    const name = this.pendingPath ?? this.globalPath ?? rawName;
    const link = this.pendingLink ?? this.globalLink ?? rawLink;
    this.pendingPath = null;
    this.pendingLink = null;
    const normalized = normalizeEntryName(name);
    for (const parent of parentParts(normalized)) {
      if (this.symlinks.has(parent)) throw new Error(`unsafe tar path traverses a symlink: ${normalized}`);
    }

    const regular = type === "0" || type === "\0" || type === "7";
    if (!regular && size !== 0) throw new Error(`tar entry type ${type} cannot have a payload`);
    if (type === "1") {
      const target = normalizeEntryName(link, "hardlink target");
      for (const parent of parentParts(target)) {
        if (this.symlinks.has(parent)) throw new Error(`unsafe tar hardlink target traverses a symlink: ${target}`);
      }
    } else if (type === "2") {
      this.symlinks.add(normalized.replace(/\/+$/u, ""));
    } else if (!regular && type !== "5") {
      throw new Error(`unsupported tar entry type ${type}`);
    }
    if ((mode & 0o6000) !== 0) {
      writeOctal(header, 100, 8, mode & ~0o6000);
      finishChecksum(header);
    }
    this.push(header);
    if (regular && size > 0) {
      this.payloadRemaining = Math.ceil(size / 512) * 512;
      this.state = "payload";
    }
  }
}

function zstdDecompressor(archivePath) {
  if (hasZstdBinary()) {
    const child = spawn("zstd", ["-q", "-d", "-c", archivePath], { stdio: ["ignore", "pipe", "pipe"] });
    const stderr = [];
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    const done = childExit(child, stderr);
    done.catch(() => {});
    return { stream: child.stdout, done };
  }
  return { stream: fs.createReadStream(archivePath).pipe(zlib.createZstdDecompress()), done: Promise.resolve() };
}

class FrameReader {
  constructor(stream) {
    this.iterator = stream[Symbol.asyncIterator]();
    this.queue = new ByteQueue();
    this.ended = false;
  }

  async fill(minBytes) {
    while (this.queue.length < minBytes && !this.ended) {
      const next = await this.iterator.next();
      if (next.done) this.ended = true;
      else this.queue.push(next.value);
    }
  }

  async read(length) {
    await this.fill(length);
    if (this.queue.length < length) throw new Error("truncated CICA0001 archive");
    return this.queue.take(length);
  }

  /** Streams `length` bytes slice-by-slice without copying into an intermediate Buffer. */
  async stream(length, sink) {
    let remaining = length;
    while (remaining > 0) {
      if (this.queue.length === 0) {
        await this.fill(1);
        if (this.queue.length === 0) throw new Error("truncated CICA0001 archive");
      }
      const slice = this.queue.takeChunk(remaining);
      remaining -= slice.length;
      if (sink) await sink(slice);
    }
  }
}

function extractionRoot(rootId, options) {
  const env = options.env ?? process.env;
  if (rootId === ROOT_IDS.workspace) return path.resolve(options.workspace ?? env.GITHUB_WORKSPACE ?? env.CI_CACHE_WORKSPACE ?? findWorkspace(options.cwd ?? process.cwd()));
  if (rootId === ROOT_IDS.toolcache) return env.RUNNER_TOOL_CACHE ? path.resolve(env.RUNNER_TOOL_CACHE) : null;
  if (rootId === ROOT_IDS.home) return env.HOME ? path.resolve(env.HOME) : null;
  return "/";
}

async function closeExtraction(active) {
  if (!active) return;
  await endAsync(active.sanitizer);
  await active.exited;
}

/** Extracts a verified CICA0001 archive. Throws before tar sees any malicious entry. */
export async function extractArchive(archivePath, options = {}) {
  const log = options.log ?? (() => {});
  const decompress = zstdDecompressor(archivePath);
  const reader = new FrameReader(decompress.stream);
  const magic = await reader.read(8);
  if (magic.toString("utf8") !== ARCHIVE_MAGIC) throw new Error("not a CICA0001 archive");
  const manifestLength = (await reader.read(4)).readUInt32BE(0);
  if (manifestLength <= 0 || manifestLength > 1024 * 1024) throw new Error("invalid CICA0001 manifest length");
  const manifest = JSON.parse((await reader.read(manifestLength)).toString("utf8"));
  let active = null;
  let activeRoot = 0;

  async function startRoot(rootId) {
    const destination = extractionRoot(rootId, options);
    if (!destination) {
      log(`ci-cache archive: skipping root ${rootId}: no destination is configured`);
      return null;
    }
    if (destination !== "/") fs.mkdirSync(destination, { recursive: true });
    const tar = spawn("tar", ["--no-same-owner", "--delay-directory-restore", "--preserve-permissions", "-C", destination, "-xf", "-"], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    const stderr = [];
    tar.stderr.on("data", (chunk) => stderr.push(chunk));
    const sanitizer = new TarSanitizer(String(rootId));
    sanitizer.on("error", () => {});
    sanitizer.pipe(tar.stdin);
    const exited = childExit(tar, stderr);
    exited.catch(() => {});
    return { sanitizer, tar, exited, destination };
  }

  try {
    for (;;) {
      const id = (await reader.read(1)).readUInt8(0);
      const length = (await reader.read(4)).readUInt32BE(0);
      if (id === 0) {
        if (length !== 0) throw new Error("invalid CICA0001 EOF frame");
        break;
      }
      if (!Object.values(ROOT_IDS).includes(id)) throw new Error(`invalid CICA0001 root id ${id}`);
      if (length > MAX_FRAME_BYTES) throw new Error("invalid CICA0001 frame length");
      if (id !== activeRoot) {
        await closeExtraction(active);
        active = await startRoot(id);
        activeRoot = id;
      }
      await reader.stream(length, active ? (chunk) => writeAsync(active.sanitizer, chunk) : null);
    }
    await closeExtraction(active);
    await decompress.done;
  } catch (error) {
    if (active) {
      active.exited.catch(() => {});
      active.sanitizer.destroy();
      active.tar.kill("SIGKILL");
    }
    decompress.done.catch(() => {});
    throw error;
  }
  return manifest;
}
