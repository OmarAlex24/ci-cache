import type { SandboxMainReadonly } from "../config.ts";
import type { SandboxKeyEntry } from "./keys.ts";
import type { SessionPool, Tier } from "./token.ts";

export type RepositoryVisibility = "public" | "private" | "internal";

export interface GithubRunClaims {
  event_name: string;
  ref: string;
  head_ref?: string | undefined;
  base_ref?: string | undefined;
  repository_visibility?: RepositoryVisibility | undefined;
}

export interface TierPolicy {
  mainWriteEvents: ReadonlySet<string>;
  mainRefs: ReadonlySet<string>;
}

export interface SandboxTierPolicy {
  mainRefs: ReadonlySet<string>;
  sandboxMainReadonly: SandboxMainReadonly;
}

export interface SharedPoolPolicy {
  sharedRamaRepos: ReadonlySet<number>;
  sharedRamaAllowPublic: boolean;
}

export interface ResolvedTier {
  tier: Tier;
  branch: string;
  baseBranch?: string;
}

const HEADS = "refs/heads/";

function refName(ref: string): string {
  return ref.startsWith(HEADS) ? ref.slice(HEADS.length) : ref;
}

/**
 * Decides the tier from who the client is (never from what it asks for). Order:
 * 1. a write event (push) on a main ref → `main`;
 * 2. `pull_request_target` → isolated `rama` under `prt/<head_ref>` (never collides with
 *    internal branches, never gets `baseBranch`, never enters the shared pool) or `main-ro`
 *    if `head_ref` is absent on a main ref. External fork PRs receive OIDC tokens on
 *    `pull_request_target` with an attacker-controlled `head_ref`, so they must never map
 *    to an internal branch's cache key;
 * 3. has `head_ref` (`pull_request`) → `rama` = `head_ref`, with optional stacked-PR
 *    `baseBranch` = `base_ref` when `base_ref` differs from `head_ref` and is not in `MAIN_REFS`;
 * 4. another event on a main ref (`schedule`, `workflow_dispatch`...) → `main-ro`;
 * 5. any other ref (branch `push`, `merge_group`, tag...) → `rama` = the ref's name.
 */
export function resolveTier(claims: GithubRunClaims, policy: TierPolicy): ResolvedTier {
  const onMainRef = policy.mainRefs.has(claims.ref);
  if (onMainRef && policy.mainWriteEvents.has(claims.event_name)) {
    return { tier: "main", branch: refName(claims.ref) };
  }
  if (claims.event_name === "pull_request_target") {
    if (claims.head_ref) return { tier: "rama", branch: `prt/${claims.head_ref}` };
    return onMainRef
      ? { tier: "main-ro", branch: refName(claims.ref) }
      : { tier: "rama", branch: `prt/${refName(claims.ref)}` };
  }
  if (claims.head_ref) {
    const baseBranch =
      claims.event_name === "pull_request" &&
      claims.base_ref &&
      claims.base_ref !== claims.head_ref &&
      !policy.mainRefs.has(`${HEADS}${claims.base_ref}`)
        ? claims.base_ref
        : undefined;
    return {
      tier: "rama",
      branch: claims.head_ref,
      ...(baseBranch !== undefined ? { baseBranch } : {}),
    };
  }
  if (onMainRef) return { tier: "main-ro", branch: refName(claims.ref) };
  return { tier: "rama", branch: refName(claims.ref) };
}

/**
 * Decides the tier for a sandbox `sk_` session. A sandbox can never write to `main/`:
 * - on a branch in `MAIN_REFS`: `main-ro` under `"true"`, or under `"auto"` when the
 *   client advertises read-only support (`x-ci-cache-ro-capable: 1`); otherwise legacy `rama`;
 * - on any other branch: `rama`.
 * The capability header can only narrow a `MAIN_REFS` sandbox session to read-only; it can
 * never widen permissions or choose a writable tier.
 */
export function resolveSandboxTier(
  branch: string,
  policy: SandboxTierPolicy,
  options: { roCapable?: boolean } = {},
): Tier {
  if (policy.mainRefs.has(`${HEADS}${branch}`)) {
    if (policy.sandboxMainReadonly === "true") return "main-ro";
    if (policy.sandboxMainReadonly === "auto" && options.roCapable === true) return "main-ro";
  }
  return "rama";
}

/**
 * Decides whether a CI OIDC session enters the repo's opt-in shared non-main pool.
 * Never applies outside `rama`, never to `pull_request_target`, and never to non-private
 * repos (including `repository_visibility === "public"` or omitted) unless
 * `SHARED_RAMA_ALLOW_PUBLIC` is true.
 */
export function resolveCiPool(
  repoId: number,
  tier: Tier,
  claims: Pick<GithubRunClaims, "event_name" | "repository_visibility">,
  policy: SharedPoolPolicy,
): SessionPool | undefined {
  if (tier !== "rama") return undefined;
  if (!policy.sharedRamaRepos.has(repoId)) return undefined;
  if (claims.event_name === "pull_request_target") return undefined;
  if (
    !policy.sharedRamaAllowPublic &&
    claims.repository_visibility !== "private" &&
    claims.repository_visibility !== "internal"
  ) {
    return undefined;
  }
  return "shared";
}

/**
 * Decides whether a sandbox `sk_` session enters the repo's opt-in shared non-main pool.
 * Never applies outside `rama`, to branch-bound keys (`branches`), or to keys with
 * `sharedPool: false`.
 */
export function resolveSandboxPool(
  entry: SandboxKeyEntry,
  tier: Tier,
  policy: Pick<SharedPoolPolicy, "sharedRamaRepos">,
): SessionPool | undefined {
  if (tier !== "rama") return undefined;
  if (!policy.sharedRamaRepos.has(entry.repoId)) return undefined;
  if (entry.branches !== undefined || entry.sharedPool === false) return undefined;
  return "shared";
}
