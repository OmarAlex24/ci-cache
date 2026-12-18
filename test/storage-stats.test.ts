import { env } from "cloudflare:workers";
import { createLocalJWKSet } from "jose";
import { beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.ts";
import { branchKey } from "../src/crypto.ts";
import { diffFingerprints } from "../src/fingerprint/diff.ts";
import type { AnalyticsClient } from "../src/stats/analytics.ts";
import { shapeBranches } from "../src/stats/queries.ts";
import { runStorageMaintenance, STORAGE_SCAN_STATE_KEY, STORAGE_SNAPSHOT_KEY } from "../src/storage/maintenance.ts";
import { sharedPoolKey } from "../src/storage/tiers.ts";
import { TEST_REPO_ID, TEST_STATS_KEY, TEST_STATS_KEY_4242 } from "./bindings.ts";

const app = createApp({ jwks: createLocalJWKSet({ keys: [] }), analytics: () => ({ query: async () => [] }) });
const auth = (key = TEST_STATS_KEY) => ({ headers: { authorization: `Bearer ${key}` } });

async function clearBucket() {
  let cursor: string | undefined;
  for (;;) {
    const page = await env.CACHE.list({ limit: 1000, ...(cursor ? { cursor } : {}) });
    if (page.objects.length > 0) await env.CACHE.delete(page.objects.map((object) => object.key));
    if (!page.truncated) return;
    cursor = page.cursor;
  }
}

beforeEach(clearBucket);

describe("per-protocol branch reuse", () => {
  it("one archive hit does not mask missed Rust or Go compiles", () => {
    const rows = [
      { branch: "feature/x", kind: "sandbox", protocol: "archive", result: "write", writer_kind: "sandbox", requests: 20 },
      { branch: "feature/x", kind: "ci", protocol: "archive", result: "hit", writer_kind: "sandbox", requests: 20 },
      { branch: "feature/x", kind: "sandbox", protocol: "sccache", result: "write", writer_kind: "sandbox", requests: 200 },
      { branch: "feature/x", kind: "ci", protocol: "sccache", result: "miss", writer_kind: "", requests: 200 },
      { branch: "feature/x", kind: "sandbox", protocol: "go", result: "write", writer_kind: "sandbox", requests: 80 },
      { branch: "feature/x", kind: "ci", protocol: "go", result: "miss", writer_kind: "", requests: 80 },
    ];
    const [branch] = shapeBranches(rows, 20);
    expect(branch?.byProtocol.archive?.reuseAlert).toBe(false);
    expect(branch?.byProtocol.sccache?.reuseAlert).toBe(true);
    expect(branch?.byProtocol.go?.reuseAlert).toBe(true);
    expect(branch?.reuseAlert).toBe(true);
    expect(branch).toMatchObject({ sandboxWrites: 300, ciHits: 20, ciHitsOnSandboxObjects: 20 });
  });

  it("aggregate writes below the per-protocol threshold do not alert", () => {
    const [branch] = shapeBranches([
      { branch: "b", kind: "sandbox", protocol: "archive", result: "write", writer_kind: "sandbox", requests: 2 },
      { branch: "b", kind: "sandbox", protocol: "go", result: "write", writer_kind: "sandbox", requests: 2 },
    ], 3);
    expect(branch?.sandboxWrites).toBe(4);
    expect(branch?.reuseAlert).toBe(false);
  });
});

function fingerprint(rustflags: string) {
  return `== machine
user: user uid=1000
checkout: /home/user/widgets
== rust
rustc: rustc 1.90.0
RUSTFLAGS: ${rustflags}
== go
GOFLAGS: -trimpath
CGO_ENABLED: 0
== variables that go into the keys
RUSTC_WRAPPER=sccache
GOCACHEPROG=/opt/ci-cache-go
RUSTFLAGS=${rustflags}
NODE_OPTIONS=--url=https://user:password@example.com
SCCACHE_WEBDAV_ENDPOINT=https://private-worker.example.workers.dev/dav
TURBO_API=https://private-worker.example.workers.dev
CI_CACHE_GO_URL=https://private-worker.example.workers.dev
AWS_SECRET_SHOULD_NEVER_APPEAR=hidden
`;
}

describe("server-side fingerprint diff", () => {
  it("classifies stack-scoped KEY lines and redacts secrets", () => {
    const diff = diffFingerprints(
      fingerprint("-D warnings"),
      fingerprint("-C debuginfo=0").replace("example.com", "other.example").replaceAll("private-worker", "other-worker"),
    );
    const rustflags = diff.filter((entry) => entry.item.endsWith("|RUSTFLAGS"));
    expect(rustflags.length).toBeGreaterThan(0);
    expect(rustflags.every((entry) => entry.class === "KEY")).toBe(true);
    expect(JSON.stringify(diff)).not.toMatch(/password|AWS_SECRET|hidden|private-worker|other-worker|SCCACHE_WEBDAV_ENDPOINT|TURBO_API|CI_CACHE_GO_URL/);
    expect(JSON.stringify(diff)).toContain("://<redacted>@");
  });

  it("treats unset and empty as the same cache input", () => {
    const unset = fingerprint("-D warnings").replace("RUSTFLAGS=-D warnings\n", "");
    const empty = fingerprint("-D warnings").replace("RUSTFLAGS=-D warnings\n", "RUSTFLAGS=\n");
    expect(diffFingerprints(unset, empty).filter((entry) => entry.item === "env|RUSTFLAGS")).toEqual([]);
  });

  it("GET /v1/stats/branches?includeDiff=true diffs the branch fingerprints and falls back to main CI", async () => {
    const rows = [
      { branch: "feature/x", kind: "sandbox", protocol: "sccache", result: "write", writer_kind: "sandbox", requests: 3 },
      { branch: "feature/x", kind: "ci", protocol: "sccache", result: "miss", writer_kind: "", requests: 3 },
    ];
    const analytics: AnalyticsClient = { query: async () => rows };
    const diffApp = createApp({ jwks: createLocalJWKSet({ keys: [] }), analytics: () => analytics });
    const key = await branchKey("feature/x");
    await env.CACHE.put(`ramas/${TEST_REPO_ID}/${key}/fingerprint/sandbox`, fingerprint("-D warnings"));
    await env.CACHE.put(`main/${TEST_REPO_ID}/fingerprint/ci`, fingerprint("-C debuginfo=0"));

    const res = await diffApp.request(`/v1/stats/branches?repo=${TEST_REPO_ID}&includeDiff=true`, auth(), env);
    expect(res.status).toBe(200);
    const body = await res.json() as { branches: { fingerprintDiff?: { class: string; item: string }[] | null }[] };
    expect(body.branches[0]?.fingerprintDiff).not.toBeNull();
    expect(body.branches[0]?.fingerprintDiff?.some((entry) => entry.class === "KEY" && entry.item.endsWith("|RUSTFLAGS"))).toBe(true);

    const noDiff = await diffApp.request(`/v1/stats/branches?repo=${TEST_REPO_ID}`, auth(), env);
    const plain = await noDiff.json() as { branches: Record<string, unknown>[] };
    expect(plain.branches[0]).not.toHaveProperty("fingerprintDiff");
    expect((await diffApp.request(`/v1/stats/branches?repo=${TEST_REPO_ID}&includeDiff=yes`, auth(), env)).status).toBe(400);
  });

  it("includeDiff prioritizes reuseAlert then partialReuseAlert (max 10) and skips unreachable_main / no_ci", async () => {
    const rows: Record<string, unknown>[] = [
      // Huge dead writes on main and 12 no_ci branches must NOT steal diff slots
      { branch: "main", kind: "sandbox", protocol: "sccache", result: "write", writer_kind: "sandbox", requests: 1000, bytes: 100000 },
      ...Array.from({ length: 12 }, (_, i) => ({
        branch: `wip/no-ci-${i}`,
        kind: "sandbox",
        protocol: "sccache",
        result: "write",
        writer_kind: "sandbox",
        requests: 500,
        bytes: 50000,
      })),
      // 1 full alert branch + 1 partial alert branch with smaller write counts
      { branch: "feature/full-alert", kind: "sandbox", protocol: "sccache", result: "write", writer_kind: "sandbox", requests: 10, bytes: 1000 },
      { branch: "feature/full-alert", kind: "ci", protocol: "sccache", result: "miss", writer_kind: "", requests: 10, bytes: 0 },
      { branch: "feature/partial-alert", kind: "sandbox", protocol: "sccache", result: "write", writer_kind: "sandbox", requests: 10, bytes: 1000 },
      { branch: "feature/partial-alert", kind: "ci", protocol: "sccache", result: "hit", writer_kind: "sandbox", requests: 2, bytes: 200 },
      { branch: "feature/partial-alert", kind: "ci", protocol: "sccache", result: "miss", writer_kind: "", requests: 8, bytes: 0 },
    ];
    const analytics: AnalyticsClient = { query: async () => rows };
    const diffApp = createApp({ jwks: createLocalJWKSet({ keys: [] }), analytics: () => analytics });
    await env.CACHE.put(`main/${TEST_REPO_ID}/fingerprint/ci`, fingerprint("-C debuginfo=0"));
    for (const name of ["main", "wip/no-ci-0", "feature/full-alert", "feature/partial-alert"]) {
      await env.CACHE.put(`ramas/${TEST_REPO_ID}/${await branchKey(name)}/fingerprint/sandbox`, fingerprint("-D warnings"));
    }

    const res = await diffApp.request(`/v1/stats/branches?repo=${TEST_REPO_ID}&includeDiff=true`, auth(), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      orphans: { mainBranchWrites: number; noCiBranches: number; noCiWrites: number };
      branches: { branch: string; reuseStatus: string; fingerprintDiff?: unknown }[];
    };
    expect(body.orphans).toMatchObject({ mainBranchWrites: 1000, noCiBranches: 12, noCiWrites: 6000 });
    const byName = Object.fromEntries(body.branches.map((b) => [b.branch, b]));
    expect(byName["main"]?.fingerprintDiff).toBeUndefined();
    expect(byName["wip/no-ci-0"]?.fingerprintDiff).toBeUndefined();
    expect(Array.isArray(byName["feature/full-alert"]?.fingerprintDiff)).toBe(true);
    expect(Array.isArray(byName["feature/partial-alert"]?.fingerprintDiff)).toBe(true);
  });
});

async function put(key: string, body: string) {
  await env.CACHE.put(key, body);
  return body.length;
}

function manifest(key: string, blobId: string, blobSize: number) {
  return JSON.stringify({ v: 1, key, encodedKey: key, blobId, size: blobSize, sha256: "a".repeat(64), uncompressedBytes: 0, uploadedAt: "2026-01-01T00:00:00Z" });
}

describe("runStorageMaintenance", () => {
  it("resumes across pages, aggregates exact storage, and prunes generations without deleting shared blobs", async () => {
    const cursorRepo = 888001;
    for (let batch = 0; batch < 1001; batch += 250) {
      await Promise.all(Array.from({ length: Math.min(250, 1001 - batch) }, (_, index) => env.CACHE.put(`main/${cursorRepo}/turbo/${String(batch + index).padStart(4, "0")}`, "x")));
    }

    const branch = await branchKey("feature/store");
    const prefix = `ramas/${TEST_REPO_ID}/${branch}`;
    let goBytes = await put(`${prefix}/go/${"b".repeat(64)}`, "1234");
    let fpBytes = await put(`${prefix}/fingerprint/ci`, "12");
    let mainTurboBytes = await put(`main/${TEST_REPO_ID}/turbo/abc`, "123");
    await put("main/0/not-a-repository-object", "x".repeat(99));

    const digest = (n: number) => n.toString(16).padStart(64, "0");
    const scope = `main/${TEST_REPO_ID}/archive/`;
    const blobShared = "shared-blob";
    const blobOld = "old-blob";
    const blobLive = "live-blob";
    const blobSizes = new Map([[blobShared, 100], [blobOld, 200], [blobLive, 300]]);
    for (const [id, size] of blobSizes) await put(`${scope}blobs/${id}`, "x".repeat(size));
    const keys = [
      [`deps-linux-${digest(90)}`, blobShared],
      [`deps-linux-${digest(91)}`, blobOld],
      [`deps-linux-${digest(1)}`, blobLive],
      [`deps-linux-${digest(2)}`, blobShared],
      [`deps-linux-${digest(3)}`, blobLive],
    ] as const;
    const manifestBytes = new Map<string, number>();
    for (const [key, blob] of keys) {
      manifestBytes.set(key, await put(`${scope}keys/${key}`, manifest(key, blob, blobSizes.get(blob) ?? 0)));
      await new Promise((resolve) => setTimeout(resolve, 2));
    }

    const first = await runStorageMaintenance(env, { maxPages: 1 });
    expect(first.completed).toBe(false);
    expect(await env.CACHE.head(STORAGE_SCAN_STATE_KEY)).not.toBeNull();

    const second = await runStorageMaintenance(env, { maxPages: 1 });
    expect(second.completed).toBe(true);
    expect(await env.CACHE.head(STORAGE_SCAN_STATE_KEY)).toBeNull();
    expect(await env.CACHE.head(STORAGE_SNAPSHOT_KEY)).not.toBeNull();
    expect(second.pruned.keys).toBe(2);
    expect(second.pruned.blobs).toBe(1);
    expect(second.pruned.bytes).toBe((manifestBytes.get(`deps-linux-${digest(90)}`) ?? 0) + (manifestBytes.get(`deps-linux-${digest(91)}`) ?? 0) + 200);

    expect(await env.CACHE.head(`${scope}keys/deps-linux-${digest(90)}`)).toBeNull();
    expect(await env.CACHE.head(`${scope}keys/deps-linux-${digest(91)}`)).toBeNull();
    expect(await env.CACHE.head(`${scope}blobs/${blobOld}`)).toBeNull();
    expect(await env.CACHE.head(`${scope}blobs/${blobShared}`)).not.toBeNull();
    expect(await env.CACHE.head(`${scope}blobs/${blobLive}`)).not.toBeNull();

    const repo = second.snapshot?.repos.find((entry) => entry.repoId === TEST_REPO_ID);
    const archiveBytes = 100 + 300 + [...manifestBytes.values()].slice(2).reduce((a, b) => a + b, 0);
    const archiveObjects = 2 + 3; // shared + live blobs, three surviving key manifests
    expect(repo).toMatchObject({
      repo: "acme/widgets",
      totalBytes: goBytes + fpBytes + mainTurboBytes + archiveBytes,
      totalObjects: 1 + 1 + 1 + archiveObjects,
      activeBranches: 1,
    });
    expect(repo?.main).toMatchObject({ bytes: mainTurboBytes + archiveBytes, objects: 1 + archiveObjects });
    expect(repo?.rama).toMatchObject({ bytes: goBytes + fpBytes, objects: 2, branches: 1 });
    expect(repo?.byProtocol.go).toEqual({ bytes: goBytes, objects: 1 });
    expect(repo?.byProtocol.fingerprint).toEqual({ bytes: fpBytes, objects: 1 });
    expect(repo?.byProtocol.archive).toEqual({ bytes: archiveBytes, objects: archiveObjects });
    expect(second.snapshot?.repos.find((entry) => entry.repoId === cursorRepo)).toMatchObject({ totalBytes: 1001, totalObjects: 1001 });
  }, 20000);

  it("checkpoints the last valid cursor when listing fails after a processed page", async () => {
    const repoId = 888002;
    for (let batch = 0; batch < 1001; batch += 250) {
      await Promise.all(Array.from({ length: Math.min(250, 1001 - batch) }, (_, index) => env.CACHE.put(`main/${repoId}/turbo/${String(batch + index).padStart(4, "0")}`, "x")));
    }

    const realList = env.CACHE.list.bind(env.CACHE);
    let lists = 0;
    const throwingCache = {
      list: async (options?: R2ListOptions) => {
        lists += 1;
        if (lists === 2) throw new Error("transient list failure");
        return realList(options);
      },
      get: env.CACHE.get.bind(env.CACHE),
      head: env.CACHE.head.bind(env.CACHE),
      put: env.CACHE.put.bind(env.CACHE),
      delete: env.CACHE.delete.bind(env.CACHE),
    } as unknown as R2Bucket;

    await expect(runStorageMaintenance({ ...env, CACHE: throwingCache })).rejects.toThrow("transient list failure");
    const stateObject = await env.CACHE.get(STORAGE_SCAN_STATE_KEY);
    expect(stateObject).not.toBeNull();
    const state = await stateObject?.json() as { cursor?: string; drafts: { stats: { totalObjects: number } }[] } | undefined;
    expect(typeof state?.cursor).toBe("string");
    expect(state?.drafts.some((draft) => draft.stats.totalObjects > 0)).toBe(true);

    const resumed = await runStorageMaintenance(env);
    expect(resumed.completed).toBe(true);
    expect(await env.CACHE.head(STORAGE_SCAN_STATE_KEY)).toBeNull();
    expect(resumed.snapshot?.repos.find((entry) => entry.repoId === repoId)).toMatchObject({ totalBytes: 1001, totalObjects: 1001 });
  }, 20000);

  it("accounts shared-pool objects under ramas/<repoId>/<sharedPoolKey>/ without errors", async () => {
    const repoId = 888003;
    const pool = await sharedPoolKey();
    const turboBytes = await put(`ramas/${repoId}/${pool}/turbo/abcd`, "12345");
    const sccacheBytes = await put(`ramas/${repoId}/${pool}/sccache/a/b/c`, "123");
    const fpBytes = await put(`ramas/${repoId}/${pool}/fingerprint/sandbox`, "fp");

    const result = await runStorageMaintenance(env);
    expect(result.completed).toBe(true);
    const repo = result.snapshot?.repos.find((entry) => entry.repoId === repoId);
    expect(repo).toMatchObject({
      totalBytes: turboBytes + sccacheBytes + fpBytes,
      totalObjects: 3,
      activeBranches: 1,
      rama: { bytes: turboBytes + sccacheBytes + fpBytes, objects: 3, branches: 1 },
    });
    expect(repo?.byProtocol.turbo).toEqual({ bytes: turboBytes, objects: 1 });
    expect(repo?.byProtocol.sccache).toEqual({ bytes: sccacheBytes, objects: 1 });
    expect(repo?.byProtocol.fingerprint).toEqual({ bytes: fpBytes, objects: 1 });
  });
});

describe("GET /v1/stats/storage", () => {
  it("serves the snapshot and filters it by the rk_ key's repoIds", async () => {
    const snapshot = {
      generatedAt: "2026-12-09T00:00:00.000Z",
      source: "r2_snapshot",
      pruned: { keys: 1, blobs: 1, bytes: 10 },
      repos: [
        { repoId: TEST_REPO_ID, repo: null, totalBytes: 5, totalObjects: 1, main: { bytes: 5, objects: 1 }, rama: { bytes: 0, objects: 0, branches: 0 }, activeBranches: 0, byProtocol: { turbo: { bytes: 5, objects: 1 }, sccache: { bytes: 0, objects: 0 }, go: { bytes: 0, objects: 0 }, archive: { bytes: 0, objects: 0 }, fingerprint: { bytes: 0, objects: 0 } } },
        { repoId: 999, repo: "acme/other", totalBytes: 7, totalObjects: 1, main: { bytes: 7, objects: 1 }, rama: { bytes: 0, objects: 0, branches: 0 }, activeBranches: 0, byProtocol: { turbo: { bytes: 7, objects: 1 }, sccache: { bytes: 0, objects: 0 }, go: { bytes: 0, objects: 0 }, archive: { bytes: 0, objects: 0 }, fingerprint: { bytes: 0, objects: 0 } } },
      ],
    };
    await env.CACHE.put(STORAGE_SNAPSHOT_KEY, JSON.stringify(snapshot));
    const res = await app.request("/v1/stats/storage", auth(TEST_STATS_KEY_4242), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json() as { source: string; repos: { repoId: number; repo: string | null }[]; bucketBilledBytes: null };
    expect(body).toMatchObject({ source: "r2_snapshot", bucketBilledBytes: null });
    expect(body.repos).toEqual([expect.objectContaining({ repoId: TEST_REPO_ID, repo: "acme/widgets" })]);
  });

  it("falls back to an AE write estimate, then to an empty 200 without AE configuration", async () => {
    const queries: string[] = [];
    const analytics: AnalyticsClient = {
      query: async (sql) => {
        queries.push(sql);
        return [{ repo_id: String(TEST_REPO_ID), repo: "acme/widgets", protocol: "go", bytes: "40", objects: "2" }];
      },
    };
    const aeApp = createApp({ jwks: createLocalJWKSet({ keys: [] }), analytics: () => analytics });
    const aeEnv = { ...env, CF_ACCOUNT_ID: "0".repeat(32), CF_API_TOKEN: "test-token" };
    const res = await aeApp.request("/v1/stats/storage", auth(), aeEnv);
    expect(res.status).toBe(200);
    const body = await res.json() as { source: string; repos: { byProtocol: Record<string, { bytes: number }> }[] };
    expect(body.source).toBe("ae_estimate");
    expect(body.repos[0]?.byProtocol.go?.bytes).toBe(80); // the same write estimate in both lifecycle windows
    expect(queries.some((sql) => sql.includes("INTERVAL '30' DAY") && sql.includes("blob2 = 'main'"))).toBe(true);
    expect(queries.some((sql) => sql.includes("INTERVAL '7' DAY") && sql.includes("blob2 = 'rama'"))).toBe(true);

    const empty = await aeApp.request("/v1/stats/storage", auth(), env);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ source: "empty", repos: [] });
  });
});
