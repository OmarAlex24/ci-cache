// The dashboard's own HTTP API (Hono) plus the built frontend. Every answer is computed from
// SQLite; nothing here knows the Worker's URL or the stats key.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";

import { lastSuccessfulSync, lastSyncRun } from "./db.ts";
import { buildOverview, buildRepoDetail } from "./report.ts";
import { RANGES, type Mode, type Range, type SyncResponse, type SyncState } from "./types.ts";

export interface AppOptions {
  db: DatabaseSync;
  mode: Mode;
  configured: boolean;
  pollIntervalSeconds: number;
  /** Runs a poll (live) or refreshes the timestamp (demo). Concurrent calls share one run. */
  sync: () => Promise<unknown>;
  staticDir?: string;
}

const REPO_ID = /^[1-9][0-9]{0,15}$/u;

function isRange(value: string | undefined): value is Range {
  return (RANGES as readonly string[]).includes(value ?? "");
}

// The page loads only its own bundle: no CDN, no inline scripts. Inline styles are for
// Motion's animated style attributes.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

export function createApp(options: AppOptions) {
  const { db } = options;
  const app = new Hono();

  function state(): SyncState {
    const last = lastSyncRun(db);
    const ok = lastSuccessfulSync(db);
    return {
      mode: options.mode,
      configured: options.configured,
      lastSyncedAt: ok === null ? null : new Date(ok).toISOString(),
      lastError: last && !last.ok ? last.error : null,
      storageAvailable: last?.storageAvailable ?? true,
      pollIntervalSeconds: options.pollIntervalSeconds,
    };
  }

  app.use("*", async (c, next) => {
    await next();
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
    if (c.req.path.startsWith("/api/")) c.header("cache-control", "no-store");
    else c.header("content-security-policy", CSP);
  });

  app.get("/api/overview", (c) => {
    const range = c.req.query("range") ?? "7d";
    if (!isRange(range)) return c.json({ code: "bad_request", message: "range must be 24h, 7d or 30d" }, 400);
    return c.json(buildOverview(db, range, state()));
  });

  app.get("/api/repos/:repoId", (c) => {
    const id = c.req.param("repoId");
    const range = c.req.query("range") ?? "7d";
    if (!REPO_ID.test(id)) return c.json({ code: "bad_request", message: "repoId must be the numeric repository id" }, 400);
    if (!isRange(range)) return c.json({ code: "bad_request", message: "range must be 24h, 7d or 30d" }, 400);
    const detail = buildRepoDetail(db, Number(id), range, state(), lastSyncRun(db)?.reuseAlertMinWrites ?? null);
    if (!detail) return c.json({ code: "not_found", message: "No snapshots for that repository" }, 404);
    return c.json(detail);
  });

  app.post("/api/sync", async (c) => {
    // A page on another site can send this POST without a preflight: it must not be able to
    // make this server poll the Worker (each poll is dozens of Analytics Engine queries).
    if (c.req.header("sec-fetch-site") === "cross-site") {
      return c.json({ code: "forbidden", message: "Cross-site requests can't trigger a sync" }, 403);
    }
    if (options.mode === "live" && !options.configured) {
      return c.json({ ...state(), ok: false } satisfies SyncResponse, 409);
    }
    await options.sync();
    const s = state();
    return c.json({ ...s, ok: s.lastError === null } satisfies SyncResponse);
  });

  app.all("/api/*", (c) => c.json({ code: "not_found", message: "Not found" }, 404));

  const dir = options.staticDir;
  if (dir && existsSync(join(dir, "index.html"))) {
    const index = readFileSync(join(dir, "index.html"), "utf8");
    app.use("/assets/*", async (c, next) => {
      await next();
      // Vite fingerprints asset names, so they never change under the same URL.
      if (c.res.ok) c.header("cache-control", "public, max-age=31536000, immutable");
    });
    app.use("*", serveStatic({ root: dir }));
    app.get("*", (c) => {
      c.header("cache-control", "no-cache");
      return c.html(index);
    });
  } else {
    app.get("/", (c) => c.text("The frontend isn't built: run `pnpm build`, or use `pnpm dev`.", 503));
  }

  app.onError((error, c) => {
    console.error(`ci-cache dashboard: ${c.req.method} ${c.req.path} failed: ${error.message}`);
    return c.json({ code: "internal", message: "Internal error" }, 500);
  });

  return app;
}
