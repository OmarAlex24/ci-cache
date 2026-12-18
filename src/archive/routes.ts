import { Hono, type Context } from "hono";

import { readConfig, readSessionSecret } from "../config.ts";
import { constantTimeEqual } from "../crypto.ts";
import { badRequest, forbidden, HttpError, unauthorized } from "../errors.ts";
import { readSmallJson } from "../http.ts";
import { recordCacheEvent } from "../metrics/record.ts";
import { requireSession } from "../session/middleware.ts";
import type { SessionClaims } from "../session/token.ts";
import {
  cacheAndTee,
  clientHeadersFromEdge,
  discardEdgeResponse,
  edgeResponseBody,
  MAX_EDGE_CACHE_BYTES,
  matchEdgeCache,
  readEdgeMeta,
  requestOrigin,
  safeWaitUntil,
  waitUntilOf,
} from "../storage/edge-cache.ts";
import {
  cachedBranchKey,
  getWithFallback,
  readResult,
  tierLayout,
  type ReadSource,
  type TierLayout,
} from "../storage/tiers.ts";
import { writablePrefix } from "../storage/upload.ts";
import { nowMs, timer } from "../timing.ts";
import type { AppEnv } from "../types.ts";
import { encodeArchiveKey, MAX_RESTORE_KEYS, validateArchiveKey } from "./keys.ts";
import { signUploadToken, verifyUploadToken, type UploadMode, type UploadTokenClaims } from "./token.ts";

const HEX64 = /^[0-9a-f]{64}$/u;
const BLOB_ID = /^[0-9a-f]{16,64}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const DECIMAL = /^[0-9]{1,15}$/u;
const META_WRITER = "writer-kind";
const META_SHA256 = "sha256";
const MAX_LIST_PAGES = 5;
const UPLOAD_TOKEN_TTL_SECONDS = 60 * 60;
const MAX_UPLOAD_PARTS = 10000;
const DEDUP_FRESH_MS = { rama: 3 * 24 * 60 * 60 * 1000, main: 10 * 24 * 60 * 60 * 1000 } as const;
// Same-tier dedup only reuses blobs up to DEDUP_FRESH_MS old, so exact manifests fresher
// than 3d on ramas/ (7d lifecycle) or 15d on main/ (30d lifecycle) retain >= 1d / >= 5d
// margin before lifecycle expiration and can skip the extra blob HEAD check.
const EXACT_SKIP_HEAD_MS = { rama: 3 * 24 * 60 * 60 * 1000, main: 15 * 24 * 60 * 60 * 1000 } as const;

interface ArchiveManifest {
  v: 1;
  key: string;
  encodedKey: string;
  blobId: string;
  size: number;
  sha256: string;
  partSha256s?: string[];
  partSize?: number;
  uncompressedBytes: number;
  uploadedAt: string;
}

interface HashPointer {
  blobId: string;
  size: number;
  partSha256s?: string[];
  partSize?: number;
  uploadedAt: string;
}

const conflict = () => new HttpError(409, "already_exists", "Archive key already exists");
const notFound = () => new HttpError(404, "not_found", "Archive object not found");
const rangeNotSatisfiable = () => new HttpError(416, "range_not_satisfiable", "Range not satisfiable");

function isHashList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((part) => typeof part === "string" && HEX64.test(part));
}

function isManifest(value: unknown): value is ArchiveManifest {
  if (typeof value !== "object" || value === null) return false;
  const m = value as Record<string, unknown>;
  return (
    m.v === 1 &&
    typeof m.key === "string" &&
    typeof m.encodedKey === "string" &&
    typeof m.blobId === "string" &&
    BLOB_ID.test(m.blobId) &&
    typeof m.size === "number" &&
    Number.isSafeInteger(m.size) &&
    m.size > 0 &&
    typeof m.sha256 === "string" &&
    HEX64.test(m.sha256) &&
    (m.partSha256s === undefined || isHashList(m.partSha256s)) &&
    typeof m.uncompressedBytes === "number" &&
    Number.isSafeInteger(m.uncompressedBytes) &&
    m.uncompressedBytes >= 0 &&
    typeof m.uploadedAt === "string" &&
    (m.partSize === undefined || (typeof m.partSize === "number" && Number.isSafeInteger(m.partSize) && m.partSize > 0))
  );
}

async function readManifest(object: R2ObjectBody): Promise<ArchiveManifest | null> {
  try {
    const value: unknown = await object.json();
    return isManifest(value) ? value : null;
  } catch {
    return null;
  }
}

function sourcePrefix(layout: TierLayout, source: ReadSource): string {
  const entry = layout.read.find((read) => read.source === source);
  if (!entry) throw forbidden("This token cannot read that archive tier");
  return entry.prefix;
}

function hitBody(manifest: ArchiveManifest, source: ReadSource, exactMatch: boolean) {
  return {
    hit: true,
    exactMatch,
    matchedKey: manifest.key,
    source,
    tier: source === "main" ? "main" : "rama",
    blobId: manifest.blobId,
    size: manifest.size,
    sha256: manifest.sha256,
    partSha256s: manifest.partSha256s ?? null,
    partSize: manifest.partSize ?? null,
    uncompressedBytes: manifest.uncompressedBytes,
  };
}

async function blobExists(c: Context<AppEnv>, prefix: string, manifest: ArchiveManifest): Promise<boolean> {
  const head = await timer(c)("r2-head", () => c.env.CACHE.head(`${prefix}blobs/${manifest.blobId}`));
  return head !== null && head.size === manifest.size;
}

function manifestFreshForBlob(manifest: ArchiveManifest, source: ReadSource): boolean {
  const uploadedAt = Date.parse(manifest.uploadedAt);
  if (!Number.isFinite(uploadedAt)) return false;
  const limit = source === "main" ? EXACT_SKIP_HEAD_MS.main : EXACT_SKIP_HEAD_MS.rama;
  const age = Date.now() - uploadedAt;
  return age > -60_000 && age < limit;
}

async function exactArchiveHit(
  c: Context<AppEnv>,
  layout: TierLayout,
  encodedKey: string,
): Promise<{ manifest: ArchiveManifest; source: ReadSource } | null> {
  const found = await getWithFallback(c.env.CACHE, layout, `keys/${encodedKey}`, timer(c), waitUntilOf(c));
  if (!found) return null;
  const manifest = await readManifest(found.object);
  if (!manifest) return null;
  if (!manifestFreshForBlob(manifest, found.source)) {
    const prefix = sourcePrefix(layout, found.source);
    if (!(await blobExists(c, prefix, manifest))) return null;
  }
  return { manifest, source: found.source };
}

async function listPrefixObjects(
  c: Context<AppEnv>,
  prefix: string,
  source: ReadSource,
  encodedPrefix: string,
): Promise<{ prefix: string; source: ReadSource; objects: R2Object[] }> {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const listed: R2Objects = await timer(c)(`r2-${source}`, () =>
      c.env.CACHE.list({
        prefix: `${prefix}keys/${encodedPrefix}`,
        limit: 1000,
        ...(cursor === undefined ? {} : { cursor }),
      }),
    );
    objects.push(...listed.objects);
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  objects.sort((a, b) => b.uploaded.getTime() - a.uploaded.getTime());
  return { prefix, source, objects };
}

async function prefixArchiveHit(
  c: Context<AppEnv>,
  layout: TierLayout,
  encodedPrefix: string,
): Promise<{ manifest: ArchiveManifest; source: ReadSource } | null> {
  // List all readable tiers concurrently, then inspect candidates in strict `layout.read`
  // priority order (own > base > main), newest valid manifest first.
  const listedByTier = await Promise.all(
    layout.read.map(({ prefix, source }) => listPrefixObjects(c, prefix, source, encodedPrefix)),
  );
  for (const { prefix, source, objects } of listedByTier) {
    for (const object of objects) {
      const body = await timer(c)(`r2-${source}`, () => c.env.CACHE.get(object.key));
      if (!body) continue;
      const manifest = await readManifest(body);
      if (!manifest) continue;
      if (await blobExists(c, prefix, manifest)) return { manifest, source };
    }
  }
  return null;
}

function readResolveBody(body: unknown): { key: string; restoreKeys: string[]; lookupOnly: boolean } {
  if (typeof body !== "object" || body === null) throw badRequest("The body must be a JSON object");
  const input = body as Record<string, unknown>;
  const key = validateArchiveKey(input.key);
  let restoreKeys: string[] = [];
  if (input.restoreKeys !== undefined) {
    if (!Array.isArray(input.restoreKeys) || input.restoreKeys.length > MAX_RESTORE_KEYS) {
      throw badRequest(`restoreKeys must be an array of at most ${MAX_RESTORE_KEYS} prefixes`);
    }
    restoreKeys = input.restoreKeys.map((prefix, index) => validateArchiveKey(prefix, `restoreKeys[${index}]`));
  }
  if (input.lookupOnly !== undefined && typeof input.lookupOnly !== "boolean") throw badRequest("lookupOnly must be a boolean");
  return { key, restoreKeys, lookupOnly: input.lookupOnly === true };
}

interface UploadRequestInput {
  key: string;
  size: number;
  sha256: string;
  partSha256s?: string[];
  uncompressedBytes: number;
}

function readUploadBody(body: unknown): UploadRequestInput {
  if (typeof body !== "object" || body === null) throw badRequest("The body must be a JSON object");
  const input = body as Record<string, unknown>;
  const key = validateArchiveKey(input.key);
  if (typeof input.size !== "number" || !Number.isSafeInteger(input.size) || input.size < 1) {
    throw badRequest("size must be a positive integer");
  }
  if (typeof input.sha256 !== "string" || !HEX64.test(input.sha256)) throw badRequest("sha256 must be 64 lowercase hexadecimal characters");
  if (
    input.uncompressedBytes !== undefined &&
    (typeof input.uncompressedBytes !== "number" || !Number.isSafeInteger(input.uncompressedBytes) || input.uncompressedBytes < 0)
  ) {
    throw badRequest("uncompressedBytes must be a non-negative integer");
  }
  if (input.partSha256s !== undefined && !isHashList(input.partSha256s)) {
    throw badRequest("partSha256s must be an array of 64 lowercase hexadecimal strings");
  }
  return {
    key,
    size: input.size,
    sha256: input.sha256,
    ...(input.partSha256s === undefined ? {} : { partSha256s: input.partSha256s }),
    uncompressedBytes: input.uncompressedBytes ?? 0,
  };
}

function manifestFor(input: {
  key: string;
  encodedKey: string;
  blobId: string;
  size: number;
  sha256: string;
  partSha256s?: string[];
  partSize?: number;
  uncompressedBytes: number;
}): ArchiveManifest {
  return {
    v: 1,
    key: input.key,
    encodedKey: input.encodedKey,
    blobId: input.blobId,
    size: input.size,
    sha256: input.sha256,
    ...(input.partSha256s === undefined ? {} : { partSha256s: input.partSha256s }),
    ...(input.partSize === undefined ? {} : { partSize: input.partSize }),
    uncompressedBytes: input.uncompressedBytes,
    uploadedAt: new Date().toISOString(),
  };
}

function commitManifest(c: Context<AppEnv>, writePrefix: string, manifest: ArchiveManifest, writerKind: string) {
  return c.env.CACHE.put(`${writePrefix}keys/${manifest.encodedKey}`, JSON.stringify(manifest), {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/json" },
    customMetadata: { [META_WRITER]: writerKind, [META_SHA256]: manifest.sha256 },
  });
}

async function deleteConflictBlobUnlessReplay(c: Context<AppEnv>, writePrefix: string, manifest: ArchiveManifest, blobKey: string): Promise<void> {
  const existingObject = await timer(c)("r2-get", () => c.env.CACHE.get(`${writePrefix}keys/${manifest.encodedKey}`));
  const existingManifest = existingObject ? await readManifest(existingObject) : null;
  if (existingManifest?.blobId !== manifest.blobId) await c.env.CACHE.delete(blobKey);
}

async function writeHashPointer(c: Context<AppEnv>, writePrefix: string, manifest: ArchiveManifest): Promise<void> {
  const pointer: HashPointer = {
    blobId: manifest.blobId,
    size: manifest.size,
    ...(manifest.partSha256s === undefined ? {} : { partSha256s: manifest.partSha256s }),
    ...(manifest.partSize === undefined ? {} : { partSize: manifest.partSize }),
    uploadedAt: new Date().toISOString(),
  };
  try {
    await c.env.CACHE.put(`${writePrefix}hashes/${manifest.sha256}`, JSON.stringify(pointer), {
      httpMetadata: { contentType: "application/json" },
    });
  } catch {
    console.error("could not write the archive dedup pointer");
  }
}

function isHashPointer(value: unknown): value is HashPointer {
  if (typeof value !== "object" || value === null) return false;
  const pointer = value as Record<string, unknown>;
  return (
    typeof pointer.blobId === "string" &&
    BLOB_ID.test(pointer.blobId) &&
    typeof pointer.size === "number" &&
    Number.isSafeInteger(pointer.size) &&
    pointer.size > 0 &&
    (pointer.partSha256s === undefined || isHashList(pointer.partSha256s)) &&
    (pointer.partSize === undefined || (typeof pointer.partSize === "number" && Number.isSafeInteger(pointer.partSize) && pointer.partSize > 0)) &&
    typeof pointer.uploadedAt === "string"
  );
}

async function sameTierDedup(
  c: Context<AppEnv>,
  session: SessionClaims,
  writePrefix: string,
  input: UploadRequestInput,
  encodedKey: string,
): Promise<"deduplicated" | "exists" | null> {
  const r2Start = nowMs();
  const pointerObject = await timer(c)("r2-hash", () => c.env.CACHE.get(`${writePrefix}hashes/${input.sha256}`));
  if (!pointerObject) return null;
  let pointer: unknown;
  try {
    pointer = await pointerObject.json();
  } catch {
    return null;
  }
  if (!isHashPointer(pointer)) return null;
  const uploadedAt = Date.parse(pointer.uploadedAt);
  const freshMs = session.tier === "rama" ? DEDUP_FRESH_MS.rama : DEDUP_FRESH_MS.main;
  if (!Number.isFinite(uploadedAt) || Date.now() - uploadedAt >= freshMs) return null;
  const blob = await timer(c)("r2-head", () => c.env.CACHE.head(`${writePrefix}blobs/${pointer.blobId}`));
  if (!blob || blob.size !== pointer.size || pointer.size !== input.size) return null;

  const partSha256s = pointer.partSha256s ?? input.partSha256s;
  const manifest = manifestFor({
    key: input.key,
    encodedKey,
    blobId: pointer.blobId,
    size: input.size,
    sha256: input.sha256,
    ...(partSha256s === undefined ? {} : { partSha256s }),
    ...(pointer.partSize === undefined ? {} : { partSize: pointer.partSize }),
    uncompressedBytes: input.uncompressedBytes,
  });
  const committed = await timer(c)("r2-put", () => commitManifest(c, writePrefix, manifest, session.kind));
  if (committed === null) return "exists";
  const r2Ms = Math.max(0, nowMs() - r2Start);
  recordCacheEvent(c, {
    protocol: "archive",
    result: "write",
    writerKind: session.kind,
    bytes: 0,
    durationMs: 0,
    r2Ms,
    wireBytes: 0,
  });
  return "deduplicated";
}

function uploadTokenClaims(
  session: SessionClaims,
  sessionBranchKey: string,
  mode: UploadMode,
  input: UploadRequestInput,
  encodedKey: string,
  blobKey: string,
  blobId: string,
  partSize: number,
  partCount: number,
  uploadId?: string,
): UploadTokenClaims {
  return {
    v: "upload-v1",
    repoId: session.repoId,
    tier: session.tier,
    branchKey: sessionBranchKey,
    kind: session.kind,
    mode,
    blobKey,
    blobId,
    ...(uploadId === undefined ? {} : { uploadId }),
    cacheKey: input.key,
    encodedKey,
    size: input.size,
    partSize,
    partCount,
    sha256: input.sha256,
    ...(input.partSha256s === undefined ? {} : { partSha256s: input.partSha256s }),
    uncompressedBytes: input.uncompressedBytes,
    exp: Math.floor(Date.now() / 1000) + UPLOAD_TOKEN_TTL_SECONDS,
  };
}

async function verifiedUpload(c: Context<AppEnv>, mode: UploadMode): Promise<{ claims: UploadTokenClaims; writePrefix: string }> {
  const token = c.req.header("x-upload-token");
  if (!token) throw unauthorized();
  const claims = await timer(c)("upload-token", () =>
    verifyUploadToken(token, readSessionSecret(c.env), Math.floor(Date.now() / 1000)),
  );
  if (!claims || claims.mode !== mode) throw unauthorized();

  const session = c.get("session");
  const sessionBranchKey = await cachedBranchKey(session.branch);
  const identityMatches =
    claims.repoId === session.repoId &&
    claims.tier === session.tier &&
    claims.kind === session.kind &&
    constantTimeEqual(claims.branchKey, sessionBranchKey);
  if (!identityMatches) throw forbidden("The upload token belongs to a different session");

  const writePrefix = writablePrefix(await tierLayout(session, "archive"));
  const targetsOwnPrefix =
    claims.blobKey === `${writePrefix}blobs/${claims.blobId}` &&
    encodeArchiveKey(claims.cacheKey) === claims.encodedKey &&
    claims.encodedKey.length > 0;
  if (!targetsOwnPrefix) throw forbidden("The upload token does not target this session's archive prefix");
  return { claims, writePrefix };
}

function contentLength(c: Context<AppEnv>): number {
  const declared = c.req.header("content-length");
  if (declared === undefined || !DECIMAL.test(declared)) throw new HttpError(411, "length_required", "Missing content-length");
  return Number(declared);
}

interface ParsedRangeRequest {
  offset: number;
  end: number | null;
}

function parseRangeRequest(header: string): ParsedRangeRequest {
  if (header.includes(",")) throw rangeNotSatisfiable();
  const match = /^bytes=([0-9]+)-([0-9]*)$/u.exec(header.trim());
  if (!match) throw rangeNotSatisfiable();
  const offset = Number(match[1]);
  const end = match[2] === "" ? null : Number(match[2]);
  if (!Number.isSafeInteger(offset) || (end !== null && !Number.isSafeInteger(end))) throw rangeNotSatisfiable();
  if (end !== null && offset > end) throw rangeNotSatisfiable();
  return { offset, end };
}

function parseRange(header: string, size: number): { offset: number; end: number; length: number } {
  const parsed = parseRangeRequest(header);
  const end = Math.min(parsed.end ?? size - 1, size - 1);
  if (parsed.offset >= size || parsed.offset > end) throw rangeNotSatisfiable();
  return { offset: parsed.offset, end, length: end - parsed.offset + 1 };
}

function isR2RangeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b10039\b|not satisfiable|invalid range/iu.test(message);
}

function completeParts(body: unknown, partCount: number): R2UploadedPart[] {
  if (typeof body !== "object" || body === null) throw badRequest("The body must be a JSON object");
  const parts = (body as Record<string, unknown>).parts;
  if (!Array.isArray(parts) || parts.length !== partCount) throw badRequest(`parts must contain exactly ${partCount} entries`);
  const seen = new Set<number>();
  const out: R2UploadedPart[] = [];
  for (const part of parts) {
    if (typeof part !== "object" || part === null) throw badRequest("every part must be an object");
    const { partNumber, etag } = part as Record<string, unknown>;
    if (
      typeof partNumber !== "number" ||
      !Number.isSafeInteger(partNumber) ||
      partNumber < 1 ||
      partNumber > partCount ||
      seen.has(partNumber) ||
      typeof etag !== "string" ||
      etag.length === 0 ||
      etag.length > 1024
    ) {
      throw badRequest("parts must cover 1..partCount exactly once, each with a non-empty etag");
    }
    seen.add(partNumber);
    out.push({ partNumber, etag });
  }
  return out.sort((a, b) => a.partNumber - b.partNumber);
}

export function archiveRoutes() {
  const app = new Hono<AppEnv>();
  app.use("/v1/archive/*", requireSession);

  app.post("/v1/archive/resolve", async (c) => {
    const input = readResolveBody(await readSmallJson(c, 16 * 1024));
    const session = c.get("session");
    const layout = await tierLayout(session, "archive");
    const encodedKey = encodeArchiveKey(input.key);

    const r2Start = nowMs();
    const exact = await exactArchiveHit(c, layout, encodedKey);
    if (exact) return c.json(hitBody(exact.manifest, exact.source, true));

    for (const restoreKey of input.restoreKeys) {
      const hit = await prefixArchiveHit(c, layout, encodeArchiveKey(restoreKey));
      if (hit) return c.json(hitBody(hit.manifest, hit.source, false));
    }

    if (!input.lookupOnly) {
      recordCacheEvent(c, {
        protocol: "archive",
        result: "miss",
        writerKind: "",
        bytes: 0,
        durationMs: 0,
        r2Ms: Math.max(0, nowMs() - r2Start),
        wireBytes: 0,
      });
    }
    return c.json({ hit: false });
  });

  // Hono serves HEAD with this same handler and drops the body.
  app.get("/v1/archive/blobs/:source/:blobId", async (c) => {
    const source = c.req.param("source");
    if (source !== "own" && source !== "main" && source !== "base") {
      throw badRequest("source must be own, base or main");
    }
    const blobId = c.req.param("blobId");
    if (!blobId || !BLOB_ID.test(blobId)) throw badRequest("invalid blob id");
    const session = c.get("session");
    const layout = await tierLayout(session, "archive");
    const prefix = sourcePrefix(layout, source);
    const key = `${prefix}blobs/${blobId}`;
    const origin = requestOrigin(c);
    const rangeHeader = c.req.header("range");
    const rangeReq = rangeHeader !== undefined ? parseRangeRequest(rangeHeader) : null;

    if (c.req.method === "HEAD") {
      if (rangeReq === null) {
        const edge = await matchEdgeCache(origin, key);
        if (edge) {
          const headers = clientHeadersFromEdge(edge);
          discardEdgeResponse(c, edge);
          return c.body(null, 200, headers);
        }
      } else if (rangeReq.end !== null && rangeReq.end - rangeReq.offset + 1 <= MAX_EDGE_CACHE_BYTES) {
        const edge = await matchEdgeCache(origin, key, { offset: rangeReq.offset, end: rangeReq.end });
        if (edge) {
          const headers = clientHeadersFromEdge(edge);
          discardEdgeResponse(c, edge);
          return c.body(null, 206, headers);
        }
      }
      const head = await timer(c)(`r2-${source}`, () => c.env.CACHE.head(key));
      if (!head) throw notFound();
      const range = rangeHeader !== undefined ? parseRange(rangeHeader, head.size) : null;
      const length = range?.length ?? head.size;
      const headers: Record<string, string> = {
        "content-type": "application/octet-stream",
        "content-length": String(length),
        "accept-ranges": "bytes",
      };
      if (head.httpEtag) headers.etag = head.httpEtag;
      if (range) headers["content-range"] = `bytes ${range.offset}-${range.end}/${head.size}`;
      return c.body(null, range ? 206 : 200, headers);
    }

    const recordBlobHit = (writerKind: string, size: number, offset: number, r2Ms: number, wireBytes: number) => {
      if (offset === 0 && c.req.header("x-archive-retry") !== "1") {
        recordCacheEvent(c, {
          protocol: "archive",
          result: readResult(session, source),
          writerKind,
          bytes: size,
          durationMs: 0,
          r2Ms,
          wireBytes,
        });
      }
    };

    // Bounded Range GET (`bytes=start-end`): skip the redundant CACHE.head and go straight
    // to edge cache or ranged CACHE.get (R2 returns full `object.size` even on ranged get).
    if (rangeReq !== null && rangeReq.end !== null) {
      const reqLength = rangeReq.end - rangeReq.offset + 1;
      const edgeRange = reqLength <= MAX_EDGE_CACHE_BYTES ? { offset: rangeReq.offset, end: rangeReq.end } : undefined;
      if (edgeRange) {
        const edge = await matchEdgeCache(origin, key, edgeRange);
        if (edge) {
          const edgeMeta = readEdgeMeta(edge);
          recordBlobHit(edgeMeta.writerKind, edgeMeta.totalSize ?? edgeMeta.contentLength, rangeReq.offset, 0, edgeMeta.contentLength);
          return c.body(edgeResponseBody(edge), 206, clientHeadersFromEdge(edge));
        }
      }
      let object: R2ObjectBody | null;
      const r2Start = nowMs();
      try {
        object = await timer(c)(`r2-${source}`, () =>
          c.env.CACHE.get(key, { range: { offset: rangeReq.offset, length: reqLength } }),
        );
      } catch (error) {
        if (isR2RangeError(error)) throw rangeNotSatisfiable();
        const head = await c.env.CACHE.head(key).catch(() => null);
        if (head && rangeReq.offset >= head.size) throw rangeNotSatisfiable();
        throw error;
      }
      const r2Ms = Math.max(0, nowMs() - r2Start);
      if (!object) throw notFound();
      if (rangeReq.offset >= object.size) {
        safeWaitUntil(c, object.body.cancel());
        throw rangeNotSatisfiable();
      }
      const end = Math.min(rangeReq.end, object.size - 1);
      const length = end - rangeReq.offset + 1;
      if (length <= 0) {
        safeWaitUntil(c, object.body.cancel());
        throw rangeNotSatisfiable();
      }
      const writerKind = object.customMetadata?.[META_WRITER] ?? "";
      recordBlobHit(writerKind, object.size, rangeReq.offset, r2Ms, length);
      const headers: Record<string, string> = {
        "content-type": "application/octet-stream",
        "content-length": String(length),
        "accept-ranges": "bytes",
        "content-range": `bytes ${rangeReq.offset}-${end}/${object.size}`,
      };
      if (object.httpEtag) headers.etag = object.httpEtag;
      const body =
        edgeRange && length <= MAX_EDGE_CACHE_BYTES
          ? cacheAndTee(c, key, object.body, length, headers, { writerKind, totalSize: object.size }, edgeRange, origin)
          : object.body;
      return c.body(body, 206, headers);
    }

    // Unranged GET: check edge cache first, then full R2 GET.
    if (rangeReq === null) {
      const edge = await matchEdgeCache(origin, key);
      if (edge) {
        const edgeMeta = readEdgeMeta(edge);
        recordBlobHit(edgeMeta.writerKind, edgeMeta.totalSize ?? edgeMeta.contentLength, 0, 0, edgeMeta.contentLength);
        return c.body(edgeResponseBody(edge), 200, clientHeadersFromEdge(edge));
      }
      const r2Start = nowMs();
      const object = await timer(c)(`r2-${source}`, () => c.env.CACHE.get(key));
      const r2Ms = Math.max(0, nowMs() - r2Start);
      if (!object) throw notFound();
      const writerKind = object.customMetadata?.[META_WRITER] ?? "";
      recordBlobHit(writerKind, object.size, 0, r2Ms, object.size);
      const headers: Record<string, string> = {
        "content-type": "application/octet-stream",
        "content-length": String(object.size),
        "accept-ranges": "bytes",
      };
      if (object.httpEtag) headers.etag = object.httpEtag;
      const body = cacheAndTee(
        c,
        key,
        object.body,
        object.size,
        headers,
        { writerKind, totalSize: object.size },
        undefined,
        origin,
      );
      return c.body(body, 200, headers);
    }

    // Open-ended Range GET (`bytes=start-`): need HEAD first to know total size.
    const r2Start = nowMs();
    const head = await timer(c)(`r2-${source}`, () => c.env.CACHE.head(key));
    const headMs = Math.max(0, nowMs() - r2Start);
    if (!head) throw notFound();
    const range = parseRange(rangeHeader!, head.size);
    const edgeRange = range.length <= MAX_EDGE_CACHE_BYTES ? { offset: range.offset, end: range.end } : undefined;
    if (edgeRange) {
      const edge = await matchEdgeCache(origin, key, edgeRange);
      if (edge) {
        const edgeMeta = readEdgeMeta(edge);
        recordBlobHit(edgeMeta.writerKind, edgeMeta.totalSize ?? head.size, range.offset, headMs, edgeMeta.contentLength);
        return c.body(edgeResponseBody(edge), 206, clientHeadersFromEdge(edge));
      }
    }
    const getStart = nowMs();
    const object = await timer(c)(`r2-${source}`, () =>
      c.env.CACHE.get(key, { range: { offset: range.offset, length: range.length } }),
    );
    const r2Ms = headMs + Math.max(0, nowMs() - getStart);
    if (!object) throw notFound();
    const metadata = object.customMetadata ?? head.customMetadata ?? {};
    const writerKind = metadata[META_WRITER] ?? "";
    recordBlobHit(writerKind, head.size, range.offset, r2Ms, range.length);
    const headers: Record<string, string> = {
      "content-type": "application/octet-stream",
      "content-length": String(range.length),
      "accept-ranges": "bytes",
      "content-range": `bytes ${range.offset}-${range.end}/${head.size}`,
    };
    if (object.httpEtag ?? head.httpEtag) headers.etag = object.httpEtag ?? head.httpEtag;
    const body = edgeRange
      ? cacheAndTee(c, key, object.body, range.length, headers, { writerKind, totalSize: head.size }, edgeRange, origin)
      : object.body;
    return c.body(body, 206, headers);
  });

  app.post("/v1/archive/uploads", async (c) => {
    const input = readUploadBody(await readSmallJson(c, 256 * 1024));
    const config = readConfig(c.env);
    if (input.size > config.maxArchiveBytes) {
      throw new HttpError(413, "payload_too_large", "The archive exceeds the maximum size");
    }
    const session = c.get("session");
    const layout = await tierLayout(session, "archive");
    const writePrefix = writablePrefix(layout);
    const encodedKey = encodeArchiveKey(input.key);

    const singleMaxBytes = Math.min(config.archiveSingleMaxBytes, config.maxArtifactBytes);
    const mode: UploadMode = input.size <= singleMaxBytes ? "single" : "multipart";
    const archivePartSize = Math.min(config.archivePartBytes, config.maxArtifactBytes);
    const partCount = mode === "single" ? 1 : Math.ceil(input.size / archivePartSize);
    if (partCount > MAX_UPLOAD_PARTS) throw new HttpError(413, "payload_too_large", "The archive exceeds the maximum part count");
    let partSize = mode === "single" ? input.size : archivePartSize;
    if (input.partSha256s !== undefined) {
      if (mode === "single") {
        const chunkCount = Math.ceil(input.size / archivePartSize);
        if (input.partSha256s.length !== 1 && input.partSha256s.length !== chunkCount) {
          throw badRequest("partSha256s length must match partCount");
        }
        partSize = input.partSha256s.length === 1 ? input.size : archivePartSize;
      } else if (input.partSha256s.length !== partCount) {
        throw badRequest("partSha256s length must match partCount");
      }
    }

    if (await timer(c)("r2-head", () => c.env.CACHE.head(`${writePrefix}keys/${encodedKey}`))) {
      return c.json({ status: "exists" });
    }

    const deduplicated = await sameTierDedup(c, session, writePrefix, input, encodedKey);
    if (deduplicated === "exists") return c.json({ status: "exists" });
    if (deduplicated === "deduplicated") return c.json({ status: "deduplicated", key: input.key });

    const blobId = crypto.randomUUID();
    const blobKey = `${writePrefix}blobs/${blobId}`;
    const sessionBranchKey = await cachedBranchKey(session.branch);
    let uploadId: string | undefined;
    if (mode === "multipart") {
      const multipart = await timer(c)("r2-multipart", () =>
        c.env.CACHE.createMultipartUpload(blobKey, {
          httpMetadata: { contentType: "application/octet-stream" },
          customMetadata: { [META_WRITER]: session.kind, [META_SHA256]: input.sha256 },
        }),
      );
      uploadId = multipart.uploadId;
    }
    const token = await signUploadToken(
      uploadTokenClaims(session, sessionBranchKey, mode, input, encodedKey, blobKey, blobId, partSize, partCount, uploadId),
      readSessionSecret(c.env),
    );
    return c.json({ status: "ready", mode, uploadToken: token, partSize, partCount });
  });

  app.put("/v1/archive/uploads/single", async (c) => {
    const { claims, writePrefix } = await verifiedUpload(c, "single");
    const length = contentLength(c);
    if (length !== claims.size) throw badRequest("content-length must equal the upload size");
    const session = c.get("session");
    const body = c.req.raw.body ?? new Uint8Array(0);
    const r2Start = nowMs();
    const object = await timer(c)("r2-put", () =>
      c.env.CACHE.put(claims.blobKey, body, {
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: { [META_WRITER]: session.kind, [META_SHA256]: claims.sha256 },
      }),
    );
    if (!object) throw new HttpError(500, "internal_error", "Internal error");
    const manifest = manifestFor({
      key: claims.cacheKey,
      encodedKey: claims.encodedKey,
      blobId: claims.blobId,
      size: claims.size,
      sha256: claims.sha256,
      ...(claims.partSha256s === undefined ? {} : { partSha256s: claims.partSha256s }),
      partSize: claims.partSize,
      uncompressedBytes: claims.uncompressedBytes,
    });
    const committed = await commitManifest(c, writePrefix, manifest, session.kind);
    if (committed === null) {
      await deleteConflictBlobUnlessReplay(c, writePrefix, manifest, claims.blobKey);
      throw conflict();
    }
    await writeHashPointer(c, writePrefix, manifest);
    const r2Ms = Math.max(0, nowMs() - r2Start);
    recordCacheEvent(c, {
      protocol: "archive",
      result: "write",
      writerKind: session.kind,
      bytes: object.size,
      durationMs: 0,
      r2Ms,
      wireBytes: object.size,
    });
    return c.body(null, 201);
  });

  app.put("/v1/archive/uploads/parts/:partNumber", async (c) => {
    const { claims } = await verifiedUpload(c, "multipart");
    const partNumber = Number(c.req.param("partNumber"));
    if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > claims.partCount) {
      throw badRequest("partNumber must be an integer in 1..partCount");
    }
    const expected =
      partNumber < claims.partCount ? claims.partSize : claims.size - (claims.partCount - 1) * claims.partSize;
    const length = contentLength(c);
    if (length !== expected) throw badRequest("content-length must equal the part size");
    const body = c.req.raw.body ?? new Uint8Array(0);
    const uploaded = await timer(c)("r2-part", () =>
      c.env.CACHE.resumeMultipartUpload(claims.blobKey, claims.uploadId!).uploadPart(partNumber, body),
    );
    return c.json({ partNumber, etag: uploaded.etag });
  });

  app.post("/v1/archive/uploads/complete", async (c) => {
    const { claims, writePrefix } = await verifiedUpload(c, "multipart");
    const parts = completeParts(await readSmallJson(c, 1024 * 1024), claims.partCount);
    const r2Start = nowMs();
    const object = await timer(c)("r2-complete", () =>
      c.env.CACHE.resumeMultipartUpload(claims.blobKey, claims.uploadId!).complete(parts),
    );
    const maxArchiveBytes = readConfig(c.env).maxArchiveBytes;
    if (object.size > maxArchiveBytes) {
      await c.env.CACHE.delete(claims.blobKey);
      throw new HttpError(413, "payload_too_large", "The archive exceeds the maximum size");
    }
    if (object.size !== claims.size) {
      await c.env.CACHE.delete(claims.blobKey);
      throw badRequest("the uploaded size does not match the upload token");
    }
    const session = c.get("session");
    const manifest = manifestFor({
      key: claims.cacheKey,
      encodedKey: claims.encodedKey,
      blobId: claims.blobId,
      size: claims.size,
      sha256: claims.sha256,
      ...(claims.partSha256s === undefined ? {} : { partSha256s: claims.partSha256s }),
      partSize: claims.partSize,
      uncompressedBytes: claims.uncompressedBytes,
    });
    const committed = await commitManifest(c, writePrefix, manifest, session.kind);
    if (committed === null) {
      await deleteConflictBlobUnlessReplay(c, writePrefix, manifest, claims.blobKey);
      throw conflict();
    }
    await writeHashPointer(c, writePrefix, manifest);
    const r2Ms = Math.max(0, nowMs() - r2Start);
    recordCacheEvent(c, {
      protocol: "archive",
      result: "write",
      writerKind: session.kind,
      bytes: object.size,
      durationMs: 0,
      r2Ms,
      wireBytes: object.size,
    });
    return c.body(null, 201);
  });

  app.delete("/v1/archive/uploads", async (c) => {
    const { claims } = await verifiedUpload(c, "multipart");
    await timer(c)("r2-abort", () => c.env.CACHE.resumeMultipartUpload(claims.blobKey, claims.uploadId!).abort());
    return c.body(null, 204);
  });

  return app;
}
