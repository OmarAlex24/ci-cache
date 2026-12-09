import { readConfig } from "../config.ts";
import type { Env } from "../env.ts";
import { sandboxRepoNames } from "../session/keys.ts";

// The six-hour storage cron: list the bucket (resumably), prune superseded archive
// generations and write an exact per-repo storage snapshot. Internal objects live in
// main/0/, which the cache-key parser deliberately cannot match as a repository id.

export const STORAGE_SNAPSHOT_KEY = "main/0/storage-snapshot.json";
export const STORAGE_SCAN_STATE_KEY = "main/0/storage-scan-state.json";
const DEFAULT_MAX_PAGES = 4000;
const LIST_LIMIT = 1000;
const CONCURRENCY = 12;

const STORAGE_PROTOCOLS = ["turbo", "sccache", "go", "archive", "fingerprint"] as const;
export type StorageProtocol = (typeof STORAGE_PROTOCOLS)[number];
const CACHE_OBJECT = /^(main|ramas)\/([1-9]\d*)\/(?:([0-9a-f]{16})\/)?(turbo|sccache|go|archive|fingerprint)\//u;

export interface StorageTotals {
  bytes: number;
  objects: number;
}

export interface StorageRepoStats {
  repoId: number;
  repo: string | null;
  totalBytes: number;
  totalObjects: number;
  main: StorageTotals;
  rama: StorageTotals & { branches: number };
  activeBranches: number;
  byProtocol: Record<StorageProtocol, StorageTotals>;
}

export interface StoragePrunedStats {
  keys: number;
  blobs: number;
  bytes: number;
}

export interface StorageSnapshot {
  generatedAt: string;
  source: "r2_snapshot";
  pruned: StoragePrunedStats;
  repos: StorageRepoStats[];
}

interface ParsedKey {
  tier: "main" | "ramas";
  repoId: number;
  branchKey?: string;
  protocol: StorageProtocol;
  scopePrefix: string;
  rest: string;
}

interface ArchiveKeyEntry {
  objectKey: string;
  scopePrefix: string;
  encodedKey: string;
  decodedKey: string;
  family: string;
  size: number;
  uploaded: number;
  branch: boolean;
}

interface Draft {
  stats: StorageRepoStats;
  branchObjects: Map<string, number>;
}

const zeroTotals = (): StorageTotals => ({ bytes: 0, objects: 0 });

function emptyStats(repoId: number): StorageRepoStats {
  return {
    repoId,
    repo: null,
    totalBytes: 0,
    totalObjects: 0,
    main: zeroTotals(),
    rama: { ...zeroTotals(), branches: 0 },
    activeBranches: 0,
    byProtocol: Object.fromEntries(STORAGE_PROTOCOLS.map((protocol) => [protocol, zeroTotals()])) as Record<StorageProtocol, StorageTotals>,
  };
}

function parseStorageKey(key: string): ParsedKey | null {
  const match = CACHE_OBJECT.exec(key);
  if (!match) return null;
  const tier = match[1] as "main" | "ramas";
  const branchKey = match[3];
  if ((tier === "main") === (branchKey !== undefined)) return null;
  const repoId = Number(match[2]);
  const scopePrefix = tier === "main" ? `main/${repoId}/` : `ramas/${repoId}/${branchKey}/`;
  return {
    tier,
    repoId,
    ...(branchKey === undefined ? {} : { branchKey }),
    protocol: match[4] as StorageProtocol,
    scopePrefix,
    rest: key.slice(scopePrefix.length),
  };
}

function decodeArchiveKey(encoded: string): string {
  return encoded
    .replaceAll("%2F", "/")
    .replaceAll("%3F", "?")
    .replaceAll("%23", "#")
    .replaceAll("%5C", "\\")
    .replaceAll("%25", "%");
}

function digestSegment(segment: string): boolean {
  if (/^(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64}|[0-9a-f]{128})$/iu.test(segment)) return true;
  return segment.length >= 24 && /^[A-Za-z0-9+/_]+={0,2}$/u.test(segment) && /[0-9A-Z+/=_]/u.test(segment);
}

/** The same trailing-volatile-segment family rule as prune/prune.sh. */
export function archiveKeyFamily(key: string): string {
  const parts = key.split("-");
  let changed = true;
  while (changed) {
    changed = false;
    while (parts.length > 1 && digestSegment(parts[parts.length - 1] ?? "")) {
      parts.pop();
      changed = true;
    }
    if (parts.length >= 3) {
      const large = parts[parts.length - 2] ?? "";
      const small = parts[parts.length - 1] ?? "";
      if (/^\d{4,}$/u.test(large) && /^\d{1,2}$/u.test(small)) {
        parts.pop();
        parts.pop();
        changed = true;
      }
    }
  }
  return parts.join("-") || key;
}

function draftFor(drafts: Map<number, Draft>, repoId: number): Draft {
  let draft = drafts.get(repoId);
  if (!draft) {
    draft = { stats: emptyStats(repoId), branchObjects: new Map() };
    drafts.set(repoId, draft);
  }
  return draft;
}

function accountObject(drafts: Map<number, Draft>, parsed: ParsedKey, size: number, delta: 1 | -1): void {
  const draft = draftFor(drafts, parsed.repoId);
  const bytes = delta * size;
  draft.stats.totalBytes += bytes;
  draft.stats.totalObjects += delta;
  draft.stats.byProtocol[parsed.protocol].bytes += bytes;
  draft.stats.byProtocol[parsed.protocol].objects += delta;
  if (parsed.tier === "main") {
    draft.stats.main.bytes += bytes;
    draft.stats.main.objects += delta;
    return;
  }
  draft.stats.rama.bytes += bytes;
  draft.stats.rama.objects += delta;
  const branch = parsed.branchKey ?? "";
  const count = (draft.branchObjects.get(branch) ?? 0) + delta;
  if (count <= 0) draft.branchObjects.delete(branch);
  else draft.branchObjects.set(branch, count);
}

function finishDrafts(drafts: Map<number, Draft>, names: ReadonlyMap<number, string>): StorageRepoStats[] {
  return [...drafts.values()]
    .filter((draft) => draft.stats.totalObjects > 0)
    .map((draft) => {
      draft.stats.activeBranches = draft.branchObjects.size;
      draft.stats.rama.branches = draft.branchObjects.size;
      draft.stats.repo = names.get(draft.stats.repoId) ?? null;
      return draft.stats;
    })
    .sort((a, b) => a.repoId - b.repoId);
}

async function mapLimit<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const index = next++;
        if (index >= items.length) return;
        await worker(items[index] as T);
      }
    }),
  );
}

function manifestBlobId(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const blobId = (value as Record<string, unknown>).blobId;
  return typeof blobId === "string" && blobId.length > 0 && blobId.length <= 128 ? blobId : null;
}

interface ScanState {
  cursor?: string;
  drafts: { stats: StorageRepoStats; branchObjects: [string, number][] }[];
  archiveKeys: ArchiveKeyEntry[];
  archiveBlobs: [string, number][];
}

function serializeDrafts(drafts: ReadonlyMap<number, Draft>): ScanState["drafts"] {
  return [...drafts.values()].map((draft) => ({ stats: draft.stats, branchObjects: [...draft.branchObjects] }));
}

function scanState(value: unknown): ScanState | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.drafts) || !Array.isArray(v.archiveKeys) || !Array.isArray(v.archiveBlobs)) return null;
  return {
    ...(typeof v.cursor === "string" && v.cursor !== "" ? { cursor: v.cursor } : {}),
    drafts: v.drafts as ScanState["drafts"],
    archiveKeys: v.archiveKeys as ArchiveKeyEntry[],
    archiveBlobs: v.archiveBlobs as [string, number][],
  };
}

async function readScanState(bucket: R2Bucket): Promise<ScanState | null> {
  try {
    const object = await bucket.get(STORAGE_SCAN_STATE_KEY);
    return object ? scanState(await object.json()) : null;
  } catch {
    return null;
  }
}

async function writeScanState(
  bucket: R2Bucket,
  cursor: string,
  drafts: ReadonlyMap<number, Draft>,
  archiveKeys: ArchiveKeyEntry[],
  archiveBlobSizes: ReadonlyMap<string, number>,
): Promise<void> {
  await bucket.put(
    STORAGE_SCAN_STATE_KEY,
    JSON.stringify({
      v: 1,
      cursor,
      savedAt: new Date().toISOString(),
      drafts: serializeDrafts(drafts),
      archiveKeys,
      archiveBlobs: [...archiveBlobSizes],
    }),
    { httpMetadata: { contentType: "application/json" } },
  );
}

interface PruneResult extends StoragePrunedStats {}

async function pruneArchiveGenerations(
  bucket: R2Bucket,
  entries: ArchiveKeyEntry[],
  blobSizes: ReadonlyMap<string, number>,
  keepMain: number,
  keepBranch: number,
  deleteObject: (key: string, size: number) => void,
): Promise<PruneResult> {
  const pruned = { keys: 0, blobs: 0, bytes: 0 };
  const groups = new Map<string, ArchiveKeyEntry[]>();
  for (const entry of entries) {
    const id = `${entry.scopePrefix}\0${entry.family}`;
    const group = groups.get(id) ?? [];
    group.push(entry);
    groups.set(id, group);
  }

  const survivors: ArchiveKeyEntry[] = [];
  const superseded: ArchiveKeyEntry[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => b.uploaded - a.uploaded || a.objectKey.localeCompare(b.objectKey));
    const keep = group[0]?.branch ? keepBranch : keepMain;
    group.forEach((entry, index) => (keep > 0 && index >= keep ? superseded : survivors).push(entry));
  }
  if (superseded.length === 0) return pruned;

  const blobIds = new Map<string, string | null>();
  await mapLimit([...survivors, ...superseded], CONCURRENCY, async (entry) => {
    try {
      const object = await bucket.get(entry.objectKey);
      blobIds.set(entry.objectKey, object ? manifestBlobId(await object.json()) : null);
    } catch {
      blobIds.set(entry.objectKey, null);
    }
  });

  const survivingBlobs = new Map<string, Set<string>>();
  const unsafeScopes = new Set<string>();
  for (const entry of survivors) {
    const blobId = blobIds.get(entry.objectKey);
    if (!blobId) {
      // A survivor whose manifest cannot be read may still be the key keeping a deduped
      // blob alive. Prune its superseded key manifests, but never blobs in that scope.
      unsafeScopes.add(entry.scopePrefix);
      continue;
    }
    const set = survivingBlobs.get(entry.scopePrefix) ?? new Set<string>();
    set.add(blobId);
    survivingBlobs.set(entry.scopePrefix, set);
  }

  const blobDeletes = new Map<string, number>();
  await mapLimit(superseded, CONCURRENCY, async (entry) => {
    try {
      await bucket.delete(entry.objectKey);
      pruned.keys += 1;
      pruned.bytes += entry.size;
      deleteObject(entry.objectKey, entry.size);
    } catch {
      console.error("could not delete a superseded archive key");
    }
    const blobId = blobIds.get(entry.objectKey);
    if (!blobId || unsafeScopes.has(entry.scopePrefix) || survivingBlobs.get(entry.scopePrefix)?.has(blobId)) return;
    const blobKey = `${entry.scopePrefix}blobs/${blobId}`;
    if (!blobDeletes.has(blobKey)) blobDeletes.set(blobKey, blobSizes.get(blobKey) ?? 0);
  });

  await mapLimit([...blobDeletes], CONCURRENCY, async ([key, size]) => {
    try {
      await bucket.delete(key);
      pruned.blobs += 1;
      pruned.bytes += size;
      deleteObject(key, size);
    } catch {
      console.error("could not delete an unreferenced archive blob");
    }
  });
  return pruned;
}

export interface StorageMaintenanceResult {
  completed: boolean;
  pages: number;
  pruned: StoragePrunedStats;
  snapshot: StorageSnapshot | null;
}

/** Scans R2, prunes archive generations after a complete scan and writes the snapshot. */
export async function runStorageMaintenance(env: Env, options: { maxPages?: number } = {}): Promise<StorageMaintenanceResult> {
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const config = readConfig(env);
  const state = await readScanState(env.CACHE);
  const drafts = new Map<number, Draft>(
    (state?.drafts ?? []).map((draft) => [draft.stats.repoId, { stats: draft.stats, branchObjects: new Map(draft.branchObjects) }]),
  );
  const archiveKeys: ArchiveKeyEntry[] = [...(state?.archiveKeys ?? [])];
  const archiveBlobSizes = new Map<string, number>(state?.archiveBlobs ?? []);
  const removeObject = (key: string, size: number) => {
    const parsed = parseStorageKey(key);
    if (parsed) accountObject(drafts, parsed, size, -1);
  };

  let cursor = state?.cursor;
  let pages = 0;
  let complete = false;
  while (pages < maxPages) {
    let listed: R2Objects;
    try {
      listed = await env.CACHE.list({ limit: LIST_LIMIT, ...(cursor === undefined ? {} : { cursor }) });
    } catch (error) {
      if (pages > 0 && cursor !== undefined) {
        try {
          await writeScanState(env.CACHE, cursor, drafts, archiveKeys, archiveBlobSizes);
        } catch {
          console.error("could not checkpoint the storage scan");
        }
      }
      throw error;
    }
    pages += 1;
    for (const object of listed.objects) {
      const parsed = parseStorageKey(object.key);
      if (!parsed) continue;
      accountObject(drafts, parsed, object.size, 1);
      if (parsed.protocol !== "archive") continue;
      if (parsed.rest.startsWith("archive/keys/")) {
        const encodedKey = parsed.rest.slice("archive/keys/".length);
        if (encodedKey === "") continue;
        const decodedKey = decodeArchiveKey(encodedKey);
        archiveKeys.push({
          objectKey: object.key,
          scopePrefix: `${parsed.scopePrefix}archive/`,
          encodedKey,
          decodedKey,
          family: archiveKeyFamily(decodedKey),
          size: object.size,
          uploaded: object.uploaded.getTime(),
          branch: parsed.tier === "ramas",
        });
      } else if (parsed.rest.startsWith("archive/blobs/")) {
        archiveBlobSizes.set(object.key, object.size);
      }
    }
    if (!listed.truncated) {
      complete = true;
      break;
    }
    cursor = listed.cursor;
  }

  if (!complete) {
    if (cursor !== undefined) await writeScanState(env.CACHE, cursor, drafts, archiveKeys, archiveBlobSizes);
    return { completed: false, pages, pruned: { keys: 0, blobs: 0, bytes: 0 }, snapshot: null };
  }

  const pruned = await pruneArchiveGenerations(
    env.CACHE,
    archiveKeys,
    archiveBlobSizes,
    config.archiveKeepGenerationsMain,
    config.archiveKeepGenerationsBranch,
    removeObject,
  );
  const snapshot: StorageSnapshot = {
    generatedAt: new Date().toISOString(),
    source: "r2_snapshot",
    pruned,
    repos: finishDrafts(drafts, sandboxRepoNames(env.SANDBOX_KEYS)),
  };
  await env.CACHE.put(STORAGE_SNAPSHOT_KEY, JSON.stringify(snapshot), { httpMetadata: { contentType: "application/json" } });
  await env.CACHE.delete(STORAGE_SCAN_STATE_KEY);
  return { completed: true, pages, pruned, snapshot };
}
