import { env } from "cloudflare:workers";
import { createLocalJWKSet } from "jose";
import { describe, expect, it } from "vitest";

import { createApp } from "../src/app.ts";
import { branchKey } from "../src/crypto.ts";
import type { FailureLimiter } from "../src/ratelimit.ts";
import type { SessionClaims } from "../src/session/token.ts";
import { TEST_REPO_ID, TEST_SANDBOX_KEY } from "./bindings.ts";
import { sessionToken } from "./helpers.ts";

const app = createApp({ jwks: createLocalJWKSet({ keys: [] }) });

type Who = Partial<SessionClaims>;
const sandbox = (branch: string): Who => ({ tier: "rama", branch, kind: "sandbox" });
const pr = (branch: string): Who => ({ tier: "rama", branch, kind: "ci" });
const main: Who = { tier: "main", branch: "main", kind: "ci" };
const mainRo: Who = { tier: "main-ro", branch: "main", kind: "ci" };

let counter = 0;
function freshId(): string {
  counter += 1;
  return `${Date.now().toString(16).padStart(12, "0")}${counter.toString(16).padStart(4, "0")}${"ab".repeat(24)}`.slice(0, 64);
}
const outputId = (n = 1) => `${n.toString(16).padStart(2, "0")}${"cd".repeat(31)}`.slice(0, 64);

async function call(who: Who | string, method: string, actionId: string, init: RequestInit = {}, customEnv: object = env) {
  const token = typeof who === "string" ? who : await sessionToken(who);
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return app.request(`/v1/go/${actionId}`, { ...init, method, headers }, customEnv);
}

function put(who: Who, actionId: string, body: string | Uint8Array, headers: Record<string, string> = {}, customEnv: object = env) {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  return call(who, "PUT", actionId, {
    body,
    headers: { "content-length": String(bytes.byteLength), "x-go-output-id": outputId(), ...headers },
  }, customEnv);
}

describe("Go cache endpoint", () => {
  it("requires a session token", async () => {
    const id = freshId();
    expect((await app.request(`/v1/go/${id}`, {}, env)).status).toBe(401);
    expect((await call(TEST_SANDBOX_KEY, "GET", id)).status).toBe(401);
    expect((await call("bad", "HEAD", id)).status).toBe(401);
  });

  it("sandbox writes its branch; the branch's CI reads it with the Go metadata; main does not", async () => {
    const id = freshId().toUpperCase();
    const out = outputId(2).toUpperCase();
    const res = await put(sandbox("feature/go"), id, "object", { "x-go-output-id": out, "x-go-time-ns": "123456789" });
    expect(res.status).toBe(201);
    const key = `ramas/${TEST_REPO_ID}/${await branchKey("feature/go")}/go/${id.toLowerCase()}`;
    const stored = await env.CACHE.head(key);
    expect(stored?.customMetadata).toEqual({ "writer-kind": "sandbox", "output-id": out.toLowerCase(), "time-ns": "123456789" });

    const hit = await call(pr("feature/go"), "GET", id);
    expect(hit.status).toBe(200);
    expect(hit.headers.get("content-type")).toBe("application/octet-stream");
    expect(hit.headers.get("content-length")).toBe("6");
    expect(hit.headers.get("x-go-output-id")).toBe(out.toLowerCase());
    expect(hit.headers.get("x-go-time-ns")).toBe("123456789");
    expect(await hit.text()).toBe("object");
    expect((await call(main, "GET", id)).status).toBe(404);
    expect((await call(pr("feature/other"), "GET", id)).status).toBe(404);
  });

  it("main writes to main/, rama falls back to it, and main-ro reads but cannot write", async () => {
    const id = freshId();
    expect((await put(main, id, "from-main")).status).toBe(201);
    expect(await env.CACHE.head(`main/${TEST_REPO_ID}/go/${id}`)).not.toBeNull();
    expect(await (await call(pr("feature/go-fallback"), "GET", id)).text()).toBe("from-main");
    expect((await call(mainRo, "GET", id)).status).toBe(200);
    const denied = await put(mainRo, freshId(), "x");
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ code: "forbidden", message: "This token can only read main/" });
  });

  it("stores gzip objects and serves them only to clients that accept gzip", async () => {
    const id = freshId();
    const body = new TextEncoder().encode("gzip-framed-object");
    const res = await put(main, id, body, { "x-go-encoding": "GZIP" });
    expect(res.status).toBe(201);
    const stored = await env.CACHE.head(`main/${TEST_REPO_ID}/go/${id}`);
    expect(stored?.customMetadata?.encoding).toBe("gzip");

    expect((await call(main, "GET", id)).status).toBe(404);
    expect((await call(main, "HEAD", id)).status).toBe(404);
    const hit = await call(main, "GET", id, { headers: { "x-go-accept-encoding": " identity, GzIp " } });
    expect(hit.status).toBe(200);
    expect(hit.headers.get("x-go-encoding")).toBe("gzip");
    expect(hit.headers.get("content-length")).toBe(String(body.byteLength));
    expect(new Uint8Array(await hit.arrayBuffer())).toEqual(body);
    const head = await call(main, "HEAD", id, { headers: { "x-go-accept-encoding": "gzip" } });
    expect(head.status).toBe(200);
    expect(head.headers.get("x-go-encoding")).toBe("gzip");
  });

  it("rejects unknown Go encodings and serves uncompressed objects with or without x-go-accept-encoding", async () => {
    expect((await put(main, freshId(), "x", { "x-go-encoding": "brotli" })).status).toBe(400);
    const id = freshId();
    expect((await put(main, id, "plain", { "x-go-encoding": "" })).status).toBe(201);
    const stored = await env.CACHE.head(`main/${TEST_REPO_ID}/go/${id}`);
    expect(stored?.customMetadata?.encoding).toBeUndefined();
    for (const headers of [{}, { "x-go-accept-encoding": "gzip" }]) {
      const hit = await call(main, "GET", id, { headers });
      expect(hit.status).toBe(200);
      expect(hit.headers.get("x-go-encoding")).toBeNull();
      expect(await hit.text()).toBe("plain");
      expect((await call(main, "HEAD", id, { headers })).status).toBe(200);
    }
  });

  it("validates actionId, x-go-output-id and x-go-time-ns", async () => {
    for (const id of ["abc", "g".repeat(64), "a".repeat(65)]) {
      if (!id) continue;
      expect((await call(main, "GET", id)).status, id).toBe(400);
    }
    const id = freshId();
    for (const header of ["", "abc", "z".repeat(64)]) {
      expect((await put(main, id, "x", { "x-go-output-id": header })).status, header).toBe(400);
    }
    for (const timeNs of ["-1", "1.5", "1".repeat(21), "abc"]) {
      expect((await put(main, id, "x", { "x-go-time-ns": timeNs })).status, timeNs).toBe(400);
    }
  });

  it("stores and serves 0-byte objects", async () => {
    const id = freshId();
    expect((await put(main, id, new Uint8Array(0))).status).toBe(201);
    const hit = await call(main, "GET", id);
    expect(hit.status).toBe(200);
    expect(hit.headers.get("content-length")).toBe("0");
    expect(await hit.text()).toBe("");
    const stored = await env.CACHE.head(`main/${TEST_REPO_ID}/go/${id}`);
    expect(stored?.size).toBe(0);
  });

  it("PUT without content-length → 411 and above the cap → 413", async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    });
    expect((await call(main, "PUT", freshId(), { body: stream, headers: { "x-go-output-id": outputId() } })).status).toBe(411);
    const tooBig = await put(main, freshId(), "0123456789A", {}, { ...env, MAX_ARTIFACT_BYTES: "10" });
    expect(tooBig.status).toBe(413);
  });

  it("HEAD uses the same fallback and does not count as a read", async () => {
    const id = freshId();
    await put(main, id, "abc", { "x-go-time-ns": "42" });
    const hit = await call(pr("feature/go-head"), "HEAD", id);
    expect(hit.status).toBe(200);
    expect(hit.headers.get("content-length")).toBe("3");
    expect(hit.headers.get("x-go-output-id")).toBe(outputId());
    expect(hit.headers.get("x-go-time-ns")).toBe("42");
    expect(await hit.text()).toBe("");
    expect((await call(pr("feature/go-head"), "HEAD", freshId())).status).toBe(404);
  });

  it("records one Go metrics data point per GET or PUT, not per HEAD", async () => {
    const points: AnalyticsEngineDataPoint[] = [];
    const testEnv = { ...env, METRICS: { writeDataPoint: (point?: AnalyticsEngineDataPoint) => void points.push(point!) } };
    const id = freshId();
    points.length = 0;
    await put(sandbox("feature/go-metrics"), id, "abcd", {}, testEnv);
    await call(pr("feature/go-metrics"), "GET", id, {}, testEnv);
    await call(pr("feature/go-metrics"), "GET", freshId(), {}, testEnv);
    await call(pr("feature/go-metrics"), "HEAD", id, {}, testEnv);
    const repoId = String(TEST_REPO_ID);
    expect(points).toEqual([
      {
        indexes: [repoId],
        blobs: [repoId, "rama", "sandbox", "go", "write", "sandbox", "feature/go-metrics", "acme/widgets", "", ""],
        doubles: [4, 0, expect.any(Number), expect.any(Number), 4],
      },
      {
        indexes: [repoId],
        blobs: [repoId, "rama", "ci", "go", "hit", "sandbox", "feature/go-metrics", "acme/widgets", "", ""],
        doubles: [4, 0, expect.any(Number), expect.any(Number), 4],
      },
      {
        indexes: [repoId],
        blobs: [repoId, "rama", "ci", "go", "miss", "", "feature/go-metrics", "acme/widgets", "", ""],
        doubles: [0, 0, expect.any(Number), expect.any(Number), 0],
      },
    ]);
  });

  it("bad credentials on /v1/go are rate limited; valid credentials are not", async () => {
    const counts = new Map<string, number>();
    const limiter: FailureLimiter = {
      limit: async ({ key }) => {
        const used = counts.get(key) ?? 0;
        counts.set(key, used + 1);
        return { success: used < 2 };
      },
    };
    const limitedApp = createApp({ jwks: createLocalJWKSet({ keys: [] }), rateLimiter: () => limiter });
    const id = freshId();
    const headers = (auth?: string) => {
      const h: Record<string, string> = { "cf-connecting-ip": "203.0.113.44" };
      if (auth) h.authorization = auth;
      return h;
    };
    expect((await limitedApp.request(`/v1/go/${id}`, { headers: headers("Bearer bad") }, env)).status).toBe(401);
    expect((await limitedApp.request(`/v1/go/${id}`, { headers: headers("Bearer bad") }, env)).status).toBe(401);
    expect((await limitedApp.request(`/v1/go/${id}`, { headers: headers("Bearer bad") }, env)).status).toBe(429);
    const token = await sessionToken(mainRo);
    expect((await limitedApp.request(`/v1/go/${id}`, { headers: headers(`Bearer ${token}`) }, env)).status).not.toBe(429);
  });

  it("stacked PR reads [own, main, base] and shared pool lets main/ win over shared", async () => {
    const parent = "feature/go-parent";
    const child = "feature/go-child";
    const baseOnly = freshId();
    const shadowed = freshId();
    await put(sandbox(parent), baseOnly, "from-base");
    await put(sandbox(parent), shadowed, "from-base");
    await put(main, shadowed, "from-main");

    const stacked: Who = { tier: "rama", branch: child, baseBranch: parent, kind: "ci" };
    expect(await (await call(stacked, "GET", baseOnly)).text()).toBe("from-base");
    expect(await (await call(stacked, "GET", shadowed)).text()).toBe("from-main");

    const sharedId = freshId();
    const sharedWriter: Who = { tier: "rama", branch: "feat/go-a", kind: "sandbox", pool: "shared" };
    const sharedReader: Who = { tier: "rama", branch: "feat/go-b", kind: "ci", pool: "shared" };
    expect((await put(sharedWriter, sharedId, "from-shared")).status).toBe(201);
    expect(await (await call(sharedReader, "GET", sharedId)).text()).toBe("from-shared");
    expect((await call(main, "GET", sharedId)).status).toBe(404);
    await put(main, sharedId, "from-main");
    expect(await (await call(sharedReader, "GET", sharedId)).text()).toBe("from-main");
  });
});
