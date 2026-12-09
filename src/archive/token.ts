// Domain-separated upload token: `base64url(claims JSON) "." base64url(HMAC-SHA256)`.
// `v` is deliberately not the session token's numeric version, so neither verifier can
// accept the other token type even though both use SESSION_SECRET as their HMAC key.
import { base64UrlDecode, base64UrlEncode, utf8 } from "../crypto.ts";
import { SESSION_KINDS, TIERS, type SessionKind, type Tier } from "../session/token.ts";

export type UploadMode = "single" | "multipart";

export interface UploadTokenClaims {
  v: "upload-v1";
  repoId: number;
  tier: Tier;
  branchKey: string;
  kind: SessionKind;
  mode: UploadMode;
  blobKey: string;
  blobId: string;
  uploadId?: string;
  cacheKey: string;
  encodedKey: string;
  size: number;
  partSize: number;
  partCount: number;
  sha256: string;
  partSha256s?: string[];
  uncompressedBytes: number;
  /** Expiry, Unix seconds. */
  exp: number;
}

const MAX_UPLOAD_TOKEN_LENGTH = 256 * 1024;
const HEX64 = /^[0-9a-f]{64}$/u;
const HEX16 = /^[0-9a-f]{16}$/u;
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

export async function signUploadToken(claims: UploadTokenClaims, secret: string): Promise<string> {
  const payload = base64UrlEncode(utf8(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), utf8(payload));
  return `${payload}.${base64UrlEncode(new Uint8Array(signature))}`;
}

/** Verifies the signature (constant time via `crypto.subtle.verify`), shape and expiry. */
export async function verifyUploadToken(
  token: string,
  secret: string,
  nowSeconds: number,
): Promise<UploadTokenClaims | null> {
  if (token.length > MAX_UPLOAD_TOKEN_LENGTH) return null;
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
  if (!isUploadTokenClaims(claims) || claims.exp <= nowSeconds) return null;
  return claims;
}

function validPartHashes(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 10000 && value.every((part) => typeof part === "string" && HEX64.test(part));
}

function isUploadTokenClaims(value: unknown): value is UploadTokenClaims {
  if (typeof value !== "object" || value === null) return false;
  const c = value as Record<string, unknown>;
  const integers = [c.repoId, c.size, c.partSize, c.partCount, c.uncompressedBytes, c.exp];
  if (!integers.every((n) => typeof n === "number" && Number.isSafeInteger(n))) return false;
  return (
    c.v === "upload-v1" &&
    (c.repoId as number) > 0 &&
    TIERS.includes(c.tier as Tier) &&
    typeof c.branchKey === "string" &&
    HEX16.test(c.branchKey) &&
    SESSION_KINDS.includes(c.kind as SessionKind) &&
    (c.mode === "single" || c.mode === "multipart") &&
    typeof c.blobKey === "string" &&
    c.blobKey.length > 0 &&
    c.blobKey.length <= 2048 &&
    typeof c.blobId === "string" &&
    c.blobId.length > 0 &&
    c.blobId.length <= 128 &&
    (c.uploadId === undefined || (typeof c.uploadId === "string" && c.uploadId.length > 0 && c.uploadId.length <= 1024)) &&
    (c.mode === "single" || typeof c.uploadId === "string") &&
    typeof c.cacheKey === "string" &&
    typeof c.encodedKey === "string" &&
    (c.size as number) > 0 &&
    (c.partSize as number) > 0 &&
    (c.partCount as number) > 0 &&
    (c.partCount as number) <= 10000 &&
    typeof c.sha256 === "string" &&
    HEX64.test(c.sha256) &&
    (c.partSha256s === undefined || validPartHashes(c.partSha256s)) &&
    (c.uncompressedBytes as number) >= 0 &&
    (c.exp as number) > 0
  );
}
