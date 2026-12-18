import { COLUMNS } from "../metrics/record.ts";
import { SESSION_KINDS, TIERS, type SessionKind } from "../session/token.ts";
import type { Protocol } from "../storage/tiers.ts";

// Build the /v1/stats SQL and shape the rows. Only already-validated values are
// interpolated: an integer repoId, a range/protocol/kind/bucket from fixed allowlists,
// UTC-formatted validated Dates, and a validated dataset name.

export const RANGES = {
  "1h": [1, "HOUR"],
  "24h": [24, "HOUR"],
  "7d": [7, "DAY"],
  "30d": [30, "DAY"],
  "90d": [90, "DAY"],
} as const;
export type Range = keyof typeof RANGES;
export const DEFAULT_RANGE: Range = "7d";

export const RANGE_MS: Record<Range, number> = {
  "1h": 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "90d": 90 * 24 * 60 * 60 * 1000,
};

export const TIMESERIES_BUCKETS = ["hour", "day"] as const;
export type TimeseriesBucketUnit = (typeof TIMESERIES_BUCKETS)[number];

export const PROTOCOLS = ["turbo", "sccache", "go", "archive"] as const;

export const DEFAULT_MAIN_BRANCHES: ReadonlySet<string> = new Set(["main", "master"]);

/** Converts `refs/heads/<name>` main refs into branch names (defaults to main/master). */
export function mainBranchNames(mainRefs?: ReadonlySet<string>): ReadonlySet<string> {
  if (!mainRefs) return DEFAULT_MAIN_BRANCHES;
  const names = new Set<string>();
  for (const ref of mainRefs) {
    names.add(ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref);
  }
  return names;
}

export function isRange(value: string): value is Range {
  return Object.hasOwn(RANGES, value);
}

export function isProtocol(value: string): value is Protocol {
  return (PROTOCOLS as readonly string[]).includes(value);
}

export function isSessionKind(value: string): value is SessionKind {
  return (SESSION_KINDS as readonly string[]).includes(value);
}

export function isTimeseriesBucket(value: string): value is TimeseriesBucketUnit {
  return (TIMESERIES_BUCKETS as readonly string[]).includes(value);
}

function assertRepoId(repoId: number): void {
  if (!Number.isSafeInteger(repoId) || repoId <= 0) throw new Error("invalid repoId");
}

export function since(range: Range): string {
  const [amount, unit] = RANGES[range];
  return `timestamp > NOW() - INTERVAL '${amount}' ${unit}`;
}

function where(repoId: number, range: Range): string {
  assertRepoId(repoId);
  return `index1 = '${repoId}' AND ${since(range)}`;
}

/** Formats a validated Date as Analytics Engine UTC `YYYY-MM-DD HH:MM:SS`. */
function toAeDateTime(date: Date): string {
  if (Number.isNaN(date.getTime())) throw new Error("invalid date");
  return date.toISOString().slice(0, 19).replace("T", " ");
}

const AE_DATETIME = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/u;

/** AE returns `YYYY-MM-DD HH:MM:SS` in UTC; ISO and Unix seconds are accepted too. */
export function toIso(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return new Date(value * 1000).toISOString();
  if (typeof value !== "string" || value === "") return null;
  const match = AE_DATETIME.exec(value);
  const date = new Date(match ? `${match[1]}T${match[2]}Z` : value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** `index1 = 'a' OR …` in parentheses; without a list, nothing (the key sees every repo). */
export function repoFilter(repoIds: readonly number[] | undefined): string {
  if (repoIds === undefined) return "";
  if (repoIds.length === 0) return " AND 1 = 0";
  for (const id of repoIds) assertRepoId(id);
  return ` AND (${repoIds.map((id) => `index1 = '${id}'`).join(" OR ")})`;
}

/** Requests, bytes and stored duration by tier × kind × protocol × result × writer_kind. */
export function statsSql(dataset: string, repoId: number, range: Range): string {
  return [
    `SELECT ${COLUMNS.tier} AS tier, ${COLUMNS.kind} AS kind, ${COLUMNS.protocol} AS protocol, ${COLUMNS.result} AS result, ${COLUMNS.writerKind} AS writer_kind,`,
    `  SUM(_sample_interval) AS requests,`,
    `  SUM(_sample_interval * ${COLUMNS.bytes}) AS bytes,`,
    `  SUM(_sample_interval * ${COLUMNS.durationMs}) AS duration_ms`,
    `FROM ${dataset}`,
    `WHERE ${where(repoId, range)}`,
    `GROUP BY tier, kind, protocol, result, writer_kind`,
    `FORMAT JSON`,
  ].join("\n");
}

/** Per branch (branch tier, `rama`): writes, reads, bytes and duration by kind, result and writer. */
export function branchesSql(dataset: string, repoId: number, range: Range): string {
  return [
    `SELECT ${COLUMNS.branch} AS branch, ${COLUMNS.kind} AS kind, ${COLUMNS.protocol} AS protocol, ${COLUMNS.result} AS result, ${COLUMNS.writerKind} AS writer_kind,`,
    `  SUM(_sample_interval) AS requests,`,
    `  SUM(_sample_interval * ${COLUMNS.bytes}) AS bytes,`,
    `  SUM(_sample_interval * ${COLUMNS.durationMs}) AS duration_ms`,
    `FROM ${dataset}`,
    `WHERE ${where(repoId, range)} AND ${COLUMNS.tier} = 'rama'`,
    `GROUP BY branch, kind, protocol, result, writer_kind`,
    `ORDER BY branch`,
    `LIMIT 10000`,
    `FORMAT JSON`,
  ].join("\n");
}

export interface Counters {
  requests: number;
  /** Total hits (including those served from main/). */
  hits: number;
  /** A branch's hits served from main/. */
  hitsFromMain: number;
  /** Hits served from objects a sandbox wrote. */
  hitsFromSandbox: number;
  /** Branch-tier hits served from objects CI wrote on a branch. */
  hitsFromCiBranch: number;
  misses: number;
  writes: number;
  bytesRead: number;
  /** Bytes served on hits of sandbox-written objects. */
  bytesReadFromSandbox: number;
  /** Bytes served on branch hits from main/. */
  bytesReadFromMain: number;
  /** Bytes served on branch hits of CI-written branch objects. */
  bytesReadFromCiBranch: number;
  bytesWritten: number;
  /** Sum of the stored duration of the artifacts hit (only Turbo reports it). */
  timeSavedMs: number;
  /** Stored duration of hits on sandbox-written objects. */
  timeSavedFromSandboxMs: number;
  /** Stored duration of branch hits served from main/. */
  timeSavedFromMainMs: number;
  /** Stored duration of branch hits on CI-written branch objects. */
  timeSavedFromCiBranchMs: number;
  /** hits / (hits + misses); null with no reads. */
  hitRate: number | null;
}

export function emptyCounters(): Counters {
  return {
    requests: 0,
    hits: 0,
    hitsFromMain: 0,
    hitsFromSandbox: 0,
    hitsFromCiBranch: 0,
    misses: 0,
    writes: 0,
    bytesRead: 0,
    bytesReadFromSandbox: 0,
    bytesReadFromMain: 0,
    bytesReadFromCiBranch: 0,
    bytesWritten: 0,
    timeSavedMs: 0,
    timeSavedFromSandboxMs: 0,
    timeSavedFromMainMs: 0,
    timeSavedFromCiBranchMs: 0,
    hitRate: null,
  };
}

export const num = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

export function addResult(
  counters: Counters,
  result: string,
  requests: number,
  bytes: number,
  durationMs: number,
  writerKind = "",
  tier = "",
) {
  counters.requests += requests;
  if (result === "hit" || result === "hit-main") {
    counters.hits += requests;
    counters.bytesRead += bytes;
    counters.timeSavedMs += durationMs;
    if (result === "hit-main") {
      counters.hitsFromMain += requests;
      counters.bytesReadFromMain += bytes;
      counters.timeSavedFromMainMs += durationMs;
    } else if (writerKind === "sandbox") {
      counters.hitsFromSandbox += requests;
      counters.bytesReadFromSandbox += bytes;
      counters.timeSavedFromSandboxMs += durationMs;
    } else if (writerKind === "ci" && tier === "rama") {
      counters.hitsFromCiBranch += requests;
      counters.bytesReadFromCiBranch += bytes;
      counters.timeSavedFromCiBranchMs += durationMs;
    }
  } else if (result === "miss") {
    counters.misses += requests;
  } else if (result === "write") {
    counters.writes += requests;
    counters.bytesWritten += bytes;
  }
}

export function finish(counters: Counters): Counters {
  const reads = counters.hits + counters.misses;
  counters.hitRate = reads === 0 ? null : Math.round((counters.hits / reads) * 10_000) / 10_000;
  return counters;
}

function group<K extends string>(keys: readonly K[]): Record<K, Counters> {
  return Object.fromEntries(keys.map((key) => [key, emptyCounters()])) as Record<K, Counters>;
}

export function shapeStats(rows: Record<string, unknown>[]) {
  const totals = emptyCounters();
  const byTier = group(TIERS);
  const byKind = group(SESSION_KINDS);
  const byProtocol = group(PROTOCOLS);
  const byProtocolKind = Object.fromEntries(
    PROTOCOLS.map((protocol) => [protocol, group(SESSION_KINDS)]),
  ) as Record<Protocol, Record<SessionKind, Counters>>;

  for (const row of rows) {
    const result = String(row.result);
    const tierRaw = String(row.tier ?? "");
    const kindRaw = String(row.kind ?? "");
    const protocolRaw = String(row.protocol ?? "");
    const writerKind = String(row.writer_kind ?? "");
    const values = [num(row.requests), num(row.bytes), num(row.duration_ms), writerKind, tierRaw] as const;
    addResult(totals, result, ...values);
    const tier = tierRaw as keyof typeof byTier;
    if (Object.hasOwn(byTier, tier)) addResult(byTier[tier], result, ...values);
    const kind = kindRaw as keyof typeof byKind;
    if (Object.hasOwn(byKind, kind)) addResult(byKind[kind], result, ...values);
    const protocol = protocolRaw as keyof typeof byProtocol;
    if (Object.hasOwn(byProtocol, protocol)) {
      addResult(byProtocol[protocol], result, ...values);
      if (Object.hasOwn(byKind, kind)) {
        addResult(byProtocolKind[protocol][kind], result, ...values);
      }
    }
  }

  for (const counters of [
    totals,
    ...Object.values(byTier),
    ...Object.values(byKind),
    ...Object.values(byProtocol),
    ...Object.values(byProtocolKind).flatMap((kinds) => Object.values(kinds)),
  ]) {
    finish(counters);
  }
  return { totals, byTier, byKind, byProtocol, byProtocolKind };
}

export type ReuseStatus = "unreachable_main" | "no_ci" | "ci_only" | "low_volume" | "alert" | "partial" | "ok";

export interface BranchProtocolStats {
  /** Objects the sandbox wrote on the branch with this protocol. */
  sandboxWrites: number;
  /** Bytes the sandbox wrote on the branch with this protocol. */
  sandboxWriteBytes: number;
  /** CI reads on the branch (hits + misses). */
  ciReads: number;
  /** CI hits (from the branch or from main/). */
  ciHits: number;
  /** CI misses on the branch. */
  ciMisses: number;
  /** CI hits served from main/. */
  ciHitsFromMain: number;
  /** CI hits on objects CI itself wrote on the branch. */
  ciHitsFromCiBranch: number;
  /** CI hits on objects the sandbox wrote with this protocol. */
  ciHitsOnSandboxObjects: number;
  /** Stored duration (ms) of all CI hits on the branch. */
  ciTimeSavedMs: number;
  /** Stored duration (ms) of CI hits on objects the sandbox wrote. */
  ciTimeSavedFromSandboxMs: number;
  /** Non-main branch, sandbox wrote ≥ N, CI read it, and CI reused none of it. */
  reuseAlert: boolean;
  /** Non-main branch, sandbox wrote ≥ N, CI read & reused some, but missed ≥ N and reused < 50%. */
  partialReuseAlert: boolean;
  /** Reuse health classification for this protocol/branch. */
  reuseStatus: ReuseStatus;
}

export interface FingerprintDiffEntry {
  class: "KEY" | "check" | "info";
  item: string;
  sandbox: string;
  ci: string;
}

export interface BranchStats extends BranchProtocolStats {
  branch: string;
  /** Per protocol: one archive hit can never hide missed Rust or Go objects. */
  byProtocol: Record<string, BranchProtocolStats>;
  /** Present on up to 10 alert / partial-alert branches when the caller passes includeDiff=true. */
  fingerprintDiff?: FingerprintDiffEntry[] | null;
}

export interface BranchOrphans {
  mainBranchWrites: number;
  mainBranchBytes: number;
  noCiBranches: number;
  noCiWrites: number;
  noCiBytes: number;
}

const emptyBranchProtocolStats = (): BranchProtocolStats => ({
  sandboxWrites: 0,
  sandboxWriteBytes: 0,
  ciReads: 0,
  ciHits: 0,
  ciMisses: 0,
  ciHitsFromMain: 0,
  ciHitsFromCiBranch: 0,
  ciHitsOnSandboxObjects: 0,
  ciTimeSavedMs: 0,
  ciTimeSavedFromSandboxMs: 0,
  reuseAlert: false,
  partialReuseAlert: false,
  reuseStatus: "low_volume",
});

function addBranchResult(
  stats: BranchProtocolStats,
  row: Record<string, unknown>,
  requests: number,
  bytes: number,
  durationMs: number,
  result: string,
  isHit: boolean,
): void {
  if (row.kind === "sandbox" && result === "write") {
    stats.sandboxWrites += requests;
    stats.sandboxWriteBytes += bytes;
  }
  if (row.kind === "ci" && (isHit || result === "miss")) stats.ciReads += requests;
  if (row.kind === "ci" && result === "miss") stats.ciMisses += requests;
  if (row.kind === "ci" && isHit) {
    stats.ciHits += requests;
    stats.ciTimeSavedMs += durationMs;
    if (result === "hit-main") stats.ciHitsFromMain += requests;
    if (result === "hit" && row.writer_kind === "ci") stats.ciHitsFromCiBranch += requests;
    if (row.writer_kind === "sandbox") {
      stats.ciHitsOnSandboxObjects += requests;
      stats.ciTimeSavedFromSandboxMs += durationMs;
    }
  }
}

function classifyProtocolReuse(
  s: Pick<BranchProtocolStats, "sandboxWrites" | "ciReads" | "reuseAlert" | "partialReuseAlert">,
  isMainBranch: boolean,
  minWrites: number,
): ReuseStatus {
  if (isMainBranch && s.sandboxWrites > 0) return "unreachable_main";
  if (s.sandboxWrites === 0) return s.ciReads > 0 ? "ci_only" : "low_volume";
  if (s.ciReads === 0) return "no_ci";
  if (s.reuseAlert) return "alert";
  if (s.partialReuseAlert) return "partial";
  if (s.sandboxWrites < minWrites) return "low_volume";
  return "ok";
}

function classifyBranchReuse(stats: BranchStats, isMainBranch: boolean): ReuseStatus {
  if (isMainBranch && stats.sandboxWrites > 0) return "unreachable_main";
  if (stats.sandboxWrites === 0) return stats.ciReads > 0 ? "ci_only" : "low_volume";
  if (stats.ciReads === 0) return "no_ci";
  if (stats.reuseAlert) return "alert";
  if (stats.partialReuseAlert) return "partial";
  if (Object.values(stats.byProtocol).some((p) => p.reuseStatus === "ok")) return "ok";
  return "low_volume";
}

export function shapeBranches(
  rows: Record<string, unknown>[],
  minWrites: number,
  mainRefs?: ReadonlySet<string>,
): BranchStats[] {
  const mainBranches = mainBranchNames(mainRefs);
  const branches = new Map<string, BranchStats>();
  for (const row of rows) {
    const branch = String(row.branch ?? "");
    if (branch === "") continue;
    let stats = branches.get(branch);
    if (!stats) {
      stats = {
        branch,
        ...emptyBranchProtocolStats(),
        byProtocol: Object.fromEntries(PROTOCOLS.map((protocol) => [protocol, emptyBranchProtocolStats()])),
      };
      branches.set(branch, stats);
    }
    const requests = num(row.requests);
    const bytes = num(row.bytes);
    const durationMs = num(row.duration_ms);
    const result = String(row.result);
    const isHit = result === "hit" || result === "hit-main";
    addBranchResult(stats, row, requests, bytes, durationMs, result, isHit);
    const protocol = String(row.protocol ?? "");
    const perProtocol = stats.byProtocol[protocol];
    if (perProtocol) addBranchResult(perProtocol, row, requests, bytes, durationMs, result, isHit);
  }
  const list = [...branches.values()];
  for (const stats of list) {
    const isMainBranch = mainBranches.has(stats.branch);
    for (const protocol of Object.values(stats.byProtocol)) {
      protocol.reuseAlert =
        !isMainBranch &&
        protocol.sandboxWrites >= minWrites &&
        protocol.ciReads > 0 &&
        protocol.ciHitsOnSandboxObjects === 0;
      protocol.partialReuseAlert =
        !isMainBranch &&
        protocol.sandboxWrites >= minWrites &&
        protocol.ciReads > 0 &&
        protocol.ciHitsOnSandboxObjects > 0 &&
        protocol.ciMisses >= minWrites &&
        protocol.ciHitsOnSandboxObjects / protocol.sandboxWrites < 0.5;
      protocol.reuseStatus = classifyProtocolReuse(protocol, isMainBranch, minWrites);
    }
    // The alerts are per protocol: one reused archive must not hide hundreds of missed compiles.
    stats.reuseAlert = Object.values(stats.byProtocol).some((protocol) => protocol.reuseAlert);
    stats.partialReuseAlert = Object.values(stats.byProtocol).some((protocol) => protocol.partialReuseAlert);
    stats.reuseStatus = classifyBranchReuse(stats, isMainBranch);
  }
  return list.sort((a, b) => b.sandboxWrites - a.sandboxWrites || a.branch.localeCompare(b.branch));
}

export function summarizeBranchOrphans(branches: readonly BranchStats[]): BranchOrphans {
  const orphans: BranchOrphans = {
    mainBranchWrites: 0,
    mainBranchBytes: 0,
    noCiBranches: 0,
    noCiWrites: 0,
    noCiBytes: 0,
  };
  for (const branch of branches) {
    if (branch.reuseStatus === "unreachable_main") {
      orphans.mainBranchWrites += branch.sandboxWrites;
      orphans.mainBranchBytes += branch.sandboxWriteBytes;
    } else if (branch.reuseStatus === "no_ci") {
      orphans.noCiBranches += 1;
      orphans.noCiWrites += branch.sandboxWrites;
      orphans.noCiBytes += branch.sandboxWriteBytes;
    }
  }
  return orphans;
}

export interface TimeseriesQueryOptions {
  repoId: number;
  range: Range;
  bucket: TimeseriesBucketUnit;
  from?: Date | undefined;
  to?: Date | undefined;
  protocol?: Protocol | undefined;
  kind?: SessionKind | undefined;
}

function timeseriesWhere(opts: TimeseriesQueryOptions): string {
  assertRepoId(opts.repoId);
  const parts: string[] = [`index1 = '${opts.repoId}'`];
  if (opts.from && opts.to) {
    parts.push(`timestamp >= toDateTime('${toAeDateTime(opts.from)}')`);
    parts.push(`timestamp <= toDateTime('${toAeDateTime(opts.to)}')`);
  } else {
    parts.push(since(opts.range));
  }
  if (opts.protocol !== undefined) {
    if (!isProtocol(opts.protocol)) throw new Error("invalid protocol");
    parts.push(`${COLUMNS.protocol} = '${opts.protocol}'`);
  }
  if (opts.kind !== undefined) {
    if (!isSessionKind(opts.kind)) throw new Error("invalid kind");
    parts.push(`${COLUMNS.kind} = '${opts.kind}'`);
  }
  return parts.join(" AND ");
}

function bucketIntervalUnit(bucket: TimeseriesBucketUnit): "HOUR" | "DAY" {
  if (!isTimeseriesBucket(bucket)) throw new Error("invalid bucket");
  return bucket === "hour" ? "HOUR" : "DAY";
}

/** Per-bucket counts, bytes and Turbo time saved via native AE time bucketing. */
export function timeseriesCountsSql(dataset: string, opts: TimeseriesQueryOptions): string {
  const unit = bucketIntervalUnit(opts.bucket);
  return [
    `SELECT toStartOfInterval(timestamp, INTERVAL '1' ${unit}) AS bucket_start,`,
    `  SUM(_sample_interval) AS requests,`,
    `  SUM(if(${COLUMNS.result} = 'hit' OR ${COLUMNS.result} = 'hit-main', _sample_interval, 0)) AS hits,`,
    `  SUM(if(${COLUMNS.result} = 'hit-main', _sample_interval, 0)) AS hits_from_main,`,
    `  SUM(if(${COLUMNS.result} = 'hit' AND ${COLUMNS.writerKind} = 'sandbox', _sample_interval, 0)) AS hits_from_sandbox,`,
    `  SUM(if(${COLUMNS.result} = 'miss', _sample_interval, 0)) AS misses,`,
    `  SUM(if(${COLUMNS.result} = 'write', _sample_interval, 0)) AS writes,`,
    `  SUM(if(${COLUMNS.result} = 'hit' OR ${COLUMNS.result} = 'hit-main', _sample_interval * ${COLUMNS.bytes}, 0.0)) AS bytes_read,`,
    `  SUM(if(${COLUMNS.result} = 'write', _sample_interval * ${COLUMNS.bytes}, 0.0)) AS bytes_written,`,
    `  SUM(if(${COLUMNS.result} = 'hit' OR ${COLUMNS.result} = 'hit-main', _sample_interval * ${COLUMNS.durationMs}, 0.0)) AS time_saved_ms`,
    `FROM ${dataset}`,
    `WHERE ${timeseriesWhere(opts)}`,
    `GROUP BY bucket_start`,
    `ORDER BY bucket_start`,
    `LIMIT 10000`,
    `FORMAT JSON`,
  ].join("\n");
}

/**
 * Per-bucket R2 latency and active colos, filtered on `blob9 != ''` so pre-upgrade
 * rows (whose `double3` defaults to 0) never bias `avgR2Ms` or `p95R2Ms`.
 */
export function timeseriesLatencySql(dataset: string, opts: TimeseriesQueryOptions): string {
  const unit = bucketIntervalUnit(opts.bucket);
  return [
    `SELECT toStartOfInterval(timestamp, INTERVAL '1' ${unit}) AS bucket_start,`,
    `  SUM(_sample_interval) AS latency_samples,`,
    `  SUM(_sample_interval * ${COLUMNS.r2Ms}) AS r2_ms_sum,`,
    `  quantileExactWeighted(0.95)(${COLUMNS.r2Ms}, _sample_interval) AS p95_r2_ms,`,
    `  topKWeighted(5)(${COLUMNS.colo}, _sample_interval) AS colos`,
    `FROM ${dataset}`,
    `WHERE ${timeseriesWhere(opts)} AND ${COLUMNS.colo} != ''`,
    `GROUP BY bucket_start`,
    `ORDER BY bucket_start`,
    `LIMIT 10000`,
    `FORMAT JSON`,
  ].join("\n");
}

export interface TimeseriesBucket {
  bucketStart: string;
  requests: number;
  hits: number;
  hitsFromMain: number;
  hitsFromSandbox: number;
  misses: number;
  writes: number;
  bytesRead: number;
  bytesWritten: number;
  timeSavedMs: number;
  hitRate: number | null;
  avgR2Ms: number | null;
  p95R2Ms: number | null;
  colos: string[];
}

function parseColos(value: unknown): string[] {
  if (Array.isArray(value)) {
    return [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((s) => s.trim()))];
  }
  if (typeof value === "string" && value.trim() !== "") {
    return [...new Set(value.split(",").map((s) => s.trim()).filter((s) => s !== ""))];
  }
  return [];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function shapeTimeseries(
  countRows: Record<string, unknown>[],
  latencyRows: Record<string, unknown>[],
): TimeseriesBucket[] {
  const latencyByBucket = new Map<string, { avgR2Ms: number | null; p95R2Ms: number | null; colos: string[] }>();
  for (const row of latencyRows) {
    const bucketStart = toIso(row.bucket_start);
    if (bucketStart === null) continue;
    const samples = num(row.latency_samples);
    const r2Sum = num(row.r2_ms_sum);
    const p95Raw = Number(row.p95_r2_ms);
    const avgR2Ms = samples > 0 ? round2(r2Sum / samples) : null;
    const p95R2Ms = samples > 0 && Number.isFinite(p95Raw) ? round2(p95Raw) : null;
    latencyByBucket.set(bucketStart, { avgR2Ms, p95R2Ms, colos: parseColos(row.colos) });
  }

  const out: TimeseriesBucket[] = [];
  for (const row of countRows) {
    const bucketStart = toIso(row.bucket_start);
    if (bucketStart === null) continue;
    const hits = num(row.hits);
    const misses = num(row.misses);
    const reads = hits + misses;
    const latency = latencyByBucket.get(bucketStart);
    out.push({
      bucketStart,
      requests: num(row.requests),
      hits,
      hitsFromMain: num(row.hits_from_main),
      hitsFromSandbox: num(row.hits_from_sandbox),
      misses,
      writes: num(row.writes),
      bytesRead: num(row.bytes_read),
      bytesWritten: num(row.bytes_written),
      timeSavedMs: num(row.time_saved_ms),
      hitRate: reads === 0 ? null : Math.round((hits / reads) * 10_000) / 10_000,
      avgR2Ms: latency?.avgR2Ms ?? null,
      p95R2Ms: latency?.p95R2Ms ?? null,
      colos: latency?.colos ?? [],
    });
  }
  return out.sort((a, b) => a.bucketStart.localeCompare(b.bucketStart));
}
