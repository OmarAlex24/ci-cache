/** The Worker's bindings, vars and secrets. See the README for the full list. */
export interface Env {
  /** R2 bucket holding the cache. */
  CACHE: R2Bucket;
  /** Workers Analytics Engine: one data point per cache request. */
  METRICS?: AnalyticsEngineDataset;
  /** Workers Rate Limiting: counts requests without a valid credential, per client IP. */
  BAD_CREDENTIAL_LIMITER?: RateLimit;

  /** Secret: HMAC key for session tokens (≥ 32 characters). */
  SESSION_SECRET: string;
  /** Secret: JSON `{ "<sha256 hex of the key>": { repoId, repo, label, branches?, sharedPool? } }` (src/session/keys.ts). */
  SANDBOX_KEYS?: string;
  /** Secret: JSON `{ "<sha256 hex of the key>": { label, repoIds? } }`, read-only keys for /v1/stats. */
  STATS_KEYS?: string;
  /** Secret: Cloudflare account for the Analytics Engine SQL API. */
  CF_ACCOUNT_ID?: string;
  /** Secret: API token with the "Account Analytics: Read" permission. */
  CF_API_TOKEN?: string;

  CACHE_AUDIENCE: string;
  ALLOWED_OWNERS: string;
  MAIN_WRITE_EVENTS?: string;
  MAIN_REFS?: string;
  SESSION_TTL_SECONDS?: string;
  MAX_ARTIFACT_BYTES?: string;
  /** Maximum bytes in one archive object (default 4 GiB). */
  MAX_ARCHIVE_BYTES?: string;
  /** Multipart part size for archive uploads (default 32 MiB; R2 requires >= 5 MiB outside tests). */
  ARCHIVE_PART_BYTES?: string;
  /** Archives at most this size use one PUT instead of multipart (default 32 MiB). */
  ARCHIVE_SINGLE_MAX_BYTES?: string;
  /** Analytics Engine dataset name (the same as in the METRICS binding). */
  METRICS_DATASET?: string;
  /** Sandbox writes on a branch from which an alert is raised if CI reused none of them. */
  REUSE_ALERT_MIN_WRITES?: string;
  /** Archive generations kept per family in main/ (default 3; 0 disables pruning there). */
  ARCHIVE_KEEP_GENERATIONS_MAIN?: string;
  /** Archive generations kept per family in branch tiers (default 2; 0 disables pruning there). */
  ARCHIVE_KEEP_GENERATIONS_BRANCH?: string;
  /** "false" turns off the rate limit on failed credentials (the binding sets the number). */
  RATE_LIMIT_BAD_CREDENTIALS?: string;
  /** Sandbox sessions on MAIN_REFS: "auto" (default), "true" (always main-ro), or "false" (legacy rama). */
  SANDBOX_MAIN_READONLY?: string;
  /** Comma-separated positive integer GitHub repoIds opted into the shared non-main pool. */
  SHARED_RAMA_REPOS?: string;
  /** "true" allows public repos in SHARED_RAMA_REPOS to enter the shared pool via OIDC (default "false"). */
  SHARED_RAMA_ALLOW_PUBLIC?: string;
}

declare global {
  namespace Cloudflare {
    // So that `env` from "cloudflare:workers" (tests) has the Worker's type.
    interface Env extends WorkerEnv {}
  }
}
type WorkerEnv = Env;
