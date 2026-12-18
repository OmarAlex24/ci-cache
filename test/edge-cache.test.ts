import { env } from "cloudflare:workers";
import { createLocalJWKSet } from "jose";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.ts";
import { readConfig } from "../src/config.ts";
import { branchKey } from "../src/crypto.ts";
import type { Env } from "../src/env.ts";
import type { SessionClaims } from "../src/session/token.ts";
import { edgeCacheKey, MAX_EDGE_CACHE_BYTES } from "../src/storage/edge-cache.ts";
import { cachedBranchKey } from "../src/storage/tiers.ts";
import { TEST_REPO_ID } from "./bindings.ts";
import { sessionToken } from "./helpers.ts";

const app = createApp({ jwks: createLocalJWKSet({ keys: [] }) });
const ORIGIN = "http://localhost";

type Who = Partial<SessionClaims>;
const sandbox = (branch: string): Who => ({ tier: "rama", branch, kind: "sandbox" });
const pr = (branch: string): Who => ({ tier: "rama", branch, kind: "ci" });
const main: Who = { tier: "main", branch: "main", kind: "ci" };

let seq = 0;
function freshHex(len: number): string {
  seq += 1;
  return `${Date.now().toString(16)}${seq.toString(16).padStart(4, "0")}${"ef".repeat(32)}`.slice(0, len);
}

/** Tracks pending `waitUntil` tasks so tests can deterministically await edge-cache puts/deletes. */
function makeExecutionCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  async function flush() {
    while (pending.length > 0) {
      const batch = pending.splice(0, pending.length);
      await Promise.allSettled(batch);
    }
  }
  return { ctx, flush };
}

/** Wraps an R2Bucket to count every `get`, `head`, `put`, and `list` operation. */
function spyBucket(inner: R2Bucket) {
  const counts = { get: 0, head: 0, put: 0, list: 0 };
  const keys = { get: [] as string[], head: [] as string[], list: [] as string[] };
  const bucket = {
    get(key: string, options?: R2GetOptions) {
      counts.get += 1;
      keys.get.push(key);
      return inner.get(key, options);
    },
    head(key: string) {
      counts.head += 1;
      keys.head.push(key);
      return inner.head(key);
    },
    put(key: string, value: Parameters<R2Bucket["put"]>[1], options?: R2PutOptions) {
      counts.put += 1;
      return inner.put(key, value, options);
    },
    delete(keysToDelete: string | string[]) {
      return inner.delete(keysToDelete);
    },
    list(options?: R2ListOptions) {
      counts.list += 1;
      keys.list.push(options?.prefix ?? "");
      return inner.list(options);
    },
    createMultipartUpload(key: string, options?: R2MultipartOptions) {
      return inner.createMultipartUpload(key, options);
    },
    resumeMultipartUpload(key: string, uploadId: string) {
      return inner.resumeMultipartUpload(key, uploadId);
    },
  } as unknown as R2Bucket;
  const reset = () => {
    counts.get = 0;
    counts.head = 0;
    counts.put = 0;
    counts.list = 0;
    keys.get.length = 0;
    keys.head.length = 0;
    keys.list.length = 0;
  };
  return { bucket, counts, keys, reset };
}

async function call(
  who: Who | null,
  path: string,
  init: RequestInit = {},
  customEnv: Env = env,
  ctx?: ExecutionContext,
) {
  const headers = new Headers(init.headers);
  if (who !== null) {
    headers.set("authorization", `Bearer ${await sessionToken(who)}`);
  }
  return app.request(path, { ...init, headers }, customEnv, ctx);
}

describe("post-auth Cloudflare edge cache", () => {
  it("Turbo: caches GET/HEAD/POST batch hits with 0 R2 ops, records AE metrics, strips internal headers, and invalidates on PUT", async () => {
    const spy = spyBucket(env.CACHE);
    const points: AnalyticsEngineDataPoint[] = [];
    const testEnv: Env = {
      ...env,
      CACHE: spy.bucket,
      METRICS: { writeDataPoint: (point?: AnalyticsEngineDataPoint) => void points.push(point!) },
    };
    const { ctx, flush } = makeExecutionCtx();
    const hash = freshHex(32);

    // PUT on main
    const put1 = await call(
      main,
      `/v8/artifacts/${hash}`,
      {
        method: "PUT",
        body: "turbo-v1",
        headers: {
          "content-length": "8",
          "x-artifact-duration": "420",
          "x-artifact-tag": "tag-v1",
        },
      },
      testEnv,
      ctx,
    );
    expect(put1.status).toBe(202);
    await flush();

    // 1st GET: misses edge cache, hits R2 (1 R2 get), populates edge cache
    spy.reset();
    points.length = 0;
    const first = await call(main, `/v8/artifacts/${hash}`, {}, testEnv, ctx);
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("turbo-v1");
    expect(first.headers.get("etag")).toBeTruthy();
    expect(first.headers.get("x-ci-writer-kind")).toBeNull();
    expect(first.headers.get("cache-control")).toBeNull();
    expect(spy.counts.get).toBe(1);
    await flush();

    // 2nd GET: served from caches.default with 0 R2 ops, exact headers, and exact AE metrics!
    spy.reset();
    points.length = 0;
    const second = await call(main, `/v8/artifacts/${hash}`, {}, testEnv, ctx);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("turbo-v1");
    expect(second.headers.get("x-artifact-duration")).toBe("420");
    expect(second.headers.get("x-artifact-tag")).toBe("tag-v1");
    expect(second.headers.get("etag")).toBeTruthy();
    expect(second.headers.get("x-ci-writer-kind")).toBeNull();
    expect(second.headers.get("cache-control")).toBeNull();
    expect(spy.counts.get).toBe(0);
    expect(spy.counts.head).toBe(0);
    expect(points).toEqual([
      {
        indexes: [String(TEST_REPO_ID)],
        blobs: [String(TEST_REPO_ID), "main", "ci", "turbo", "hit", "ci", "main", "acme/widgets", "", ""],
        doubles: [8, 420, 0, expect.any(Number), 8],
      },
    ]);

    // HEAD also hits edge cache with 0 R2 ops
    spy.reset();
    const head = await call(main, `/v8/artifacts/${hash}`, { method: "HEAD" }, testEnv, ctx);
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("8");
    expect(head.headers.get("x-artifact-duration")).toBe("420");
    expect(head.headers.get("x-ci-writer-kind")).toBeNull();
    expect(spy.counts.head).toBe(0);
    expect(spy.counts.get).toBe(0);

    // POST /v8/artifacts batch query hits edge cache with 0 R2 ops!
    spy.reset();
    const batch = await call(
      main,
      "/v8/artifacts",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hashes: [hash] }),
      },
      testEnv,
      ctx,
    );
    expect(batch.status).toBe(200);
    expect(await batch.json()).toEqual({ [hash]: { size: 8, taskDurationMs: 420, tag: "tag-v1" } });
    expect(spy.counts.head).toBe(0);
    expect(spy.counts.get).toBe(0);

    // Post-auth invariant: unauthenticated or another repo NEVER sees cached entry!
    expect((await call(null, `/v8/artifacts/${hash}`, {}, testEnv, ctx)).status).toBe(401);
    expect((await call({ ...main, repoId: 999999 }, `/v8/artifacts/${hash}`, {}, testEnv, ctx)).status).toBe(404);

    // Branch hit-main on warm main edge entry: only checks own in R2 (1 R2 get), serves main from edge with hit-main!
    spy.reset();
    points.length = 0;
    const branchHitMain = await call(pr("feat/edge-fallback"), `/v8/artifacts/${hash}`, {}, testEnv, ctx);
    expect(branchHitMain.status).toBe(200);
    expect(await branchHitMain.text()).toBe("turbo-v1");
    expect(spy.counts.get).toBe(1);
    expect(spy.keys.get[0]).toContain("ramas/");
    expect(points[0]?.blobs?.slice(4, 6)).toEqual(["hit-main", "ci"]);
    expect(points[0]?.doubles?.slice(0, 2)).toEqual([8, 420]);
    expect(points[0]?.doubles?.[4]).toBe(8);

    // PUT overwrites & invalidates edge cache
    const put2 = await call(
      main,
      `/v8/artifacts/${hash}`,
      {
        method: "PUT",
        body: "turbo-v2-updated",
        headers: { "content-length": "16", "x-artifact-duration": "99" },
      },
      testEnv,
      ctx,
    );
    expect(put2.status).toBe(202);
    await flush();

    spy.reset();
    const afterPut = await call(main, `/v8/artifacts/${hash}`, {}, testEnv, ctx);
    expect(afterPut.status).toBe(200);
    expect(await afterPut.text()).toBe("turbo-v2-updated");
    expect(spy.counts.get).toBe(1);
    await flush();
  });

  it("Turbo: never caches 404 misses and enforces POST /v8/artifacts R2 subrequest budget", async () => {
    const spy = spyBucket(env.CACHE);
    const testEnv: Env = { ...env, CACHE: spy.bucket };
    const { ctx, flush } = makeExecutionCtx();
    const missing = freshHex(32);

    const miss1 = await call(main, `/v8/artifacts/${missing}`, {}, testEnv, ctx);
    expect(miss1.status).toBe(404);
    await flush();
    expect(await caches.default.match(edgeCacheKey(ORIGIN, `main/${TEST_REPO_ID}/turbo/${missing}`))).toBeUndefined();

    // Large batch of 950 uncached hashes stays <= 900 R2 HEADs and cleanly returns null beyond budget
    spy.reset();
    const hashes = Array.from({ length: 950 }, (_, i) => `${i.toString(16).padStart(8, "0")}${"ab".repeat(12)}`);
    const batch = await call(
      main,
      "/v8/artifacts",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hashes }),
      },
      testEnv,
      ctx,
    );
    expect(batch.status).toBe(200);
    const result = await batch.json<Record<string, unknown>>();
    expect(Object.keys(result)).toHaveLength(950);
    expect(spy.counts.head).toBe(900);
  });

  it("sccache (/dav/*): HEAD uses R2 head (not get), edge-caches normal objects, and strictly excludes .sccache_check", async () => {
    const spy = spyBucket(env.CACHE);
    const points: AnalyticsEngineDataPoint[] = [];
    const testEnv: Env = {
      ...env,
      CACHE: spy.bucket,
      METRICS: { writeDataPoint: (point?: AnalyticsEngineDataPoint) => void points.push(point!) },
    };
    const { ctx, flush } = makeExecutionCtx();
    const path = `e/d/${freshHex(16)}`;

    // PUT normal object on branch
    expect(
      (
        await call(
          sandbox("feat/dav-edge"),
          `/dav/${path}`,
          { method: "PUT", body: "compiled-obj", headers: { "content-length": "12" } },
          testEnv,
          ctx,
        )
      ).status,
    ).toBe(201);
    await flush();

    // Cold HEAD must use R2 head(), NOT R2 get()
    spy.reset();
    const coldHead = await call(pr("feat/dav-edge"), `/dav/${path}`, { method: "HEAD" }, testEnv, ctx);
    expect(coldHead.status).toBe(200);
    expect(coldHead.headers.get("content-length")).toBe("12");
    expect(coldHead.headers.get("etag")).toBeTruthy();
    expect(spy.counts.get).toBe(0);
    expect(spy.counts.head).toBeGreaterThanOrEqual(1);
    await flush();

    // 1st GET populates edge cache
    spy.reset();
    points.length = 0;
    const first = await call(pr("feat/dav-edge"), `/dav/${path}`, {}, testEnv, ctx);
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("compiled-obj");
    await flush();

    // 2nd GET + HEAD serve from edge cache with 0 R2 ops and accurate AE metrics
    spy.reset();
    points.length = 0;
    const second = await call(pr("feat/dav-edge"), `/dav/${path}`, {}, testEnv, ctx);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("compiled-obj");
    expect(second.headers.get("x-ci-writer-kind")).toBeNull();
    expect(spy.counts.get).toBe(0);
    expect(spy.counts.head).toBe(0);
    expect(points).toEqual([
      {
        indexes: [String(TEST_REPO_ID)],
        blobs: [String(TEST_REPO_ID), "rama", "ci", "sccache", "hit", "sandbox", "feat/dav-edge", "acme/widgets", "", ""],
        doubles: [12, 0, 0, expect.any(Number), 12],
      },
    ]);

    spy.reset();
    const warmHead = await call(pr("feat/dav-edge"), `/dav/${path}`, { method: "HEAD" }, testEnv, ctx);
    expect(warmHead.status).toBe(200);
    expect(spy.counts.get).toBe(0);
    expect(spy.counts.head).toBe(0);

    // .sccache_check MUST NEVER be cached in caches.default
    expect(
      (
        await call(
          main,
          "/dav/.sccache_check",
          { method: "PUT", body: "Hello, World!", headers: { "content-length": "13" } },
          testEnv,
          ctx,
        )
      ).status,
    ).toBe(201);
    await flush();
    spy.reset();
    expect(await (await call(main, "/dav/.sccache_check", {}, testEnv, ctx)).text()).toBe("Hello, World!");
    await flush();
    expect(spy.counts.get).toBe(1);
    spy.reset();
    expect(await (await call(main, "/dav/.sccache_check", {}, testEnv, ctx)).text()).toBe("Hello, World!");
    expect(spy.counts.get).toBe(1);
    expect(await caches.default.match(edgeCacheKey(ORIGIN, `main/${TEST_REPO_ID}/sccache/.sccache_check`))).toBeUndefined();
  });

  it("Go (/v1/go): caches hits at edge while strictly enforcing x-go-accept-encoding compatibility", async () => {
    const spy = spyBucket(env.CACHE);
    const points: AnalyticsEngineDataPoint[] = [];
    const testEnv: Env = {
      ...env,
      CACHE: spy.bucket,
      METRICS: { writeDataPoint: (point?: AnalyticsEngineDataPoint) => void points.push(point!) },
    };
    const { ctx, flush } = makeExecutionCtx();
    const actionId = freshHex(64);
    const outputId = freshHex(64);

    expect(
      (
        await call(
          main,
          `/v1/go/${actionId}`,
          {
            method: "PUT",
            body: "gzipped-go-payload",
            headers: {
              "content-length": "18",
              "x-go-output-id": outputId,
              "x-go-time-ns": "5555",
              "x-go-encoding": "gzip",
            },
          },
          testEnv,
          ctx,
        )
      ).status,
    ).toBe(201);
    await flush();

    // 1st GET with gzip support populates edge cache
    spy.reset();
    const hit1 = await call(
      main,
      `/v1/go/${actionId}`,
      { headers: { "x-go-accept-encoding": "gzip" } },
      testEnv,
      ctx,
    );
    expect(hit1.status).toBe(200);
    expect(await hit1.text()).toBe("gzipped-go-payload");
    expect(hit1.headers.get("etag")).toBeTruthy();
    expect(spy.counts.get).toBe(1);
    await flush();

    // 2nd GET with gzip support hits edge cache (0 R2 ops) and records AE hit
    spy.reset();
    points.length = 0;
    const hit2 = await call(
      main,
      `/v1/go/${actionId}`,
      { headers: { "x-go-accept-encoding": "gzip" } },
      testEnv,
      ctx,
    );
    expect(hit2.status).toBe(200);
    expect(await hit2.text()).toBe("gzipped-go-payload");
    expect(hit2.headers.get("x-go-encoding")).toBe("gzip");
    expect(hit2.headers.get("x-go-output-id")).toBe(outputId);
    expect(hit2.headers.get("x-go-time-ns")).toBe("5555");
    expect(hit2.headers.get("x-ci-writer-kind")).toBeNull();
    expect(spy.counts.get).toBe(0);
    expect(points[0]?.blobs?.slice(3, 6)).toEqual(["go", "hit", "ci"]);
    expect(points[0]?.doubles).toEqual([18, 0, 0, expect.any(Number), 18]);

    // v1.2 client (NO x-go-accept-encoding) MUST get 404 on BOTH GET and HEAD even though entry is warm at edge!
    spy.reset();
    points.length = 0;
    const legacyGet = await call(main, `/v1/go/${actionId}`, {}, testEnv, ctx);
    expect(legacyGet.status).toBe(404);
    expect(spy.counts.get).toBe(0);
    expect(points[0]?.blobs?.slice(3, 6)).toEqual(["go", "miss", ""]);

    const legacyHead = await call(main, `/v1/go/${actionId}`, { method: "HEAD" }, testEnv, ctx);
    expect(legacyHead.status).toBe(404);
    expect(spy.counts.head).toBe(0);

    // PUT with uncompressed replacement invalidates edge cache so legacy client now gets 200!
    expect(
      (
        await call(
          main,
          `/v1/go/${actionId}`,
          {
            method: "PUT",
            body: "plain-go",
            headers: { "content-length": "8", "x-go-output-id": outputId },
          },
          testEnv,
          ctx,
        )
      ).status,
    ).toBe(201);
    await flush();

    const afterReplace = await call(main, `/v1/go/${actionId}`, {}, testEnv, ctx);
    expect(afterReplace.status).toBe(200);
    expect(await afterReplace.text()).toBe("plain-go");
    await flush();
  });

  it("Archive blobs: bounded Range GET skips CACHE.head, caches chunks in edge cache, preserves AE metrics, and never caches /resolve", async () => {
    const spy = spyBucket(env.CACHE);
    const points: AnalyticsEngineDataPoint[] = [];
    const testEnv: Env = {
      ...env,
      CACHE: spy.bucket,
      METRICS: { writeDataPoint: (point?: AnalyticsEngineDataPoint) => void points.push(point!) },
    };
    const { ctx, flush } = makeExecutionCtx();
    const branch = `feat/arch-edge-${freshHex(8)}`;
    const key = `arch-edge-key-${freshHex(8)}`;
    const payload = new Uint8Array(64).map((_, i) => i);
    const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", payload))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    // Upload archive blob
    const initRes = await call(
      sandbox(branch),
      "/v1/archive/uploads",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, size: payload.byteLength, sha256: sha }),
      },
      testEnv,
      ctx,
    );
    const { uploadToken } = await initRes.json<{ uploadToken: string }>();
    const putRes = await call(
      sandbox(branch),
      "/v1/archive/uploads/single",
      {
        method: "PUT",
        body: payload,
        headers: { "content-length": String(payload.byteLength), "x-upload-token": uploadToken },
      },
      testEnv,
      ctx,
    );
    expect(putRes.status).toBe(201);

    // Fresh exact resolve skips blobExists CACHE.head!
    spy.reset();
    const resolved = await (
      await call(
        pr(branch),
        "/v1/archive/resolve",
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key }) },
        testEnv,
        ctx,
      )
    ).json<{ hit: boolean; source: string; blobId: string }>();
    expect(resolved.hit).toBe(true);
    expect(spy.counts.head).toBe(0);
    // Resolve is never cached in caches.default
    const ownPrefix = `ramas/${TEST_REPO_ID}/${await branchKey(branch)}/archive/`;
    expect(await caches.default.match(edgeCacheKey(ORIGIN, `${ownPrefix}keys/${key}`))).toBeUndefined();

    // 1st bounded Range GET: 0 CACHE.head, 1 CACHE.get, populates edge cache!
    const blobPath = `/v1/archive/blobs/${resolved.source}/${resolved.blobId}`;
    spy.reset();
    points.length = 0;
    const chunk1 = await call(pr(branch), blobPath, { headers: { range: "bytes=0-31" } }, testEnv, ctx);
    expect(chunk1.status).toBe(206);
    expect(chunk1.headers.get("content-range")).toBe("bytes 0-31/64");
    expect(chunk1.headers.get("content-length")).toBe("32");
    expect(chunk1.headers.get("x-ci-writer-kind")).toBeNull();
    expect(chunk1.headers.get("x-ci-total-size")).toBeNull();
    expect(new Uint8Array(await chunk1.arrayBuffer())).toEqual(payload.slice(0, 32));
    expect(spy.counts.head).toBe(0);
    expect(spy.counts.get).toBe(1);
    expect(points).toHaveLength(1);
    expect(points[0]?.doubles).toEqual([64, 0, expect.any(Number), expect.any(Number), 32]);
    expect(points[0]?.blobs?.slice(3, 6)).toEqual(["archive", "hit", "sandbox"]);
    await flush();

    // 2nd bounded Range GET: 0 CACHE.head, 0 CACHE.get (edge hit!), returns 206 + exact bytes + AE metric!
    spy.reset();
    points.length = 0;
    const chunk2 = await call(pr(branch), blobPath, { headers: { range: "bytes=0-31" } }, testEnv, ctx);
    expect(chunk2.status).toBe(206);
    expect(chunk2.headers.get("content-range")).toBe("bytes 0-31/64");
    expect(chunk2.headers.get("content-length")).toBe("32");
    expect(new Uint8Array(await chunk2.arrayBuffer())).toEqual(payload.slice(0, 32));
    expect(spy.counts.head).toBe(0);
    expect(spy.counts.get).toBe(0);
    expect(points).toHaveLength(1);
    expect(points[0]?.doubles).toEqual([64, 0, 0, expect.any(Number), 32]);
    expect(points[0]?.blobs?.slice(3, 6)).toEqual(["archive", "hit", "sandbox"]);

    // Retry on edge hit suppresses duplicate AE metric
    const retry = await call(
      pr(branch),
      blobPath,
      { headers: { range: "bytes=0-31", "x-archive-retry": "1" } },
      testEnv,
      ctx,
    );
    expect(retry.status).toBe(206);
    await retry.arrayBuffer();
    expect(points).toHaveLength(1);

    // Out-of-bounds range beyond object size returns 416
    expect((await call(pr(branch), blobPath, { headers: { range: "bytes=200-300" } }, testEnv, ctx)).status).toBe(416);
  });

  it("skips edge caching for objects larger than 32 MiB and fails open when caches.default errors", async () => {
    const hash = freshHex(32);
    const oversizedBucket = {
      get: async () => ({
        key: `main/${TEST_REPO_ID}/turbo/${hash}`,
        size: MAX_EDGE_CACHE_BYTES + 1,
        httpEtag: '"big"',
        customMetadata: { "writer-kind": "ci" },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.close();
          },
        }),
      }),
      head: async () => null,
    } as unknown as R2Bucket;
    const { ctx, flush } = makeExecutionCtx();
    const res = await call(main, `/v8/artifacts/${hash}`, {}, { ...env, CACHE: oversizedBucket }, ctx);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    await flush();
    expect(await caches.default.match(edgeCacheKey(ORIGIN, `main/${TEST_REPO_ID}/turbo/${hash}`))).toBeUndefined();

    // Fail-open when caches.default.match throws
    const matchSpy = vi.spyOn(caches.default, "match").mockRejectedValueOnce(new Error("edge unavailable"));
    try {
      const ok = await call(main, `/v8/artifacts/${hash}`, {}, { ...env, CACHE: oversizedBucket }, ctx);
      expect(ok.status).toBe(200);
      await ok.arrayBuffer();
    } finally {
      matchSpy.mockRestore();
    }
  });
});

describe("Worker core hot-path optimizations", () => {
  it("readConfig memoizes identical envs and immediately sees mutated env fields", () => {
    const mutable = { ...env, MAX_ARTIFACT_BYTES: "1000" };
    const cfg1 = readConfig(mutable);
    const cfg2 = readConfig(mutable);
    expect(cfg1).toBe(cfg2);
    expect(cfg1.maxArtifactBytes).toBe(1000);

    mutable.MAX_ARTIFACT_BYTES = "2000";
    const cfg3 = readConfig(mutable);
    expect(cfg3).not.toBe(cfg1);
    expect(cfg3.maxArtifactBytes).toBe(2000);
  });

  it("cachedBranchKey matches branchKey across > 512 branches (bounded LRU)", async () => {
    for (let i = 0; i < 530; i++) {
      const name = `feat/lru-${i}`;
      expect(await cachedBranchKey(name)).toBe(await branchKey(name));
    }
    expect(await cachedBranchKey("feat/lru-529")).toBe(await branchKey("feat/lru-529"));
    expect(await cachedBranchKey("feat/lru-0")).toBe(await branchKey("feat/lru-0"));
  });

  it("never emits hono/timing missing-timer console.warn when own wins before main settles", async () => {
    const hash = freshHex(32);
    let resolveMain!: () => void;
    const mainSettled = new Promise<void>((resolve) => {
      resolveMain = resolve;
    });
    const ownKey = `ramas/${TEST_REPO_ID}/${await branchKey("feat/timing-race")}/turbo/${hash}`;
    const raceBucket = {
      get(key: string) {
        if (key === ownKey) {
          return Promise.resolve({
            key,
            size: 2,
            httpEtag: '"own"',
            customMetadata: { "writer-kind": "sandbox" },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("ok"));
                controller.close();
              },
            }),
          });
        }
        return mainSettled.then(() => null);
      },
      head: () => Promise.resolve(null),
    } as unknown as R2Bucket;

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ctx, flush } = makeExecutionCtx();
    try {
      const res = await call(pr("feat/timing-race"), `/v8/artifacts/${hash}`, {}, { ...env, CACHE: raceBucket }, ctx);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ok");
      const timingHeader = res.headers.get("server-timing") ?? "";
      expect(timingHeader).toContain("r2-own");
      expect(timingHeader).toContain("r2-main");

      // Now let the slower main R2 promise finish AFTER the response was serialized.
      resolveMain();
      await flush();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const timerWarnings = warnSpy.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === "string" && arg.includes("does not exist")),
      );
      expect(timerWarnings).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
