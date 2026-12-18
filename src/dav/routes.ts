import { Hono, type Context } from "hono";

import { badRequest, forbidden, HttpError } from "../errors.ts";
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
import { getWithFallback, headWithFallback, readResult, tierLayout } from "../storage/tiers.ts";
import { putStreaming, writablePrefix } from "../storage/upload.ts";
import { nowMs, timer } from "../timing.ts";
import type { AppEnv } from "../types.ts";

// Minimal WebDAV for sccache 0.19's `webdav` backend (OpenDAL). It only implements
// what sccache asked for in real tests (see the README):
//   GET      /dav/<path>  reads (with branch → main/ fallback)
//   PUT      /dav/<path>  writes to the session's prefix
//   PROPFIND /dav/<dir>/  Depth: 0, before writing, to check that the directory exists
// R2 has no directories, so every directory "exists" and sccache never sends MKCOL.

export const DAV_PREFIX = "/dav";
const META_WRITER = "writer-kind";
// Segments like `.sccache_check`, `8`, `8efb...`; no `.` or `..`.
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/u;
const MAX_PATH = 512;
/** Probe object sccache reads and writes at startup: not counted in metrics. */
const CHECK_OBJECT = ".sccache_check";

/**
 * Validated relative path under /dav. Tolerates repeated slashes (sccache sends `/dav//x`
 * if SCCACHE_WEBDAV_ENDPOINT ends in `/`).
 */
export function parseDavPath(pathname: string): { path: string; isDir: boolean } {
  const rest = pathname.slice(DAV_PREFIX.length);
  if (rest !== "" && !rest.startsWith("/")) throw badRequest("Invalid path");
  if (rest.length > MAX_PATH) throw badRequest("Path too long");
  const segments = rest.split("/").filter((segment) => segment !== "");
  if (!segments.every((segment) => SEGMENT.test(segment))) throw badRequest("Invalid path");
  return { path: segments.join("/"), isDir: segments.length === 0 || rest.endsWith("/") };
}

const davPath = (c: Context<AppEnv>) => parseDavPath(new URL(c.req.url).pathname);

const directoryPropfind = (href: string) =>
  '<?xml version="1.0" encoding="utf-8"?>\n' +
  '<D:multistatus xmlns:D="DAV:"><D:response>' +
  `<D:href>${href}</D:href>` +
  "<D:propstat><D:prop>" +
  "<D:resourcetype><D:collection/></D:resourcetype>" +
  // OpenDAL requires getlastmodified; for a virtual directory any value works.
  `<D:getlastmodified>${new Date(0).toUTCString()}</D:getlastmodified>` +
  "</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>" +
  "</D:response></D:multistatus>";

function davHeaders(object: R2Object): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/octet-stream",
    "content-length": String(object.size),
  };
  if (object.httpEtag) headers.etag = object.httpEtag;
  return headers;
}

export function davRoutes() {
  const app = new Hono<AppEnv>();
  const paths = [DAV_PREFIX, `${DAV_PREFIX}/*`];
  for (const path of paths) app.use(path, requireSession);

  const layoutOf = (c: Context<AppEnv>) => tierLayout(c.get("session"), "sccache");

  // Hono serves HEAD with this same handler and drops the body.
  app.get(`${DAV_PREFIX}/*`, async (c) => {
    const { path, isDir } = davPath(c);
    if (isDir) throw new HttpError(404, "not_found", "Not found");
    const layout = await layoutOf(c);
    const useEdge = path !== CHECK_OBJECT;
    const origin = requestOrigin(c);
    const waitUntil = waitUntilOf(c);
    const edge = useEdge ? await matchEdgeLayout(c, layout, path, origin) : null;

    if (c.req.method === "HEAD") {
      if (edge && edge.index === 0) {
        const headers = clientHeadersFromEdge(edge.response);
        discardEdgeResponse(c, edge.response);
        return c.body(null, 200, headers);
      }
      const r2Layout = edge ? { write: layout.write, read: layout.read.slice(0, edge.index) } : layout;
      const head = await headWithFallback(c.env.CACHE, r2Layout, path, timer(c), true, waitUntil);
      if (head) {
        discardEdgeResponse(c, edge?.response);
        return c.body(null, 200, davHeaders(head.object));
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
      recordCacheEvent(c, {
        protocol: "sccache",
        result: readResult(session, matched.source),
        writerKind: edgeMeta.writerKind,
        bytes: edgeMeta.contentLength,
        durationMs: 0,
        r2Ms,
        wireBytes: edgeMeta.contentLength,
      });
      return c.body(edgeResponseBody(matched.response), 200, clientHeadersFromEdge(matched.response));
    };

    if (edge && edge.index === 0) return serveEdge(edge, 0);

    const r2Layout = edge ? { write: layout.write, read: layout.read.slice(0, edge.index) } : layout;
    const r2Start = nowMs();
    const hit = await getWithFallback(c.env.CACHE, r2Layout, path, timer(c), waitUntil);
    const r2Ms = Math.max(0, nowMs() - r2Start);
    if (!hit) {
      if (edge) return serveEdge(edge, r2Ms);
      if (useEdge) {
        recordCacheEvent(c, {
          protocol: "sccache",
          result: "miss",
          writerKind: "",
          bytes: 0,
          durationMs: 0,
          r2Ms,
          wireBytes: 0,
        });
      }
      throw new HttpError(404, "not_found", "Not found");
    }
    discardEdgeResponse(c, edge?.response);
    const writerKind = hit.object.customMetadata?.[META_WRITER] ?? "";
    if (useEdge) {
      recordCacheEvent(c, {
        protocol: "sccache",
        result: readResult(session, hit.source),
        writerKind,
        bytes: hit.object.size,
        durationMs: 0,
        r2Ms,
        wireBytes: hit.object.size,
      });
    }
    const headers = davHeaders(hit.object);
    const body = useEdge
      ? cacheAndTee(c, hit.prefix + path, hit.object.body, hit.object.size, headers, { writerKind }, undefined, origin)
      : hit.object.body;
    return c.body(body, 200, headers);
  });

  app.put(`${DAV_PREFIX}/*`, async (c) => {
    const { path, isDir } = davPath(c);
    if (isDir) throw badRequest("Invalid path");
    const prefix = writablePrefix(await layoutOf(c));
    const kind = c.get("session").kind;
    const r2Key = prefix + path;
    const r2Start = nowMs();
    const object = await timer(c)("r2-put", () => putStreaming(c, r2Key, { [META_WRITER]: kind }));
    const r2Ms = Math.max(0, nowMs() - r2Start);
    if (path !== CHECK_OBJECT) {
      invalidateEdgeCache(c, r2Key);
      recordCacheEvent(c, {
        protocol: "sccache",
        result: "write",
        writerKind: kind,
        bytes: object.size,
        durationMs: 0,
        r2Ms,
        wireBytes: object.size,
      });
    }
    return c.body(null, 201);
  });

  app.on("PROPFIND", paths, (c) => {
    const { isDir } = davPath(c);
    // No listings: only Depth 0 and only on directories.
    if (c.req.header("depth") !== "0") throw forbidden("Only Depth: 0 is supported");
    if (!isDir) throw new HttpError(404, "not_found", "Not found");
    return c.body(directoryPropfind(new URL(c.req.url).pathname), 207, {
      "content-type": "application/xml; charset=utf-8",
    });
  });

  app.all(`${DAV_PREFIX}/*`, () => {
    throw new HttpError(405, "method_not_allowed", "Method not supported");
  });

  return app;
}
