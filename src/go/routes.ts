import { Hono, type Context } from "hono";

import { badRequest, HttpError } from "../errors.ts";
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

const HEX64 = /^[0-9a-fA-F]{64}$/u;
const TIME_NS = /^[0-9]{1,20}$/u;
const META_WRITER = "writer-kind";
const META_OUTPUT_ID = "output-id";
const META_TIME_NS = "time-ns";
const META_ENCODING = "encoding";

function readActionId(c: Context<AppEnv>): string {
  const actionId = c.req.param("actionId");
  if (!actionId || !HEX64.test(actionId)) throw badRequest("The action id must be 64 hexadecimal characters");
  return actionId.toLowerCase();
}

function readOutputId(c: Context<AppEnv>): string {
  const outputId = c.req.header("x-go-output-id");
  if (!outputId || !HEX64.test(outputId)) throw badRequest("x-go-output-id must be 64 hexadecimal characters");
  return outputId.toLowerCase();
}

function readTimeNs(c: Context<AppEnv>): string {
  const timeNs = c.req.header("x-go-time-ns");
  if (timeNs === undefined) return String(BigInt(Date.now()) * 1_000_000n);
  if (!TIME_NS.test(timeNs)) throw badRequest("x-go-time-ns must be a decimal integer");
  return timeNs;
}

function readEncoding(c: Context<AppEnv>): string | undefined {
  const encoding = c.req.header("x-go-encoding");
  if (encoding === undefined || encoding.trim() === "") return undefined;
  const normalized = encoding.trim().toLowerCase();
  if (normalized !== "gzip") throw badRequest("x-go-encoding must be gzip");
  return normalized;
}

function acceptsEncoding(header: string | undefined, encoding: string): boolean {
  if (header === undefined) return false;
  return header.split(",").some((accepted) => accepted.trim().toLowerCase() === encoding);
}

function objectHeaders(object: R2Object): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/octet-stream",
    "content-length": String(object.size),
  };
  if (object.httpEtag) headers.etag = object.httpEtag;
  const meta = object.customMetadata ?? {};
  if (meta[META_OUTPUT_ID] !== undefined) headers["x-go-output-id"] = meta[META_OUTPUT_ID];
  if (meta[META_TIME_NS] !== undefined) headers["x-go-time-ns"] = meta[META_TIME_NS];
  if (meta[META_ENCODING] !== undefined) headers["x-go-encoding"] = meta[META_ENCODING];
  return headers;
}

const notFound = () => new HttpError(404, "not_found", "Object not found");

export function goRoutes() {
  const app = new Hono<AppEnv>();
  app.use("/v1/go/*", requireSession);

  const layoutOf = (c: Context<AppEnv>): Promise<TierLayout> => tierLayout(c.get("session"), "go");

  // Hono serves HEAD with this same handler and drops the body.
  app.get("/v1/go/:actionId", async (c) => {
    const actionId = readActionId(c);
    const layout = await layoutOf(c);
    const acceptEncoding = c.req.header("x-go-accept-encoding");
    const origin = requestOrigin(c);
    const waitUntil = waitUntilOf(c);
    const edge = await matchEdgeLayout(c, layout, actionId, origin);

    if (c.req.method === "HEAD") {
      const serveEdgeHead = (matched: NonNullable<typeof edge>) => {
        const encoding = matched.response.headers.get("x-go-encoding") ?? undefined;
        const headers = clientHeadersFromEdge(matched.response);
        discardEdgeResponse(c, matched.response);
        if (encoding !== undefined && !acceptsEncoding(acceptEncoding, encoding)) {
          return c.body(null, 404);
        }
        return c.body(null, 200, headers);
      };
      if (edge && edge.index === 0) return serveEdgeHead(edge);
      const r2Layout = edge ? { write: layout.write, read: layout.read.slice(0, edge.index) } : layout;
      const head = await headWithFallback(c.env.CACHE, r2Layout, actionId, timer(c), true, waitUntil);
      if (head) {
        discardEdgeResponse(c, edge?.response);
        const meta = head.object.customMetadata ?? {};
        const encoding = meta[META_ENCODING];
        if (encoding !== undefined && !acceptsEncoding(acceptEncoding, encoding)) {
          return c.body(null, 404);
        }
        return c.body(null, 200, objectHeaders(head.object));
      }
      if (edge) return serveEdgeHead(edge);
      return c.body(null, 404);
    }

    const session = c.get("session");
    const serveEdgeGet = (matched: NonNullable<typeof edge>, r2Ms = 0) => {
      // Must re-check encoding negotiation so v1.2 clients never receive gzipped payloads.
      const encoding = matched.response.headers.get("x-go-encoding") ?? undefined;
      if (encoding !== undefined && !acceptsEncoding(acceptEncoding, encoding)) {
        discardEdgeResponse(c, matched.response);
        recordCacheEvent(c, {
          protocol: "go",
          result: "miss",
          writerKind: "",
          bytes: 0,
          durationMs: 0,
          r2Ms,
          wireBytes: 0,
        });
        throw notFound();
      }
      const edgeMeta = readEdgeMeta(matched.response);
      recordCacheEvent(c, {
        protocol: "go",
        result: readResult(session, matched.source),
        writerKind: edgeMeta.writerKind,
        bytes: edgeMeta.contentLength,
        durationMs: 0,
        r2Ms,
        wireBytes: edgeMeta.contentLength,
      });
      return c.body(edgeResponseBody(matched.response), 200, clientHeadersFromEdge(matched.response));
    };

    if (edge && edge.index === 0) return serveEdgeGet(edge, 0);

    const r2Layout = edge ? { write: layout.write, read: layout.read.slice(0, edge.index) } : layout;
    const r2Start = nowMs();
    const hit = await getWithFallback(c.env.CACHE, r2Layout, actionId, timer(c), waitUntil);
    const r2Ms = Math.max(0, nowMs() - r2Start);
    if (!hit) {
      if (edge) return serveEdgeGet(edge, r2Ms);
      recordCacheEvent(c, {
        protocol: "go",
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
    const encoding = meta[META_ENCODING];
    if (encoding !== undefined && !acceptsEncoding(acceptEncoding, encoding)) {
      await hit.object.body?.cancel?.();
      recordCacheEvent(c, {
        protocol: "go",
        result: "miss",
        writerKind: "",
        bytes: 0,
        durationMs: 0,
        r2Ms,
        wireBytes: 0,
      });
      throw notFound();
    }
    const writerKind = meta[META_WRITER] ?? "";
    recordCacheEvent(c, {
      protocol: "go",
      result: readResult(session, hit.source),
      writerKind,
      bytes: hit.object.size,
      durationMs: 0,
      r2Ms,
      wireBytes: hit.object.size,
    });
    const headers = objectHeaders(hit.object);
    const body = cacheAndTee(c, hit.prefix + actionId, hit.object.body, hit.object.size, headers, { writerKind }, undefined, origin);
    return c.body(body, 200, headers);
  });

  app.put("/v1/go/:actionId", async (c) => {
    const actionId = readActionId(c);
    const outputId = readOutputId(c);
    const timeNs = readTimeNs(c);
    const encoding = readEncoding(c);
    const session = c.get("session");
    const prefix = writablePrefix(await layoutOf(c));
    const kind = session.kind;
    const r2Key = prefix + actionId;
    const r2Start = nowMs();
    const object = await timer(c)("r2-put", () =>
      putStreaming(c, r2Key, {
        [META_WRITER]: kind,
        [META_OUTPUT_ID]: outputId,
        [META_TIME_NS]: timeNs,
        ...(encoding === undefined ? {} : { [META_ENCODING]: encoding }),
      }),
    );
    const r2Ms = Math.max(0, nowMs() - r2Start);
    invalidateEdgeCache(c, r2Key);
    recordCacheEvent(c, {
      protocol: "go",
      result: "write",
      writerKind: kind,
      bytes: object.size,
      durationMs: 0,
      r2Ms,
      wireBytes: object.size,
    });
    return c.body(null, 201);
  });

  return app;
}
