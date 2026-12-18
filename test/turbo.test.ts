import { env } from "cloudflare:workers";
import { createLocalJWKSet } from "jose";
import { describe, expect, it } from "vitest";

import { createApp } from "../src/app.ts";
import { branchKey } from "../src/crypto.ts";
import type { SessionClaims } from "../src/session/token.ts";
import { sharedPoolKey } from "../src/storage/tiers.ts";
import { TEST_REPO_ID, TEST_SANDBOX_KEY } from "./bindings.ts";
import { sessionToken } from "./helpers.ts";

const app = createApp({ jwks: createLocalJWKSet({ keys: [] }) });

let counter = 0;
/** Unique hash per test (local R2 is shared between tests). */
function freshHash(): string {
  counter += 1;
  return `${Date.now().toString(16)}${counter.toString(16).padStart(4, "0")}abcdef`.slice(0, 32);
}

type Who = Partial<SessionClaims>;
const sandbox = (branch: string): Who => ({ tier: "rama", branch, kind: "sandbox" });
const pr = (branch: string): Who => ({ tier: "rama", branch, kind: "ci" });
const main: Who = { tier: "main", branch: "main", kind: "ci" };
const mainRo: Who = { tier: "main-ro", branch: "main", kind: "ci" };

async function call(who: Who | string, path: string, init: RequestInit = {}, customEnv: object = env) {
  const token = typeof who === "string" ? who : await sessionToken(who);
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return app.request(path, { ...init, headers }, customEnv);
}

const byteLength = (body: string | Uint8Array) =>
  typeof body === "string" ? new TextEncoder().encode(body).byteLength : body.byteLength;

function put(who: Who, hash: string, body: string | Uint8Array, headers: Record<string, string> = {}) {
  return call(who, `/v8/artifacts/${hash}?teamId=team_x&slug=whatever`, {
    method: "PUT",
    body,
    // Real clients send content-length; a Request created in-process doesn't.
    headers: { "content-type": "application/octet-stream", "content-length": String(byteLength(body)), ...headers },
  });
}

describe("Turbo: auth", () => {
  it("all of /v8 requires a session token", async () => {
    expect((await app.request("/v8/artifacts/status", {}, env)).status).toBe(401);
    expect((await call(TEST_SANDBOX_KEY, "/v8/artifacts/status")).status).toBe(401);
    expect((await call("garbage", "/v8/artifacts/abc")).status).toBe(401);
    expect((await call(main, "/v8/artifacts/status")).status).toBe(200);
  });

  it("status → enabled for every tier", async () => {
    for (const who of [main, mainRo, sandbox("a"), pr("a")]) {
      expect(await (await call(who, "/v8/artifacts/status")).json()).toEqual({ status: "enabled" });
    }
  });
});

describe("Turbo: tiers and fallback", () => {
  it("sandbox writes to its branch, a PR on the same branch hits, main doesn't see it", async () => {
    const hash = freshHash();
    const res = await put(sandbox("feature/a"), hash, "branch-artifact", { "x-artifact-duration": "1234", "x-artifact-tag": "signature" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ urls: [expect.stringContaining(`/v8/artifacts/${hash}`)] });

    // Exact R2 key: ramas/<repoId>/<branchKey>/turbo/<hash>
    const key = `ramas/${TEST_REPO_ID}/${await branchKey("feature/a")}/turbo/${hash}`;
    const stored = await env.CACHE.head(key);
    expect(stored?.customMetadata).toEqual({ "x-artifact-duration": "1234", "x-artifact-tag": "signature", "writer-kind": "sandbox" });

    const hit = await call(pr("feature/a"), `/v8/artifacts/${hash}`);
    expect(hit.status).toBe(200);
    expect(hit.headers.get("x-artifact-duration")).toBe("1234");
    expect(hit.headers.get("x-artifact-tag")).toBe("signature");
    expect(hit.headers.get("content-type")).toBe("application/octet-stream");
    expect(await hit.text()).toBe("branch-artifact");

    const head = await call(pr("feature/a"), `/v8/artifacts/${hash}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String("branch-artifact".length));
    expect(await head.text()).toBe("");

    for (const who of [main, mainRo, pr("feature/b")]) {
      const miss = await call(who, `/v8/artifacts/${hash}`);
      expect(miss.status).toBe(404);
      expect(await miss.json()).toMatchObject({ code: "not_found" });
      expect((await call(who, `/v8/artifacts/${hash}`, { method: "HEAD" })).status).toBe(404);
    }
  });

  it("main writes to main/ and any branch reads it as a fallback", async () => {
    const hash = freshHash();
    expect((await put(main, hash, "main-artifact")).status).toBe(202);
    expect(await env.CACHE.head(`main/${TEST_REPO_ID}/turbo/${hash}`)).not.toBeNull();
    const fromBranch = await call(pr("another-new-branch"), `/v8/artifacts/${hash}`);
    expect(fromBranch.status).toBe(200);
    expect(await fromBranch.text()).toBe("main-artifact");
    expect((await call(mainRo, `/v8/artifacts/${hash}`)).status).toBe(200);
  });

  it("the own branch wins over main/", async () => {
    const hash = freshHash();
    await put(main, hash, "from-main");
    await put(sandbox("feature/c"), hash, "from-branch");
    expect(await (await call(pr("feature/c"), `/v8/artifacts/${hash}`)).text()).toBe("from-branch");
    expect(await (await call(main, `/v8/artifacts/${hash}`)).text()).toBe("from-main");
  });

  it("main-ro cannot write (403)", async () => {
    const res = await put(mainRo, freshHash(), "x");
    expect(res.status).toBe(403);
    // The format the turbo client understands, in addition to { code, message }.
    expect(await res.json()).toEqual({
      code: "forbidden",
      message: "This token can only read main/",
      error: { code: "forbidden", message: "This token can only read main/" },
    });
  });

  it("a sandbox on a branch named main writes to ramas/, never to main/", async () => {
    const hash = freshHash();
    expect((await put(sandbox("main"), hash, "poisoned")).status).toBe(202);
    expect(await env.CACHE.head(`main/${TEST_REPO_ID}/turbo/${hash}`)).toBeNull();
    expect((await call(main, `/v8/artifacts/${hash}`)).status).toBe(404);
    expect((await call(pr("main"), `/v8/artifacts/${hash}`)).status).toBe(200);
  });

  it("another repo doesn't see the artifacts", async () => {
    const hash = freshHash();
    await put(main, hash, "x");
    expect((await call({ ...main, repoId: 999 }, `/v8/artifacts/${hash}`)).status).toBe(404);
  });

  it("teamId/slug don't change the prefix", async () => {
    const hash = freshHash();
    await put(main, hash, "x");
    expect((await call(main, `/v8/artifacts/${hash}?teamId=other`)).status).toBe(200);
    expect((await call(main, `/v8/artifacts/${hash}?slug=other`)).status).toBe(200);
  });

  it("streams 5 MB up and down without corruption", async () => {
    const hash = freshHash();
    const data = new Uint8Array(5 * 1024 * 1024);
    for (let i = 0; i < data.length; i++) data[i] = (i * 31) & 0xff;
    expect((await put(main, hash, data)).status).toBe(202);
    const back = new Uint8Array(await (await call(main, `/v8/artifacts/${hash}`)).arrayBuffer());
    expect(back.length).toBe(data.length);
    expect(back.every((v, i) => v === data[i])).toBe(true);
  });

  it("stacked PR reads [own, main, base]: main beats base, and base hits when missing from own and main", async () => {
    const parent = "stack/parent-turbo";
    const child = "stack/child-turbo";
    const childPr: Who = { tier: "rama", branch: child, baseBranch: parent, kind: "ci" };

    const onlyBase = freshHash();
    await put(sandbox(parent), onlyBase, "from-base");

    const mainAndBase = freshHash();
    await put(sandbox(parent), mainAndBase, "from-base-shadow");
    await put(main, mainAndBase, "from-main");

    const allThree = freshHash();
    await put(sandbox(parent), allThree, "from-base");
    await put(main, allThree, "from-main");
    await put(sandbox(child), allThree, "from-own");

    const points: AnalyticsEngineDataPoint[] = [];
    const testEnv = { ...env, METRICS: { writeDataPoint: (point?: AnalyticsEngineDataPoint) => void points.push(point!) } };

    const hitBase = await call(childPr, `/v8/artifacts/${onlyBase}`, {}, testEnv);
    expect(hitBase.status).toBe(200);
    expect(await hitBase.text()).toBe("from-base");
    expect(points.at(-1)?.blobs?.slice(4, 7)).toEqual(["hit", "sandbox", child]);

    const hitMain = await call(childPr, `/v8/artifacts/${mainAndBase}`, {}, testEnv);
    expect(hitMain.status).toBe(200);
    expect(await hitMain.text()).toBe("from-main");
    expect(points.at(-1)?.blobs?.slice(4, 7)).toEqual(["hit-main", "ci", child]);

    const hitOwn = await call(childPr, `/v8/artifacts/${allThree}`, {}, testEnv);
    expect(hitOwn.status).toBe(200);
    expect(await hitOwn.text()).toBe("from-own");

    // Batch query respects [own, main, base] too
    const batch = await call(childPr, "/v8/artifacts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hashes: [onlyBase, mainAndBase, allThree] }),
    });
    expect(await batch.json()).toEqual({
      [onlyBase]: { size: "from-base".length, taskDurationMs: 0 },
      [mainAndBase]: { size: "from-main".length, taskDurationMs: 0 },
      [allThree]: { size: "from-own".length, taskDurationMs: 0 },
    });
  });

  it("shared pool reuses across branches while main/ always wins and never reads shared", async () => {
    const sharedSandbox: Who = { tier: "rama", branch: "feat/writer", kind: "sandbox", pool: "shared" };
    const sharedCi: Who = { tier: "rama", branch: "feat/reader", kind: "ci", pool: "shared" };
    const sharedHash = freshHash();

    expect((await put(sharedSandbox, sharedHash, "shared-payload")).status).toBe(202);
    expect(await env.CACHE.head(`ramas/${TEST_REPO_ID}/${await sharedPoolKey()}/turbo/${sharedHash}`)).not.toBeNull();
    expect(await env.CACHE.head(`ramas/${TEST_REPO_ID}/${await branchKey("feat/writer")}/turbo/${sharedHash}`)).toBeNull();

    const points: AnalyticsEngineDataPoint[] = [];
    const testEnv = { ...env, METRICS: { writeDataPoint: (point?: AnalyticsEngineDataPoint) => void points.push(point!) } };

    // Another branch in the shared pool hits and records its own branch in AE blob7
    const hit = await call(sharedCi, `/v8/artifacts/${sharedHash}`, {}, testEnv);
    expect(hit.status).toBe(200);
    expect(await hit.text()).toBe("shared-payload");
    expect(points.at(-1)?.blobs?.slice(4, 7)).toEqual(["hit", "sandbox", "feat/reader"]);

    // main and main-ro NEVER read shared
    expect((await call(main, `/v8/artifacts/${sharedHash}`)).status).toBe(404);
    expect((await call(mainRo, `/v8/artifacts/${sharedHash}`)).status).toBe(404);

    // main/ ALWAYS beats shared
    const shadowHash = freshHash();
    await put(sharedSandbox, shadowHash, "from-shared");
    await put(main, shadowHash, "from-main");
    const mainWins = await call(sharedCi, `/v8/artifacts/${shadowHash}`, {}, testEnv);
    expect(await mainWins.text()).toBe("from-main");
    expect(points.at(-1)?.blobs?.slice(4, 7)).toEqual(["hit-main", "ci", "feat/reader"]);

    // Shared-pool CI with hasBoundKeys reads [main, own, shared], reusing branch-bound sandbox writes
    const boundHash = freshHash();
    await put(sandbox("agent/bound-1"), boundHash, "from-bound-own");
    const ciWithoutBound: Who = { tier: "rama", branch: "agent/bound-1", kind: "ci", pool: "shared" };
    const ciWithBound: Who = { tier: "rama", branch: "agent/bound-1", kind: "ci", pool: "shared", hasBoundKeys: true };
    expect((await call(ciWithoutBound, `/v8/artifacts/${boundHash}`)).status).toBe(404);
    expect(await (await call(ciWithBound, `/v8/artifacts/${boundHash}`)).text()).toBe("from-bound-own");

    // And main still beats own and shared when hasBoundKeys is true
    const tripleHash = freshHash();
    await put(sharedSandbox, tripleHash, "from-shared");
    await put(sandbox("agent/bound-1"), tripleHash, "from-own");
    await put(main, tripleHash, "from-main");
    expect(await (await call(ciWithBound, `/v8/artifacts/${tripleHash}`)).text()).toBe("from-main");

    // Sandbox main-ro reads main/ and gets 403 on PUT
    const sandboxMainRo: Who = { tier: "main-ro", branch: "main", kind: "sandbox" };
    expect(await (await call(sandboxMainRo, `/v8/artifacts/${tripleHash}`)).text()).toBe("from-main");
    expect((await put(sandboxMainRo, freshHash(), "nope")).status).toBe(403);
  });
});

describe("Turbo: validation", () => {
  it("rejects non-hex or too-long hashes", async () => {
    for (const hash of ["xyz", "abc-def", "a".repeat(129), "..%2Fmain"]) {
      expect((await call(main, `/v8/artifacts/${hash}`)).status, hash).toBe(400);
      expect((await put(main, hash, "x")).status, hash).toBe(400);
    }
  });

  it("rejects teamId with control characters", async () => {
    expect((await call(main, "/v8/artifacts/status?teamId=a%00b")).status).toBe(400);
  });

  it("PUT without content-length → 411", async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x"));
        controller.close();
      },
    });
    const res = await call(main, `/v8/artifacts/${freshHash()}`, { method: "PUT", body: stream });
    expect(res.status).toBe(411);
  });

  it("PUT above the cap → 413", async () => {
    const res = await call(main, `/v8/artifacts/${freshHash()}`, { method: "PUT", body: "0123456789A", headers: { "content-length": "11" } }, {
      ...env,
      MAX_ARTIFACT_BYTES: "10",
    });
    expect(res.status).toBe(413);
  });

  it("validates x-artifact-duration and x-artifact-tag", async () => {
    expect((await put(main, freshHash(), "x", { "x-artifact-duration": "-1" })).status).toBe(400);
    expect((await put(main, freshHash(), "x", { "x-artifact-tag": "t".repeat(601) })).status).toBe(400);
  });
});

describe("Turbo: batch query and events", () => {
  it("POST /v8/artifacts applies the fallback per hash", async () => {
    const own = freshHash();
    const fromMain = freshHash();
    const missing = freshHash();
    await put(sandbox("feature/q"), own, "aa", { "x-artifact-duration": "50", "x-artifact-tag": "t1" });
    await put(main, fromMain, "bbb", { "x-artifact-duration": "70" });
    const res = await call(pr("feature/q"), "/v8/artifacts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hashes: [own, fromMain, missing, "no-hex"] }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      [own]: { size: 2, taskDurationMs: 50, tag: "t1" },
      [fromMain]: { size: 3, taskDurationMs: 70 },
      [missing]: null,
      "no-hex": null,
    });
  });

  it("POST /v8/artifacts validates the body", async () => {
    for (const body of ["{}", '{"hashes":"x"}', '{"hashes":[1]}', "no-json"]) {
      const res = await call(main, "/v8/artifacts", { method: "POST", body, headers: { "content-type": "application/json" } });
      expect(res.status, body).toBe(400);
    }
  });

  it("POST /v8/artifacts/events accepts valid events and rejects garbage", async () => {
    const ok = await call(main, "/v8/artifacts/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([
        { sessionId: "6a0f8c3e-0000-4000-8000-000000000000", source: "REMOTE", event: "HIT", hash: "abc", duration: 10 },
        { source: "LOCAL", event: "MISS", hash: "def" },
      ]),
    });
    expect(ok.status).toBe(200);
    const bad = await call(main, "/v8/artifacts/events", { method: "POST", body: '[{"source":"X"}]' });
    expect(bad.status).toBe(400);
  });
});
