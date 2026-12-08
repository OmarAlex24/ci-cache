// Environment → settings. CI_CACHE_URL and CI_CACHE_STATS_KEY stay in this process: they're
// never logged, stored or sent to the browser.

import { resolve } from "node:path";

export interface Config {
  demo: boolean;
  /** Null when CI_CACHE_URL or CI_CACHE_STATS_KEY is missing (live mode then shows setup steps). */
  worker: { baseUrl: string; statsKey: string } | null;
  pollIntervalSeconds: number;
  port: number;
  host: string;
  dbPath: string;
  staticDir: string;
  warnings: string[];
}

const ROOT = resolve(import.meta.dirname, "..");
const MIN_INTERVAL = 30;

export function readConfig(env: NodeJS.ProcessEnv, argv: readonly string[] = []): Config {
  const warnings: string[] = [];
  const demo = argv.includes("--demo") || env.DEMO_MODE === "1" || env.DEMO_MODE === "true";

  let worker: Config["worker"] = null;
  const url = env.CI_CACHE_URL?.trim();
  const key = env.CI_CACHE_STATS_KEY?.trim();
  if (!demo && url && key) {
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      warnings.push("CI_CACHE_URL is not a URL");
    }
    if (parsed && parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      warnings.push("CI_CACHE_URL must be http(s)");
      parsed = null;
    }
    if (!key.startsWith("rk_")) warnings.push("CI_CACHE_STATS_KEY doesn't start with rk_: /v1/stats only accepts stats keys");
    if (parsed) worker = { baseUrl: parsed.origin + parsed.pathname.replace(/\/+$/u, ""), statsKey: key };
  }

  const interval = Number(env.POLL_INTERVAL_SECONDS ?? 300);
  const pollIntervalSeconds = Number.isFinite(interval) ? Math.max(MIN_INTERVAL, Math.round(interval)) : 300;
  const port = Number(env.PORT ?? 4280);

  return {
    demo,
    worker,
    pollIntervalSeconds,
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 4280,
    // No login in front of it: listen on loopback unless told otherwise (Docker sets HOST).
    host: env.HOST?.trim() || "127.0.0.1",
    // Demo data never mixes with real snapshots.
    dbPath: env.DB_PATH?.trim() || resolve(ROOT, "data", demo ? "demo.sqlite" : "dashboard.sqlite"),
    staticDir: resolve(ROOT, "dist"),
    warnings,
  };
}
