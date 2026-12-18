// Pure arithmetic over counters: hit splits, sandbox reuse, and the cost estimates shown in
// the KPI strip. Prices are list prices (2026) and stated here so they're easy to audit.

import type { BranchProtocolReuse, BranchRow, Costs, Counters, HitSplit, Range, Reuse, StorageSource } from "./types.ts";
import { emptyCounters } from "./parse.ts";

export const GB = 1e9;
/** R2 Standard storage, per GB-month, after the free 10 GB. */
export const R2_STORAGE_USD_PER_GB_MONTH = 0.015;
export const R2_FREE_STORAGE_GB = 10;
/** R2 Class A (writes) per million, after 1 M free per month. */
export const R2_CLASS_A_USD_PER_M = 4.5;
export const R2_FREE_CLASS_A = 1_000_000;
/** R2 Class B (reads) per million, after 10 M free per month. */
export const R2_CLASS_B_USD_PER_M = 0.36;
export const R2_FREE_CLASS_B = 10_000_000;
/** S3 data transfer out to the internet, first 10 TB tier, per GB. R2 egress is free. */
export const S3_EGRESS_USD_PER_GB = 0.09;
/** GitHub Actions cache limit per repository: what ci-cache keeps out of it. */
export const ACTIONS_CACHE_LIMIT_BYTES = 10 * GB;

export const RANGE_DAYS: Record<Range, number> = { "24h": 1, "7d": 7, "30d": 30 };

export function addCounters(a: Counters, b: Counters): Counters {
  return {
    hits: a.hits + b.hits,
    hitsFromMain: a.hitsFromMain + b.hitsFromMain,
    misses: a.misses + b.misses,
    writes: a.writes + b.writes,
    bytesRead: a.bytesRead + b.bytesRead,
    bytesWritten: a.bytesWritten + b.bytesWritten,
    timeSavedMs: a.timeSavedMs + b.timeSavedMs,
  };
}

export function sumCounters(list: Iterable<Counters>): Counters {
  let total = emptyCounters();
  for (const c of list) total = addCounters(total, c);
  return total;
}

export function hitSplit(c: Counters): HitSplit {
  const reads = c.hits + c.misses;
  if (reads <= 0) return { rate: null, own: 0, fromMain: 0, miss: 0 };
  const fromMain = Math.min(c.hitsFromMain, c.hits);
  return {
    rate: c.hits / reads,
    own: (c.hits - fromMain) / reads,
    fromMain: fromMain / reads,
    miss: c.misses / reads,
  };
}

const MAIN_BRANCHES = new Set(["main", "master"]);

/** True when a branch's sandbox writes are reachable by PR CI (not main/master and CI actually read it). */
export function isBranchReuseEligible(b: Pick<BranchRow, "branch" | "ciReads" | "reuseStatus">): boolean {
  if (b.reuseStatus === "unreachable_main" || b.reuseStatus === "no_ci") return false;
  if (MAIN_BRANCHES.has(b.branch)) return false;
  return b.ciReads > 0;
}

/** True when one protocol on a branch is eligible for reuse ratio / alert accounting. */
export function isProtocolReuseEligible(
  branch: Pick<BranchRow, "branch" | "reuseStatus">,
  proto: Pick<BranchProtocolReuse, "ciReads" | "reuseStatus">,
): boolean {
  if (branch.reuseStatus === "unreachable_main" || MAIN_BRANCHES.has(branch.branch)) return false;
  if (proto.reuseStatus === "unreachable_main" || proto.reuseStatus === "no_ci") return false;
  return proto.ciReads > 0;
}

/**
 * Share of what sandboxes wrote that PR CI then hit, excluding unreachable `main`/`master`
 * writes and `no_ci` branches (`ciReads === 0`). Clamped per branch (`min(1, hits/writes)`)
 * weighted by `sandboxWrites` so multi-run branches never mask 0%-reuse branches.
 */
export function reuseOf(branches: readonly BranchRow[]): Reuse {
  let sandboxWrites = 0;
  let ciHitsOnSandboxObjects = 0;
  let weightedClampedHits = 0;
  let alerts = 0;
  for (const b of branches) {
    if (!isBranchReuseEligible(b)) continue;
    sandboxWrites += b.sandboxWrites;
    ciHitsOnSandboxObjects += b.ciHitsOnSandboxObjects;
    if (b.sandboxWrites > 0) {
      weightedClampedHits += Math.min(b.sandboxWrites, b.ciHitsOnSandboxObjects);
    }
    if (b.reuseAlert) alerts++;
  }
  return {
    rate: sandboxWrites > 0 ? weightedClampedHits / sandboxWrites : null,
    sandboxWrites,
    ciHitsOnSandboxObjects,
    alerts,
  };
}

/** Scales a range's total to a 30-day month. */
export function monthly(value: number, range: Range): number {
  return (value * 30) / RANGE_DAYS[range];
}

export function s3EgressMonthlyUsd(bytesRead: number, range: Range): number {
  return (monthly(bytesRead, range) / GB) * S3_EGRESS_USD_PER_GB;
}

/**
 * R2's monthly bill for this traffic: storage past the free 10 GB, writes (Class A) and reads
 * (Class B, hits + misses) past their free tiers. A branch-tier miss reads two prefixes, so
 * reads are a floor.
 */
export function r2MonthlyUsd(storageBytes: number, totals: Counters, range: Range): number {
  const storage = Math.max(0, storageBytes / GB - R2_FREE_STORAGE_GB) * R2_STORAGE_USD_PER_GB_MONTH;
  const writes = Math.max(0, monthly(totals.writes, range) - R2_FREE_CLASS_A) / 1e6;
  const reads = Math.max(0, monthly(totals.hits + totals.misses, range) - R2_FREE_CLASS_B) / 1e6;
  return storage + writes * R2_CLASS_A_USD_PER_M + reads * R2_CLASS_B_USD_PER_M;
}

export function costsOf(totals: Counters, storageBytes: number | null, storageSource: StorageSource | null, range: Range): Costs {
  return {
    bytesServed: totals.bytesRead,
    s3EgressMonthlyUsd: s3EgressMonthlyUsd(totals.bytesRead, range),
    storageBytes,
    storageSource: storageBytes === null ? null : storageSource,
    r2MonthlyUsd: storageBytes === null ? null : r2MonthlyUsd(storageBytes, totals, range),
  };
}

/** Relative change (0.12 = +12 %); null when the previous period is empty. */
export function relativeChange(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  return (current - previous) / previous;
}
