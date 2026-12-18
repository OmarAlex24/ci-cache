import { Hono, type Context } from "hono";

import { badRequest, HttpError } from "../errors.ts";
import { readSmallJson } from "../http.ts";
import { recordCacheEvent } from "../metrics/record.ts";
import { requireSession } from "../session/middleware.ts";
import {
  cacheAndTee,
  clientHeadersFromEdge,
  discardEdgeResponse,
  edgeResponseBody,
  invalidateEdgeCache,
  matchEdgeLayout,
  readEdgeMeta,
  requestOrigin,
  waitUntilOf,
} from "../storage/edge-cache.ts";
import { getWithFallback, headWithFallback, readResult, tierLayout, type TierLayout } from "../storage/tiers.ts";
import { putStreaming, writablePrefix } from "../storage/upload.ts";
import { nowMs, timer } from "../timing.ts";
import type { AppEnv } from "../types.ts";
import type {
  ArtifactInfo,
  ArtifactQueryResponse,
  ArtifactUploadResponse,
  CacheEvent,
  CachingStatusResponse,
} from "./spec.ts";

const HASH = /^[0-9a-f]{1,128}$/iu;
const DECIMAL = /^[0-9]{1,15}$/u;
// teamId/slug are accepted but don't decide the prefix (the token does).
// oxlint-disable-next-line no-control-regex -- excluding control characters is exactly the intent
const TEAM = /^[^\x00-\x1f\x7f]{0,256}$/u;
const MAX_QUERY_HASHES = 1000;
const QUERY_CONCURRENCY = 6;
const MAX_QUERY_R2_OPS = 900;
const MAX_JSON_BYTES = 1024 * 1024;

const META_DURATION = "x-artifact-duration";
const META_TAG = "x-artifact-tag";
export const META_WRITER = "writer-kind";

function checkTeam(c: Context<AppEnv>) {
  for (const name of ["teamId", "slug"]) {
    const value = c.req.query(name);
    if (value !== undefined && !TEAM.test(value)) throw badRequest(`invalid ${name}`);
  }
}

function readHash(c: Context<AppEnv>): string {
  const hash = c.req.param("hash");
  if (!hash || !HASH.test(hash)) throw badRequest("The artifact hash must be hexadecimal");
  return hash.toLowerCase();
}

function artifactHeaders(object: R2Object): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/octet-stream",
    "content-length": String(object.size),
  };
  if (object.httpEtag) headers.etag = object.httpEtag;
  const meta = object.customMetadata ?? {};
  if (meta[META_DURATION] !== undefined) headers[META_DURATION] = meta[META_DURATION];
  if (meta[META_TAG] !== undefined) headers[META_TAG] = meta[META_TAG];
  return headers;
}

function artifactInfoFromEdge(response: Response): ArtifactInfo {
  const size = Number(response.headers.get("content-length") ?? 0);
  const duration = Number(response.headers.get(META_DURATION) ?? 0);
  const info: ArtifactInfo = {
    size: Number.isFinite(size) ? size : 0,
    taskDurationMs: Number.isFinite(duration) ? duration : 0,
  };
  const tag = response.headers.get(META_TAG);
  if (tag !== null) info.tag = tag;
  return info;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const index = next++;
        if (index >= items.length) return;
        results[index] = await worker(items[index]!);
      }
    }),
  );
  return results;
}

const notFound = () => new HttpError(404, "not_found", "Artifact not found");

export function turboRoutes() {
  const app = new Hono<AppEnv>();
  app.use("/v8/*", requireSession);
  app.use("/v8/*", async (c, next) => {
    checkTeam(c);
    await next();
  });

  const layoutOf = (c: Context<AppEnv>): Promise<TierLayout> => tierLayout(c.get("session"), "turbo");

  app.get("/v8/artifacts/status", (c) => c.json<CachingStatusResponse>({ status: "enabled" }));

  app.post("/v8/artifacts/events", async (c) => {
    const events = await readSmallJson(c, MAX_JSON_BYTES);
    if (!Array.isArray(events) || events.length > 10_000 || !events.every(isCacheEvent)) {
      throw badRequest("Invalid events");
    }
    return c.body(null, 200);
  });

  app.post("/v8/artifacts", async (c) => {
    const body = await readSmallJson(c, MAX_JSON_BYTES);
    const hashes = (body as { hashes?: unknown } | null)?.hashes;
    if (!Array.isArray(hashes) || hashes.length > MAX_QUERY_HASHES || !hashes.every((h) => typeof h === "string")) {
      throw badRequest("invalid hashes");
    }
    const layout = await layoutOf(c);
    const unique = [...new Set(hashes as string[])];
    const origin = requestOrigin(c);
    let r2Ops = 0;

    const found = await mapLimit(unique, QUERY_CONCURRENCY, async (hash): Promise<[string, ArtifactInfo | null]> => {
      if (!HASH.test(hash)) return [hash, null];
      const lower = hash.toLowerCase();
      // Edge cache first (0 R2 ops). Only a hit at index 0 can skip R2 outright;
      // lower-priority edge hits still verify higher-priority prefixes against R2.
      const edge = await matchEdgeLayout(c, layout, lower, origin);
      if (edge && edge.index === 0) {
        const info = artifactInfoFromEdge(edge.response);
        discardEdgeResponse(c, edge.response);
        return [hash, info];
      }
      const r2Prefixes = edge ? layout.read.slice(0, edge.index) : layout.read;
      let hitFromR2: R2Object | null = null;
      let budgetExhausted = false;
      for (const { prefix } of r2Prefixes) {
        if (r2Ops >= MAX_QUERY_R2_OPS) {
          budgetExhausted = true;
          break;
        }
        r2Ops += 1;
        const object = await c.env.CACHE.head(prefix + lower);
        if (object) {
          hitFromR2 = object;
          break;
        }
      }
      if (hitFromR2) {
        discardEdgeResponse(c, edge?.response);
        const meta = hitFromR2.customMetadata ?? {};
        const info: ArtifactInfo = { size: hitFromR2.size, taskDurationMs: Number(meta[META_DURATION] ?? 0) };
        if (meta[META_TAG] !== undefined) info.tag = meta[META_TAG];
        return [hash, info];
      }
      if (edge && !budgetExhausted) {
        const info = artifactInfoFromEdge(edge.response);
        discardEdgeResponse(c, edge.response);
        return [hash, info];
      }
      discardEdgeResponse(c, edge?.response);
      return [hash, null];
    });
    return c.json<ArtifactQueryResponse>(Object.fromEntries(found));
  });

  // Hono serves HEAD with the GET handler (and drops the body).
  app.get("/v8/artifacts/:hash", async (c) => {
    const hash = readHash(c);
    const layout = await layoutOf(c);
    const origin = requestOrigin(c);
    const waitUntil = waitUntilOf(c);
    const edge = await matchEdgeLayout(c, layout, hash, origin);

    if (c.req.method === "HEAD") {
      if (edge && edge.index === 0) {
        const headers = clientHeadersFromEdge(edge.response);
        discardEdgeResponse(c, edge.response);
        return c.body(null, 200, headers);
      }
      const r2Layout = edge ? { write: layout.write, read: layout.read.slice(0, edge.index) } : layout;
      const hit = await headWithFallback(c.env.CACHE, r2Layout, hash, timer(c), true, waitUntil);
      if (hit) {
        discardEdgeResponse(c, edge?.response);
        return c.body(null, 200, artifactHeaders(hit.object));
      }
      if (edge) {
        const headers = clientHeadersFromEdge(edge.response);
        discardEdgeResponse(c, edge.response);
        return c.body(null, 200, headers);
      }
      return c.body(null, 404);
    }

    const session = c.get("session");
    const serveEdge = (matched: NonNullable<typeof edge>, r2Ms = 0) => {
      const edgeMeta = readEdgeMeta(matched.response);
      const durationMs = Number(matched.response.headers.get(META_DURATION) ?? 0);
      recordCacheEvent(c, {
        protocol: "turbo",
        result: readResult(session, matched.source),
        writerKind: edgeMeta.writerKind,
        bytes: edgeMeta.contentLength,
        durationMs: Number.isFinite(durationMs) ? durationMs : 0,
        r2Ms,
        wireBytes: edgeMeta.contentLength,
      });
      return c.body(edgeResponseBody(matched.response), 200, clientHeadersFromEdge(matched.response));
    };

    if (edge && edge.index === 0) return serveEdge(edge, 0);

    const r2Layout = edge ? { write: layout.write, read: layout.read.slice(0, edge.index) } : layout;
    const r2Start = nowMs();
    const hit = await getWithFallback(c.env.CACHE, r2Layout, hash, timer(c), waitUntil);
    const r2Ms = Math.max(0, nowMs() - r2Start);
    if (!hit) {
      if (edge) return serveEdge(edge, r2Ms);
      recordCacheEvent(c, {
        protocol: "turbo",
        result: "miss",
        writerKind: "",
        bytes: 0,
        durationMs: 0,
        r2Ms,
        wireBytes: 0,
      });
      throw notFound();
    }
    discardEdgeResponse(c, edge?.response);
    const meta = hit.object.customMetadata ?? {};
    const writerKind = meta[META_WRITER] ?? "";
    recordCacheEvent(c, {
      protocol: "turbo",
      result: readResult(session, hit.source),
      writerKind,
      bytes: hit.object.size,
      durationMs: Number(meta[META_DURATION] ?? 0),
      r2Ms,
      wireBytes: hit.object.size,
    });
    const headers = artifactHeaders(hit.object);
    const body = cacheAndTee(c, hit.prefix + hash, hit.object.body, hit.object.size, headers, { writerKind }, undefined, origin);
    return c.body(body, 200, headers);
  });

  app.put("/v8/artifacts/:hash", async (c) => {
    const hash = readHash(c);
    const session = c.get("session");
    const prefix = writablePrefix(await layoutOf(c));

    const metadata: Record<string, string> = { [META_WRITER]: session.kind };
    const duration = c.req.header(META_DURATION);
    if (duration !== undefined) {
      if (!DECIMAL.test(duration)) throw badRequest("invalid x-artifact-duration");
      metadata[META_DURATION] = duration;
    }
    const tag = c.req.header(META_TAG);
    if (tag !== undefined) {
      if (tag.length > 600) throw badRequest("invalid x-artifact-tag");
      metadata[META_TAG] = tag;
    }

    const r2Key = prefix + hash;
    const r2Start = nowMs();
    const object = await timer(c)("r2-put", () => putStreaming(c, r2Key, metadata));
    const r2Ms = Math.max(0, nowMs() - r2Start);
    invalidateEdgeCache(c, r2Key);
    recordCacheEvent(c, {
      protocol: "turbo",
      result: "write",
      writerKind: session.kind,
      bytes: object.size,
      durationMs: Number(duration ?? 0),
      r2Ms,
      wireBytes: object.size,
    });
    const url = new URL(c.req.url);
    url.search = "";
    return c.json<ArtifactUploadResponse>({ urls: [url.href] }, 202);
  });

  return app;
}

function isCacheEvent(value: unknown): value is CacheEvent {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Record<string, unknown>;
  return (
    (e.source === "LOCAL" || e.source === "REMOTE") &&
    (e.event === "HIT" || e.event === "MISS") &&
    typeof e.hash === "string" &&
    e.hash.length <= 128 &&
    (e.sessionId === undefined || (typeof e.sessionId === "string" && e.sessionId.length <= 64)) &&
    (e.duration === undefined || (typeof e.duration === "number" && Number.isInteger(e.duration) && e.duration >= 0))
  );
}
