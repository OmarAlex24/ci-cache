// Polls the Worker's read-only API with the rk_ key and stores one snapshot set per poll.
// The URL and the key live only in this process: errors name the path and the status, never
// the host or the Authorization header, so nothing secret reaches SQLite or the browser.

import type { DatabaseSync } from "node:sqlite";

import {
  insertBranch,
  insertSnapshot,
  insertStorage,
  insertSyncRun,
  prune,
  transaction,
  type StoredRange,
} from "./db.ts";
import { parseBranches, parseRepos, parseStats, parseStorage, type NormalizedBranches, type NormalizedStats, type NormalizedStorage, type RepoListEntry } from "./parse.ts";

/** 1h and 24h feed the hourly and daily trend; 7d and 30d are the KPI ranges. */
export const POLLED_RANGES: readonly StoredRange[] = ["1h", "24h", "7d", "30d"];
/** /v1/stats/branches only for the ranges the UI shows. */
const BRANCH_RANGES: readonly StoredRange[] = ["24h", "7d", "30d"];
const CONCURRENCY = 4;

export interface PollerOptions {
  db: DatabaseSync;
  baseUrl: string;
  statsKey: string;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

export interface PollResult {
  ok: boolean;
  error: string | null;
  storageAvailable: boolean;
}

class WorkerError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null) {
    super(message);
    this.status = status;
  }
}

const HINTS: Record<number, string> = {
  401: "the stats key was rejected; check CI_CACHE_STATS_KEY",
  403: "the stats key can't see this repository",
  429: "rate limited by the Worker",
  502: "the Worker couldn't reach Analytics Engine",
  503: "the Worker has no CF_ACCOUNT_ID or CF_API_TOKEN",
};

/** A message that is safe to store and show: path and status only. */
function describe(path: string, error: unknown): string {
  const route = path.split("?")[0];
  if (error instanceof WorkerError) return error.message;
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return `GET ${route} timed out`;
  const code = error instanceof Error && error.cause && typeof error.cause === "object" ? (error.cause as { code?: unknown }).code : undefined;
  // Node puts the hostname in the cause's message (getaddrinfo ENOTFOUND <host>): keep only the code.
  return typeof code === "string" && /^[A-Z_]+$/u.test(code) ? `GET ${route} failed (${code})` : `GET ${route} failed (network error)`;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export async function pollOnce(options: PollerOptions): Promise<PollResult> {
  const { db, statsKey } = options;
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const base = options.baseUrl.replace(/\/+$/u, "");
  const errors: string[] = [];

  async function getJson(path: string): Promise<unknown> {
    const res = await doFetch(`${base}${path}`, {
      headers: { authorization: `Bearer ${statsKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel();
      const route = path.split("?")[0];
      const hint = HINTS[res.status];
      throw new WorkerError(`GET ${route} answered ${res.status}${hint ? `: ${hint}` : ""}`, res.status);
    }
    return res.json();
  }

  async function attempt<T>(path: string, parse: (body: unknown) => T): Promise<T | null> {
    try {
      return parse(await getJson(path));
    } catch (error) {
      errors.push(describe(path, error));
      return null;
    }
  }

  const capturedAt = now();

  const repoLists = await mapLimit(POLLED_RANGES, CONCURRENCY, (range) =>
    attempt(`/v1/stats/repos?range=${range}`, parseRepos).then((repos) => ({ range, repos })),
  );

  type StatsJob = { range: StoredRange; repo: RepoListEntry };
  const statsJobs: StatsJob[] = repoLists.flatMap(({ range, repos }) => (repos ?? []).map((repo) => ({ range, repo })));
  const branchJobs = statsJobs.filter((j) => BRANCH_RANGES.includes(j.range));

  const [stats, branches, storage] = await Promise.all([
    mapLimit(statsJobs, CONCURRENCY, (job) =>
      attempt(`/v1/stats?repo=${job.repo.repoId}&range=${job.range}`, parseStats).then((s) => ({ job, stats: s })),
    ),
    mapLimit(branchJobs, CONCURRENCY, (job) =>
      attempt(`/v1/stats/branches?repo=${job.repo.repoId}&range=${job.range}&includeDiff=true`, parseBranches).then((b) => ({
        job,
        branches: b,
      })),
    ),
    fetchStorage(),
  ]);

  async function fetchStorage(): Promise<{ available: boolean; data: NormalizedStorage | null }> {
    try {
      return { available: true, data: parseStorage(await getJson("/v1/stats/storage")) };
    } catch (error) {
      // Workers older than the storage endpoint answer 404: not an error, just no storage panel.
      if (error instanceof WorkerError && error.status === 404) return { available: false, data: null };
      errors.push(describe("/v1/stats/storage", error));
      return { available: true, data: null };
    }
  }

  const reuseAlertMinWrites = firstMinWrites(branches.map((b) => b.branches));

  transaction(db, () => {
    for (const { range, repos } of repoLists) {
      for (const repo of repos ?? []) {
        insertSnapshot(db, { capturedAt, range, repoId: repo.repoId, repoName: repo.repo, counters: repo.totals });
      }
    }
    for (const { job, stats: s } of stats) {
      if (s) insertBreakdown(db, capturedAt, job, s);
    }
    for (const { job, branches: b } of branches) {
      for (const row of b?.branches ?? []) insertBranch(db, capturedAt, job.range, job.repo.repoId, row);
    }
    for (const repo of storage.data?.repos ?? []) insertStorage(db, capturedAt, repo, storage.data?.bucketBilledBytes ?? null);
    const error = errors.length === 0 ? null : errors.length === 1 ? errors[0]! : `${errors[0]} (and ${errors.length - 1} more)`;
    insertSyncRun(db, { finishedAt: now(), ok: errors.length === 0, error, storageAvailable: storage.available, reuseAlertMinWrites });
  });
  prune(db, capturedAt);

  return { ok: errors.length === 0, error: errors[0] ?? null, storageAvailable: storage.available };
}

function insertBreakdown(
  db: DatabaseSync,
  capturedAt: number,
  job: { range: StoredRange; repo: RepoListEntry },
  stats: NormalizedStats,
): void {
  const base = { capturedAt, range: job.range, repoId: job.repo.repoId, repoName: job.repo.repo };
  for (const [tier, counters] of Object.entries(stats.byTier)) insertSnapshot(db, { ...base, tier, counters });
  for (const [kind, counters] of Object.entries(stats.byKind)) insertSnapshot(db, { ...base, kind, counters });
  for (const [protocol, counters] of Object.entries(stats.byProtocol)) insertSnapshot(db, { ...base, protocol, counters });
}

function firstMinWrites(list: (NormalizedBranches | null)[]): number | null {
  for (const b of list) if (b?.reuseAlertMinWrites != null) return b.reuseAlertMinWrites;
  return null;
}

/** Polls now and every intervalSeconds; a poll never overlaps the previous one. */
export function startPoller(options: PollerOptions, intervalSeconds: number, log: (line: string) => void) {
  let running: Promise<PollResult> | null = null;
  const run = (): Promise<PollResult> => {
    running ??= pollOnce(options)
      .then((result) => {
        if (!result.ok) log(`ci-cache dashboard: poll failed: ${result.error}`);
        return result;
      })
      .catch((error: unknown) => {
        // Only SQLite can throw here (pollOnce catches every request); keep the loop alive.
        log(`ci-cache dashboard: could not store the poll: ${error instanceof Error ? error.message : "unknown error"}`);
        return { ok: false, error: "could not store the poll", storageAvailable: true };
      })
      .finally(() => {
        running = null;
      });
    return running;
  };
  void run();
  const timer = setInterval(() => void run(), intervalSeconds * 1000);
  timer.unref();
  return { syncNow: run, stop: () => clearInterval(timer) };
}
