import { badRequest } from "../errors.ts";

export const MAX_ARCHIVE_KEY_LENGTH = 512;
export const MAX_RESTORE_KEYS = 10;

// Same constraint as actions/cache: commas separate keys in several workflow surfaces, so
// they cannot appear inside one. Control characters are unsafe in logs and object keys.
// oxlint-disable-next-line no-control-regex -- excluding control characters is exactly the intent
const INVALID_KEY_CHAR = /[\x00-\x1f\x7f,]/u;

/** Validates an archive cache key or restore-key prefix and returns it unchanged. */
export function validateArchiveKey(key: unknown, field = "key"): string {
  if (typeof key !== "string" || key.length === 0) throw badRequest(`${field} must be a non-empty string`);
  if (key.length > MAX_ARCHIVE_KEY_LENGTH) throw badRequest(`${field} must be at most ${MAX_ARCHIVE_KEY_LENGTH} characters`);
  if (INVALID_KEY_CHAR.test(key)) throw badRequest(`${field} contains a forbidden character`);
  return key;
}

/**
 * Prefix-preserving escaping for R2 object keys. Only the bytes that are structural in
 * keys, URLs or this encoding are escaped, so encoding is a character-by-character
 * injective homomorphism: `K.startsWith(P) ⇔ encode(K).startsWith(encode(P))`.
 */
export function encodeArchiveKey(key: string): string {
  return key
    .replaceAll("%", "%25")
    .replaceAll("/", "%2F")
    .replaceAll("?", "%3F")
    .replaceAll("#", "%23")
    .replaceAll("\\", "%5C");
}
