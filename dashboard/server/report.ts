// Turns stored snapshots into the two API answers. The KPIs come from the latest poll of the
// selected range (the Worker's own aggregate); the trend and the deltas come from history.

import type { DatabaseSync } from "node:sqlite";

import {
  ALL,
  latestBranches,
  latestSnapshots,
  latestStorage,
  trendRows,
  type SnapshotRow,
  type StoredBranch,
  type StoredStorage,
} from "./db.ts";
import {
  costsOf,
  hitSplit,
  isBranchReuseEligible,
  isProtocolReuseEligible,
  relativeChange,
  reuseOf,
  sumCounters,
} from "./metrics.ts";
import { emptyCounters } from "./parse.ts";
import {
  KINDS,
  KNOWN_PROTOCOLS,
  TIERS,
  type Alert,
  type Counters,
  type Delta,
  type Kind,
  type OverviewResponse,
  type Protocol,
  type ProtocolSummary,
  type Range,
  type RepoDetailResponse,
  type RepoSummary,
  type SyncState,
  type Tier,
  type TrendPoint,
} from "./types.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

interface RepoRows {
  repoId: number;
  repoName: string | null;
  totals: Counters;
  byProtocol: Map<Protocol, Counters>;
  byTier: Map<string, Counters>;
  byKind: Map<string, Counters>;
}

function groupByRepo(rows: SnapshotRow[]): Map<number, RepoRows> {
  const repos = new Map<number, RepoRows>();
  for (const r of rows) {
    let repo = repos.get(r.repoId);
    if (!repo) {
      repo = { repoId: r.repoId, repoName: r.repoName, totals: emptyCounters(), byProtocol: new Map(), byTier: new Map(), byKind: new Map() };
      repos.set(r.repoId, repo);
    }
    repo.repoName ??= r.repoName;
    if (r.protocol === ALL && r.tier === ALL && r.kind === ALL) repo.totals = r.counters;
    else if (r.protocol !== ALL) repo.byProtocol.set(r.protocol, r.counters);
    else if (r.tier !== ALL) repo.byTier.set(r.tier, r.counters);
    else if (r.kind !== ALL) repo.byKind.set(r.kind, r.counters);
  }
  return repos;
}

function hasTraffic(c: Counters): boolean {
  return c.hits + c.misses + c.writes > 0;
}

function protocolOrder(a: Protocol, b: Protocol): number {
  const ia = (KNOWN_PROTOCOLS as readonly string[]).indexOf(a);
  const ib = (KNOWN_PROTOCOLS as readonly string[]).indexOf(b);
  if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  return a.localeCompare(b);
}

function storageBytesOf(storage: StoredStorage[]): number | null {
  if (storage.length === 0) return null;
  const billed = storage[0]!.bucketBilledBytes;
  return billed ?? storage.reduce((sum, s) => sum + s.mainBytes + s.ramaBytes, 0);
}

function summarizeProtocols(repos: RepoRows[], branches: StoredBranch[], storage: StoredStorage[]): ProtocolSummary[] {
  const counters = new Map<Protocol, Counters[]>();
  for (const repo of repos) {
    for (const [p, c] of repo.byProtocol) {
      if (!hasTraffic(c)) continue;
      counters.set(p, [...(counters.get(p) ?? []), c]);
    }
  }
  const reuse = new Map<Protocol, { writes: number; clampedHits: number }>();
  for (const b of branches) {
    if (!isBranchReuseEligible(b)) continue;
    for (const [p, r] of Object.entries(b.byProtocol ?? {})) {
      if (!isProtocolReuseEligible(b, r) || r.sandboxWrites <= 0) continue;
      const acc = reuse.get(p) ?? { writes: 0, clampedHits: 0 };
      acc.writes += r.sandboxWrites;
      acc.clampedHits += Math.min(r.sandboxWrites, r.ciHitsOnSandboxObjects);
      reuse.set(p, acc);
    }
  }
  const stored = new Map<Protocol, number>();
  for (const s of storage) {
    for (const [p, v] of Object.entries(s.byProtocol)) stored.set(p, (stored.get(p) ?? 0) + v.bytes);
  }
  return [...counters.keys()].sort(protocolOrder).map((protocol) => {
    const total = sumCounters(counters.get(protocol)!);
    const r = reuse.get(protocol);
    return {
      protocol,
      counters: total,
      hit: hitSplit(total),
      reuse: r && r.writes > 0 ? r.clampedHits / r.writes : null,
      storageBytes: stored.has(protocol) ? stored.get(protocol)! : null,
    };
  });
}

interface TrendWindow {
  points: TrendPoint[];
  previous: Counters | null;
}

/** The trend of a range plus the totals of the period before it, for the deltas. */
function trendWindow(db: DatabaseSync, range: Range, now: number, repoId?: number): TrendWindow {
  const hourly = range === "24h";
  const bucketMs = hourly ? HOUR : DAY;
  const count = hourly ? 24 : range === "7d" ? 7 : 30;
  const lastBucket = Math.floor(now / bucketMs) * bucketMs;
  const firstBucket = lastBucket - (count - 1) * bucketMs;
  const previousFirst = firstBucket - count * bucketMs;
  const rows = trendRows(db, hourly ? "1h" : "24h", previousFirst, repoId);

  const byBucket = new Map<number, TrendPoint>();
  const previousBuckets = new Set<number>();
  const previous: Counters[] = [];
  for (const row of rows) {
    if (row.bucket < firstBucket) {
      if (row.protocol === ALL) {
        previous.push(row.counters);
        previousBuckets.add(row.bucket);
      }
      continue;
    }
    let point = byBucket.get(row.bucket);
    if (!point) {
      point = { t: new Date(row.bucket).toISOString(), timeSavedMs: 0, bytesRead: 0, hits: 0, misses: 0, byProtocol: {} };
      byBucket.set(row.bucket, point);
    }
    if (row.protocol === ALL) {
      point.timeSavedMs = row.counters.timeSavedMs;
      point.bytesRead = row.counters.bytesRead;
      point.hits = row.counters.hits;
      point.misses = row.counters.misses;
    } else {
      point.byProtocol[row.protocol] = { timeSavedMs: row.counters.timeSavedMs, bytesRead: row.counters.bytesRead };
    }
  }
  const points = [...byBucket.entries()].sort(([a], [b]) => a - b).map(([, p]) => p);
  // A delta needs the whole previous period, or it compares a full week with half of one.
  const complete = previousBuckets.size >= count;
  return { points, previous: complete ? sumCounters(previous) : null };
}

function deltaOf(window: TrendWindow): Delta {
  if (!window.previous) return { timeSavedMs: null, hitRate: null, bytesRead: null };
  const now = sumCounters(
    window.points.map((p) => ({ ...emptyCounters(), hits: p.hits, misses: p.misses, timeSavedMs: p.timeSavedMs, bytesRead: p.bytesRead })),
  );
  const rateNow = hitSplit(now).rate;
  const ratePrev = hitSplit(window.previous).rate;
  return {
    timeSavedMs: relativeChange(now.timeSavedMs, window.previous.timeSavedMs),
    bytesRead: relativeChange(now.bytesRead, window.previous.bytesRead),
    hitRate: rateNow !== null && ratePrev !== null ? rateNow - ratePrev : null,
  };
}

function alertsOf(branches: StoredBranch[], names: Map<number, string | null>): Alert[] {
  return branches
    .filter((b) => b.reuseAlert && isBranchReuseEligible(b))
    .map((b) => {
      const diff = b.fingerprintDiff ?? [];
      return {
        repoId: b.repoId,
        repo: names.get(b.repoId) ?? null,
        branch: b.branch,
        sandboxWrites: b.sandboxWrites,
        ciReads: b.ciReads,
        protocols: Object.entries(b.byProtocol ?? {})
          .filter(([, r]) => r.reuseAlert && isProtocolReuseEligible(b, r))
          .map(([protocol, r]) => ({ protocol, sandboxWrites: r.sandboxWrites }))
          .sort((x, y) => y.sandboxWrites - x.sandboxWrites || protocolOrder(x.protocol, y.protocol)),
        firstKeyDiff: diff.find((d) => d.class === "KEY") ?? diff[0] ?? null,
      };
    });
}

export function buildOverview(db: DatabaseSync, range: Range, state: SyncState, now = Date.now()): OverviewResponse {
  const rows = latestSnapshots(db, range);
  const repos = [...groupByRepo(rows).values()];
  const branches = latestBranches(db, range);
  const storage = latestStorage(db);
  const storageByRepo = new Map(storage.map((s) => [s.repoId, s]));
  const names = new Map(repos.map((r) => [r.repoId, r.repoName]));

  const totals = sumCounters(repos.map((r) => r.totals));
  const window = trendWindow(db, range, now);

  const summaries: RepoSummary[] = repos.map((repo) => {
    const own = branches.filter((b) => b.repoId === repo.repoId);
    const reuse = reuseOf(own);
    const s = storageByRepo.get(repo.repoId);
    return {
      repoId: repo.repoId,
      repo: repo.repoName,
      protocols: [...repo.byProtocol.entries()].filter(([, c]) => hasTraffic(c)).map(([p]) => p).sort(protocolOrder),
      totals: repo.totals,
      hit: hitSplit(repo.totals),
      reuse,
      storage: s ? { mainBytes: s.mainBytes, ramaBytes: s.ramaBytes, source: s.source } : null,
      reuseAlerts: reuse.alerts,
    };
  });
  summaries.sort((a, b) => b.totals.timeSavedMs - a.totals.timeSavedMs || a.repoId - b.repoId);

  return {
    ...state,
    range,
    hasData: rows.length > 0,
    totals,
    hit: hitSplit(totals),
    reuse: reuseOf(branches),
    // One poll's storage rows share the answer's source.
    costs: costsOf(totals, storageBytesOf(storage), storage[0]?.source ?? null, range),
    delta: deltaOf(window),
    trend: window.points,
    protocols: summarizeProtocols(repos, branches, storage),
    repos: summaries,
    alerts: alertsOf(branches, names),
  };
}

export function buildRepoDetail(
  db: DatabaseSync,
  repoId: number,
  range: Range,
  state: SyncState,
  reuseAlertMinWrites: number | null,
  now = Date.now(),
): RepoDetailResponse | null {
  const repo = groupByRepo(latestSnapshots(db, range, repoId)).get(repoId);
  const storage = latestStorage(db).find((s) => s.repoId === repoId) ?? null;
  const name = repo?.repoName ?? storage?.repoName ?? knownName(db, repoId);
  if (name === undefined) return null;

  const branches = latestBranches(db, range, repoId);
  const rows: RepoRows = repo ?? { repoId, repoName: name, totals: emptyCounters(), byProtocol: new Map(), byTier: new Map(), byKind: new Map() };
  const window = trendWindow(db, range, now, repoId);

  return {
    ...state,
    range,
    repoId,
    repo: name,
    totals: rows.totals,
    hit: hitSplit(rows.totals),
    reuse: reuseOf(branches),
    byTier: Object.fromEntries(TIERS.map((t) => [t, rows.byTier.get(t) ?? emptyCounters()])) as Record<Tier, Counters>,
    byKind: Object.fromEntries(KINDS.map((k) => [k, rows.byKind.get(k) ?? emptyCounters()])) as Record<Kind, Counters>,
    protocols: summarizeProtocols([rows], branches, storage ? [storage] : []),
    branches: branches.map(({ repoId: _repoId, ...b }) => b),
    reuseAlertMinWrites,
    storage: storage
      ? {
          source: storage.source,
          mainBytes: storage.mainBytes,
          ramaBytes: storage.ramaBytes,
          totalObjects: storage.totalObjects,
          activeBranches: storage.activeBranches,
          byProtocol: storage.byProtocol,
        }
      : null,
    trend: window.points,
    delta: deltaOf(window),
  };
}

/** The repo's name from any stored snapshot; undefined if the repo was never seen. */
function knownName(db: DatabaseSync, repoId: number): string | null | undefined {
  const row = db
    .prepare(`SELECT repo_name FROM snapshots WHERE repo_id = ? ORDER BY repo_name IS NULL, captured_at DESC LIMIT 1`)
    .get(repoId) as { repo_name: string | null } | undefined;
  return row ? row.repo_name : undefined;
}
