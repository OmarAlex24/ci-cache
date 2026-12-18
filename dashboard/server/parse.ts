// Normalizes the Worker's /v1/stats* payloads (openapi.yaml). Every field is optional on the
// way in: older Workers send only { turbo, sccache } in byProtocol, no per-branch protocol
// breakdown, no fingerprint diff and no /v1/stats/storage. Missing numbers become 0, missing
// breakdowns become null, and nothing here throws on a well-formed but older payload.

import {
  KINDS,
  TIERS,
  type BranchOrphans,
  type BranchProtocolReuse,
  type BranchRow,
  type Counters,
  type DiffClass,
  type FingerprintDiffEntry,
  type Kind,
  type Protocol,
  type RepoStorage,
  type ReuseStatus,
  type StorageProtocol,
  type StorageSource,
  type Tier,
} from "./types.ts";

type Obj = Record<string, unknown>;

const PROTOCOL_NAME = /^[a-z][a-z0-9-]{0,31}$/u;
const MAX_PROTOCOLS = 16;
const MAX_DIFF_LINES = 64;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0;
}

function str(value: unknown, max = 255): string | null {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : null;
}

export function emptyCounters(): Counters {
  return { hits: 0, hitsFromMain: 0, misses: 0, writes: 0, bytesRead: 0, bytesWritten: 0, timeSavedMs: 0 };
}

export function parseCounters(value: unknown): Counters {
  if (!isObj(value)) return emptyCounters();
  const base: Counters = {
    hits: num(value.hits),
    hitsFromMain: num(value.hitsFromMain),
    misses: num(value.misses),
    writes: num(value.writes),
    bytesRead: num(value.bytesRead),
    bytesWritten: num(value.bytesWritten),
    timeSavedMs: num(value.timeSavedMs),
  };
  if (value.hitsFromSandbox !== undefined) base.hitsFromSandbox = num(value.hitsFromSandbox);
  if (value.hitsFromCiBranch !== undefined) base.hitsFromCiBranch = num(value.hitsFromCiBranch);
  if (value.bytesReadFromSandbox !== undefined) base.bytesReadFromSandbox = num(value.bytesReadFromSandbox);
  if (value.bytesReadFromMain !== undefined) base.bytesReadFromMain = num(value.bytesReadFromMain);
  if (value.bytesReadFromCiBranch !== undefined) base.bytesReadFromCiBranch = num(value.bytesReadFromCiBranch);
  if (value.timeSavedFromSandboxMs !== undefined) base.timeSavedFromSandboxMs = num(value.timeSavedFromSandboxMs);
  if (value.timeSavedFromMainMs !== undefined) base.timeSavedFromMainMs = num(value.timeSavedFromMainMs);
  if (value.timeSavedFromCiBranchMs !== undefined) base.timeSavedFromCiBranchMs = num(value.timeSavedFromCiBranchMs);
  return base;
}

/** Entries of an object keyed by protocol name, ignoring keys that can't be one. */
function protocolEntries(value: unknown): [Protocol, unknown][] {
  if (!isObj(value)) return [];
  return Object.entries(value)
    .filter(([key]) => PROTOCOL_NAME.test(key))
    .slice(0, MAX_PROTOCOLS);
}

export interface NormalizedStats {
  totals: Counters;
  byTier: Record<Tier, Counters>;
  byKind: Record<Kind, Counters>;
  /** Only the protocols the Worker reported: a legacy Worker has no `go` or `archive` key. */
  byProtocol: Record<Protocol, Counters>;
}

export function parseStats(body: unknown): NormalizedStats {
  const root = isObj(body) ? body : {};
  const tiers = isObj(root.byTier) ? root.byTier : {};
  const kinds = isObj(root.byKind) ? root.byKind : {};
  return {
    totals: parseCounters(root.totals),
    byTier: Object.fromEntries(TIERS.map((t) => [t, parseCounters(tiers[t])])) as Record<Tier, Counters>,
    byKind: Object.fromEntries(KINDS.map((k) => [k, parseCounters(kinds[k])])) as Record<Kind, Counters>,
    byProtocol: Object.fromEntries(protocolEntries(root.byProtocol).map(([p, c]) => [p, parseCounters(c)])),
  };
}

export interface RepoListEntry {
  repoId: number;
  repo: string | null;
  totals: Counters;
  reuseAlerts: number;
}

export function parseRepos(body: unknown): RepoListEntry[] {
  const list = isObj(body) && Array.isArray(body.repos) ? body.repos : [];
  const out: RepoListEntry[] = [];
  for (const item of list) {
    if (!isObj(item)) continue;
    const repoId = num(item.repoId);
    if (!Number.isSafeInteger(repoId) || repoId < 1) continue;
    out.push({
      repoId,
      repo: str(item.repo),
      totals: parseCounters(item.totals),
      reuseAlerts: num(item.reuseAlerts),
    });
  }
  return out;
}

function diffClass(value: unknown): DiffClass {
  if (value === "KEY" || value === "key") return "KEY";
  if (value === "info") return "info";
  return "check";
}

// `go: sandbox=go1.23.4 ci=go1.27.4`
const DIFF_TEXT = /^\s*([^:]+):\s*sandbox=(\S*)\s+ci=(\S*)\s*$/u;

function parseDiffEntry(value: unknown): FingerprintDiffEntry | null {
  if (typeof value === "string") {
    // FP_FORMAT=tsv of fingerprint-diff.sh: class<TAB>item<TAB>left(sandbox)<TAB>right(ci)
    const tsv = value.split("\t");
    if (tsv.length === 4) {
      const [cls, item, sandbox, ci] = tsv as [string, string, string, string];
      return item ? { class: diffClass(cls), item, sandbox, ci } : null;
    }
    const m = DIFF_TEXT.exec(value);
    return m ? { class: "check", item: m[1]!.trim(), sandbox: m[2]!, ci: m[3]! } : null;
  }
  if (!isObj(value)) return null;
  const item = str(value.item) ?? str(value.key) ?? str(value.name);
  if (!item) return null;
  return {
    class: diffClass(value.class ?? value.severity),
    item,
    sandbox: str(value.sandbox, 512) ?? str(value.left, 512) ?? "",
    ci: str(value.ci, 512) ?? str(value.right, 512) ?? "",
  };
}

export function parseFingerprintDiff(value: unknown): FingerprintDiffEntry[] | null {
  let entries: unknown[];
  if (Array.isArray(value)) entries = value;
  else if (isObj(value)) entries = Object.entries(value).map(([item, v]) => (isObj(v) ? { item, ...v } : null));
  else if (typeof value === "string") entries = value.split("\n").filter((l) => l.trim() !== "");
  else return null;
  const parsed = entries.slice(0, MAX_DIFF_LINES).map(parseDiffEntry);
  return parsed.filter((e): e is FingerprintDiffEntry => e !== null);
}

const REUSE_STATUSES: readonly ReuseStatus[] = [
  "unreachable_main",
  "no_ci",
  "ci_only",
  "low_volume",
  "alert",
  "partial",
  "ok",
];

function parseReuseStatus(value: unknown): ReuseStatus | undefined {
  return REUSE_STATUSES.find((status) => status === value);
}

function parseBranchProtocolFields(o: Obj): BranchProtocolReuse {
  const row: BranchProtocolReuse = {
    sandboxWrites: num(o.sandboxWrites),
    ciReads: num(o.ciReads),
    ciHits: num(o.ciHits),
    ciHitsOnSandboxObjects: num(o.ciHitsOnSandboxObjects),
    reuseAlert: o.reuseAlert === true,
  };
  if (o.sandboxWriteBytes !== undefined) row.sandboxWriteBytes = num(o.sandboxWriteBytes);
  if (o.ciMisses !== undefined) row.ciMisses = num(o.ciMisses);
  if (o.ciHitsFromMain !== undefined) row.ciHitsFromMain = num(o.ciHitsFromMain);
  if (o.ciHitsFromCiBranch !== undefined) row.ciHitsFromCiBranch = num(o.ciHitsFromCiBranch);
  if (o.ciTimeSavedMs !== undefined) row.ciTimeSavedMs = num(o.ciTimeSavedMs);
  if (o.ciTimeSavedFromSandboxMs !== undefined) row.ciTimeSavedFromSandboxMs = num(o.ciTimeSavedFromSandboxMs);
  if (o.partialReuseAlert !== undefined) row.partialReuseAlert = o.partialReuseAlert === true;
  const status = parseReuseStatus(o.reuseStatus);
  if (status !== undefined) row.reuseStatus = status;
  return row;
}

function parseBranchProtocols(value: unknown): Record<Protocol, BranchProtocolReuse> | null {
  const entries = protocolEntries(value);
  if (entries.length === 0) return null;
  return Object.fromEntries(entries.map(([p, v]) => [p, parseBranchProtocolFields(isObj(v) ? v : {})]));
}

function parseOrphans(value: unknown): BranchOrphans | null {
  if (!isObj(value)) return null;
  return {
    mainBranchWrites: num(value.mainBranchWrites),
    mainBranchBytes: num(value.mainBranchBytes),
    noCiBranches: num(value.noCiBranches),
    noCiWrites: num(value.noCiWrites),
    noCiBytes: num(value.noCiBytes),
  };
}

export interface NormalizedBranches {
  reuseAlertMinWrites: number | null;
  orphans: BranchOrphans | null;
  branches: BranchRow[];
}

export function parseBranches(body: unknown): NormalizedBranches {
  const root = isObj(body) ? body : {};
  const list = Array.isArray(root.branches) ? root.branches : [];
  const branches: BranchRow[] = [];
  for (const item of list) {
    if (!isObj(item)) continue;
    const branch = str(item.branch);
    if (!branch) continue;
    branches.push({
      branch,
      ...parseBranchProtocolFields(item),
      byProtocol: parseBranchProtocols(item.byProtocol),
      fingerprintDiff: parseFingerprintDiff(item.fingerprintDiff),
    });
  }
  return {
    reuseAlertMinWrites: typeof root.reuseAlertMinWrites === "number" ? root.reuseAlertMinWrites : null,
    orphans: parseOrphans(root.orphans),
    branches,
  };
}

function storageProtocols(value: unknown): Record<Protocol, StorageProtocol> {
  return Object.fromEntries(
    protocolEntries(value).map(([p, v]) => {
      // { bytes, objects } or a bare byte count
      const o = isObj(v) ? v : { bytes: v };
      return [p, { bytes: num(o.bytes), objects: num(o.objects) }];
    }),
  );
}

export interface NormalizedStorage {
  bucketBilledBytes: number | null;
  repos: (RepoStorage & { repoId: number; repo: string | null })[];
}

const STORAGE_SOURCES: readonly StorageSource[] = ["r2_snapshot", "ae_estimate", "empty"];

/**
 * GET /v1/stats/storage. Per repo it reads `mainBytes`/`ramaBytes` or nested
 * `main: { bytes, objects }` / `rama: { bytes, objects }`, plus `byProtocol`. The answer's
 * `source` is copied onto every repo, so it stays with the numbers it describes.
 */
export function parseStorage(body: unknown): NormalizedStorage {
  const root = isObj(body) ? body : {};
  const list = Array.isArray(root.repos) ? root.repos : [];
  const source = STORAGE_SOURCES.find((s) => s === root.source) ?? null;
  const repos: NormalizedStorage["repos"] = [];
  for (const item of list) {
    if (!isObj(item)) continue;
    const repoId = num(item.repoId);
    if (!Number.isSafeInteger(repoId) || repoId < 1) continue;
    const main = isObj(item.main) ? item.main : {};
    const rama = isObj(item.rama) ? item.rama : {};
    repos.push({
      repoId,
      repo: str(item.repo),
      source,
      mainBytes: num(item.mainBytes ?? main.bytes),
      ramaBytes: num(item.ramaBytes ?? rama.bytes),
      totalObjects: num(item.totalObjects ?? item.objects ?? num(main.objects) + num(rama.objects)),
      activeBranches: num(item.activeBranches ?? rama.branches),
      byProtocol: storageProtocols(item.byProtocol),
    });
  }
  const billed = root.bucketBilledBytes ?? (isObj(root.bucket) ? root.bucket.billedBytes : undefined);
  return { bucketBilledBytes: typeof billed === "number" && billed >= 0 ? billed : null, repos };
}
