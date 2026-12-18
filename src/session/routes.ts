import { Hono } from "hono";
import type { JWTVerifyGetKey } from "jose";

import { readConfig, readSessionSecret } from "../config.ts";
import { badRequest, forbidden, unauthorized } from "../errors.ts";
import { readBearer, readSmallJson } from "../http.ts";
import { countingFailures, rejectCredential } from "../ratelimit.ts";
import type { AppEnv } from "../types.ts";
import { branchAllowed, findSandboxKey, repoHasBoundSandboxKeys } from "./keys.ts";
import { verifyGithubOidc } from "./oidc.ts";
import { resolveSandboxPool, resolveSandboxTier } from "./policy.ts";
import { sanitizeSourceLabel, signSession, type SessionClaims } from "./token.ts";

export const SANDBOX_KEY_PREFIX = "sk_";
export const RO_CAPABLE_HEADER = "x-ci-cache-ro-capable";

// Git-style branch name: no spaces or control characters, no `~^:?*[\`, no `..`,
// no leading or trailing `/`. It is only used hashed in R2 keys.
// oxlint-disable-next-line no-control-regex -- excluding control characters is exactly the intent
const BRANCH = /^(?!.*\.\.)(?!\/)(?!.*\/$)[^\x00-\x20\x7f~^:?*[\\]{1,255}$/u;

function readSandboxRequest(body: unknown): { branch: string; baseBranch?: string } {
  if (typeof body !== "object" || body === null) throw badRequest("Missing branch field");
  const input = body as Record<string, unknown>;
  const branch = input.branch;
  if (typeof branch !== "string" || !BRANCH.test(branch)) throw badRequest("invalid branch");
  const baseBranch = input.baseBranch;
  if (baseBranch === undefined) return { branch };
  if (typeof baseBranch !== "string" || !BRANCH.test(baseBranch)) throw badRequest("invalid baseBranch");
  return { branch, baseBranch };
}

export function sessionRoutes(deps: { jwks: JWTVerifyGetKey }) {
  const app = new Hono<AppEnv>();

  app.post("/v1/session", async (c) => {
    const credential = readBearer(c);
    if (!credential) return rejectCredential(c, unauthorized());
    const config = readConfig(c.env);
    const secret = readSessionSecret(c.env);
    const now = Math.floor(Date.now() / 1000);
    const exp = now + config.sessionTtlSeconds;

    let claims: SessionClaims;
    if (credential.startsWith(SANDBOX_KEY_PREFIX)) {
      const { branch, baseBranch: requestedBase } = readSandboxRequest(await readSmallJson(c, 4096));
      const entry = await findSandboxKey(c.env.SANDBOX_KEYS, credential);
      if (!entry) return rejectCredential(c, unauthorized());
      // A valid key on a branch outside its patterns: a plain 403, not counted against the
      // IP's bad-credential limit (the key is valid; CI runners and sandboxes share IPs).
      if (!branchAllowed(entry, branch)) throw forbidden();
      const roCapable = c.req.header(RO_CAPABLE_HEADER)?.trim() === "1";
      const tier = resolveSandboxTier(branch, config, { roCapable });
      let baseBranch: string | undefined;
      if (
        tier === "rama" &&
        requestedBase !== undefined &&
        requestedBase !== branch &&
        !config.mainRefs.has(`refs/heads/${requestedBase}`)
      ) {
        if (!branchAllowed(entry, requestedBase)) throw forbidden();
        baseBranch = requestedBase;
      }
      const pool = resolveSandboxPool(entry, tier, config);
      const src = sanitizeSourceLabel(entry.label);
      claims = {
        v: 1,
        repoId: entry.repoId,
        repo: entry.repo,
        tier,
        branch,
        kind: "sandbox",
        exp,
        ...(baseBranch !== undefined ? { baseBranch } : {}),
        ...(pool !== undefined ? { pool } : {}),
        ...(src !== undefined ? { src } : {}),
      };
    } else {
      // A 401 (bad token) or 403 (owner not allowed) counts against the client IP's limit.
      // verifyGithubOidc rejects malformed or mis-addressed JWTs before fetching the JWKS.
      const identity = await countingFailures(c, () => verifyGithubOidc(credential, config, deps.jwks));
      const hasBoundKeys =
        identity.pool === "shared" && repoHasBoundSandboxKeys(c.env.SANDBOX_KEYS, identity.repoId);
      claims = {
        v: 1,
        ...identity,
        ...(hasBoundKeys ? { hasBoundKeys: true } : {}),
        kind: "ci",
        exp,
      };
    }

    const colo = (c.req.raw.cf as { colo?: string } | undefined)?.colo;
    if (typeof colo === "string" && colo !== "") {
      c.header("x-ci-cache-colo", colo);
    }
    c.header("cache-control", "no-store");
    return c.json({
      token: await signSession(claims, secret),
      expiresAt: new Date(exp * 1000).toISOString(),
      repoId: claims.repoId,
      repo: claims.repo,
      tier: claims.tier,
      branch: claims.branch,
      kind: claims.kind,
      pool: claims.pool ?? "branch",
      ...(claims.baseBranch !== undefined ? { baseBranch: claims.baseBranch } : {}),
    });
  });

  return app;
}
