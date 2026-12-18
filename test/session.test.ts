import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { generateKeyPair } from "jose";
import { beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.ts";
import { HttpError } from "../src/errors.ts";
import { requireSession } from "../src/session/middleware.ts";
import { resolveSandboxTier, resolveTier } from "../src/session/policy.ts";
import { verifySession } from "../src/session/token.ts";
import type { AppEnv } from "../src/types.ts";
import {
  TEST_BOUND_KEY,
  TEST_BOUND_KEY_HASH,
  TEST_REPO_ID,
  TEST_SANDBOX_KEY,
  TEST_SANDBOX_KEY_HASH,
} from "./bindings.ts";
import { githubClaims, oidcFixture, postSession, sessionToken, signOidc } from "./helpers.ts";

let app: ReturnType<typeof createApp>;
let privateKey: CryptoKey;

beforeAll(async () => {
  const fixture = await oidcFixture();
  privateKey = fixture.privateKey;
  app = createApp({ jwks: fixture.jwks });
});

interface SessionBody {
  token: string;
  tier: string;
  branch: string;
  kind: string;
  repoId: number;
  repo: string;
  expiresAt: string;
  pool: string;
  baseBranch?: string;
}

async function sessionWithOidc(claims = githubClaims(), options = {}, customEnv?: object) {
  return postSession(
    app,
    `Bearer ${await signOidc(privateKey, claims, options)}`,
    undefined,
    customEnv ? { env: customEnv } : {},
  );
}

describe("GET /health", () => {
  it("answers without a token", async () => {
    const res = await app.request("/health", {}, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });
});

describe("POST /v1/session with GitHub OIDC", () => {
  it("push to main → main tier", async () => {
    const res = await sessionWithOidc();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json<SessionBody>();
    expect(body).toMatchObject({ tier: "main", branch: "main", kind: "ci", repoId: TEST_REPO_ID, repo: "acme/widgets" });
    const claims = await verifySession(body.token, env.SESSION_SECRET, Math.floor(Date.now() / 1000));
    expect(claims).toMatchObject({ v: 1, tier: "main", kind: "ci", repoId: TEST_REPO_ID });
    // Default TTL: 6 h.
    expect(claims!.exp - Math.floor(Date.now() / 1000)).toBeGreaterThan(6 * 3600 - 10);
  });

  it("push to master is also main", async () => {
    const body = await (await sessionWithOidc(githubClaims({ ref: "refs/heads/master" }))).json<SessionBody>();
    expect(body.tier).toBe("main");
  });

  it("schedule on main → main-ro", async () => {
    const res = await sessionWithOidc(githubClaims({ event_name: "schedule" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ tier: "main-ro", branch: "main" });
  });

  it("workflow_dispatch on main → main-ro", async () => {
    const body = await (await sessionWithOidc(githubClaims({ event_name: "workflow_dispatch" }))).json<SessionBody>();
    expect(body.tier).toBe("main-ro");
  });

  it("pull_request → rama (branch tier) with head_ref", async () => {
    const res = await sessionWithOidc(
      githubClaims({ event_name: "pull_request", ref: "refs/pull/7/merge", head_ref: "feature/login" }),
    );
    expect(await res.json()).toMatchObject({ tier: "rama", branch: "feature/login", kind: "ci" });
  });

  it("pull_request_target (ref = main) → isolated prt/<head_ref> rama, never colliding with internal branches or main", async () => {
    const res = await sessionWithOidc(
      githubClaims({
        event_name: "pull_request_target",
        ref: "refs/heads/main",
        head_ref: "feature/login",
        base_ref: "feature/parent",
      }),
    );
    const body = await res.json<SessionBody>();
    expect(body).toMatchObject({ tier: "rama", branch: "prt/feature/login", pool: "branch" });
    expect(body.baseBranch).toBeUndefined();
    const claims = await verifySession(body.token, env.SESSION_SECRET, Math.floor(Date.now() / 1000));
    expect(claims?.baseBranch).toBeUndefined();
    expect(claims?.pool).toBeUndefined();
  });

  it("pull_request_target without head_ref on main → main-ro", async () => {
    const res = await sessionWithOidc(
      githubClaims({ event_name: "pull_request_target", ref: "refs/heads/main", head_ref: "" }),
    );
    expect(await res.json()).toMatchObject({ tier: "main-ro", branch: "main", pool: "branch" });
  });

  it("stacked pull_request extracts non-main base_ref as baseBranch and ignores main/same base_ref", async () => {
    const stacked = await sessionWithOidc(
      githubClaims({
        event_name: "pull_request",
        ref: "refs/pull/12/merge",
        head_ref: "reuse/03-child",
        base_ref: "reuse/02-parent",
      }),
    );
    expect(stacked.status).toBe(200);
    const body = await stacked.json<SessionBody>();
    expect(body).toMatchObject({
      tier: "rama",
      branch: "reuse/03-child",
      baseBranch: "reuse/02-parent",
      pool: "branch",
    });
    const claims = await verifySession(body.token, env.SESSION_SECRET, Math.floor(Date.now() / 1000));
    expect(claims?.baseBranch).toBe("reuse/02-parent");

    for (const base_ref of ["main", "master", "reuse/03-child", ""]) {
      const res = await sessionWithOidc(
        githubClaims({
          event_name: "pull_request",
          ref: "refs/pull/13/merge",
          head_ref: "reuse/03-child",
          base_ref,
        }),
      );
      const parsed = await res.json<SessionBody>();
      expect(parsed.baseBranch, base_ref).toBeUndefined();
    }

    // Non-pull_request events never attach baseBranch even if base_ref is present.
    const push = await sessionWithOidc(
      githubClaims({ event_name: "push", ref: "refs/heads/feat/x", base_ref: "feat/parent" }),
    );
    expect((await push.json<SessionBody>()).baseBranch).toBeUndefined();
  });

  it("push to another branch → rama with the ref's name", async () => {
    const res = await sessionWithOidc(githubClaims({ ref: "refs/heads/feature/x" }));
    expect(await res.json()).toMatchObject({ tier: "rama", branch: "feature/x" });
  });

  it("the body cannot pick the tier, branch, baseBranch, or pool", async () => {
    const token = await signOidc(privateKey, githubClaims({ event_name: "pull_request", ref: "refs/pull/1/merge", head_ref: "x" }));
    const res = await postSession(app, `Bearer ${token}`, {
      branch: "main",
      tier: "main",
      baseBranch: "secret/parent",
      pool: "shared",
    });
    const body = await res.json<SessionBody>();
    expect(body).toMatchObject({ tier: "rama", branch: "x", pool: "branch" });
    expect(body.baseBranch).toBeUndefined();
  });

  it("allowed owner regardless of case", async () => {
    const res = await sessionWithOidc(githubClaims({ repository_owner: "other-org", repository: "other-org/x" }));
    expect(res.status).toBe(200);
  });

  it("rejects a bad signature (another key with the same kid)", async () => {
    const other = await generateKeyPair("RS256");
    const token = await signOidc(other.privateKey, githubClaims());
    const res = await postSession(app, `Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "unauthorized", message: "Missing or invalid token" });
  });

  it("rejects a token with a tampered signature", async () => {
    const token = await signOidc(privateKey, githubClaims());
    const tampered = token.slice(0, -4) + (token.endsWith("AAAA") ? "BBBB" : "AAAA");
    expect((await postSession(app, `Bearer ${tampered}`)).status).toBe(401);
  });

  it("rejects a bad aud", async () => {
    expect((await sessionWithOidc(githubClaims(), { aud: "other-audience" })).status).toBe(401);
  });

  it("rejects a bad iss", async () => {
    expect((await sessionWithOidc(githubClaims(), { iss: "https://evil.example" })).status).toBe(401);
  });

  it("rejects an expired token (beyond the tolerance)", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect((await sessionWithOidc(githubClaims(), { expSeconds: now - 120 })).status).toBe(401);
  });

  it("rejects nbf in the future", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect((await sessionWithOidc(githubClaims(), { nbfSeconds: now + 300 })).status).toBe(401);
  });

  it("rejects a disallowed owner with 403", async () => {
    const res = await sessionWithOidc(githubClaims({ repository_owner: "intruder", repository: "intruder/x" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "forbidden" });
  });

  it("rejects a non-numeric repository_id", async () => {
    expect((await sessionWithOidc(githubClaims({ repository_id: "abc" }))).status).toBe(401);
  });

  it("rejects a missing Authorization or a non-Bearer scheme", async () => {
    expect((await postSession(app)).status).toBe(401);
    expect((await postSession(app, "Basic abc")).status).toBe(401);
  });

  it("rejects our own session token as a /v1/session credential", async () => {
    expect((await postSession(app, `Bearer ${await sessionToken()}`)).status).toBe(401);
  });
});

describe("POST /v1/session with a sandbox key", () => {
  it("gets the rama (branch) tier", async () => {
    const res = await postSession(app, `Bearer ${TEST_SANDBOX_KEY}`, { branch: "feature/x" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ tier: "rama", branch: "feature/x", kind: "sandbox", repoId: TEST_REPO_ID });
  });

  it("branch named main → still the rama tier", async () => {
    const res = await postSession(app, `Bearer ${TEST_SANDBOX_KEY}`, { branch: "main" });
    const body = await res.json<SessionBody>();
    expect(body).toMatchObject({ tier: "rama", branch: "main", kind: "sandbox" });
    const claims = await verifySession(body.token, env.SESSION_SECRET, Math.floor(Date.now() / 1000));
    expect(claims?.tier).toBe("rama");
  });

  it("rejects an unknown key", async () => {
    expect((await postSession(app, "Bearer sk_unknown", { branch: "x" })).status).toBe(401);
  });

  it("validates the branch", async () => {
    for (const branch of ["", "a b", "../x", "x..y", "/x", "x/", "a\u0000b", "x".repeat(256), 3]) {
      const res = await postSession(app, `Bearer ${TEST_SANDBOX_KEY}`, { branch });
      expect(res.status, JSON.stringify(branch)).toBe(400);
    }
    expect((await postSession(app, `Bearer ${TEST_SANDBOX_KEY}`)).status).toBe(400);
  });

  it("rejects large bodies", async () => {
    const res = await postSession(app, `Bearer ${TEST_SANDBOX_KEY}`, { branch: "x", pad: "y".repeat(5000) });
    expect(res.status).toBe(413);
  });

  it("SANDBOX_MAIN_READONLY controls main/master sandbox tier (auto, true, false)", async () => {
    // auto + x-ci-cache-ro-capable: 1 → main-ro on MAIN_REFS, still rama on feature branches
    for (const branch of ["main", "master"]) {
      const ro = await postSession(
        app,
        `Bearer ${TEST_SANDBOX_KEY}`,
        { branch, baseBranch: "feat/ignored" },
        { headers: { "x-ci-cache-ro-capable": "1" }, env: { ...env, SANDBOX_MAIN_READONLY: "auto" } },
      );
      expect(ro.status, branch).toBe(200);
      const body = await ro.json<SessionBody>();
      expect(body).toMatchObject({ tier: "main-ro", branch, kind: "sandbox", pool: "branch" });
      expect(body.baseBranch).toBeUndefined();
      const claims = await verifySession(body.token, env.SESSION_SECRET, Math.floor(Date.now() / 1000));
      expect(claims).toMatchObject({ tier: "main-ro", kind: "sandbox", branch });
      expect(claims?.baseBranch).toBeUndefined();
    }

    // auto without capability header (or wrong value) → legacy rama
    const noHeader = await postSession(
      app,
      `Bearer ${TEST_SANDBOX_KEY}`,
      { branch: "main" },
      { env: { ...env, SANDBOX_MAIN_READONLY: "auto" } },
    );
    expect((await noHeader.json<SessionBody>()).tier).toBe("rama");

    const wrongHeader = await postSession(
      app,
      `Bearer ${TEST_SANDBOX_KEY}`,
      { branch: "main" },
      { headers: { "x-ci-cache-ro-capable": "0" }, env: { ...env, SANDBOX_MAIN_READONLY: "auto" } },
    );
    expect((await wrongHeader.json<SessionBody>()).tier).toBe("rama");

    // Capability header on non-main branch stays rama
    const featWithHeader = await postSession(
      app,
      `Bearer ${TEST_SANDBOX_KEY}`,
      { branch: "feature/x" },
      { headers: { "x-ci-cache-ro-capable": "1" }, env: { ...env, SANDBOX_MAIN_READONLY: "auto" } },
    );
    expect((await featWithHeader.json<SessionBody>()).tier).toBe("rama");

    // true → always main-ro on MAIN_REFS even without header
    const forced = await postSession(
      app,
      `Bearer ${TEST_SANDBOX_KEY}`,
      { branch: "main" },
      { env: { ...env, SANDBOX_MAIN_READONLY: "true" } },
    );
    expect(await forced.json()).toMatchObject({ tier: "main-ro", branch: "main", kind: "sandbox" });

    // false → legacy rama even with capability header
    const disabled = await postSession(
      app,
      `Bearer ${TEST_SANDBOX_KEY}`,
      { branch: "main" },
      { headers: { "x-ci-cache-ro-capable": "1" }, env: { ...env, SANDBOX_MAIN_READONLY: "false" } },
    );
    expect(await disabled.json()).toMatchObject({ tier: "rama", branch: "main", kind: "sandbox" });
  });

  it("accepts and validates optional baseBranch on sandbox sessions", async () => {
    const stacked = await postSession(app, `Bearer ${TEST_SANDBOX_KEY}`, {
      branch: "feat/child",
      baseBranch: "feat/parent",
    });
    expect(stacked.status).toBe(200);
    const body = await stacked.json<SessionBody>();
    expect(body).toMatchObject({ tier: "rama", branch: "feat/child", baseBranch: "feat/parent" });
    const claims = await verifySession(body.token, env.SESSION_SECRET, Math.floor(Date.now() / 1000));
    expect(claims?.baseBranch).toBe("feat/parent");

    // Omitted when equal to branch or in MAIN_REFS
    for (const baseBranch of ["feat/child", "main", "master"]) {
      const res = await postSession(app, `Bearer ${TEST_SANDBOX_KEY}`, { branch: "feat/child", baseBranch });
      expect(res.status, baseBranch).toBe(200);
      expect((await res.json<SessionBody>()).baseBranch, baseBranch).toBeUndefined();
    }

    // Invalid baseBranch syntax → 400
    for (const baseBranch of ["", "a b", "../x", "/x", "x/", 3, null]) {
      const res = await postSession(app, `Bearer ${TEST_SANDBOX_KEY}`, { branch: "feat/child", baseBranch });
      expect(res.status, JSON.stringify(baseBranch)).toBe(400);
    }
  });
});

describe("POST /v1/session with opt-in SHARED_RAMA_REPOS", () => {
  const unboundOnlyKeys = JSON.stringify({
    [TEST_SANDBOX_KEY_HASH]: { repoId: TEST_REPO_ID, repo: "acme/widgets", label: "test" },
  });
  const sharedEnv = {
    ...env,
    SHARED_RAMA_REPOS: String(TEST_REPO_ID),
    SANDBOX_KEYS: unboundOnlyKeys,
  };

  it("opts private/internal PR, branch push, merge_group, and unbound sandbox into shared pool", async () => {
    const prRes = await sessionWithOidc(
      githubClaims({
        event_name: "pull_request",
        ref: "refs/pull/9/merge",
        head_ref: "feat/shared",
        base_ref: "feat/stack-parent",
        repository_visibility: "private",
      }),
      {},
      sharedEnv,
    );
    const prBody = await prRes.json<SessionBody>();
    expect(prBody).toMatchObject({
      tier: "rama",
      branch: "feat/shared",
      baseBranch: "feat/stack-parent",
      pool: "shared",
    });
    const prClaims = await verifySession(prBody.token, env.SESSION_SECRET, Math.floor(Date.now() / 1000));
    expect(prClaims).toMatchObject({ pool: "shared", baseBranch: "feat/stack-parent" });
    expect(prClaims?.hasBoundKeys).toBeUndefined();

    const internalRes = await sessionWithOidc(
      githubClaims({ event_name: "push", ref: "refs/heads/feat/internal", repository_visibility: "internal" }),
      {},
      sharedEnv,
    );
    expect(await internalRes.json()).toMatchObject({ tier: "rama", branch: "feat/internal", pool: "shared" });

    const mergeGroup = await sessionWithOidc(
      githubClaims({
        event_name: "merge_group",
        ref: "refs/heads/gh-readonly-queue/main/pr-42-abc1234",
        repository_visibility: "private",
      }),
      {},
      sharedEnv,
    );
    expect(await mergeGroup.json()).toMatchObject({
      tier: "rama",
      branch: "gh-readonly-queue/main/pr-42-abc1234",
      pool: "shared",
    });

    const sandboxRes = await postSession(
      app,
      `Bearer ${TEST_SANDBOX_KEY}`,
      { branch: "feat/shared" },
      { env: sharedEnv },
    );
    expect(await sandboxRes.json()).toMatchObject({ tier: "rama", branch: "feat/shared", pool: "shared" });

    // main, main-ro CI, and main-ro sandbox NEVER enter the shared pool
    const mainCi = await sessionWithOidc(githubClaims({ repository_visibility: "private" }), {}, sharedEnv);
    expect(await mainCi.json()).toMatchObject({ tier: "main", pool: "branch" });
    const mainRoCi = await sessionWithOidc(
      githubClaims({ event_name: "schedule", repository_visibility: "private" }),
      {},
      sharedEnv,
    );
    expect(await mainRoCi.json()).toMatchObject({ tier: "main-ro", pool: "branch" });
    const mainRoSandbox = await postSession(
      app,
      `Bearer ${TEST_SANDBOX_KEY}`,
      { branch: "main" },
      { headers: { "x-ci-cache-ro-capable": "1" }, env: sharedEnv },
    );
    expect(await mainRoSandbox.json()).toMatchObject({ tier: "main-ro", pool: "branch" });
  });

  it("blocks public (and omitted visibility) OIDC runs unless SHARED_RAMA_ALLOW_PUBLIC=true, and always blocks pull_request_target", async () => {
    const pubBlocked = await sessionWithOidc(
      githubClaims({
        event_name: "pull_request",
        ref: "refs/pull/1/merge",
        head_ref: "feat/pub",
        repository_visibility: "public",
      }),
      {},
      sharedEnv,
    );
    expect(await pubBlocked.json()).toMatchObject({ tier: "rama", branch: "feat/pub", pool: "branch" });

    const missingVisBlocked = await sessionWithOidc(
      githubClaims({
        event_name: "pull_request",
        ref: "refs/pull/1/merge",
        head_ref: "feat/missing",
      }),
      {},
      sharedEnv,
    );
    expect(await missingVisBlocked.json()).toMatchObject({ tier: "rama", branch: "feat/missing", pool: "branch" });

    const allowPubEnv = { ...sharedEnv, SHARED_RAMA_ALLOW_PUBLIC: "true" };
    const pubAllowed = await sessionWithOidc(
      githubClaims({
        event_name: "pull_request",
        ref: "refs/pull/1/merge",
        head_ref: "feat/pub",
        repository_visibility: "public",
      }),
      {},
      allowPubEnv,
    );
    expect(await pubAllowed.json()).toMatchObject({ tier: "rama", branch: "feat/pub", pool: "shared" });

    // pull_request_target is ALWAYS excluded even for private repos and with SHARED_RAMA_ALLOW_PUBLIC=true
    const prt = await sessionWithOidc(
      githubClaims({
        event_name: "pull_request_target",
        ref: "refs/heads/main",
        head_ref: "feat/fork",
        repository_visibility: "private",
      }),
      {},
      allowPubEnv,
    );
    expect(await prt.json()).toMatchObject({ tier: "rama", branch: "prt/feat/fork", pool: "branch" });
  });

  it("excludes branch-bound and sharedPool:false sandbox keys, and marks hasBoundKeys on CI tokens", async () => {
    const withBoundEnv = { ...env, SHARED_RAMA_REPOS: String(TEST_REPO_ID) };
    const boundSandbox = await postSession(
      app,
      `Bearer ${TEST_BOUND_KEY}`,
      { branch: "agent/task-1" },
      { env: withBoundEnv },
    );
    expect(await boundSandbox.json()).toMatchObject({ tier: "rama", branch: "agent/task-1", pool: "branch" });

    const ciWithBound = await sessionWithOidc(
      githubClaims({
        event_name: "pull_request",
        ref: "refs/pull/5/merge",
        head_ref: "agent/task-1",
        repository_visibility: "private",
      }),
      {},
      withBoundEnv,
    );
    const ciBody = await ciWithBound.json<SessionBody>();
    expect(ciBody).toMatchObject({ tier: "rama", branch: "agent/task-1", pool: "shared" });
    const ciClaims = await verifySession(ciBody.token, env.SESSION_SECRET, Math.floor(Date.now() / 1000));
    expect(ciClaims).toMatchObject({ pool: "shared", hasBoundKeys: true });

    // Opt-out key via sharedPool: false
    const optOutEnv = {
      ...env,
      SHARED_RAMA_REPOS: String(TEST_REPO_ID),
      SANDBOX_KEYS: JSON.stringify({
        [TEST_SANDBOX_KEY_HASH]: { repoId: TEST_REPO_ID, repo: "acme/widgets", label: "isolated", sharedPool: false },
      }),
    };
    const optedOut = await postSession(app, `Bearer ${TEST_SANDBOX_KEY}`, { branch: "feat/x" }, { env: optOutEnv });
    expect(await optedOut.json()).toMatchObject({ tier: "rama", branch: "feat/x", pool: "branch" });
    const ciWithOptOut = await sessionWithOidc(
      githubClaims({
        event_name: "pull_request",
        ref: "refs/pull/6/merge",
        head_ref: "feat/x",
        repository_visibility: "private",
      }),
      {},
      optOutEnv,
    );
    const ciOptOutClaims = await verifySession(
      (await ciWithOptOut.json<SessionBody>()).token,
      env.SESSION_SECRET,
      Math.floor(Date.now() / 1000),
    );
    expect(ciOptOutClaims).toMatchObject({ pool: "shared", hasBoundKeys: true });

    // A bound key on a DIFFERENT repo does not set hasBoundKeys for TEST_REPO_ID
    const otherRepoBoundEnv = {
      ...env,
      SHARED_RAMA_REPOS: String(TEST_REPO_ID),
      SANDBOX_KEYS: JSON.stringify({
        [TEST_SANDBOX_KEY_HASH]: { repoId: TEST_REPO_ID, repo: "acme/widgets", label: "test" },
        [TEST_BOUND_KEY_HASH]: { repoId: 99999, repo: "acme/other", label: "other", branches: ["agent/*"] },
      }),
    };
    const ciNoBound = await sessionWithOidc(
      githubClaims({
        event_name: "pull_request",
        ref: "refs/pull/7/merge",
        head_ref: "feat/y",
        repository_visibility: "private",
      }),
      {},
      otherRepoBoundEnv,
    );
    const ciNoBoundClaims = await verifySession(
      (await ciNoBound.json<SessionBody>()).token,
      env.SESSION_SECRET,
      Math.floor(Date.now() / 1000),
    );
    expect(ciNoBoundClaims?.pool).toBe("shared");
    expect(ciNoBoundClaims?.hasBoundKeys).toBeUndefined();
  });

  it("rejects malformed SANDBOX_MAIN_READONLY, SHARED_RAMA_REPOS, SHARED_RAMA_ALLOW_PUBLIC, or sharedPool with 500", async () => {
    for (const override of [
      { SANDBOX_MAIN_READONLY: "maybe" },
      { SHARED_RAMA_REPOS: "0" },
      { SHARED_RAMA_REPOS: "abc" },
      { SHARED_RAMA_ALLOW_PUBLIC: "yes" },
      {
        SANDBOX_KEYS: JSON.stringify({
          [TEST_SANDBOX_KEY_HASH]: { repoId: TEST_REPO_ID, repo: "acme/widgets", label: "bad", sharedPool: "false" },
        }),
      },
    ]) {
      const res = await postSession(
        app,
        `Bearer ${TEST_SANDBOX_KEY}`,
        { branch: "feat/x" },
        { env: { ...env, ...override } },
      );
      expect(res.status, JSON.stringify(override)).toBe(500);
      expect(await res.json()).toEqual({ code: "misconfigured", message: "The service is not configured" });
    }
  });
});

describe("POST /v1/session with a sandbox key bound to branch patterns", () => {
  it("opens a session for a branch that matches a pattern, always on the rama tier", async () => {
    for (const branch of ["agent/fix-login", "release/2026/11", "release/x", "fix-a.v2"]) {
      const res = await postSession(app, `Bearer ${TEST_BOUND_KEY}`, { branch });
      expect(res.status, branch).toBe(200);
      expect(await res.json(), branch).toMatchObject({ tier: "rama", branch, kind: "sandbox", repoId: TEST_REPO_ID });
    }
  });

  it("answers a generic 403 for a branch outside the patterns: `*` stops at `/`, the rest is literal", async () => {
    for (const branch of ["main", "agent", "agent/a/b", "agentx/y", "release", "fix-a/b.v2", "fix-aXv2", "x/agent/y"]) {
      const res = await postSession(app, `Bearer ${TEST_BOUND_KEY}`, { branch });
      expect(res.status, branch).toBe(403);
      expect(await res.json()).toEqual({ code: "forbidden", message: "Operation not allowed for this token" });
    }
    // Even under SANDBOX_MAIN_READONLY=true or with ro-capable header, branchAllowed still rejects disallowed main
    for (const extra of [
      { env: { ...env, SANDBOX_MAIN_READONLY: "true" } },
      { headers: { "x-ci-cache-ro-capable": "1" }, env: { ...env, SANDBOX_MAIN_READONLY: "auto" } },
    ]) {
      const res = await postSession(app, `Bearer ${TEST_BOUND_KEY}`, { branch: "main" }, extra);
      expect(res.status).toBe(403);
    }
  });

  it("enforces branch patterns on sandbox baseBranch too (allowing main and matching patterns)", async () => {
    const ok = await postSession(app, `Bearer ${TEST_BOUND_KEY}`, {
      branch: "agent/child",
      baseBranch: "agent/parent",
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ branch: "agent/child", baseBranch: "agent/parent" });

    // Base branch in MAIN_REFS is omitted rather than rejected (every session already reads main/)
    const fromMain = await postSession(app, `Bearer ${TEST_BOUND_KEY}`, {
      branch: "agent/child",
      baseBranch: "main",
    });
    expect(fromMain.status).toBe(200);
    expect((await fromMain.json<SessionBody>()).baseBranch).toBeUndefined();

    // Disallowed non-main baseBranch → 403
    const denied = await postSession(app, `Bearer ${TEST_BOUND_KEY}`, {
      branch: "agent/child",
      baseBranch: "secret/other",
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ code: "forbidden", message: "Operation not allowed for this token" });
  });

  it("a key without the field still opens a session for any branch", async () => {
    for (const branch of ["main", "agent/x", "anything/else"]) {
      expect((await postSession(app, `Bearer ${TEST_SANDBOX_KEY}`, { branch })).status, branch).toBe(200);
    }
  });

  it("a malformed field is a generic 500 misconfigured, for every key", async () => {
    const entry = { repoId: TEST_REPO_ID, repo: "acme/widgets", label: "agents" };
    for (const branches of [[], "agent/*", [""], ["has space"], ["a?b"], ["x".repeat(256)], [3], Array(33).fill("a/*"), null]) {
      const keys = JSON.stringify({ [TEST_BOUND_KEY_HASH]: { ...entry, branches } });
      const res = await app.request(
        "/v1/session",
        {
          method: "POST",
          headers: { authorization: `Bearer ${TEST_BOUND_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ branch: "agent/x" }),
        },
        { ...env, SANDBOX_KEYS: keys },
      );
      expect(res.status, JSON.stringify(branches)).toBe(500);
      expect(await res.json()).toEqual({ code: "misconfigured", message: "The service is not configured" });
    }
  });
});

describe("session token and middleware", () => {
  const guarded = new Hono<AppEnv>();
  guarded.onError((error, c) =>
    error instanceof HttpError ? c.json({ code: error.code }, error.status) : c.json({}, 500),
  );
  guarded.get("/x", requireSession, (c) => c.json(c.get("session")));

  it("accepts a valid token and exposes its claims", async () => {
    const res = await guarded.request("/x", { headers: { authorization: `Bearer ${await sessionToken()}` } }, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ tier: "rama", branch: "feature/x" });
  });

  it("rejects a tampered or expired token, one signed with another secret, or a sandbox key", async () => {
    const valid = await sessionToken();
    const [payload, sig] = valid.split(".") as [string, string];
    const forged = btoa(JSON.stringify({ ...JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/"))), tier: "main" }))
      .replaceAll("=", "")
      .replaceAll("+", "-")
      .replaceAll("/", "_");
    const expired = await sessionToken({ exp: Math.floor(Date.now() / 1000) - 1 });
    const { signSession } = await import("../src/session/token.ts");
    const otherSecret = await signSession(
      { v: 1, repoId: 1, repo: "a/b", tier: "main", branch: "main", kind: "ci", exp: Math.floor(Date.now() / 1000) + 60 },
      "another-secret-at-least-32-characters-xx",
    );
    for (const token of [`${forged}.${sig}`, expired, otherSecret, TEST_SANDBOX_KEY, "a.b", "x"]) {
      const res = await guarded.request("/x", { headers: { authorization: `Bearer ${token}` } }, env);
      expect(res.status, token.slice(0, 12)).toBe(401);
    }
    expect((await guarded.request("/x", {}, env)).status).toBe(401);
  });

  it("populates src from OIDC workflow claim (capped at 64 chars) and sandbox label, and emits x-ci-cache-colo", async () => {
    const longWf = `CI-${"x".repeat(80)}`;
    const oidcRes = await sessionWithOidc(githubClaims({ workflow: longWf }));
    expect(oidcRes.status).toBe(200);
    const oidcBody = await oidcRes.json<SessionBody>();
    const oidcClaims = await verifySession(oidcBody.token, env.SESSION_SECRET, Math.floor(Date.now() / 1000));
    expect(oidcClaims?.src).toBe(longWf.slice(0, 64));

    // Sandbox session populates src from entry.label and emits x-ci-cache-colo when cf.colo is present
    const req = new Request("http://localhost/v1/session", {
      method: "POST",
      headers: { authorization: `Bearer ${TEST_SANDBOX_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ branch: "feature/colo" }),
    });
    Object.defineProperty(req, "cf", { value: { colo: "WAW" } });
    const sbRes = await app.fetch(req, env);
    expect(sbRes.status).toBe(200);
    expect(sbRes.headers.get("x-ci-cache-colo")).toBe("WAW");
    const sbBody = await sbRes.json<SessionBody>();
    const sbClaims = await verifySession(sbBody.token, env.SESSION_SECRET, Math.floor(Date.now() / 1000));
    expect(sbClaims?.src).toBe("test");
  });

  it("stays backwards-compatible with v1 tokens without optional fields and rejects invalid optional claims", async () => {
    const { signSession } = await import("../src/session/token.ts");
    const now = Math.floor(Date.now() / 1000);
    const legacy = await signSession(
      { v: 1, repoId: TEST_REPO_ID, repo: "acme/widgets", tier: "rama", branch: "feat/old", kind: "ci", exp: now + 60 },
      env.SESSION_SECRET,
    );
    expect(await verifySession(legacy, env.SESSION_SECRET, now)).toEqual({
      v: 1,
      repoId: TEST_REPO_ID,
      repo: "acme/widgets",
      tier: "rama",
      branch: "feat/old",
      kind: "ci",
      exp: now + 60,
    });

    for (const bad of [{ pool: "other" }, { baseBranch: "" }, { hasBoundKeys: "yes" }, { src: "" }, { src: "a".repeat(65) }]) {
      const token = await signSession(
        {
          v: 1,
          repoId: TEST_REPO_ID,
          repo: "acme/widgets",
          tier: "rama",
          branch: "feat/x",
          kind: "ci",
          exp: now + 60,
          ...(bad as Record<string, unknown>),
        },
        env.SESSION_SECRET,
      );
      expect(await verifySession(token, env.SESSION_SECRET, now), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("resolveTier and resolveSandboxTier", () => {
  const policy = { mainWriteEvents: new Set(["push"]), mainRefs: new Set(["refs/heads/main"]) };
  it("honors configurable MAIN_WRITE_EVENTS", () => {
    const custom = { ...policy, mainWriteEvents: new Set(["push", "merge_group"]) };
    expect(resolveTier({ event_name: "merge_group", ref: "refs/heads/main" }, custom).tier).toBe("main");
    expect(resolveTier({ event_name: "merge_group", ref: "refs/heads/main" }, policy).tier).toBe("main-ro");
  });
  it("tags and other refs → rama with the full ref", () => {
    expect(resolveTier({ event_name: "push", ref: "refs/tags/v1" }, policy)).toEqual({ tier: "rama", branch: "refs/tags/v1" });
  });
  it("resolveSandboxTier narrows only MAIN_REFS according to SANDBOX_MAIN_READONLY", () => {
    expect(resolveSandboxTier("main", { mainRefs: policy.mainRefs, sandboxMainReadonly: "auto" })).toBe("rama");
    expect(resolveSandboxTier("main", { mainRefs: policy.mainRefs, sandboxMainReadonly: "auto" }, { roCapable: true })).toBe("main-ro");
    expect(resolveSandboxTier("feat/x", { mainRefs: policy.mainRefs, sandboxMainReadonly: "true" }, { roCapable: true })).toBe("rama");
    expect(resolveSandboxTier("main", { mainRefs: policy.mainRefs, sandboxMainReadonly: "true" })).toBe("main-ro");
    expect(resolveSandboxTier("main", { mainRefs: policy.mainRefs, sandboxMainReadonly: "false" }, { roCapable: true })).toBe("rama");
  });
});
