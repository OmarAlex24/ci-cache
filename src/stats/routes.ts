import { Hono, type Context } from "hono";

import { readConfig } from "../config.ts";
import { branchKey } from "../crypto.ts";
import type { Env } from "../env.ts";
import { badRequest, forbidden } from "../errors.ts";
import { diffFingerprints } from "../fingerprint/diff.ts";
import type { AppEnv } from "../types.ts";
import type { AnalyticsClient } from "./analytics.ts";
import { sandboxRepoNames } from "../session/keys.ts";
import { requireStatsKey } from "./auth.ts";
import { branchesSql, DEFAULT_RANGE, isRange, shapeBranches, shapeStats, statsSql, type Range } from "./queries.ts";
import { repoBranchesSql, reposSql, shapeRepos } from "./repos.ts";
import { filterStorageRepos, parseStorageSnapshot, shapeStorageEstimate, storageWritesSql } from "./storage.ts";
import { STORAGE_SNAPSHOT_KEY } from "../storage/maintenance.ts";

const REPO_ID = /^[1-9][0-9]{0,15}$/u;

function readRange(c: Context<AppEnv>): Range {
  const range = c.req.query("range") ?? DEFAULT_RANGE;
  if (!isRange(range)) throw badRequest("range must be 1h, 24h, 7d, 30d or 90d");
  return range;
}

function readParams(c: Context<AppEnv>): { repoId: number; range: Range } {
  const repo = c.req.query("repo");
  if (!repo || !REPO_ID.test(repo) || !Number.isSafeInteger(Number(repo))) {
    throw badRequest("repo must be the numeric repository id");
  }
  const range = readRange(c);
  const repoId = Number(repo);
  const allowed = c.get("statsKey")?.repoIds;
  if (allowed && !allowed.includes(repoId)) throw forbidden("This key cannot see that repository");
  return { repoId, range };
}


function readIncludeDiff(c: Context<AppEnv>): boolean {
  const value = c.req.query("includeDiff");
  if (value === undefined) return false;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw badRequest("includeDiff must be true or false");
}

async function fingerprintText(bucket: R2Bucket, key: string): Promise<string | null> {
  const object = await bucket.get(key);
  return object ? object.text() : null;
}

async function attachFingerprintDiffs(env: Env, repoId: number, branches: Awaited<ReturnType<typeof shapeBranches>>): Promise<void> {
  const alerts = branches.filter((branch) => branch.reuseAlert).slice(0, 10);
  await Promise.all(
    alerts.map(async (branch) => {
      const key = await branchKey(branch.branch);
      const base = `ramas/${repoId}/${key}/fingerprint`;
      const [sandbox, branchCi] = await Promise.all([
        fingerprintText(env.CACHE, `${base}/sandbox`),
        fingerprintText(env.CACHE, `${base}/ci`),
      ]);
      const ci = branchCi ?? (await fingerprintText(env.CACHE, `main/${repoId}/fingerprint/ci`));
      branch.fingerprintDiff = sandbox === null || ci === null ? null : diffFingerprints(sandbox, ci);
    }),
  );
}

export function statsRoutes(deps: { analytics: (env: Env) => AnalyticsClient }) {
  const app = new Hono<AppEnv>();
  app.use("/v1/stats", requireStatsKey);
  app.use("/v1/stats/*", requireStatsKey);

  app.get("/v1/stats", async (c) => {
    const { repoId, range } = readParams(c);
    const { metricsDataset } = readConfig(c.env);
    const rows = await deps.analytics(c.env).query(statsSql(metricsDataset, repoId, range));
    c.header("cache-control", "no-store");
    return c.json({ repoId, range, generatedAt: new Date().toISOString(), ...shapeStats(rows) });
  });

  app.get("/v1/stats/branches", async (c) => {
    const { repoId, range } = readParams(c);
    const includeDiff = readIncludeDiff(c);
    const { metricsDataset, reuseAlertMinWrites } = readConfig(c.env);
    const rows = await deps.analytics(c.env).query(branchesSql(metricsDataset, repoId, range));
    const branches = shapeBranches(rows, reuseAlertMinWrites);
    if (includeDiff) await attachFingerprintDiffs(c.env, repoId, branches);
    c.header("cache-control", "no-store");
    return c.json({
      repoId,
      range,
      generatedAt: new Date().toISOString(),
      reuseAlertMinWrites,
      branches,
    });
  });


  // Exact storage comes from the cron snapshot. Without it, AE write bytes are only an
  // estimate; without AE the answer is intentionally empty, never an error.
  app.get("/v1/stats/storage", async (c) => {
    const allowed = c.get("statsKey")?.repoIds;
    const knownNames = sandboxRepoNames(c.env.SANDBOX_KEYS);
    const object = await c.env.CACHE.get(STORAGE_SNAPSHOT_KEY);
    if (object) {
      const snapshot = parseStorageSnapshot(await object.json().catch(() => null));
      if (snapshot) {
        c.header("cache-control", "no-store");
        return c.json({
          generatedAt: snapshot.generatedAt,
          source: "r2_snapshot",
          bucketBilledBytes: null,
          pruned: snapshot.pruned,
          repos: filterStorageRepos(snapshot.repos, allowed, knownNames),
        });
      }
    }

    c.header("cache-control", "no-store");
    if (!c.env.CF_ACCOUNT_ID || !c.env.CF_API_TOKEN) {
      return c.json({ generatedAt: new Date().toISOString(), source: "empty", bucketBilledBytes: null, pruned: { keys: 0, blobs: 0, bytes: 0 }, repos: [] });
    }
    if (allowed?.length === 0) {
      return c.json({ generatedAt: new Date().toISOString(), source: "ae_estimate", bucketBilledBytes: null, pruned: { keys: 0, blobs: 0, bytes: 0 }, repos: [] });
    }
    const { metricsDataset } = readConfig(c.env);
    const analytics = deps.analytics(c.env);
    const [mainRows, ramaRows] = await Promise.all([
      analytics.query(storageWritesSql(metricsDataset, "main", allowed)),
      analytics.query(storageWritesSql(metricsDataset, "rama", allowed)),
    ]);
    const rows = [
      ...mainRows.map((row) => ({ ...row, tier: "main" })),
      ...ramaRows.map((row) => ({ ...row, tier: "rama" })),
    ];
    return c.json({
      generatedAt: new Date().toISOString(),
      source: "ae_estimate",
      bucketBilledBytes: null,
      pruned: { keys: 0, blobs: 0, bytes: 0 },
      repos: filterStorageRepos(shapeStorageEstimate(rows, knownNames), allowed, knownNames),
    });
  });

  // No ?repo=: a limited key only sees its repos (a filter, not a 403).
  app.get("/v1/stats/repos", async (c) => {
    const range = readRange(c);
    const allowed = c.get("statsKey")?.repoIds;
    const { metricsDataset, reuseAlertMinWrites } = readConfig(c.env);
    const analytics = deps.analytics(c.env);
    const [rows, branchRows] = await Promise.all([
      analytics.query(reposSql(metricsDataset, range, allowed)),
      analytics.query(repoBranchesSql(metricsDataset, range, allowed)),
    ]);
    const knownNames = sandboxRepoNames(c.env.SANDBOX_KEYS);
    c.header("cache-control", "no-store");
    return c.json({
      range,
      generatedAt: new Date().toISOString(),
      reuseAlertMinWrites,
      repos: shapeRepos(rows, branchRows, { minWrites: reuseAlertMinWrites, knownNames }),
    });
  });

  return app;
}
