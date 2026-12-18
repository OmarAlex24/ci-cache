import { env } from "cloudflare:workers";
import { createLocalJWKSet } from "jose";
import { describe, expect, it } from "vitest";

import { createApp } from "../src/app.ts";
import { branchKey } from "../src/crypto.ts";
import { MAX_FINGERPRINT_BYTES } from "../src/fingerprint/routes.ts";
import type { SessionClaims } from "../src/session/token.ts";
import { sharedPoolKey } from "../src/storage/tiers.ts";
import { TEST_REPO_ID } from "./bindings.ts";
import { sessionToken } from "./helpers.ts";

type Who = Partial<SessionClaims>;
const app = createApp({ jwks: createLocalJWKSet({ keys: [] }) });
const metrics: AnalyticsEngineDataPoint[] = [];
const testEnv = { ...env, METRICS: { writeDataPoint: (p?: AnalyticsEngineDataPoint) => void metrics.push(p!) } };

let n = 0;
const fresh = (name: string) => `${name}-${Date.now()}-${++n}`;
const sandbox = (branch: string): Who => ({ tier: "rama", branch, kind: "sandbox" });
const pr = (branch: string): Who => ({ tier: "rama", branch, kind: "ci" });
const main: Who = { tier: "main", branch: "main", kind: "ci" };
const mainRo: Who = { tier: "main-ro", branch: "main", kind: "ci" };

async function put(who: Who, body: string | Uint8Array, headers: Record<string, string> = {}) {
  return app.request(
    "/v1/fingerprint",
    {
      method: "PUT",
      headers: { authorization: `Bearer ${await sessionToken(who)}`, "content-type": "text/plain", ...headers },
      body,
    },
    testEnv,
  );
}

async function get(who: Who) {
  return app.request("/v1/fingerprint", { headers: { authorization: `Bearer ${await sessionToken(who)}` } }, testEnv);
}

describe("/v1/fingerprint", () => {
  it("a sandbox writes under its branch; that branch's CI reads it", async () => {
    const branch = fresh("feature/fp");
    expect((await put(sandbox(branch), "RUSTFLAGS=-Dwarnings\n")).status).toBe(204);
    const stored = await env.CACHE.get(`ramas/${TEST_REPO_ID}/${await branchKey(branch)}/fingerprint/sandbox`);
    expect(await stored?.text()).toBe("RUSTFLAGS=-Dwarnings\n");

    const res = await get(pr(branch));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-fingerprint-kind")).toBe("sandbox");
    expect(res.headers.get("x-fingerprint-source")).toBe("branch");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe("RUSTFLAGS=-Dwarnings\n");
  });

  it("CI reads only its own branch's sandbox fingerprint, never its own or another branch's", async () => {
    const branch = fresh("feature/a");
    await put(sandbox(fresh("feature/other")), "other");
    await put(pr(branch), "ci's own");
    expect((await get(pr(branch))).status).toBe(404);
  });

  it("branch CI writes fingerprint/ci; the sandbox reads it, falling back to main's", async () => {
    const branch = fresh("feature/b");
    const repoId = TEST_REPO_ID + 1000 + n;
    expect((await get({ ...sandbox(branch), repoId })).status).toBe(404);
    expect((await put({ ...main, repoId }, "main ci")).status).toBe(204);
    expect(await env.CACHE.head(`main/${repoId}/fingerprint/ci`)).not.toBeNull();
    let res = await get({ ...sandbox(branch), repoId });
    expect(res.headers.get("x-fingerprint-source")).toBe("main");
    expect(await res.text()).toBe("main ci");

    expect((await put({ ...pr(branch), repoId }, "branch ci")).status).toBe(204);
    res = await get({ ...sandbox(branch), repoId });
    expect(res.headers.get("x-fingerprint-kind")).toBe("ci");
    expect(res.headers.get("x-fingerprint-source")).toBe("branch");
    expect(await res.text()).toBe("branch ci");
  });

  it("main-ro cannot write; main and main-ro have nothing to compare against", async () => {
    expect((await put(mainRo, "x")).status).toBe(403);
    expect((await get(mainRo)).status).toBe(404);
    expect((await get(main)).status).toBe(404);
  });

  it("caps the body at 64 KB by real size (413) and rejects an empty one", async () => {
    const big = "x".repeat(MAX_FINGERPRINT_BYTES + 1);
    expect((await put(sandbox(fresh("f")), big)).status).toBe(413);
    expect((await put(sandbox(fresh("f")), "x", { "content-length": String(MAX_FINGERPRINT_BYTES + 1) })).status).toBe(413);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    });
    const chunked = await app.request(
      "/v1/fingerprint",
      // @ts-expect-error duplex is required by undici for streaming bodies
      { method: "PUT", headers: { authorization: `Bearer ${await sessionToken(sandbox(fresh("f")))}` }, body: stream, duplex: "half" },
      testEnv,
    );
    expect(chunked.status).toBe(413);
    expect((await put(sandbox(fresh("f")), "x".repeat(MAX_FINGERPRINT_BYTES))).status).toBe(204);
    expect((await put(sandbox(fresh("f")), "")).status).toBe(400);
  });

  it("requires a session: no token, an rk_ key or a sandbox key get 401", async () => {
    expect((await app.request("/v1/fingerprint", {}, testEnv)).status).toBe(401);
    expect((await app.request("/v1/fingerprint", { method: "PUT", body: "x" }, testEnv)).status).toBe(401);
    const bad = await app.request("/v1/fingerprint", { headers: { authorization: "Bearer sk_nope" } }, testEnv);
    expect(bad.status).toBe(401);
  });

  it("the request cannot pick the branch or the kind (query and headers are ignored)", async () => {
    const victim = fresh("feature/victim");
    await put(sandbox(victim), "victim");
    const attacker = fresh("feature/attacker");
    const res = await app.request(
      `/v1/fingerprint?branch=${encodeURIComponent(victim)}&kind=sandbox`,
      { headers: { authorization: `Bearer ${await sessionToken(pr(attacker))}`, "x-branch": victim } },
      testEnv,
    );
    expect(res.status).toBe(404);
  });

  it("never records a metric (fingerprints are not cache hits or misses)", async () => {
    metrics.length = 0;
    const branch = fresh("feature/m");
    await put(sandbox(branch), "x");
    await get(pr(branch));
    await get(pr(fresh("none")));
    expect(metrics).toEqual([]);
  });

  it("shared-pool sandbox writes both branch and shared fingerprints; shared-pool CI falls back to shared when own branch is absent", async () => {
    const repoId = TEST_REPO_ID + 2000 + n;
    const branchA = fresh("feature/shared-a");
    const branchB = fresh("feature/shared-b");
    const sharedSandboxA: Who = { repoId, tier: "rama", branch: branchA, kind: "sandbox", pool: "shared" };
    const sharedCiA: Who = { repoId, tier: "rama", branch: branchA, kind: "ci", pool: "shared" };
    const sharedCiB: Who = { repoId, tier: "rama", branch: branchB, kind: "ci", pool: "shared" };
    const nonSharedCiB: Who = { repoId, tier: "rama", branch: branchB, kind: "ci" };

    expect((await put(sharedSandboxA, "fp-from-branch-a\n")).status).toBe(204);
    expect(await (await env.CACHE.get(`ramas/${repoId}/${await branchKey(branchA)}/fingerprint/sandbox`))?.text()).toBe(
      "fp-from-branch-a\n",
    );
    expect(await (await env.CACHE.get(`ramas/${repoId}/${await sharedPoolKey()}/fingerprint/sandbox`))?.text()).toBe(
      "fp-from-branch-a\n",
    );

    // Renamed / different branch in shared pool falls back to shared sandbox fingerprint
    const fallback = await get(sharedCiB);
    expect(fallback.status).toBe(200);
    expect(fallback.headers.get("x-fingerprint-kind")).toBe("sandbox");
    expect(fallback.headers.get("x-fingerprint-source")).toBe("shared");
    expect(await fallback.text()).toBe("fp-from-branch-a\n");

    // Non-shared CI does NOT see the shared sandbox fingerprint
    expect((await get(nonSharedCiB)).status).toBe(404);

    // Own branch fingerprint still wins over a newer shared fingerprint
    const sharedSandboxB: Who = { repoId, tier: "rama", branch: branchB, kind: "sandbox", pool: "shared" };
    expect((await put(sharedSandboxB, "fp-from-branch-b\n")).status).toBe(204);
    const ownWins = await get(sharedCiA);
    expect(ownWins.status).toBe(200);
    expect(ownWins.headers.get("x-fingerprint-source")).toBe("branch");
    expect(await ownWins.text()).toBe("fp-from-branch-a\n");

    // Sandbox main-ro cannot write and has no counterpart
    const sandboxMainRo: Who = { repoId, tier: "main-ro", branch: "main", kind: "sandbox" };
    expect((await put(sandboxMainRo, "nope")).status).toBe(403);
    expect((await get(sandboxMainRo)).status).toBe(404);
  });
});

describe("/v1/fingerprint/turbo", () => {
  async function putTurbo(who: Who, body: string, headers: Record<string, string> = {}) {
    return app.request(
      "/v1/fingerprint/turbo",
      {
        method: "PUT",
        headers: { authorization: `Bearer ${await sessionToken(who)}`, "content-type": "application/json", ...headers },
        body,
      },
      testEnv,
    );
  }
  async function getTurbo(who: Who) {
    return app.request("/v1/fingerprint/turbo", { headers: { authorization: `Bearer ${await sessionToken(who)}` } }, testEnv);
  }

  it("stores sanitized v: 1 Turbo digests under rama/shared/main, enforces validation/size/main-ro, and records no metrics", async () => {
    const repoId = TEST_REPO_ID + 3000 + n;
    const branch = fresh("feature/turbo-fp");
    const digest = JSON.stringify({ v: 1, turboVersion: "2.11.10", tasks: { "app#build": { hash: "abc123", status: "MISS" } } });
    metrics.length = 0;

    // Sandbox writes branch + shared copies on shared pool
    const sharedSb: Who = { repoId, tier: "rama", branch, kind: "sandbox", pool: "shared" };
    expect((await putTurbo(sharedSb, digest)).status).toBe(204);
    expect(await env.CACHE.head(`ramas/${repoId}/${await branchKey(branch)}/fingerprint/turbo-sandbox`)).not.toBeNull();
    expect(await env.CACHE.head(`ramas/${repoId}/${await sharedPoolKey()}/fingerprint/turbo-sandbox`)).not.toBeNull();

    // Branch CI reads own sandbox digest; another branch in shared pool falls back to shared
    const ciOwn = await getTurbo({ repoId, tier: "rama", branch, kind: "ci", pool: "shared" });
    expect(ciOwn.status).toBe(200);
    expect(ciOwn.headers.get("content-type")).toContain("application/json");
    expect(ciOwn.headers.get("x-fingerprint-kind")).toBe("sandbox");
    expect(ciOwn.headers.get("x-fingerprint-source")).toBe("branch");
    expect(await ciOwn.json()).toMatchObject({ v: 1, turboVersion: "2.11.10" });

    const ciShared = await getTurbo({ repoId, tier: "rama", branch: fresh("feature/other"), kind: "ci", pool: "shared" });
    expect(ciShared.status).toBe(200);
    expect(ciShared.headers.get("x-fingerprint-source")).toBe("shared");

    // Main CI writes main/<repoId>/fingerprint/turbo-ci; sandbox reads it as fallback
    const mainDigest = JSON.stringify({ v: 1, turboVersion: "2.11.10", tasks: {} });
    expect((await putTurbo({ ...main, repoId }, mainDigest)).status).toBe(204);
    expect(await env.CACHE.head(`main/${repoId}/fingerprint/turbo-ci`)).not.toBeNull();
    const sbFromMain = await getTurbo({ repoId, tier: "rama", branch: fresh("feature/new"), kind: "sandbox" });
    expect(sbFromMain.status).toBe(200);
    expect(sbFromMain.headers.get("x-fingerprint-kind")).toBe("ci");
    expect(sbFromMain.headers.get("x-fingerprint-source")).toBe("main");

    // main-ro cannot write; invalid JSON or v !== 1 gets 400; > 64KB gets 413; unauth gets 401
    expect((await putTurbo({ ...mainRo, repoId }, digest)).status).toBe(403);
    expect((await putTurbo(sharedSb, "")).status).toBe(400);
    expect((await putTurbo(sharedSb, "{not-json")).status).toBe(400);
    expect((await putTurbo(sharedSb, JSON.stringify({ v: 2 }))).status).toBe(400);
    expect((await putTurbo(sharedSb, JSON.stringify([]))).status).toBe(400);
    expect((await putTurbo(sharedSb, JSON.stringify({ v: 1, pad: "x".repeat(MAX_FINGERPRINT_BYTES) }))).status).toBe(413);
    expect((await app.request("/v1/fingerprint/turbo", {}, testEnv)).status).toBe(401);

    // Fingerprints never record AE metrics
    expect(metrics).toEqual([]);
  });
});
