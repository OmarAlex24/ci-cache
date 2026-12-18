import {
  createRemoteJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  errors as joseErrors,
  jwtVerify,
  type JWTVerifyGetKey,
} from "jose";

import type { Config } from "../config.ts";
import { forbidden, HttpError, unauthorized } from "../errors.ts";
import { resolveCiPool, resolveTier, type RepositoryVisibility } from "./policy.ts";
import { sanitizeSourceLabel, type SessionPool, type Tier } from "./token.ts";

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";

/**
 * GitHub's JWKS, cached at module level (it lives as long as the isolate). jose reuses
 * the keys until `cacheMaxAge` and only fetches them again when an unknown `kid` arrives,
 * at most once every `cooldownDuration`.
 */
export const githubJwks: JWTVerifyGetKey = createRemoteJWKSet(
  new URL(`${GITHUB_OIDC_ISSUER}/.well-known/jwks`),
  { cacheMaxAge: 10 * 60 * 1000, cooldownDuration: 30 * 1000, timeoutDuration: 5000 },
);

/** Clock tolerance for `exp`/`nbf`/`iat`, in seconds. */
const CLOCK_TOLERANCE_SECONDS = 30;

export interface CiIdentity {
  repoId: number;
  repo: string;
  tier: Tier;
  branch: string;
  baseBranch?: string;
  pool?: SessionPool;
  src?: string;
}

function stringClaim(payload: Record<string, unknown>, name: string): string {
  const value = payload[name];
  if (typeof value !== "string" || value === "" || value.length > 512) throw unauthorized();
  return value;
}

function optionalStringClaim(payload: Record<string, unknown>, name: string): string | undefined {
  const value = payload[name];
  if (typeof value !== "string" || value === "" || value.length > 512) return undefined;
  return value;
}

function visibilityClaim(payload: Record<string, unknown>): RepositoryVisibility | undefined {
  const value = payload.repository_visibility;
  if (value === "public" || value === "private" || value === "internal") return value;
  return undefined;
}

/**
 * Cheap checks on the unverified JWT (no signature, no JWKS): RS256 with a `kid`, GitHub's
 * issuer, our audience and not expired. Anything that fails here could never pass
 * `jwtVerify`, so it is rejected before the JWKS lookup (the expensive part, and a network
 * fetch when the `kid` is unknown). A well-formed forgery still costs one signature check.
 */
export function precheckOidc(token: string, config: Config, nowSeconds: number): void {
  try {
    const header = decodeProtectedHeader(token);
    const claims = decodeJwt(token);
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (
      header.alg !== "RS256" ||
      typeof header.kid !== "string" ||
      claims.iss !== GITHUB_OIDC_ISSUER ||
      !audiences.includes(config.audience) ||
      typeof claims.exp !== "number" ||
      claims.exp < nowSeconds - CLOCK_TOLERANCE_SECONDS
    ) {
      throw unauthorized();
    }
  } catch {
    throw unauthorized();
  }
}

export async function verifyGithubOidc(
  token: string,
  config: Config,
  jwks: JWTVerifyGetKey,
  currentDate?: Date,
): Promise<CiIdentity> {
  precheckOidc(token, config, Math.floor((currentDate ?? new Date()).getTime() / 1000));
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(token, jwks, {
      issuer: GITHUB_OIDC_ISSUER,
      audience: config.audience,
      algorithms: ["RS256"],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      requiredClaims: ["exp", "iat", "nbf"],
      ...(currentDate ? { currentDate } : {}),
    }));
  } catch (error) {
    // Network failures while fetching the JWKS are not the client's fault.
    if (error instanceof joseErrors.JWKSTimeout || !(error instanceof joseErrors.JOSEError)) {
      throw new HttpError(503, "jwks_unavailable", "Could not verify the token, retry");
    }
    throw unauthorized();
  }

  const owner = stringClaim(payload, "repository_owner");
  if (!config.allowedOwners.has(owner.toLowerCase())) throw forbidden("Repository not allowed");

  // GitHub sends repository_id as a string.
  const repoIdText = stringClaim(payload, "repository_id");
  if (!/^[1-9][0-9]{0,15}$/u.test(repoIdText)) throw unauthorized();
  const repoId = Number(repoIdText);
  if (!Number.isSafeInteger(repoId)) throw unauthorized();

  const eventName = stringClaim(payload, "event_name");
  const ref = stringClaim(payload, "ref");
  const headRef = optionalStringClaim(payload, "head_ref");
  const baseRef = optionalStringClaim(payload, "base_ref");
  const visibility = visibilityClaim(payload);
  const { tier, branch, baseBranch } = resolveTier(
    {
      event_name: eventName,
      ref,
      head_ref: headRef,
      base_ref: baseRef,
      repository_visibility: visibility,
    },
    config,
  );
  const pool = resolveCiPool(repoId, tier, { event_name: eventName, repository_visibility: visibility }, config);
  const src = sanitizeSourceLabel(optionalStringClaim(payload, "workflow"));
  return {
    repoId,
    repo: stringClaim(payload, "repository"),
    tier,
    branch,
    ...(baseBranch !== undefined ? { baseBranch } : {}),
    ...(pool !== undefined ? { pool } : {}),
    ...(src !== undefined ? { src } : {}),
  };
}
