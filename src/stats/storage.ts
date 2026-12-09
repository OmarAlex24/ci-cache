import { COLUMNS } from "../metrics/record.ts";
import type { StorageProtocol, StorageRepoStats, StorageSnapshot, StorageTotals } from "../storage/maintenance.ts";
import { num, repoFilter } from "./queries.ts";

// /v1/stats/storage helpers: the exact R2 snapshot, plus a best-effort Analytics Engine
// estimate for deployments whose first storage cron has not completed yet.

const PROTOCOLS = ["turbo", "sccache", "go", "archive", "fingerprint"] as const;
const zero = (): StorageTotals => ({ bytes: 0, objects: 0 });

function emptyRepo(repoId: number): StorageRepoStats {
  return {
    repoId,
    repo: null,
    totalBytes: 0,
    totalObjects: 0,
    main: zero(),
    rama: { ...zero(), branches: 0 },
    activeBranches: 0,
    byProtocol: Object.fromEntries(PROTOCOLS.map((protocol) => [protocol, zero()])) as Record<StorageProtocol, StorageTotals>,
  };
}

/** Write bytes and write operations in one tier over its lifecycle window (main 30d, rama 7d). */
export function storageWritesSql(dataset: string, tier: "main" | "rama", repoIds?: readonly number[]): string {
  const days = tier === "main" ? 30 : 7;
  return [
    `SELECT ${COLUMNS.repoId} AS repo_id, ${COLUMNS.repo} AS repo, ${COLUMNS.protocol} AS protocol,`,
    `  SUM(_sample_interval) AS objects,`,
    `  SUM(_sample_interval * ${COLUMNS.bytes}) AS bytes`,
    `FROM ${dataset}`,
    `WHERE ${COLUMNS.result} = 'write' AND ${COLUMNS.tier} = '${tier}' AND timestamp > NOW() - INTERVAL '${days}' DAY${repoFilter(repoIds)}`,
    `GROUP BY repo_id, repo, protocol`,
    `LIMIT 10000`,
    `FORMAT JSON`,
  ].join("\n");
}

/** Shapes rows from storageWritesSql; rows must carry the tier of the query that produced them. */
export function shapeStorageEstimate(rows: Record<string, unknown>[], knownNames: ReadonlyMap<number, string>): StorageRepoStats[] {
  const drafts = new Map<number, StorageRepoStats>();
  for (const row of rows) {
    const repoId = Number(row.repo_id);
    if (!Number.isSafeInteger(repoId) || repoId <= 0) continue;
    const stats = drafts.get(repoId) ?? emptyRepo(repoId);
    drafts.set(repoId, stats);
    const bytes = num(row.bytes);
    const objects = num(row.objects);
    const protocol = String(row.protocol) as StorageProtocol;
    if (Object.hasOwn(stats.byProtocol, protocol)) {
      stats.byProtocol[protocol].bytes += bytes;
      stats.byProtocol[protocol].objects += objects;
    }
    if (row.tier === "main") {
      stats.main.bytes += bytes;
      stats.main.objects += objects;
    } else if (row.tier === "rama") {
      stats.rama.bytes += bytes;
      stats.rama.objects += objects;
    }
    stats.totalBytes += bytes;
    stats.totalObjects += objects;
    if (typeof row.repo === "string" && row.repo !== "") stats.repo = row.repo;
  }
  return [...drafts.values()]
    .map((stats) => {
      stats.repo ??= knownNames.get(stats.repoId) ?? null;
      return stats;
    })
    .sort((a, b) => a.repoId - b.repoId);
}

function totals(value: unknown): value is StorageTotals {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.bytes === "number" && typeof v.objects === "number";
}

function repoStats(value: unknown): value is StorageRepoStats {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.repoId === "number" &&
    Number.isSafeInteger(v.repoId) &&
    v.repoId > 0 &&
    typeof v.totalBytes === "number" &&
    typeof v.totalObjects === "number" &&
    totals(v.main) &&
    totals(v.rama) &&
    typeof v.byProtocol === "object" &&
    v.byProtocol !== null
  );
}

/** Validates the snapshot shape enough to never turn a corrupt internal object into a 500. */
export function parseStorageSnapshot(value: unknown): StorageSnapshot | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.generatedAt !== "string" || v.source !== "r2_snapshot" || !Array.isArray(v.repos)) return null;
  const prunedValue = typeof v.pruned === "object" && v.pruned !== null ? (v.pruned as Record<string, unknown>) : {};
  const pruned = {
    keys: num(prunedValue.keys),
    blobs: num(prunedValue.blobs),
    bytes: num(prunedValue.bytes),
  };
  return { generatedAt: v.generatedAt, source: "r2_snapshot", pruned, repos: v.repos.filter(repoStats) };
}

export function filterStorageRepos(
  repos: StorageRepoStats[],
  allowed: readonly number[] | undefined,
  knownNames: ReadonlyMap<number, string>,
): StorageRepoStats[] {
  return repos
    .filter((repo) => allowed === undefined || allowed.includes(repo.repoId))
    .map((repo) => ({ ...repo, repo: repo.repo ?? knownNames.get(repo.repoId) ?? null }));
}
