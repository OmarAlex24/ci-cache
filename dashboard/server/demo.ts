// DEMO_MODE: 14 days of plausible history for five repos, written through the same tables
// and the same rules as the poller (1h snapshots per hour, 24h per day, 7d/30d at "now").
// Deterministic (seeded PRNG) apart from the clock, so screenshots are stable.

import type { DatabaseSync } from "node:sqlite";

import {
  clearAll,
  insertBranch,
  insertSnapshot,
  insertStorage,
  insertSyncRun,
  transaction,
  type StoredRange,
} from "./db.ts";
import { addCounters, GB } from "./metrics.ts";
import { emptyCounters } from "./parse.ts";
import type { BranchProtocolReuse, BranchRow, Counters, FingerprintDiffEntry, Kind, Protocol, Tier } from "./types.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const HISTORY_DAYS = 14;
const MB = 1e6;
export const DEMO_REUSE_ALERT_MIN_WRITES = 20;

interface ProtocolModel {
  readsPerHour: number;
  hitRate: number;
  bytesPerHit: number;
  /**
   * Only Turbo: the Worker stores Turbo's x-artifact-duration with each artifact and adds it
   * up on hits. sccache, Go and archive requests carry no duration, so they record 0.
   */
  savedMsPerHit: number;
  /** Share of the repo's stored bytes. */
  storageShare: number;
}

interface DemoBranch {
  branch: string;
  sandboxWrites: number;
  ciReads: number;
  ciHits: number;
  ciHitsOnSandboxObjects: number;
  /** Ranges the branch had traffic in. */
  ranges: StoredRange[];
  /**
   * Protocols whose cache keys differ between the sandbox and CI: CI hits none of their
   * sandbox objects, and the other protocols account for all of ciHitsOnSandboxObjects.
   */
  stalled?: Protocol[];
  fingerprintDiff?: FingerprintDiffEntry[];
}

interface RepoModel {
  repoId: number;
  repo: string;
  protocols: Record<Protocol, ProtocolModel>;
  mainGb: number;
  ramaGb: number;
  objects: number;
  branches: DemoBranch[];
}

const ALL_RANGES: StoredRange[] = ["24h", "7d", "30d"];
const OLDER: StoredRange[] = ["30d"];
const WEEK: StoredRange[] = ["7d", "30d"];

export const DEMO_REPOS: RepoModel[] = [
  {
    repoId: 873214561,
    repo: "OmarAlex24/horizon-stack",
    protocols: {
      turbo: { readsPerHour: 150, hitRate: 0.92, bytesPerHit: 5.1 * MB, savedMsPerHit: 2_060, storageShare: 0.24 },
      sccache: { readsPerHour: 980, hitRate: 0.965, bytesPerHit: 1.72 * MB, savedMsPerHit: 0, storageShare: 0.76 },
    },
    mainGb: 4.9,
    ramaGb: 2.5,
    objects: 41_820,
    branches: [
      { branch: "agent/rust-1.95-workspace", sandboxWrites: 1355, ciReads: 1840, ciHits: 1792, ciHitsOnSandboxObjects: 1302, ranges: ALL_RANGES },
      { branch: "feat/turbo-remote-only", sandboxWrites: 412, ciReads: 960, ciHits: 905, ciHitsOnSandboxObjects: 371, ranges: WEEK },
      { branch: "fix/flaky-e2e", sandboxWrites: 88, ciReads: 410, ciHits: 398, ciHitsOnSandboxObjects: 71, ranges: OLDER },
    ],
  },
  {
    repoId: 902117384,
    repo: "OmarAlex24/webservice_panel",
    protocols: {
      turbo: { readsPerHour: 95, hitRate: 0.89, bytesPerHit: 3.82 * MB, savedMsPerHit: 1_600, storageShare: 0.31 },
      archive: { readsPerHour: 7, hitRate: 0.95, bytesPerHit: 390 * MB, savedMsPerHit: 0, storageShare: 0.69 },
    },
    mainGb: 2.8,
    ramaGb: 0.8,
    objects: 9_312,
    branches: [
      { branch: "feat/billing-panel", sandboxWrites: 296, ciReads: 530, ciHits: 488, ciHitsOnSandboxObjects: 247, ranges: ALL_RANGES },
      { branch: "agent/playwright-1.60", sandboxWrites: 64, ciReads: 120, ciHits: 117, ciHitsOnSandboxObjects: 58, ranges: WEEK },
    ],
  },
  {
    repoId: 915530072,
    repo: "OmarAlex24/zumith-v2",
    protocols: {
      go: { readsPerHour: 420, hitRate: 0.9, bytesPerHit: 0.68 * MB, savedMsPerHit: 0, storageShare: 0.58 },
      turbo: { readsPerHour: 62, hitRate: 0.9, bytesPerHit: 2.92 * MB, savedMsPerHit: 1_400, storageShare: 0.42 },
    },
    mainGb: 1.5,
    ramaGb: 0.6,
    objects: 27_455,
    branches: [
      { branch: "agent/go-workspaces", sandboxWrites: 2210, ciReads: 3100, ciHits: 2890, ciHitsOnSandboxObjects: 1985, ranges: ALL_RANGES },
      { branch: "chore/deps-nov", sandboxWrites: 540, ciReads: 900, ciHits: 812, ciHitsOnSandboxObjects: 455, ranges: OLDER },
    ],
  },
  {
    repoId: 926004819,
    repo: "OmarAlex24/atlas",
    protocols: {
      go: { readsPerHour: 270, hitRate: 0.86, bytesPerHit: 0.83 * MB, savedMsPerHit: 0, storageShare: 0.34 },
      archive: { readsPerHour: 5, hitRate: 0.93, bytesPerHit: 457.5 * MB, savedMsPerHit: 0, storageShare: 0.66 },
    },
    mainGb: 2.6,
    ramaGb: 1.3,
    objects: 15_706,
    branches: [
      {
        // The sandbox builds with another Go and GOFLAGS: CI reuses none of Go's objects,
        // while the archives (keyed on lockfiles) still hit.
        branch: "feat/duckdb-ingest",
        sandboxWrites: 1284,
        ciReads: 1410,
        ciHits: 702,
        ciHitsOnSandboxObjects: 13,
        ranges: ALL_RANGES,
        stalled: ["go"],
        // Classes as src/fingerprint/diff.ts assigns them with GOCACHEPROG active in CI.
        fingerprintDiff: [
          { class: "KEY", item: "go|go", sandbox: "go1.23.4", ci: "go1.27.4" },
          { class: "KEY", item: "go|GOFLAGS", sandbox: "-mod=mod -trimpath", ci: "-mod=readonly -trimpath" },
          { class: "info", item: "machine|vCPU / RAM", sandbox: "8 / 31.3 GB", ci: "4 / 15.6 GB" },
        ],
      },
      { branch: "agent/arrow-export", sandboxWrites: 610, ciReads: 780, ciHits: 731, ciHitsOnSandboxObjects: 588, ranges: WEEK },
    ],
  },
  {
    repoId: 931772260,
    repo: "OmarAlex24/klav",
    protocols: {
      sccache: { readsPerHour: 540, hitRate: 0.955, bytesPerHit: 1.42 * MB, savedMsPerHit: 0, storageShare: 0.83 },
      turbo: { readsPerHour: 42, hitRate: 0.93, bytesPerHit: 2.4 * MB, savedMsPerHit: 1_130, storageShare: 0.17 },
    },
    mainGb: 0.9,
    ramaGb: 0.3,
    objects: 8_940,
    branches: [
      { branch: "agent/vault-sync", sandboxWrites: 820, ciReads: 1100, ciHits: 1063, ciHitsOnSandboxObjects: 774, ranges: ALL_RANGES },
      { branch: "feat/totp-import", sandboxWrites: 150, ciReads: 260, ciHits: 249, ciHitsOnSandboxObjects: 139, ranges: WEEK },
    ],
  },
];

/** Where reads come from: CI on main, scheduled main-ro runs, PR CI and agents' sandboxes. */
const CELLS: { tier: Tier; kind: Kind; share: number; hitRateDelta: number; fromMain: number; writes: boolean }[] = [
  { tier: "main", kind: "ci", share: 0.22, hitRateDelta: 0.01, fromMain: 0, writes: true },
  { tier: "main-ro", kind: "ci", share: 0.06, hitRateDelta: 0.02, fromMain: 0, writes: false },
  { tier: "rama", kind: "ci", share: 0.47, hitRateDelta: -0.01, fromMain: 0.58, writes: true },
  { tier: "rama", kind: "sandbox", share: 0.25, hitRateDelta: -0.05, fromMain: 0.71, writes: true },
];

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roundish(value: number, rand: () => number): number {
  const floor = Math.floor(value);
  return floor + (rand() < value - floor ? 1 : 0);
}

/** Builds and agents follow the working day (UTC), with a floor for nightly agents. */
function activity(t: number, rand: () => number): number {
  const date = new Date(t);
  const hour = date.getUTCHours();
  const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6;
  const day = hour >= 7 && hour <= 22 ? Math.sin((Math.PI * (hour - 7)) / 15) : 0;
  return (0.28 + 0.9 * Math.max(0, day)) * (weekend ? 0.45 : 1) * (0.82 + rand() * 0.36);
}

type CellCounters = { tier: Tier; kind: Kind; counters: Counters };
/** hours[repo][protocol] → one entry per hour, each split in the four cells. */
type History = Map<number, Map<Protocol, { t: number; cells: CellCounters[] }[]>>;

function buildHistory(now: number): History {
  const rand = mulberry32(0xc1cac4e);
  // Each record is one hour of traffic, [t, t + 1 h); the last one ends at "now".
  const first = now - HISTORY_DAYS * 24 * HOUR;
  const history: History = new Map();
  for (const repo of DEMO_REPOS) {
    const perProtocol = new Map<Protocol, { t: number; cells: CellCounters[] }[]>();
    for (const [protocol, model] of Object.entries(repo.protocols)) {
      const hours: { t: number; cells: CellCounters[] }[] = [];
      for (let t = first; t < now; t += HOUR) {
        const age = (now - t) / DAY;
        const growth = 1 + 0.025 * (HISTORY_DAYS - age); // adoption grows over the two weeks
        const reads = model.readsPerHour * activity(t, rand) * growth;
        const cells = CELLS.map((cell) => {
          // Stochastic rounding: a few archive reads an hour still miss now and then.
          const cellReads = roundish(reads * cell.share, rand);
          const rate = Math.min(0.995, model.hitRate + cell.hitRateDelta + (rand() - 0.5) * 0.02);
          const misses = Math.min(cellReads, roundish(cellReads * (1 - rate), rand));
          const hits = cellReads - misses;
          const writes = cell.writes ? roundish(misses * 0.97, rand) : 0;
          const bytesPerHit = model.bytesPerHit * (0.9 + rand() * 0.2);
          return {
            tier: cell.tier,
            kind: cell.kind,
            counters: {
              hits,
              hitsFromMain: Math.round(hits * cell.fromMain),
              misses,
              writes,
              bytesRead: Math.round(hits * bytesPerHit),
              bytesWritten: Math.round(writes * bytesPerHit),
              timeSavedMs: Math.round(hits * model.savedMsPerHit * (0.85 + rand() * 0.3)),
            },
          };
        });
        hours.push({ t, cells });
      }
      perProtocol.set(protocol, hours);
    }
    history.set(repo.repoId, perProtocol);
  }
  return history;
}

/** Counters of one repo over [from, to), split the three ways the Worker reports them. */
function windowOf(history: History, repoId: number, from: number, to: number) {
  const byProtocol = new Map<Protocol, Counters>();
  const byTier = new Map<string, Counters>();
  const byKind = new Map<string, Counters>();
  let totals = emptyCounters();
  for (const [protocol, hours] of history.get(repoId) ?? []) {
    let protocolTotal = emptyCounters();
    for (const hour of hours) {
      if (hour.t < from || hour.t >= to) continue;
      for (const cell of hour.cells) {
        protocolTotal = addCounters(protocolTotal, cell.counters);
        byTier.set(cell.tier, addCounters(byTier.get(cell.tier) ?? emptyCounters(), cell.counters));
        byKind.set(cell.kind, addCounters(byKind.get(cell.kind) ?? emptyCounters(), cell.counters));
      }
    }
    byProtocol.set(protocol, protocolTotal);
    totals = addCounters(totals, protocolTotal);
  }
  return { totals, byProtocol, byTier, byKind };
}

function insertWindow(db: DatabaseSync, history: History, range: StoredRange, capturedAt: number, from: number, to: number) {
  for (const repo of DEMO_REPOS) {
    const w = windowOf(history, repo.repoId, from, to);
    const base = { capturedAt, range, repoId: repo.repoId, repoName: repo.repo };
    insertSnapshot(db, { ...base, counters: w.totals });
    for (const [tier, counters] of w.byTier) insertSnapshot(db, { ...base, tier, counters });
    for (const [kind, counters] of w.byKind) insertSnapshot(db, { ...base, kind, counters });
    for (const [protocol, counters] of w.byProtocol) insertSnapshot(db, { ...base, protocol, counters });
  }
}

const RANGE_SCALE: Record<string, number> = { "24h": 0.16, "7d": 0.62, "30d": 1 };

/** A branch's row as /v1/stats/branches builds it: counts per protocol, alerts per protocol, totals summed. */
function branchRow(repo: RepoModel, b: DemoBranch, range: StoredRange): BranchRow {
  const scale = RANGE_SCALE[range] ?? 1;
  const s = (n: number) => Math.round(n * scale);
  const protocols = Object.entries(repo.protocols);
  // Object counts follow read volume, not bytes: archives are few and large.
  const readsPerHour = protocols.reduce((sum, [, m]) => sum + m.readsPerHour, 0);
  const share = (m: ProtocolModel) => m.readsPerHour / readsPerHour;
  const stalled = new Set(b.stalled ?? []);
  const reusedShare = protocols.reduce((sum, [p, m]) => sum + (stalled.has(p) ? 0 : share(m)), 0);
  const byProtocol: Record<Protocol, BranchProtocolReuse> = Object.fromEntries(
    protocols.map(([p, m]) => {
      const sandboxWrites = s(b.sandboxWrites * share(m));
      const ciHitsOnSandboxObjects = stalled.has(p) ? 0 : s((b.ciHitsOnSandboxObjects * share(m)) / reusedShare);
      const reuseAlert = sandboxWrites >= DEMO_REUSE_ALERT_MIN_WRITES && ciHitsOnSandboxObjects === 0;
      return [p, { sandboxWrites, ciReads: s(b.ciReads * share(m)), ciHits: s(b.ciHits * share(m)), ciHitsOnSandboxObjects, reuseAlert }];
    }),
  );
  const rows = Object.values(byProtocol);
  const total = (key: "sandboxWrites" | "ciReads" | "ciHits" | "ciHitsOnSandboxObjects") => rows.reduce((sum, r) => sum + r[key], 0);
  return {
    branch: b.branch,
    sandboxWrites: total("sandboxWrites"),
    ciReads: total("ciReads"),
    ciHits: total("ciHits"),
    ciHitsOnSandboxObjects: total("ciHitsOnSandboxObjects"),
    // One reused protocol must not hide another that CI never reuses.
    reuseAlert: rows.some((r) => r.reuseAlert),
    byProtocol,
    fingerprintDiff: b.fingerprintDiff ?? null,
  };
}

export function seedDemo(db: DatabaseSync, now = Date.now()): void {
  const history = buildHistory(now);
  const currentHour = Math.floor(now / HOUR) * HOUR;
  const today = Math.floor(now / DAY) * DAY;

  transaction(db, () => {
    clearAll(db);
    // 1h: one poll at the end of each of the last 48 hours (the current one at "now").
    for (let i = 47; i >= 0; i--) {
      const start = currentHour - i * HOUR;
      const capturedAt = i === 0 ? now : start + HOUR - 60_000;
      insertWindow(db, history, "1h", capturedAt, capturedAt - HOUR, capturedAt);
    }
    // 24h: the last poll of each UTC day (today's at "now").
    for (let d = HISTORY_DAYS - 1; d >= 0; d--) {
      const capturedAt = d === 0 ? now : today - d * DAY + DAY - 5 * 60_000;
      insertWindow(db, history, "24h", capturedAt, capturedAt - DAY, capturedAt);
    }
    insertWindow(db, history, "7d", now, now - 7 * DAY, now + 1);
    insertWindow(db, history, "30d", now, now - 30 * DAY, now + 1);

    for (const repo of DEMO_REPOS) {
      for (const range of ALL_RANGES) {
        for (const b of repo.branches) {
          if (b.ranges.includes(range)) insertBranch(db, now, range, repo.repoId, branchRow(repo, b, range));
        }
      }
      const total = (repo.mainGb + repo.ramaGb) * GB;
      insertStorage(
        db,
        now,
        {
          repoId: repo.repoId,
          repo: repo.repo,
          source: "r2_snapshot",
          mainBytes: repo.mainGb * GB,
          ramaBytes: repo.ramaGb * GB,
          totalObjects: repo.objects,
          activeBranches: repo.branches.filter((b) => b.ranges.includes("7d")).length,
          byProtocol: Object.fromEntries(
            Object.entries(repo.protocols).map(([p, m]) => [p, { bytes: Math.round(total * m.storageShare), objects: Math.round(repo.objects * m.storageShare) }]),
          ),
        },
        // Billed bytes include R2's per-object metadata overhead.
        DEMO_REPOS.reduce((sum, r) => sum + (r.mainGb + r.ramaGb) * GB, 0) * 1.004,
      );
    }
    insertSyncRun(db, { finishedAt: now, ok: true, error: null, storageAvailable: true, reuseAlertMinWrites: DEMO_REUSE_ALERT_MIN_WRITES });
  });
}

/** POST /api/sync in demo mode: nothing to fetch, just a fresh timestamp. */
export function touchDemo(db: DatabaseSync, now = Date.now()): void {
  insertSyncRun(db, { finishedAt: now, ok: true, error: null, storageAvailable: true, reuseAlertMinWrites: DEMO_REUSE_ALERT_MIN_WRITES });
}
