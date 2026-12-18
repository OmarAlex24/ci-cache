// Our own session token: `base64url(claims JSON) "." base64url(HMAC-SHA256)`.
// Issued by POST /v1/session; each cache request only verifies the signature.
// Node scripts (scripts/mint-session.mjs) also import this module, so it only uses
// standard Web Crypto.
import { base64UrlDecode, base64UrlEncode, utf8 } from "../crypto.ts";

export const TIERS = ["main", "main-ro", "rama"] as const;
export type Tier = (typeof TIERS)[number];
export const SESSION_KINDS = ["ci", "sandbox"] as const;
export type SessionKind = (typeof SESSION_KINDS)[number];
export const SESSION_POOLS = ["shared"] as const;
export type SessionPool = (typeof SESSION_POOLS)[number];
export const MAX_SOURCE_LABEL_LENGTH = 64;

/** Normalizes a sandbox key label or CI workflow name for telemetry; returns undefined when empty. */
export function sanitizeSourceLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // oxlint-disable-next-line no-control-regex -- stripping control characters is intentional
  const clean = value.replace(/[\x00-\x1f\x7f]+/gu, " ").trim().slice(0, MAX_SOURCE_LABEL_LENGTH).trim();
  return clean === "" ? undefined : clean;
}

export interface SessionClaims {
  v: 1;
  /** Numeric id of the GitHub repo. */
  repoId: number;
  /** `owner/name`, informational. */
  repo: string;
  tier: Tier;
  /** The session's branch (for `main`/`main-ro`, the main branch). */
  branch: string;
  kind: SessionKind;
  /** Expiry, Unix seconds. */
  exp: number;
  /** Optional stacked-PR base branch (non-main, differs from `branch`). */
  baseBranch?: string;
  /** Optional non-main pool mode (`"shared"` for opted-in repos; omitted for per-branch). */
  pool?: SessionPool;
  /** Optional: true on shared-pool CI sessions when the repo has isolated/branch-bound sandbox keys. */
  hasBoundKeys?: boolean;
  /** Optional telemetry source label (sandbox key label or CI workflow name, <= 64 chars). */
  src?: string;
}

const MAX_TOKEN_LENGTH = 4096;
const keyCache = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let key = keyCache.get(secret);
  if (!key) {
    key = crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
      "verify",
    ]);
    keyCache.set(secret, key);
  }
  return key;
}

export async function signSession(claims: SessionClaims, secret: string): Promise<string> {
  const payload = base64UrlEncode(utf8(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), utf8(payload));
  return `${payload}.${base64UrlEncode(new Uint8Array(signature))}`;
}

/** Verifies the signature (constant time via `crypto.subtle.verify`), shape and expiry. */
export async function verifySession(
  token: string,
  secret: string,
  nowSeconds: number,
): Promise<SessionClaims | null> {
  if (token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, signaturePart] = parts as [string, string];
  const signature = base64UrlDecode(signaturePart);
  const payloadBytes = base64UrlDecode(payload);
  if (!signature || !payloadBytes || signature.byteLength !== 32) return null;

  const valid = await crypto.subtle.verify("HMAC", await hmacKey(secret), signature, utf8(payload));
  if (!valid) return null;

  let claims: unknown;
  try {
    claims = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return null;
  }
  if (!isSessionClaims(claims) || claims.exp <= nowSeconds) return null;
  return claims;
}

function isSessionClaims(value: unknown): value is SessionClaims {
  if (typeof value !== "object" || value === null) return false;
  const c = value as Record<string, unknown>;
  return (
    c.v === 1 &&
    typeof c.repoId === "number" &&
    Number.isSafeInteger(c.repoId) &&
    c.repoId > 0 &&
    typeof c.repo === "string" &&
    typeof c.branch === "string" &&
    c.branch !== "" &&
    typeof c.exp === "number" &&
    TIERS.includes(c.tier as Tier) &&
    SESSION_KINDS.includes(c.kind as SessionKind) &&
    (c.baseBranch === undefined || (typeof c.baseBranch === "string" && c.baseBranch !== "")) &&
    (c.pool === undefined || SESSION_POOLS.includes(c.pool as SessionPool)) &&
    (c.hasBoundKeys === undefined || typeof c.hasBoundKeys === "boolean") &&
    (c.src === undefined || (typeof c.src === "string" && c.src !== "" && c.src.length <= MAX_SOURCE_LABEL_LENGTH))
  );
}
