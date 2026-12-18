import { Hono, type Context } from "hono";

import { readConfig } from "../config.ts";
import { branchKey } from "../crypto.ts";
import type { Env } from "../env.ts";
import { badRequest, forbidden } from "../errors.ts";
import { diffFingerprints } from "../fingerprint/diff.ts";
import { sandboxRepoNames } from "../session/keys.ts";
import type { SessionKind } from "../session/token.ts";
import { STORAGE_SNAPSHOT_KEY } from "../storage/maintenance.ts";
import { sharedPoolKey, type Protocol } from "../storage/tiers.ts";
import type { AppEnv } from "../types.ts";
import type { AnalyticsClient } from "./analytics.ts";
import { requireStatsKey } from "./auth.ts";
import {
  branchesSql,
  DEFAULT_RANGE,
  isProtocol,
  isRange,
  isSessionKind,
  isTimeseriesBucket,
  RANGE_MS,
  shapeBranches,
  shapeStats,
  shapeTimeseries,
  statsSql,
  summarizeBranchOrphans,
  timeseriesCountsSql,
  timeseriesLatencySql,
  type Range,
  type TimeseriesBucketUnit,
} from "./queries.ts";
import { repoBranchesSql, reposSql, shapeRepos } from "./repos.ts";
import { filterStorageRepos, parseStorageSnapshot, shapeStorageEstimate, storageWritesSql } from "./storage.ts";

const REPO_ID = /^[1-9][0-9]{0,15}$/u;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/u;
const MAX_TIMESERIES_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const CLOCK_GRACE_MS = 60 * 1000;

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

function parseIsoTimestamp(raw: string, name: string): Date {
  if (!ISO_TIMESTAMP.test(raw)) throw badRequest(`${name} must be an ISO 8601 timestamp`);
  const parsed = new Date(raw.length === 10 ? `${raw}T00:00:00Z` : raw);
  if (Number.isNaN(parsed.getTime())) throw badRequest(`${name} must be a valid ISO 8601 timestamp`);
  return parsed;
}

function readTimeseriesParams(c: Context<AppEnv>): {
  repoId: number;
  range: Range;
  bucket: TimeseriesBucketUnit;
  from: Date | undefined;
  to: Date | undefined;
  protocol: Protocol | undefined;
  kind: SessionKind | undefined;
} {
  const { repoId, range } = readParams(c);
  const protocolRaw = c.req.query("protocol");
  let protocol: Protocol | undefined;
  if (protocolRaw !== undefined && protocolRaw !== "") {
    if (!isProtocol(protocolRaw)) throw badRequest("protocol must be turbo, sccache, go or archive");
    protocol = protocolRaw;
  }
  const kindRaw = c.req.query("kind");
  let kind: SessionKind | undefined;
  if (kindRaw !== undefined && kindRaw !== "") {
    if (!isSessionKind(kindRaw)) throw badRequest("kind must be ci or sandbox");
    kind = kindRaw;
  }
  const fromRaw = c.req.query("from");
  const toRaw = c.req.query("to");
  let from: Date | undefined;
  let to: Date | undefined;
  const nowMs = Date.now();
  if ((fromRaw !== undefined && fromRaw !== "") || (toRaw !== undefined && toRaw !== "")) {
    to = toRaw !== undefined && toRaw !== "" ? parseIsoTimestamp(toRaw, "to") : new Date(nowMs);
    from =
      fromRaw !== undefined && fromRaw !== ""
        ? parseIsoTimestamp(fromRaw, "from")
        : new Date(to.getTime() - RANGE_MS[range]);
    if (from.getTime() >= to.getTime()) throw badRequest("from must be earlier than to");
    if (to.getTime() - from.getTime() > MAX_TIMESERIES_WINDOW_MS) {
      throw badRequest("from/to span cannot exceed 90 days");
    }
    if (from.getTime() < nowMs - MAX_TIMESERIES_WINDOW_MS - CLOCK_GRACE_MS) {
      throw badRequest("from must be within the last 90 days");
    }
  }
  const bucketRaw = c.req.query("bucket");
  let bucket: TimeseriesBucketUnit;
  if (bucketRaw !== undefined && bucketRaw !== "") {
    if (!isTimeseriesBucket(bucketRaw)) throw badRequest("bucket must be hour or day");
    bucket = bucketRaw;
  } else if (from && to) {
    bucket = to.getTime() - from.getTime() <= 24 * 60 * 60 * 1000 ? "hour" : "day";
  } else {
    bucket = range === "1h" || range === "24h" ? "hour" : "day";
  }
  return { repoId, range, bucket, from, to, protocol, kind };
}

async function fingerprintText(bucket: R2Bucket, key: string): Promise<string | null> {
  const object = await bucket.get(key);
  return object ? object.text() : null;
}

async function attachFingerprintDiffs(
  env: Env,
  repoId: number,
  branches: ReturnType<typeof shapeBranches>,
  isSharedPoolRepo: boolean,
): Promise<void> {
  // Prioritize full reuse alerts first, then partial reuse alerts (up to 10 total).
  // `unreachable_main` and `no_ci` branches have both flags false and never steal slots.
  const targets = [
    ...branches.filter((branch) => branch.reuseAlert),
    ...branches.filter((branch) => !branch.reuseAlert && branch.partialReuseAlert),
  ].slice(0, 10);
  const sharedSandboxKey = isSharedPoolRepo
    ? `ramas/${repoId}/${await sharedPoolKey()}/fingerprint/sandbox`
    : null;
  await Promise.all(
    targets.map(async (branch) => {
      const key = await branchKey(branch.branch);
      const base = `ramas/${repoId}/${key}/fingerprint`;
      const [branchSandbox, branchCi] = await Promise.all([
        fingerprintText(env.CACHE, `${base}/sandbox`),
        fingerprintText(env.CACHE, `${base}/ci`),
      ]);
      const sandbox = branchSandbox ?? (sharedSandboxKey ? await fingerprintText(env.CACHE, sharedSandboxKey) : null);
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
    const { metricsDataset, reuseAlertMinWrites, mainRefs, sharedRamaRepos } = readConfig(c.env);
    const rows = await deps.analytics(c.env).query(branchesSql(metricsDataset, repoId, range));
    const branches = shapeBranches(rows, reuseAlertMinWrites, mainRefs);
    if (includeDiff) await attachFingerprintDiffs(c.env, repoId, branches, sharedRamaRepos.has(repoId));
    c.header("cache-control", "no-store");
    return c.json({
      repoId,
      range,
      generatedAt: new Date().toISOString(),
      reuseAlertMinWrites,
      orphans: summarizeBranchOrphans(branches),
      branches,
    });
  });

  app.get("/v1/stats/timeseries", async (c) => {
    const params = readTimeseriesParams(c);
    const { metricsDataset } = readConfig(c.env);
    const analytics = deps.analytics(c.env);
    const [countRows, latencyRows] = await Promise.all([
      analytics.query(timeseriesCountsSql(metricsDataset, params)),
      analytics.query(timeseriesLatencySql(metricsDataset, params)),
    ]);
    c.header("cache-control", "no-store");
    return c.json({
      repoId: params.repoId,
      range: params.range,
      bucket: params.bucket,
      from: params.from ? params.from.toISOString() : null,
      to: params.to ? params.to.toISOString() : null,
      protocol: params.protocol ?? null,
      kind: params.kind ?? null,
      generatedAt: new Date().toISOString(),
      buckets: shapeTimeseries(countRows, latencyRows),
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
      return c.json({
        generatedAt: new Date().toISOString(),
        source: "empty",
        bucketBilledBytes: null,
        pruned: { keys: 0, blobs: 0, bytes: 0 },
        repos: [],
      });
    }
    if (allowed?.length === 0) {
      return c.json({
        generatedAt: new Date().toISOString(),
        source: "ae_estimate",
        bucketBilledBytes: null,
        pruned: { keys: 0, blobs: 0, bytes: 0 },
        repos: [],
      });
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
    const { metricsDataset, reuseAlertMinWrites, mainRefs } = readConfig(c.env);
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
      repos: shapeRepos(rows, branchRows, { minWrites: reuseAlertMinWrites, knownNames, mainRefs }),
    });
  });

  return app;
}
