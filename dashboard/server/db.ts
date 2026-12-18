// SQLite through node:sqlite (Node 24, no native build). One file holds every poll; a row
// is one counter set of one /v1/stats* answer. Dimensions the Worker doesn't cross are
// stored as 'all': byTier rows have protocol = 'all' and kind = 'all', byProtocol rows have
// tier = 'all' and kind = 'all', and the totals row is 'all' everywhere.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import type { BranchRow, Counters, RepoStorage, ReuseStatus, StorageSource } from "./types.ts";

export const ALL = "all";
/** Ranges the poller stores: 1h feeds the hourly trend, 24h the daily trend. */
export type StoredRange = "1h" | "24h" | "7d" | "30d";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY,
  captured_at INTEGER NOT NULL,
  range TEXT NOT NULL,
  repo_id INTEGER NOT NULL,
  repo_name TEXT,
  protocol TEXT NOT NULL DEFAULT 'all',
  tier TEXT NOT NULL DEFAULT 'all',
  kind TEXT NOT NULL DEFAULT 'all',
  hits REAL NOT NULL DEFAULT 0,
  hits_from_main REAL NOT NULL DEFAULT 0,
  misses REAL NOT NULL DEFAULT 0,
  writes REAL NOT NULL DEFAULT 0,
  bytes_read REAL NOT NULL DEFAULT 0,
  bytes_written REAL NOT NULL DEFAULT 0,
  time_saved_ms REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS snapshots_by_range ON snapshots (range, captured_at);
CREATE INDEX IF NOT EXISTS snapshots_by_repo ON snapshots (repo_id, range, captured_at);

CREATE TABLE IF NOT EXISTS storage_snapshots (
  id INTEGER PRIMARY KEY,
  captured_at INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  repo_name TEXT,
  main_bytes REAL NOT NULL DEFAULT 0,
  rama_bytes REAL NOT NULL DEFAULT 0,
  total_objects REAL NOT NULL DEFAULT 0,
  active_branches INTEGER NOT NULL DEFAULT 0,
  by_protocol_json TEXT NOT NULL DEFAULT '{}',
  bucket_billed_bytes REAL,
  source TEXT
);
CREATE INDEX IF NOT EXISTS storage_by_time ON storage_snapshots (captured_at);

CREATE TABLE IF NOT EXISTS branch_snapshots (
  id INTEGER PRIMARY KEY,
  captured_at INTEGER NOT NULL,
  range TEXT NOT NULL,
  repo_id INTEGER NOT NULL,
  branch TEXT NOT NULL,
  sandbox_writes REAL NOT NULL DEFAULT 0,
  ci_reads REAL NOT NULL DEFAULT 0,
  ci_hits REAL NOT NULL DEFAULT 0,
  ci_hits_on_sandbox REAL NOT NULL DEFAULT 0,
  reuse_alert INTEGER NOT NULL DEFAULT 0,
  partial_reuse_alert INTEGER NOT NULL DEFAULT 0,
  reuse_status TEXT,
  protocol_json TEXT,
  fingerprint_diff_json TEXT
);
CREATE INDEX IF NOT EXISTS branches_by_range ON branch_snapshots (range, captured_at, repo_id);

CREATE TABLE IF NOT EXISTS sync_runs (
  id INTEGER PRIMARY KEY,
  finished_at INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  error TEXT,
  storage_available INTEGER NOT NULL DEFAULT 1,
  reuse_alert_min_writes INTEGER
);
`;

export function openDatabase(file: string): DatabaseSync {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  // Files from before newer columns existed: CREATE TABLE IF NOT EXISTS doesn't add columns.
  const storageColumns = db.prepare(`PRAGMA table_info(storage_snapshots)`).all() as { name: string }[];
  if (!storageColumns.some((c) => c.name === "source")) db.exec(`ALTER TABLE storage_snapshots ADD COLUMN source TEXT`);
  const branchColumns = db.prepare(`PRAGMA table_info(branch_snapshots)`).all() as { name: string }[];
  if (!branchColumns.some((c) => c.name === "partial_reuse_alert")) {
    db.exec(`ALTER TABLE branch_snapshots ADD COLUMN partial_reuse_alert INTEGER NOT NULL DEFAULT 0`);
  }
  if (!branchColumns.some((c) => c.name === "reuse_status")) {
    db.exec(`ALTER TABLE branch_snapshots ADD COLUMN reuse_status TEXT`);
  }
  return db;
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function clearAll(db: DatabaseSync): void {
  db.exec("DELETE FROM snapshots; DELETE FROM storage_snapshots; DELETE FROM branch_snapshots; DELETE FROM sync_runs;");
}

// ---- writes ----

export interface SnapshotInput {
  capturedAt: number;
  range: StoredRange;
  repoId: number;
  repoName: string | null;
  protocol?: string;
  tier?: string;
  kind?: string;
  counters: Counters;
}

export function insertSnapshot(db: DatabaseSync, s: SnapshotInput): void {
  db.prepare(
    `INSERT INTO snapshots (captured_at, range, repo_id, repo_name, protocol, tier, kind,
       hits, hits_from_main, misses, writes, bytes_read, bytes_written, time_saved_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    s.capturedAt,
    s.range,
    s.repoId,
    s.repoName,
    s.protocol ?? ALL,
    s.tier ?? ALL,
    s.kind ?? ALL,
    s.counters.hits,
    s.counters.hitsFromMain,
    s.counters.misses,
    s.counters.writes,
    s.counters.bytesRead,
    s.counters.bytesWritten,
    s.counters.timeSavedMs,
  );
}

export function insertBranch(db: DatabaseSync, capturedAt: number, range: StoredRange, repoId: number, b: BranchRow): void {
  db.prepare(
    `INSERT INTO branch_snapshots (captured_at, range, repo_id, branch, sandbox_writes, ci_reads, ci_hits,
       ci_hits_on_sandbox, reuse_alert, partial_reuse_alert, reuse_status, protocol_json, fingerprint_diff_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    capturedAt,
    range,
    repoId,
    b.branch,
    b.sandboxWrites,
    b.ciReads,
    b.ciHits,
    b.ciHitsOnSandboxObjects,
    b.reuseAlert ? 1 : 0,
    b.partialReuseAlert ? 1 : 0,
    b.reuseStatus ?? null,
    b.byProtocol ? JSON.stringify(b.byProtocol) : null,
    b.fingerprintDiff ? JSON.stringify(b.fingerprintDiff) : null,
  );
}

export function insertStorage(
  db: DatabaseSync,
  capturedAt: number,
  repo: RepoStorage & { repoId: number; repo: string | null },
  bucketBilledBytes: number | null,
): void {
  db.prepare(
    `INSERT INTO storage_snapshots (captured_at, repo_id, repo_name, main_bytes, rama_bytes, total_objects,
       active_branches, by_protocol_json, bucket_billed_bytes, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    capturedAt,
    repo.repoId,
    repo.repo,
    repo.mainBytes,
    repo.ramaBytes,
    repo.totalObjects,
    repo.activeBranches,
    JSON.stringify(repo.byProtocol),
    bucketBilledBytes,
    repo.source,
  );
}

export interface SyncRun {
  finishedAt: number;
  ok: boolean;
  error: string | null;
  storageAvailable: boolean;
  reuseAlertMinWrites: number | null;
}

export function insertSyncRun(db: DatabaseSync, run: SyncRun): void {
  db.prepare(
    `INSERT INTO sync_runs (finished_at, ok, error, storage_available, reuse_alert_min_writes) VALUES (?, ?, ?, ?, ?)`,
  ).run(run.finishedAt, run.ok ? 1 : 0, run.error, run.storageAvailable ? 1 : 0, run.reuseAlertMinWrites);
}

/**
 * Keeps the file small: 7d/30d snapshots, branches and storage only matter at their latest
 * poll; 1h snapshots keep the last poll of each hour for 48 h and 24h snapshots the last
 * poll of each UTC day for 62 days (enough for a 30-day trend and its previous period).
 */
export function prune(db: DatabaseSync, now: number): void {
  transaction(db, () => {
    for (const range of ["7d", "30d"]) {
      db.prepare(
        `DELETE FROM snapshots WHERE range = ? AND captured_at < (SELECT MAX(captured_at) FROM snapshots WHERE range = ?)`,
      ).run(range, range);
    }
    compact(db, "1h", HOUR, now - 2 * DAY);
    compact(db, "24h", DAY, now - 62 * DAY);
    db.exec(`DELETE FROM branch_snapshots WHERE captured_at < (SELECT MAX(captured_at) FROM branch_snapshots b WHERE b.range = branch_snapshots.range)`);
    db.exec(`DELETE FROM storage_snapshots WHERE captured_at < (SELECT MAX(captured_at) FROM storage_snapshots)`);
    db.exec(`DELETE FROM sync_runs WHERE id <= (SELECT MAX(id) FROM sync_runs) - 500`);
  });
}

function compact(db: DatabaseSync, range: StoredRange, bucketMs: number, oldest: number): void {
  db.prepare(`DELETE FROM snapshots WHERE range = ? AND captured_at < ?`).run(range, oldest);
  db.prepare(
    `DELETE FROM snapshots WHERE range = ? AND captured_at NOT IN (
       SELECT MAX(captured_at) FROM snapshots WHERE range = ? GROUP BY repo_id, CAST(captured_at / ? AS INTEGER))`,
  ).run(range, range, bucketMs);
}

// ---- reads ----

export interface SnapshotRow {
  capturedAt: number;
  repoId: number;
  repoName: string | null;
  protocol: string;
  tier: string;
  kind: string;
  counters: Counters;
}

interface RawSnapshot {
  captured_at: number;
  repo_id: number;
  repo_name: string | null;
  protocol: string;
  tier: string;
  kind: string;
  hits: number;
  hits_from_main: number;
  misses: number;
  writes: number;
  bytes_read: number;
  bytes_written: number;
  time_saved_ms: number;
}

function toSnapshot(r: RawSnapshot): SnapshotRow {
  return {
    capturedAt: r.captured_at,
    repoId: r.repo_id,
    repoName: r.repo_name,
    protocol: r.protocol,
    tier: r.tier,
    kind: r.kind,
    counters: {
      hits: r.hits,
      hitsFromMain: r.hits_from_main,
      misses: r.misses,
      writes: r.writes,
      bytesRead: r.bytes_read,
      bytesWritten: r.bytes_written,
      timeSavedMs: r.time_saved_ms,
    },
  };
}

function all<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}

/** The latest poll of a range: one row set per repo. */
export function latestSnapshots(db: DatabaseSync, range: StoredRange, repoId?: number): SnapshotRow[] {
  const latest = db.prepare(`SELECT MAX(captured_at) AS t FROM snapshots WHERE range = ?`).get(range) as { t: number | null };
  if (latest.t === null) return [];
  const rows =
    repoId === undefined
      ? all<RawSnapshot>(db, `SELECT * FROM snapshots WHERE range = ? AND captured_at = ? ORDER BY repo_id`, range, latest.t)
      : all<RawSnapshot>(
          db,
          `SELECT * FROM snapshots WHERE range = ? AND captured_at = ? AND repo_id = ?`,
          range,
          latest.t,
          repoId,
        );
  return rows.map(toSnapshot);
}

export interface TrendRow {
  bucket: number;
  protocol: string;
  counters: Counters;
}

/**
 * History for the trend chart: per repo, the last poll of each bucket (an hour of 1h
 * snapshots or a UTC day of 24h snapshots), summed over repos. Rows are the totals
 * (protocol = 'all') and one per protocol.
 */
export function trendRows(
  db: DatabaseSync,
  range: "1h" | "24h",
  since: number,
  repoId?: number,
): TrendRow[] {
  const bucketMs = range === "1h" ? HOUR : DAY;
  const repoFilter = repoId === undefined ? "" : "AND repo_id = ?";
  const params: SQLInputValue[] = [bucketMs, range, since];
  if (repoId !== undefined) params.push(repoId);
  params.push(range);
  const rows = all<RawSnapshot & { bucket: number }>(
    db,
    `WITH picks AS (
       SELECT repo_id, CAST(captured_at / ? AS INTEGER) AS bucket, MAX(captured_at) AS cap
       FROM snapshots WHERE range = ? AND captured_at >= ? ${repoFilter}
       GROUP BY repo_id, bucket)
     SELECT p.bucket AS bucket, s.protocol AS protocol,
       SUM(s.hits) AS hits, SUM(s.hits_from_main) AS hits_from_main, SUM(s.misses) AS misses,
       SUM(s.writes) AS writes, SUM(s.bytes_read) AS bytes_read, SUM(s.bytes_written) AS bytes_written,
       SUM(s.time_saved_ms) AS time_saved_ms
     FROM picks p JOIN snapshots s ON s.repo_id = p.repo_id AND s.captured_at = p.cap AND s.range = ?
     WHERE s.tier = 'all' AND s.kind = 'all'
     GROUP BY p.bucket, s.protocol ORDER BY p.bucket`,
    ...params,
  );
  return rows.map((r) => ({ bucket: r.bucket * bucketMs, protocol: r.protocol, counters: toSnapshot(r).counters }));
}

export interface StoredBranch extends BranchRow {
  repoId: number;
}

interface RawBranch {
  repo_id: number;
  branch: string;
  sandbox_writes: number;
  ci_reads: number;
  ci_hits: number;
  ci_hits_on_sandbox: number;
  reuse_alert: number;
  partial_reuse_alert: number;
  reuse_status: ReuseStatus | null;
  protocol_json: string | null;
  fingerprint_diff_json: string | null;
}

function parseJson<T>(text: string | null): T | null {
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** Branches of the latest poll of a range, most sandbox writes first. */
export function latestBranches(db: DatabaseSync, range: StoredRange, repoId?: number): StoredBranch[] {
  const latest = db.prepare(`SELECT MAX(captured_at) AS t FROM branch_snapshots WHERE range = ?`).get(range) as {
    t: number | null;
  };
  if (latest.t === null) return [];
  const rows =
    repoId === undefined
      ? all<RawBranch>(db, `SELECT * FROM branch_snapshots WHERE range = ? AND captured_at = ? ORDER BY sandbox_writes DESC`, range, latest.t)
      : all<RawBranch>(
          db,
          `SELECT * FROM branch_snapshots WHERE range = ? AND captured_at = ? AND repo_id = ? ORDER BY sandbox_writes DESC`,
          range,
          latest.t,
          repoId,
        );
  return rows.map((r) => ({
    repoId: r.repo_id,
    branch: r.branch,
    sandboxWrites: r.sandbox_writes,
    ciReads: r.ci_reads,
    ciHits: r.ci_hits,
    ciHitsOnSandboxObjects: r.ci_hits_on_sandbox,
    reuseAlert: r.reuse_alert === 1,
    ...(r.partial_reuse_alert === 1 ? { partialReuseAlert: true } : {}),
    ...(r.reuse_status !== null ? { reuseStatus: r.reuse_status } : {}),
    byProtocol: parseJson(r.protocol_json),
    fingerprintDiff: parseJson(r.fingerprint_diff_json),
  }));
}

export interface StoredStorage extends RepoStorage {
  repoId: number;
  repoName: string | null;
  bucketBilledBytes: number | null;
}

export function latestStorage(db: DatabaseSync): StoredStorage[] {
  const rows = all<{
    repo_id: number;
    repo_name: string | null;
    main_bytes: number;
    rama_bytes: number;
    total_objects: number;
    active_branches: number;
    by_protocol_json: string;
    bucket_billed_bytes: number | null;
    source: StorageSource | null;
  }>(db, `SELECT * FROM storage_snapshots WHERE captured_at = (SELECT MAX(captured_at) FROM storage_snapshots)`);
  return rows.map((r) => ({
    repoId: r.repo_id,
    repoName: r.repo_name,
    source: r.source,
    mainBytes: r.main_bytes,
    ramaBytes: r.rama_bytes,
    totalObjects: r.total_objects,
    activeBranches: r.active_branches,
    byProtocol: parseJson(r.by_protocol_json) ?? {},
    bucketBilledBytes: r.bucket_billed_bytes,
  }));
}

export function lastSyncRun(db: DatabaseSync): SyncRun | null {
  const r = db.prepare(`SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1`).get() as
    | { finished_at: number; ok: number; error: string | null; storage_available: number; reuse_alert_min_writes: number | null }
    | undefined;
  if (!r) return null;
  return {
    finishedAt: r.finished_at,
    ok: r.ok === 1,
    error: r.error,
    storageAvailable: r.storage_available === 1,
    reuseAlertMinWrites: r.reuse_alert_min_writes,
  };
}

/** The last successful poll's time, even if later polls failed. */
export function lastSuccessfulSync(db: DatabaseSync): number | null {
  const r = db.prepare(`SELECT MAX(finished_at) AS t FROM sync_runs WHERE ok = 1`).get() as { t: number | null };
  return r.t;
}
