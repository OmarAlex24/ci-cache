import { Hono } from "hono";

import { badRequest, forbidden, HttpError } from "../errors.ts";
import { requireSession } from "../session/middleware.ts";
import {
  counterpartFingerprints,
  counterpartTurboFingerprints,
  ownFingerprintKeys,
  ownTurboFingerprintKeys,
  type ReadSource,
} from "../storage/tiers.ts";
import { timer } from "../timing.ts";
import type { AppEnv } from "../types.ts";

// Cache fingerprints (the output of scripts/cache-fingerprint.sh): the sandbox uploads its
// own after getting a session, and the branch's CI downloads it to compare it with its own
// and say which line would make the cache miss (setup/fingerprint-compare.sh).
//   PUT /v1/fingerprint       stores the session's fingerprint under its own tier prefix
//   GET /v1/fingerprint       returns the counterpart (CI on a branch → that branch's sandbox,
//                             falling back to the shared sandbox copy on shared-pool repos)
//   PUT /v1/fingerprint/turbo stores the session's sanitized v: 1 Turbo run digest JSON
//   GET /v1/fingerprint/turbo returns the counterpart sanitized Turbo run digest JSON
// One object per (tier, repo, branch, kind): no listings, no way to name another branch.

export const MAX_FINGERPRINT_BYTES = 64 * 1024;
const DECIMAL = /^[0-9]{1,15}$/u;
const tooLarge = () => new HttpError(413, "payload_too_large", "The fingerprint exceeds 64 KB");

function fingerprintSourceHeader(source: ReadSource): "branch" | "shared" | "main" {
  if (source === "main") return "main";
  if (source === "shared") return "shared";
  return "branch";
}

function isTurboDigestV1(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && (value as Record<string, unknown>).v === 1;
}

export function fingerprintRoutes() {
  const app = new Hono<AppEnv>();
  app.use("/v1/fingerprint", requireSession);
  app.use("/v1/fingerprint/*", requireSession);

  app.put("/v1/fingerprint", async (c) => {
    const keys = await ownFingerprintKeys(c.get("session"));
    if (keys.length === 0) throw forbidden("This token can only read main/");
    const declared = c.req.header("content-length");
    if (declared !== undefined && (!DECIMAL.test(declared) || Number(declared) > MAX_FINGERPRINT_BYTES)) {
      throw tooLarge();
    }
    // The real size counts, not the declared one (a chunked body has no content-length).
    const body = await c.req.arrayBuffer();
    if (body.byteLength > MAX_FINGERPRINT_BYTES) throw tooLarge();
    if (body.byteLength === 0) throw badRequest("Empty fingerprint");
    await timer(c)("r2-put", () =>
      Promise.all(
        keys.map((key) =>
          c.env.CACHE.put(key, body, { httpMetadata: { contentType: "text/plain; charset=utf-8" } }),
        ),
      ),
    );
    return c.body(null, 204);
  });

  app.get("/v1/fingerprint", async (c) => {
    for (const { key, kind, source } of await counterpartFingerprints(c.get("session"))) {
      const object = await timer(c)(`r2-${source}`, () => c.env.CACHE.get(key));
      if (!object) continue;
      return c.body(object.body, 200, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(object.size),
        "cache-control": "no-store",
        "last-modified": object.uploaded.toUTCString(),
        // Who wrote it and from where: sandbox|ci, branch|shared|main.
        "x-fingerprint-kind": kind,
        "x-fingerprint-source": fingerprintSourceHeader(source),
      });
    }
    throw new HttpError(404, "not_found", "No fingerprint to compare against");
  });

  app.put("/v1/fingerprint/turbo", async (c) => {
    const keys = await ownTurboFingerprintKeys(c.get("session"));
    if (keys.length === 0) throw forbidden("This token can only read main/");
    const declared = c.req.header("content-length");
    if (declared !== undefined && (!DECIMAL.test(declared) || Number(declared) > MAX_FINGERPRINT_BYTES)) {
      throw tooLarge();
    }
    const body = await c.req.arrayBuffer();
    if (body.byteLength > MAX_FINGERPRINT_BYTES) throw tooLarge();
    if (body.byteLength === 0) throw badRequest("Empty turbo digest");
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(body));
    } catch {
      throw badRequest("Invalid JSON body");
    }
    if (!isTurboDigestV1(parsed)) throw badRequest("Invalid turbo digest: expected JSON object with v === 1");
    await timer(c)("r2-put", () =>
      Promise.all(
        keys.map((key) =>
          c.env.CACHE.put(key, body, { httpMetadata: { contentType: "application/json; charset=utf-8" } }),
        ),
      ),
    );
    return c.body(null, 204);
  });

  app.get("/v1/fingerprint/turbo", async (c) => {
    for (const { key, kind, source } of await counterpartTurboFingerprints(c.get("session"))) {
      const object = await timer(c)(`r2-${source}`, () => c.env.CACHE.get(key));
      if (!object) continue;
      return c.body(object.body, 200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(object.size),
        "cache-control": "no-store",
        "last-modified": object.uploaded.toUTCString(),
        "x-fingerprint-kind": kind,
        "x-fingerprint-source": fingerprintSourceHeader(source),
      });
    }
    throw new HttpError(404, "not_found", "No turbo digest to compare against");
  });

  return app;
}
