import type { Env } from "./env.ts";
import { HttpError } from "./errors.ts";

export type SandboxMainReadonly = "auto" | "true" | "false";

export interface Config {
  audience: string;
  allowedOwners: ReadonlySet<string>;
  mainWriteEvents: ReadonlySet<string>;
  mainRefs: ReadonlySet<string>;
  sandboxMainReadonly: SandboxMainReadonly;
  sharedRamaRepos: ReadonlySet<number>;
  sharedRamaAllowPublic: boolean;
  sessionTtlSeconds: number;
  /** Per-object cap on PUT. 100 MB = a Worker's request body limit (Free/Pro plans). */
  maxArtifactBytes: number;
  /** Archive cache object cap (multipart makes objects larger than one Worker request). */
  maxArchiveBytes: number;
  /** Archive multipart part size before clamping to maxArtifactBytes. */
  archivePartBytes: number;
  /** Archive single-request threshold before clamping to maxArtifactBytes. */
  archiveSingleMaxBytes: number;
  metricsDataset: string;
  reuseAlertMinWrites: number;
  /** Archive generations kept per key family on main/ (0 disables pruning there). */
  archiveKeepGenerationsMain: number;
  /** Archive generations kept per key family on branch tiers (0 disables pruning there). */
  archiveKeepGenerationsBranch: number;
}

const DEFAULT_MAIN_WRITE_EVENTS = "push";
const DEFAULT_MAIN_REFS = "refs/heads/main,refs/heads/master";
const DEFAULT_SESSION_TTL_SECONDS = 6 * 60 * 60;
const DEFAULT_MAX_ARTIFACT_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_ARCHIVE_BYTES = 4 * 1024 * 1024 * 1024;
const DEFAULT_ARCHIVE_PART_BYTES = 32 * 1024 * 1024;
const DEFAULT_ARCHIVE_SINGLE_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_METRICS_DATASET = "ci_cache";
const DEFAULT_REUSE_ALERT_MIN_WRITES = 20;
const DEFAULT_ARCHIVE_KEEP_GENERATIONS_MAIN = 3;
const DEFAULT_ARCHIVE_KEEP_GENERATIONS_BRANCH = 2;
const DATASET = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;
export const MIN_SESSION_SECRET_LENGTH = 32;

function list(value: string | undefined, fallback: string, lowercase = false): Set<string> {
  const raw = value === undefined || value.trim() === "" ? fallback : value;
  return new Set(
    raw
      .split(",")
      .map((item) => (lowercase ? item.trim().toLowerCase() : item.trim()))
      .filter((item) => item !== ""),
  );
}

function positiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw misconfigured();
  return parsed;
}

function nonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw misconfigured();
  return parsed;
}

function dataset(value: string | undefined): string {
  const name = value === undefined || value.trim() === "" ? DEFAULT_METRICS_DATASET : value.trim();
  // It goes inside the SQL: plain identifiers only.
  if (!DATASET.test(name)) throw misconfigured();
  return name;
}

function sandboxMainReadonly(value: string | undefined): SandboxMainReadonly {
  if (value === undefined || value.trim() === "") return "auto";
  const normalized = value.trim().toLowerCase();
  if (normalized === "auto" || normalized === "true" || normalized === "false") return normalized;
  throw misconfigured();
}

function repoIdSet(value: string | undefined): Set<number> {
  if (value === undefined || value.trim() === "") return new Set();
  const ids = new Set<number>();
  for (const raw of value.split(",")) {
    const item = raw.trim();
    if (item === "") continue;
    if (!/^[1-9][0-9]{0,15}$/u.test(item)) throw misconfigured();
    const parsed = Number(item);
    if (!Number.isSafeInteger(parsed)) throw misconfigured();
    ids.add(parsed);
  }
  return ids;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw misconfigured();
}

const misconfigured = () => new HttpError(500, "misconfigured", "The service is not configured");

const CONFIG_CACHE_MAX = 64;
const UNSET = "\u0001";
const configCache = new Map<string, Config>();

function envFingerprint(env: Env): string {
  return (
    `${env.CACHE_AUDIENCE ?? UNSET}\0` +
    `${env.ALLOWED_OWNERS ?? UNSET}\0` +
    `${env.MAIN_WRITE_EVENTS ?? UNSET}\0` +
    `${env.MAIN_REFS ?? UNSET}\0` +
    `${env.SANDBOX_MAIN_READONLY ?? UNSET}\0` +
    `${env.SHARED_RAMA_REPOS ?? UNSET}\0` +
    `${env.SHARED_RAMA_ALLOW_PUBLIC ?? UNSET}\0` +
    `${env.SESSION_TTL_SECONDS ?? UNSET}\0` +
    `${env.MAX_ARTIFACT_BYTES ?? UNSET}\0` +
    `${env.MAX_ARCHIVE_BYTES ?? UNSET}\0` +
    `${env.ARCHIVE_PART_BYTES ?? UNSET}\0` +
    `${env.ARCHIVE_SINGLE_MAX_BYTES ?? UNSET}\0` +
    `${env.METRICS_DATASET ?? UNSET}\0` +
    `${env.REUSE_ALERT_MIN_WRITES ?? UNSET}\0` +
    `${env.ARCHIVE_KEEP_GENERATIONS_MAIN ?? UNSET}\0` +
    `${env.ARCHIVE_KEEP_GENERATIONS_BRANCH ?? UNSET}`
  );
}

export function readConfig(env: Env): Config {
  const key = envFingerprint(env);
  const cached = configCache.get(key);
  if (cached !== undefined) return cached;

  if (!env.CACHE_AUDIENCE) throw misconfigured();
  const config: Config = {
    audience: env.CACHE_AUDIENCE,
    allowedOwners: list(env.ALLOWED_OWNERS, "", true),
    mainWriteEvents: list(env.MAIN_WRITE_EVENTS, DEFAULT_MAIN_WRITE_EVENTS),
    mainRefs: list(env.MAIN_REFS, DEFAULT_MAIN_REFS),
    sandboxMainReadonly: sandboxMainReadonly(env.SANDBOX_MAIN_READONLY),
    sharedRamaRepos: repoIdSet(env.SHARED_RAMA_REPOS),
    sharedRamaAllowPublic: bool(env.SHARED_RAMA_ALLOW_PUBLIC, false),
    sessionTtlSeconds: positiveInt(env.SESSION_TTL_SECONDS, DEFAULT_SESSION_TTL_SECONDS),
    maxArtifactBytes: positiveInt(env.MAX_ARTIFACT_BYTES, DEFAULT_MAX_ARTIFACT_BYTES),
    maxArchiveBytes: positiveInt(env.MAX_ARCHIVE_BYTES, DEFAULT_MAX_ARCHIVE_BYTES),
    archivePartBytes: positiveInt(env.ARCHIVE_PART_BYTES, DEFAULT_ARCHIVE_PART_BYTES),
    archiveSingleMaxBytes: positiveInt(env.ARCHIVE_SINGLE_MAX_BYTES, DEFAULT_ARCHIVE_SINGLE_MAX_BYTES),
    metricsDataset: dataset(env.METRICS_DATASET),
    reuseAlertMinWrites: positiveInt(env.REUSE_ALERT_MIN_WRITES, DEFAULT_REUSE_ALERT_MIN_WRITES),
    archiveKeepGenerationsMain: nonNegativeInt(env.ARCHIVE_KEEP_GENERATIONS_MAIN, DEFAULT_ARCHIVE_KEEP_GENERATIONS_MAIN),
    archiveKeepGenerationsBranch: nonNegativeInt(env.ARCHIVE_KEEP_GENERATIONS_BRANCH, DEFAULT_ARCHIVE_KEEP_GENERATIONS_BRANCH),
  };
  if (configCache.size >= CONFIG_CACHE_MAX) {
    const oldest = configCache.keys().next().value;
    if (oldest !== undefined) configCache.delete(oldest);
  }
  configCache.set(key, config);
  return config;
}

export function readSessionSecret(env: Env): string {
  const secret = env.SESSION_SECRET;
  if (typeof secret !== "string" || secret.length < MIN_SESSION_SECRET_LENGTH) throw misconfigured();
  return secret;
}
