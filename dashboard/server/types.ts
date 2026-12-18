// Shapes shared by the server and the web app. The web app only imports types from here.

export const RANGES = ["24h", "7d", "30d"] as const;
export type Range = (typeof RANGES)[number];

/** Protocols the dashboard knows by name; the Worker may report others, which are kept as-is. */
export const KNOWN_PROTOCOLS = ["turbo", "sccache", "go", "archive"] as const;
export type Protocol = string;

export const TIERS = ["main", "main-ro", "rama"] as const;
export type Tier = (typeof TIERS)[number];

export const KINDS = ["ci", "sandbox"] as const;
export type Kind = (typeof KINDS)[number];

export interface Counters {
  hits: number;
  hitsFromMain: number;
  hitsFromSandbox?: number;
  hitsFromCiBranch?: number;
  misses: number;
  writes: number;
  bytesRead: number;
  bytesReadFromSandbox?: number;
  bytesReadFromMain?: number;
  bytesReadFromCiBranch?: number;
  bytesWritten: number;
  timeSavedMs: number;
  timeSavedFromSandboxMs?: number;
  timeSavedFromMainMs?: number;
  timeSavedFromCiBranchMs?: number;
}

export type ReuseStatus = "unreachable_main" | "no_ci" | "ci_only" | "low_volume" | "alert" | "partial" | "ok";

export interface BranchOrphans {
  mainBranchWrites: number;
  mainBranchBytes: number;
  noCiBranches: number;
  noCiWrites: number;
  noCiBytes: number;
}

export type DiffClass = "KEY" | "check" | "info";

/** One line of `fingerprint-diff.sh`: an input that differs between the sandbox and CI. */
export interface FingerprintDiffEntry {
  class: DiffClass;
  item: string;
  sandbox: string;
  ci: string;
}

/** One protocol on one branch, as /v1/stats/branches reports it. */
export interface BranchProtocolReuse {
  sandboxWrites: number;
  sandboxWriteBytes?: number;
  ciReads: number;
  ciHits: number;
  ciMisses?: number;
  ciHitsFromMain?: number;
  ciHitsFromCiBranch?: number;
  ciHitsOnSandboxObjects: number;
  ciTimeSavedMs?: number;
  ciTimeSavedFromSandboxMs?: number;
  /** This protocol's sandbox wrote at least reuseAlertMinWrites objects and CI hit none of them. */
  reuseAlert: boolean;
  partialReuseAlert?: boolean;
  reuseStatus?: ReuseStatus;
}

export interface BranchRow {
  branch: string;
  sandboxWrites: number;
  sandboxWriteBytes?: number;
  ciReads: number;
  ciHits: number;
  ciMisses?: number;
  ciHitsFromMain?: number;
  ciHitsFromCiBranch?: number;
  ciHitsOnSandboxObjects: number;
  ciTimeSavedMs?: number;
  ciTimeSavedFromSandboxMs?: number;
  reuseAlert: boolean;
  partialReuseAlert?: boolean;
  reuseStatus?: ReuseStatus;
  /** Null on Workers that don't break branches down by protocol. */
  byProtocol: Record<Protocol, BranchProtocolReuse> | null;
  /** Null when the Worker sent no diff (older Worker, or no fingerprints on both sides). */
  fingerprintDiff: FingerprintDiffEntry[] | null;
}

export interface StorageProtocol {
  bytes: number;
  objects: number;
}

/**
 * Where /v1/stats/storage's numbers come from: the storage cron's exact R2 listing, or, until
 * its first run, Analytics Engine write bytes (main/ 30 days, ramas/ 7 days). Null when the
 * Worker didn't say.
 */
export type StorageSource = "r2_snapshot" | "ae_estimate" | "empty";

export interface RepoStorage {
  source: StorageSource | null;
  mainBytes: number;
  ramaBytes: number;
  totalObjects: number;
  activeBranches: number;
  byProtocol: Record<Protocol, StorageProtocol>;
}

export interface HitSplit {
  /** hits / (hits + misses); null with no reads. */
  rate: number | null;
  /** Share of all reads answered by the reader's own tier. */
  own: number;
  /** Share of all reads answered by main/ for a branch. */
  fromMain: number;
  /** Share of all reads that missed. */
  miss: number;
}

export interface Reuse {
  /** ciHitsOnSandboxObjects / sandboxWrites; null when sandboxes wrote nothing. */
  rate: number | null;
  sandboxWrites: number;
  ciHitsOnSandboxObjects: number;
  alerts: number;
}

export interface Costs {
  bytesServed: number;
  /** What serving bytesServed from S3 to the internet would cost per month ($0.09/GB). */
  s3EgressMonthlyUsd: number;
  storageBytes: number | null;
  storageSource: StorageSource | null;
  /** R2 storage past the free 10 GB plus operations past the free tier, per month. */
  r2MonthlyUsd: number | null;
}

export interface TrendPoint {
  /** ISO start of the bucket (an hour for 24h, a UTC day otherwise). */
  t: string;
  timeSavedMs: number;
  bytesRead: number;
  hits: number;
  misses: number;
  byProtocol: Record<Protocol, { timeSavedMs: number; bytesRead: number }>;
}

export interface ProtocolSummary {
  protocol: Protocol;
  counters: Counters;
  hit: HitSplit;
  /** Null when the Worker doesn't break branch reuse down by protocol. */
  reuse: number | null;
  storageBytes: number | null;
}

export interface RepoSummary {
  repoId: number;
  repo: string | null;
  protocols: Protocol[];
  totals: Counters;
  hit: HitSplit;
  reuse: Reuse;
  storage: { mainBytes: number; ramaBytes: number; source: StorageSource | null } | null;
  reuseAlerts: number;
}

export interface Delta {
  /** Change against the previous period of the same length; null without enough history. */
  timeSavedMs: number | null;
  hitRate: number | null;
  bytesRead: number | null;
}

export type Mode = "live" | "demo";

export interface SyncState {
  mode: Mode;
  /** False in live mode when CI_CACHE_URL or CI_CACHE_STATS_KEY is missing. */
  configured: boolean;
  lastSyncedAt: string | null;
  /** The last poll's failure, without the Worker's URL or the key. */
  lastError: string | null;
  /** False when the Worker has no /v1/stats/storage (older deployments). */
  storageAvailable: boolean;
  pollIntervalSeconds: number;
}

export interface Alert {
  repoId: number;
  repo: string | null;
  branch: string;
  sandboxWrites: number;
  ciReads: number;
  /**
   * The protocols whose sandbox objects CI never hit, most writes first. Empty on Workers
   * without a per-protocol breakdown, whose alert means CI hit none of the branch's objects.
   */
  protocols: { protocol: Protocol; sandboxWrites: number }[];
  firstKeyDiff: FingerprintDiffEntry | null;
}

export interface OverviewResponse extends SyncState {
  range: Range;
  hasData: boolean;
  totals: Counters;
  hit: HitSplit;
  reuse: Reuse;
  costs: Costs;
  delta: Delta;
  trend: TrendPoint[];
  protocols: ProtocolSummary[];
  repos: RepoSummary[];
  alerts: Alert[];
}

export interface RepoDetailResponse extends SyncState {
  range: Range;
  repoId: number;
  repo: string | null;
  totals: Counters;
  hit: HitSplit;
  reuse: Reuse;
  byTier: Record<Tier, Counters>;
  byKind: Record<Kind, Counters>;
  protocols: ProtocolSummary[];
  branches: BranchRow[];
  reuseAlertMinWrites: number | null;
  storage: RepoStorage | null;
  trend: TrendPoint[];
  delta: Delta;
}

export interface SyncResponse extends SyncState {
  ok: boolean;
}
