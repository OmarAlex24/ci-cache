import type { Context } from "hono";

import type { AppEnv } from "../types.ts";
import type { ReadSource, TierLayout } from "./tiers.ts";

/**
 * Maximum object or chunk size cached in Cloudflare's edge cache (`caches.default`).
 * Keeps stream teeing (`body.tee()`) comfortably inside Workers' 128 MB isolate memory cap.
 */
export const MAX_EDGE_CACHE_BYTES = 32 * 1024 * 1024;

const INTERNAL_WRITER_HEADER = "x-ci-writer-kind";
const INTERNAL_TOTAL_SIZE_HEADER = "x-ci-total-size";
const MAIN_CACHE_CONTROL = "public, max-age=604800, immutable";
const BRANCH_CACHE_CONTROL = "public, max-age=86400, immutable";

export interface EdgeByteRange {
  offset: number;
  end: number;
}

export interface EdgeHitMeta {
  writerKind: string;
  contentLength: number;
  totalSize: number | null;
}

export interface EdgeLayoutMatch {
  response: Response;
  source: ReadSource;
  prefix: string;
  index: number;
}

function defaultCache(): Cache | null {
  try {
    return typeof caches !== "undefined" && caches.default ? caches.default : null;
  } catch {
    return null;
  }
}

/**
 * Registers background work with `c.executionCtx.waitUntil` when available, and fails
 * silently in environments without an ExecutionContext (such as direct `app.request` tests).
 */
export function safeWaitUntil(c: Context<AppEnv>, promise: Promise<unknown>): void {
  const handled = promise.catch(() => undefined);
  try {
    c.executionCtx.waitUntil(handled);
  } catch {
    void handled;
  }
}

export function waitUntilOf(c: Context<AppEnv>): (promise: Promise<unknown>) => void {
  return (promise) => safeWaitUntil(c, promise);
}

export function requestOrigin(c: Context<AppEnv>): string {
  return new URL(c.req.url).origin;
}

/**
 * Builds a synthetic cache key scoped strictly to the resolved R2 key (post-auth).
 * Carries no `Authorization` header and no `Vary`.
 */
export function edgeCacheKey(origin: string, r2Key: string, range?: EdgeByteRange): Request {
  const query = range ? `?range=${range.offset}-${range.end}` : "";
  return new Request(`${origin}/__r2cache/v1/${r2Key}${query}`, { method: "GET" });
}

function cacheControlForKey(r2Key: string): string {
  return r2Key.startsWith("main/") ? MAIN_CACHE_CONTROL : BRANCH_CACHE_CONTROL;
}

/** Looks up one resolved R2 key in `caches.default`. Fail-open: returns null on errors. */
export async function matchEdgeCache(
  origin: string,
  r2Key: string,
  range?: EdgeByteRange,
): Promise<Response | null> {
  const cache = defaultCache();
  if (!cache) return null;
  try {
    return (await cache.match(edgeCacheKey(origin, r2Key, range))) ?? null;
  } catch {
    return null;
  }
}

/**
 * Checks all prefixes in `layout.read` concurrently against `caches.default` and returns
 * the highest-priority hit (cancelling any lower-priority matched bodies).
 *
 * Callers must check R2 for any higher-priority prefixes (`layout.read.slice(0, match.index)`)
 * when `match.index > 0`, so newer writes in a higher-priority tier always shadow lower tiers.
 */
export async function matchEdgeLayout(
  c: Context<AppEnv>,
  layout: TierLayout,
  name: string,
  origin: string = requestOrigin(c),
): Promise<EdgeLayoutMatch | null> {
  const cache = defaultCache();
  if (!cache || layout.read.length === 0) return null;
  if (layout.read.length === 1) {
    const entry = layout.read[0]!;
    const response = await matchEdgeCache(origin, entry.prefix + name);
    return response ? { response, source: entry.source, prefix: entry.prefix, index: 0 } : null;
  }
  const responses = await Promise.all(
    layout.read.map(({ prefix }) => matchEdgeCache(origin, prefix + name)),
  );
  let winner: EdgeLayoutMatch | null = null;
  for (let index = 0; index < responses.length; index++) {
    const response = responses[index];
    if (!response) continue;
    if (!winner) {
      const entry = layout.read[index]!;
      winner = { response, source: entry.source, prefix: entry.prefix, index };
    } else {
      discardEdgeResponse(c, response);
    }
  }
  return winner;
}

/**
 * Tees an R2 response stream (`<= 32 MiB`) and populates `caches.default` via `waitUntil`.
 * Always stores status 200 in `caches.default` (Workers Cache API rejects 206) along with
 * internal metadata headers stripped before returning to clients.
 */
export function cacheAndTee(
  c: Context<AppEnv>,
  r2Key: string,
  body: ReadableStream,
  size: number,
  headers: Record<string, string>,
  meta: { writerKind: string; totalSize?: number },
  range?: EdgeByteRange,
  origin: string = requestOrigin(c),
): ReadableStream {
  if (size > MAX_EDGE_CACHE_BYTES) return body;
  const cache = defaultCache();
  if (!cache) return body;
  try {
    const [clientBody, cacheBody] = body.tee();
    const cacheHeaders = new Headers(headers);
    cacheHeaders.set("cache-control", cacheControlForKey(r2Key));
    cacheHeaders.set(INTERNAL_WRITER_HEADER, meta.writerKind);
    if (meta.totalSize !== undefined) {
      cacheHeaders.set(INTERNAL_TOTAL_SIZE_HEADER, String(meta.totalSize));
    }
    const cached = new Response(cacheBody, { status: 200, headers: cacheHeaders });
    safeWaitUntil(
      c,
      cache.put(edgeCacheKey(origin, r2Key, range), cached).catch(() =>
        cacheBody.cancel().catch(() => undefined),
      ),
    );
    return clientBody;
  } catch {
    return body;
  }
}

/** Invalidates a cached R2 key on PUT via `waitUntil`. Fail-open on errors. */
export function invalidateEdgeCache(
  c: Context<AppEnv>,
  r2Key: string,
  range?: EdgeByteRange,
  origin: string = requestOrigin(c),
): void {
  const cache = defaultCache();
  if (!cache) return;
  safeWaitUntil(c, cache.delete(edgeCacheKey(origin, r2Key, range)));
}

export function readEdgeMeta(response: Response): EdgeHitMeta {
  const writerKind = response.headers.get(INTERNAL_WRITER_HEADER) ?? "";
  const rawLength = response.headers.get("content-length");
  const contentLength = rawLength !== null ? Number(rawLength) : 0;
  const rawTotal = response.headers.get(INTERNAL_TOTAL_SIZE_HEADER);
  const totalSize = rawTotal !== null ? Number(rawTotal) : null;
  return {
    writerKind,
    contentLength: Number.isFinite(contentLength) ? contentLength : 0,
    totalSize: totalSize !== null && Number.isFinite(totalSize) ? totalSize : null,
  };
}

/** Copies response headers for the client, stripping internal edge-cache headers. */
export function clientHeadersFromEdge(response: Response): Record<string, string> {
  const out: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      lower === INTERNAL_WRITER_HEADER ||
      lower === INTERNAL_TOTAL_SIZE_HEADER ||
      lower === "cache-control" ||
      lower === "cf-cache-status" ||
      lower === "age"
    ) {
      return;
    }
    out[lower] = value;
  });
  return out;
}

export function edgeResponseBody(response: Response): ReadableStream | Uint8Array<ArrayBuffer> {
  return response.body ?? new Uint8Array(new ArrayBuffer(0));
}

export function discardEdgeResponse(c: Context<AppEnv>, response: Response | null | undefined): void {
  if (response?.body) safeWaitUntil(c, response.body.cancel());
}
