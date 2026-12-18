import { branchKey } from "../crypto.ts";
import type { SessionClaims, SessionKind } from "../session/token.ts";
import { untimed, type Timer } from "../timing.ts";

/** Protocols that share the `<tier>/<repoId>[/<branchKey>]/<protocol>/...` layout. */
export type Protocol = "turbo" | "sccache" | "go" | "archive";

/** Where a read came from: own branch, stacked base branch, shared non-main pool, or main/. */
export type ReadSource = "own" | "main" | "base" | "shared";

/**
 * Sentinel hashed by `branchKey()` for the opt-in shared non-main pool. Contains NUL (`\0`),
 * which valid git branches and the sandbox `BRANCH` regex reject, so its 16-hex key under
 * `ramas/<repoId>/<sharedPoolKey>/` cannot collide with any branch while remaining covered
 * by `ramas-7d` and `src/storage/maintenance.ts`.
 */
export const SHARED_POOL_SENTINEL = "\0shared";

const BRANCH_KEY_CACHE_MAX = 512;
const branchKeyCache = new Map<string, string>();

/** Bounded isolate-level LRU memoization around SHA-256 `branchKey()`. */
export async function cachedBranchKey(branch: string): Promise<string> {
  const cached = branchKeyCache.get(branch);
  if (cached !== undefined) {
    branchKeyCache.delete(branch);
    branchKeyCache.set(branch, cached);
    return cached;
  }
  const key = await branchKey(branch);
  if (branchKeyCache.size >= BRANCH_KEY_CACHE_MAX) {
    const oldest = branchKeyCache.keys().next().value;
    if (oldest !== undefined) branchKeyCache.delete(oldest);
  }
  branchKeyCache.set(branch, key);
  return key;
}

let cachedSharedPoolKey: string | undefined;

export async function sharedPoolKey(): Promise<string> {
  cachedSharedPoolKey ??= await cachedBranchKey(SHARED_POOL_SENTINEL);
  return cachedSharedPoolKey;
}

export interface TierLayout {
  /** Prefix the session writes to; null if it is read-only (main-ro). */
  write: string | null;
  /** Read prefixes in priority order. */
  read: { prefix: string; source: ReadSource }[];
}

export function mainPrefix(repoId: number, protocol: Protocol): string {
  return `main/${repoId}/${protocol}/`;
}

export async function branchPrefix(repoId: number, branch: string, protocol: Protocol): Promise<string> {
  return `ramas/${repoId}/${await cachedBranchKey(branch)}/${protocol}/`;
}

export async function sharedPrefix(repoId: number, protocol: Protocol): Promise<string> {
  return `ramas/${repoId}/${await sharedPoolKey()}/${protocol}/`;
}

/**
 * Maps the session's tier to R2 prefixes:
 * - main:    reads and writes main/.
 * - main-ro: only reads main/ (never ramas/).
 * - rama (shared pool, exact protocols turbo/sccache/go): writes to the repo's shared pool
 *   under ramas/; reads [main, shared] (or [main, own, shared] for CI when the repo also has
 *   isolated/branch-bound sandbox keys). `main/` always wins over `shared`.
 * - rama (archive, or per-branch exact protocols): writes to its own branch; reads
 *   [own, main] normally, or with a stacked `baseBranch`: [own, main, base] for exact
 *   protocols (`main/` beats untrusted `base`) and [own, base, main] for `archive`.
 */
export async function tierLayout(session: SessionClaims, protocol: Protocol): Promise<TierLayout> {
  const main = mainPrefix(session.repoId, protocol);
  switch (session.tier) {
    case "main":
      return { write: main, read: [{ prefix: main, source: "main" }] };
    case "main-ro":
      return { write: null, read: [{ prefix: main, source: "main" }] };
    case "rama": {
      if (session.pool === "shared" && protocol !== "archive") {
        const shared = await sharedPrefix(session.repoId, protocol);
        if (session.kind === "ci" && session.hasBoundKeys === true) {
          const own = await branchPrefix(session.repoId, session.branch, protocol);
          return {
            write: shared,
            read: [
              { prefix: main, source: "main" },
              { prefix: own, source: "own" },
              { prefix: shared, source: "shared" },
            ],
          };
        }
        return {
          write: shared,
          read: [
            { prefix: main, source: "main" },
            { prefix: shared, source: "shared" },
          ],
        };
      }
      const own = await branchPrefix(session.repoId, session.branch, protocol);
      const hasBase = session.baseBranch !== undefined && session.baseBranch !== session.branch;
      if (!hasBase) {
        return {
          write: own,
          read: [
            { prefix: own, source: "own" },
            { prefix: main, source: "main" },
          ],
        };
      }
      const base = await branchPrefix(session.repoId, session.baseBranch!, protocol);
      if (protocol === "archive") {
        return {
          write: own,
          read: [
            { prefix: own, source: "own" },
            { prefix: base, source: "base" },
            { prefix: main, source: "main" },
          ],
        };
      }
      return {
        write: own,
        read: [
          { prefix: own, source: "own" },
          { prefix: main, source: "main" },
          { prefix: base, source: "base" },
        ],
      };
    }
  }
}

/**
 * Cache fingerprints (`scripts/cache-fingerprint.sh` output) live under the session's own
 * tier prefix, so the two lifecycle rules (`ramas-7d`, `main-30d`) cover them too:
 *   ramas/<repoId>/<branchKey>/fingerprint/<kind>   (kind = sandbox | ci)
 *   ramas/<repoId>/<sharedPoolKey>/fingerprint/sandbox  (latest copy for shared-pool sandboxes)
 *   main/<repoId>/fingerprint/ci
 * Not a `Protocol`: fingerprints are not cache objects and never reach the metrics.
 */
export interface FingerprintLocation {
  key: string;
  kind: SessionKind;
  source: ReadSource;
}

async function branchFingerprintKey(repoId: number, branch: string, kind: SessionKind): Promise<string> {
  return `ramas/${repoId}/${await cachedBranchKey(branch)}/fingerprint/${kind}`;
}

export async function sharedFingerprintKey(repoId: number, kind: SessionKind): Promise<string> {
  return `ramas/${repoId}/${await sharedPoolKey()}/fingerprint/${kind}`;
}

const mainFingerprintKey = (repoId: number) => `main/${repoId}/fingerprint/ci`;

/** Where the session writes its primary fingerprint; null on main-ro (read-only). */
export async function ownFingerprintKey(session: SessionClaims): Promise<string | null> {
  switch (session.tier) {
    case "main":
      return mainFingerprintKey(session.repoId);
    case "main-ro":
      return null;
    case "rama":
      return branchFingerprintKey(session.repoId, session.branch, session.kind);
  }
}

/**
 * All keys written on `PUT /v1/fingerprint` (empty on `main-ro`).
 * Shared-pool sandboxes write both their per-branch fingerprint and the repo's shared
 * sandbox fingerprint so renamed-branch / shared-pool PR CI can still compare.
 */
export async function ownFingerprintKeys(session: SessionClaims): Promise<string[]> {
  const primary = await ownFingerprintKey(session);
  if (primary === null) return [];
  if (session.tier === "rama" && session.kind === "sandbox" && session.pool === "shared") {
    return [primary, await sharedFingerprintKey(session.repoId, "sandbox")];
  }
  return [primary];
}

/**
 * The fingerprint a session compares itself against, in order:
 * - branch-tier CI: the sandbox fingerprint of its own branch (and, when in the shared
 *   pool, the repo's latest shared sandbox fingerprint as fallback);
 * - sandbox: the CI fingerprint of its branch, then main's CI fingerprint;
 * - main and main-ro: none (nothing writes a counterpart there).
 */
export async function counterpartFingerprints(session: SessionClaims): Promise<FingerprintLocation[]> {
  if (session.tier !== "rama") return [];
  if (session.kind === "ci") {
    const locations: FingerprintLocation[] = [
      { key: await branchFingerprintKey(session.repoId, session.branch, "sandbox"), kind: "sandbox", source: "own" },
    ];
    if (session.pool === "shared") {
      locations.push({
        key: await sharedFingerprintKey(session.repoId, "sandbox"),
        kind: "sandbox",
        source: "shared",
      });
    }
    return locations;
  }
  return [
    { key: await branchFingerprintKey(session.repoId, session.branch, "ci"), kind: "ci", source: "own" },
    { key: mainFingerprintKey(session.repoId), kind: "ci", source: "main" },
  ];
}

async function branchTurboFingerprintKey(repoId: number, branch: string, kind: SessionKind): Promise<string> {
  return `ramas/${repoId}/${await cachedBranchKey(branch)}/fingerprint/turbo-${kind}`;
}

export async function sharedTurboFingerprintKey(repoId: number, kind: SessionKind): Promise<string> {
  return `ramas/${repoId}/${await sharedPoolKey()}/fingerprint/turbo-${kind}`;
}

const mainTurboFingerprintKey = (repoId: number) => `main/${repoId}/fingerprint/turbo-ci`;

/** Where the session writes its sanitized Turbo run digest; null on main-ro. */
export async function ownTurboFingerprintKey(session: SessionClaims): Promise<string | null> {
  switch (session.tier) {
    case "main":
      return mainTurboFingerprintKey(session.repoId);
    case "main-ro":
      return null;
    case "rama":
      return branchTurboFingerprintKey(session.repoId, session.branch, session.kind);
  }
}

/** All keys written on `PUT /v1/fingerprint/turbo` (empty on `main-ro`). */
export async function ownTurboFingerprintKeys(session: SessionClaims): Promise<string[]> {
  const primary = await ownTurboFingerprintKey(session);
  if (primary === null) return [];
  if (session.tier === "rama" && session.kind === "sandbox" && session.pool === "shared") {
    return [primary, await sharedTurboFingerprintKey(session.repoId, "sandbox")];
  }
  return [primary];
}

/** Counterpart sanitized Turbo run digests to compare against, in priority order. */
export async function counterpartTurboFingerprints(session: SessionClaims): Promise<FingerprintLocation[]> {
  if (session.tier !== "rama") return [];
  if (session.kind === "ci") {
    const locations: FingerprintLocation[] = [
      { key: await branchTurboFingerprintKey(session.repoId, session.branch, "sandbox"), kind: "sandbox", source: "own" },
    ];
    if (session.pool === "shared") {
      locations.push({
        key: await sharedTurboFingerprintKey(session.repoId, "sandbox"),
        kind: "sandbox",
        source: "shared",
      });
    }
    return locations;
  }
  return [
    { key: await branchTurboFingerprintKey(session.repoId, session.branch, "ci"), kind: "ci", source: "own" },
    { key: mainTurboFingerprintKey(session.repoId), kind: "ci", source: "main" },
  ];
}

export type ReadResult = "hit" | "hit-main" | "miss";

/** Result for metrics: `hit-main` = a branch hit thanks to main/. */
export function readResult(session: SessionClaims, source: ReadSource | null): ReadResult {
  if (source === null) return "miss";
  return session.tier === "rama" && source === "main" ? "hit-main" : "hit";
}

/**
 * Reads the tier's prefixes **concurrently** and keeps the first one that exists, in
 * `layout.read` order (the branch before main/). That way a branch miss or a hit from
 * main/ costs one R2 round trip instead of two; in exchange, a branch makes two R2 read
 * operations per request. Reads that are not needed are discarded.
 */
async function firstInOrder<T>(
  layout: TierLayout,
  read: (prefix: string, source: ReadSource) => Promise<T | null>,
  release: (value: T) => Promise<unknown> | void,
  concurrent = true,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ object: T; source: ReadSource; prefix: string } | null> {
  if (!concurrent || layout.read.length <= 1) {
    for (const { prefix, source } of layout.read) {
      const object = await read(prefix, source);
      if (object) return { object, source, prefix };
    }
    return null;
  }
  const pending = layout.read.map(({ prefix, source }) => ({ prefix, source, result: read(prefix, source) }));
  let index = 0;
  try {
    for (; index < pending.length; index++) {
      const { prefix, source, result } = pending[index]!;
      const object = await result;
      if (object) return { object, source, prefix };
    }
    return null;
  } finally {
    // The ones no longer needed: release the body and don't leave their errors unhandled.
    for (const rest of pending.slice(index + 1)) {
      const cleanup = rest.result.then(
        (value) => (value ? release(value) : undefined),
        () => undefined,
      );
      if (waitUntil) waitUntil(cleanup);
      else void cleanup;
    }
  }
}

/**
 * GET with fallback: returns the first object found and which prefix it came from.
 * `time` measures each read as `r2-own` / `r2-main` (Server-Timing).
 */
export function getWithFallback(
  bucket: R2Bucket,
  layout: TierLayout,
  name: string,
  time: Timer = untimed,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ object: R2ObjectBody; source: ReadSource; prefix: string } | null> {
  return firstInOrder(
    layout,
    (prefix, source) => time(`r2-${source}`, () => bucket.get(prefix + name)),
    (object) => object.body.cancel().catch(() => undefined),
    true,
    waitUntil,
  );
}

/**
 * HEAD with fallback. `concurrent: false` reads main/ only if the branch doesn't have it:
 * for Turbo's batch query, which already fires hundreds of HEADs in parallel and gains
 * nothing from doubling the R2 operations (they count against the Worker's subrequest limit).
 */
export function headWithFallback(
  bucket: R2Bucket,
  layout: TierLayout,
  name: string,
  time: Timer = untimed,
  concurrent = true,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ object: R2Object; source: ReadSource; prefix: string } | null> {
  return firstInOrder(
    layout,
    (prefix, source) => time(`r2-${source}`, () => bucket.head(prefix + name)),
    () => undefined,
    concurrent,
    waitUntil,
  );
}
