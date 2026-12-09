import { Hono, type Context } from "hono";

import { badRequest, HttpError } from "../errors.ts";
import { recordCacheEvent } from "../metrics/record.ts";
import { requireSession } from "../session/middleware.ts";
import { getWithFallback, headWithFallback, readResult, tierLayout, type TierLayout } from "../storage/tiers.ts";
import { putStreaming, writablePrefix } from "../storage/upload.ts";
import { timer } from "../timing.ts";
import type { AppEnv } from "../types.ts";

const HEX64 = /^[0-9a-fA-F]{64}$/u;
const TIME_NS = /^[0-9]{1,20}$/u;
const META_WRITER = "writer-kind";
const META_OUTPUT_ID = "output-id";
const META_TIME_NS = "time-ns";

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

function objectHeaders(object: R2Object): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/octet-stream",
    "content-length": String(object.size),
  };
  const meta = object.customMetadata ?? {};
  if (meta[META_OUTPUT_ID] !== undefined) headers["x-go-output-id"] = meta[META_OUTPUT_ID];
  if (meta[META_TIME_NS] !== undefined) headers["x-go-time-ns"] = meta[META_TIME_NS];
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
    if (c.req.method === "HEAD") {
      const head = await headWithFallback(c.env.CACHE, layout, actionId, timer(c));
      if (!head) return c.body(null, 404);
      return c.body(null, 200, objectHeaders(head.object));
    }

    const session = c.get("session");
    const hit = await getWithFallback(c.env.CACHE, layout, actionId, timer(c));
    if (!hit) {
      recordCacheEvent(c, { protocol: "go", result: "miss", writerKind: "", bytes: 0, durationMs: 0 });
      throw notFound();
    }
    const meta = hit.object.customMetadata ?? {};
    recordCacheEvent(c, {
      protocol: "go",
      result: readResult(session, hit.source),
      writerKind: meta[META_WRITER] ?? "",
      bytes: hit.object.size,
      durationMs: 0,
    });
    return c.body(hit.object.body, 200, objectHeaders(hit.object));
  });

  app.put("/v1/go/:actionId", async (c) => {
    const actionId = readActionId(c);
    const outputId = readOutputId(c);
    const timeNs = readTimeNs(c);
    const session = c.get("session");
    const prefix = writablePrefix(await layoutOf(c));
    const kind = session.kind;
    const object = await timer(c)("r2-put", () =>
      putStreaming(c, prefix + actionId, {
        [META_WRITER]: kind,
        [META_OUTPUT_ID]: outputId,
        [META_TIME_NS]: timeNs,
      }),
    );
    recordCacheEvent(c, { protocol: "go", result: "write", writerKind: kind, bytes: object.size, durationMs: 0 });
    return c.body(null, 201);
  });

  return app;
}
