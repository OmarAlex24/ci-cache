import { env } from "cloudflare:workers";
import { createLocalJWKSet } from "jose";
import { describe, expect, it } from "vitest";

import { createApp } from "../src/app.ts";
import type { SessionClaims } from "../src/session/token.ts";
import { cloudflareAnalytics, type AnalyticsClient } from "../src/stats/analytics.ts";
import {
  branchesSql,
  shapeBranches,
  shapeStats,
  shapeTimeseries,
  statsSql,
  summarizeBranchOrphans,
  timeseriesCountsSql,
  timeseriesLatencySql,
} from "../src/stats/queries.ts";
import { TEST_REPO_ID, TEST_SANDBOX_KEY, TEST_STATS_KEY, TEST_STATS_KEY_4242 } from "./bindings.ts";
import { sessionToken } from "./helpers.ts";

type Who = Partial<SessionClaims>;
const sandbox = (branch: string): Who => ({ tier: "rama", branch, kind: "sandbox" });
const pr = (branch: string): Who => ({ tier: "rama", branch, kind: "ci" });
const main: Who = { tier: "main", branch: "main", kind: "ci" };

function fakeMetrics() {
  const points: AnalyticsEngineDataPoint[] = [];
  return { points, binding: { writeDataPoint: (point?: AnalyticsEngineDataPoint) => void points.push(point!) } };
}

function fakeAnalytics(rows: Record<string, unknown>[] = []) {
  const queries: string[] = [];
  const client: AnalyticsClient = {
    query: async (sql) => {
      queries.push(sql);
      return rows;
    },
  };
  return { queries, factory: () => client };
}

let n = 0;
const freshHash = () => `${Date.now().toString(16)}${(++n).toString(16).padStart(4, "0")}ff`;

describe("metrics recording", () => {
  const app = createApp({ jwks: createLocalJWKSet({ keys: [] }) });
  const metrics = fakeMetrics();
  const testEnv = { ...env, METRICS: metrics.binding };

  async function req(who: Who, method: string, path: string, body?: string, headers: Record<string, string> = {}) {
    const all: Record<string, string> = { authorization: `Bearer ${await sessionToken(who)}`, ...headers };
    if (body !== undefined) all["content-length"] = String(body.length);
    return app.request(path, { method, headers: all, ...(body !== undefined ? { body } : {}) }, testEnv);
  }

  it("one data point per cache request with the fixed column order", async () => {
    const own = freshHash();
    const fromMain = freshHash();
    metrics.points.length = 0;

    await req(sandbox("feature/m"), "PUT", `/v8/artifacts/${own}`, "abcd", { "x-artifact-duration": "900" });
    await req(main, "PUT", `/v8/artifacts/${fromMain}`, "xy", { "x-artifact-duration": "300" });
    await req(pr("feature/m"), "GET", `/v8/artifacts/${own}`);
    await req(pr("feature/m"), "GET", `/v8/artifacts/${fromMain}`);
    await req(pr("feature/m"), "GET", `/v8/artifacts/${freshHash()}`);
    await req(pr("feature/m"), "HEAD", `/v8/artifacts/${own}`); // not counted
    await req(pr("feature/m"), "POST", "/v8/artifacts", JSON.stringify({ hashes: [own] })); // not counted

    const id = String(TEST_REPO_ID);
    const nonNeg = expect.any(Number);
    expect(metrics.points).toEqual([
      { indexes: [id], blobs: [id, "rama", "sandbox", "turbo", "write", "sandbox", "feature/m", "acme/widgets", "", ""], doubles: [4, 900, nonNeg, nonNeg, 4] },
      { indexes: [id], blobs: [id, "main", "ci", "turbo", "write", "ci", "main", "acme/widgets", "", ""], doubles: [2, 300, nonNeg, nonNeg, 2] },
      { indexes: [id], blobs: [id, "rama", "ci", "turbo", "hit", "sandbox", "feature/m", "acme/widgets", "", ""], doubles: [4, 900, nonNeg, nonNeg, 4] },
      { indexes: [id], blobs: [id, "rama", "ci", "turbo", "hit-main", "ci", "feature/m", "acme/widgets", "", ""], doubles: [2, 300, nonNeg, nonNeg, 2] },
      { indexes: [id], blobs: [id, "rama", "ci", "turbo", "miss", "", "feature/m", "acme/widgets", "", ""], doubles: [0, 0, nonNeg, nonNeg, 0] },
    ]);
    for (const point of metrics.points) {
      expect(point.doubles?.[2]).toBeGreaterThanOrEqual(0);
      expect(point.doubles?.[3]).toBeGreaterThanOrEqual(0);
    }
  });

  it("records blob9 (cf.colo) and blob10 (session.src) without altering blob1..8", async () => {
    const hash = freshHash();
    metrics.points.length = 0;
    const token = await sessionToken({ tier: "rama", branch: "feature/colo", kind: "sandbox", src: "boat-eu" });
    const reqInit = new Request(`http://localhost/v8/artifacts/${hash}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-length": "5" },
      body: "hello",
    });
    Object.defineProperty(reqInit, "cf", { value: { colo: "CDG" } });
    const res = await app.fetch(reqInit, testEnv);
    expect(res.status).toBe(202);
    expect(metrics.points).toHaveLength(1);
    expect(metrics.points[0]?.blobs).toEqual([
      String(TEST_REPO_ID),
      "rama",
      "sandbox",
      "turbo",
      "write",
      "sandbox",
      "feature/colo",
      "acme/widgets",
      "CDG",
      "boat-eu",
    ]);
    expect(metrics.points[0]?.doubles?.[0]).toBe(5);
    expect(metrics.points[0]?.doubles?.[4]).toBe(5);
  });

  it("sccache: counts objects but not .sccache_check", async () => {
    metrics.points.length = 0;
    const path = `1/2/3/${freshHash()}`;
    await req(sandbox("feature/m"), "PUT", "/dav/.sccache_check", "Hello, World!");
    await req(sandbox("feature/m"), "GET", "/dav/.sccache_check");
    await req(sandbox("feature/m"), "PUT", `/dav/${path}`, "obj");
    await req(pr("feature/m"), "GET", `/dav/${path}`);
    expect(metrics.points.map((p) => [p.blobs?.[3], p.blobs?.[4], p.blobs?.[5], p.doubles?.slice(0, 2), p.doubles?.[4]])).toEqual([
      ["sccache", "write", "sandbox", [3, 0], 3],
      ["sccache", "hit", "sandbox", [3, 0], 3],
    ]);
  });

  it("without the METRICS binding the cache keeps working", async () => {
    const res = await app.request("/v8/artifacts/status", { headers: { authorization: `Bearer ${await sessionToken(main)}` } }, {
      ...env,
      METRICS: undefined,
    });
    expect(res.status).toBe(200);
  });
});

describe("Analytics Engine SQL", () => {
  it("stats: groups by tier, kind, protocol, result and writer_kind with _sample_interval", () => {
    expect(statsSql("ci_cache", 4242, "7d")).toBe(
      [
        "SELECT blob2 AS tier, blob3 AS kind, blob4 AS protocol, blob5 AS result, blob6 AS writer_kind,",
        "  SUM(_sample_interval) AS requests,",
        "  SUM(_sample_interval * double1) AS bytes,",
        "  SUM(_sample_interval * double2) AS duration_ms",
        "FROM ci_cache",
        "WHERE index1 = '4242' AND timestamp > NOW() - INTERVAL '7' DAY",
        "GROUP BY tier, kind, protocol, result, writer_kind",
        "FORMAT JSON",
      ].join("\n"),
    );
    expect(statsSql("ci_cache", 1, "1h")).toContain("INTERVAL '1' HOUR");
    expect(statsSql("ci_cache", 1, "24h")).toContain("INTERVAL '24' HOUR");
    expect(statsSql("ci_cache", 1, "90d")).toContain("INTERVAL '90' DAY");
  });

  it("branches: only the rama (branch) tier, by branch, kind, result and writer-kind with bytes and duration", () => {
    expect(branchesSql("ci_cache", 4242, "30d")).toBe(
      [
        "SELECT blob7 AS branch, blob3 AS kind, blob4 AS protocol, blob5 AS result, blob6 AS writer_kind,",
        "  SUM(_sample_interval) AS requests,",
        "  SUM(_sample_interval * double1) AS bytes,",
        "  SUM(_sample_interval * double2) AS duration_ms",
        "FROM ci_cache",
        "WHERE index1 = '4242' AND timestamp > NOW() - INTERVAL '30' DAY AND blob2 = 'rama'",
        "GROUP BY branch, kind, protocol, result, writer_kind",
        "ORDER BY branch",
        "LIMIT 10000",
        "FORMAT JSON",
      ].join("\n"),
    );
  });

  it("timeseries: uses toStartOfInterval and filters latency on blob9 != ''", () => {
    const counts = timeseriesCountsSql("ci_cache", { repoId: 4242, range: "7d", bucket: "day", protocol: "turbo", kind: "ci" });
    expect(counts).toContain("toStartOfInterval(timestamp, INTERVAL '1' DAY) AS bucket_start");
    expect(counts).toContain("blob4 = 'turbo' AND blob3 = 'ci'");
    expect(counts).toContain("_sample_interval * double1, 0.0)) AS bytes_read");
    expect(counts).toContain("_sample_interval * double1, 0.0)) AS bytes_written");
    expect(counts).toContain("_sample_interval * double2, 0.0)) AS time_saved_ms");
    const latency = timeseriesLatencySql("ci_cache", {
      repoId: 4242,
      range: "24h",
      bucket: "hour",
      from: new Date("2026-12-10T00:00:00Z"),
      to: new Date("2026-12-11T00:00:00Z"),
    });
    expect(latency).toContain("toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS bucket_start");
    expect(latency).toContain("timestamp >= toDateTime('2026-12-10 00:00:00') AND timestamp <= toDateTime('2026-12-11 00:00:00')");
    expect(latency).toContain("AND blob9 != ''");
    expect(latency).toContain("quantileExactWeighted(0.95)(double3, _sample_interval) AS p95_r2_ms");
  });

  it("never interpolates an invalid repoId", () => {
    expect(() => statsSql("ci_cache", Number.NaN, "7d")).toThrow();
    expect(() => statsSql("ci_cache", -1, "7d")).toThrow();
    expect(() => branchesSql("ci_cache", 1.5, "7d")).toThrow();
  });
});

describe("response shape", () => {
  it("shapeStats sums by tier, kind, protocol, protocol×kind, and writer attribution", () => {
    const stats = shapeStats([
      { tier: "rama", kind: "ci", protocol: "turbo", result: "hit", writer_kind: "sandbox", requests: "6", bytes: "600", duration_ms: "3000" },
      { tier: "rama", kind: "ci", protocol: "turbo", result: "hit", writer_kind: "ci", requests: "2", bytes: "200", duration_ms: "1000" },
      { tier: "rama", kind: "ci", protocol: "turbo", result: "hit-main", writer_kind: "ci", requests: 2, bytes: 200, duration_ms: 1000 },
      { tier: "rama", kind: "ci", protocol: "sccache", result: "miss", writer_kind: "", requests: 10, bytes: 0, duration_ms: 0 },
      { tier: "rama", kind: "sandbox", protocol: "sccache", result: "write", writer_kind: "sandbox", requests: 5, bytes: 5000, duration_ms: 0 },
      { tier: "main", kind: "ci", protocol: "turbo", result: "write", writer_kind: "ci", requests: 1, bytes: 100, duration_ms: 50 },
      { tier: "odd", kind: "odd", protocol: "odd", result: "hit", writer_kind: "sandbox", requests: 1, bytes: 1, duration_ms: 1 },
    ]);
    expect(stats.totals).toEqual({
      requests: 27,
      hits: 11,
      hitsFromMain: 2,
      hitsFromSandbox: 7,
      hitsFromCiBranch: 2,
      misses: 10,
      writes: 6,
      bytesRead: 1001,
      bytesReadFromSandbox: 601,
      bytesReadFromMain: 200,
      bytesReadFromCiBranch: 200,
      bytesWritten: 5100,
      timeSavedMs: 5001,
      timeSavedFromSandboxMs: 3001,
      timeSavedFromMainMs: 1000,
      timeSavedFromCiBranchMs: 1000,
      hitRate: 0.5238,
    });
    expect(stats.byTier.rama).toMatchObject({ hits: 10, hitsFromSandbox: 6, hitsFromCiBranch: 2, hitsFromMain: 2, misses: 10, writes: 5, hitRate: 0.5 });
    expect(stats.byTier.main).toMatchObject({ writes: 1, hitRate: null });
    expect(stats.byTier["main-ro"]).toMatchObject({ requests: 0, hitRate: null });
    expect(stats.byKind.sandbox).toMatchObject({ writes: 5, bytesWritten: 5000 });
    expect(stats.byProtocol.turbo).toMatchObject({ hits: 10, timeSavedMs: 5000, timeSavedFromSandboxMs: 3000, writes: 1 });
    expect(stats.byProtocol.sccache).toMatchObject({ misses: 10, writes: 5 });
    expect(stats.byProtocolKind.turbo.ci).toMatchObject({ hits: 10, hitsFromSandbox: 6, timeSavedMs: 5000, writes: 1 });
    expect(stats.byProtocolKind.sccache.sandbox).toMatchObject({ writes: 5, bytesWritten: 5000 });
    expect(stats.byProtocolKind.sccache.ci).toMatchObject({ misses: 10, hitRate: 0 });
  });

  it("shapeBranches gates reuseAlert on ciReads > 0, excludes main/master, computes partialReuseAlert, reuseStatus, and orphans", () => {
    const branches = shapeBranches(
      [
        // Unreachable main branch writes -> never alerts, counted in orphans
        { branch: "main", kind: "sandbox", protocol: "turbo", result: "write", writer_kind: "sandbox", requests: 50, bytes: 50000, duration_ms: 0 },
        // WIP branch with no CI reads -> no_ci, never alerts, counted in orphans
        { branch: "feature/wip", kind: "sandbox", protocol: "sccache", result: "write", writer_kind: "sandbox", requests: 30, bytes: 30000, duration_ms: 0 },
        // CI-only branch
        { branch: "feature/ci-only", kind: "ci", protocol: "turbo", result: "hit-main", writer_kind: "ci", requests: 5, bytes: 500, duration_ms: 2500 },
        // Full reuse ok
        { branch: "feature/ok", kind: "sandbox", protocol: "sccache", result: "write", writer_kind: "sandbox", requests: 10, bytes: 1000, duration_ms: 0 },
        { branch: "feature/ok", kind: "ci", protocol: "sccache", result: "hit", writer_kind: "sandbox", requests: 7, bytes: 700, duration_ms: 700 },
        { branch: "feature/ok", kind: "ci", protocol: "sccache", result: "hit", writer_kind: "ci", requests: 1, bytes: 100, duration_ms: 100 },
        { branch: "feature/ok", kind: "ci", protocol: "sccache", result: "miss", writer_kind: "", requests: 2, bytes: 0, duration_ms: 0 },
        // Partial reuse alert: 10 writes, 2 sandbox hits (<50%), 8 misses (>=3)
        { branch: "feature/partial", kind: "sandbox", protocol: "turbo", result: "write", writer_kind: "sandbox", requests: 10, bytes: 10000, duration_ms: 0 },
        { branch: "feature/partial", kind: "ci", protocol: "turbo", result: "hit", writer_kind: "sandbox", requests: 2, bytes: 2000, duration_ms: 1200 },
        { branch: "feature/partial", kind: "ci", protocol: "turbo", result: "miss", writer_kind: "", requests: 8, bytes: 0, duration_ms: 0 },
        // Full alert: 12 writes, ciReads > 0, 0 sandbox hits
        { branch: "feature/bad", kind: "sandbox", protocol: "sccache", result: "write", writer_kind: "sandbox", requests: "12", bytes: 12000, duration_ms: 0 },
        { branch: "feature/bad", kind: "ci", protocol: "sccache", result: "hit-main", writer_kind: "ci", requests: 4, bytes: 4000, duration_ms: 0 },
        { branch: "feature/bad", kind: "ci", protocol: "sccache", result: "miss", writer_kind: "", requests: 12, bytes: 0, duration_ms: 0 },
        // Low volume with CI reads
        { branch: "feature/few", kind: "sandbox", protocol: "sccache", result: "write", writer_kind: "sandbox", requests: 2, bytes: 200, duration_ms: 0 },
        { branch: "feature/few", kind: "ci", protocol: "sccache", result: "miss", writer_kind: "", requests: 2, bytes: 0, duration_ms: 0 },
      ],
      3,
    );
    const byName = Object.fromEntries(branches.map((b) => [b.branch, b]));
    expect(byName["main"]).toMatchObject({ reuseAlert: false, partialReuseAlert: false, reuseStatus: "unreachable_main", sandboxWriteBytes: 50000 });
    expect(byName["feature/wip"]).toMatchObject({ reuseAlert: false, partialReuseAlert: false, reuseStatus: "no_ci", sandboxWriteBytes: 30000 });
    expect(byName["feature/ci-only"]).toMatchObject({ reuseAlert: false, reuseStatus: "ci_only", ciHitsFromMain: 5, ciTimeSavedMs: 2500 });
    expect(byName["feature/bad"]).toMatchObject({ reuseAlert: true, partialReuseAlert: false, reuseStatus: "alert", ciMisses: 12, ciHitsFromMain: 4 });
    expect(byName["feature/partial"]).toMatchObject({
      reuseAlert: false,
      partialReuseAlert: true,
      reuseStatus: "partial",
      ciHitsOnSandboxObjects: 2,
      ciMisses: 8,
      ciTimeSavedFromSandboxMs: 1200,
    });
    expect(byName["feature/ok"]).toMatchObject({
      reuseAlert: false,
      partialReuseAlert: false,
      reuseStatus: "ok",
      ciHitsFromCiBranch: 1,
      ciTimeSavedMs: 800,
      ciTimeSavedFromSandboxMs: 700,
    });
    expect(byName["feature/few"]).toMatchObject({ reuseAlert: false, partialReuseAlert: false, reuseStatus: "low_volume" });

    expect(summarizeBranchOrphans(branches)).toEqual({
      mainBranchWrites: 50,
      mainBranchBytes: 50000,
      noCiBranches: 1,
      noCiWrites: 30,
      noCiBytes: 30000,
    });
  });

  it("shapeTimeseries merges count buckets with filtered latency and colos", () => {
    const buckets = shapeTimeseries(
      [
        { bucket_start: "2026-12-10 00:00:00", requests: "10", hits: "8", hits_from_main: "3", hits_from_sandbox: "4", misses: "2", writes: "0", bytes_read: "800", bytes_written: "0", time_saved_ms: "4000" },
        { bucket_start: "2026-12-11 00:00:00", requests: "5", hits: "0", hits_from_main: "0", hits_from_sandbox: "0", misses: "0", writes: "5", bytes_read: "0", bytes_written: "500", time_saved_ms: "0" },
      ],
      [
        { bucket_start: "2026-12-10 00:00:00", latency_samples: "10", r2_ms_sum: "450", p95_r2_ms: "112.345", colos: ["CDG", "IAD"] },
      ],
    );
    expect(buckets).toEqual([
      {
        bucketStart: "2026-12-10T00:00:00.000Z",
        requests: 10,
        hits: 8,
        hitsFromMain: 3,
        hitsFromSandbox: 4,
        misses: 2,
        writes: 0,
        bytesRead: 800,
        bytesWritten: 0,
        timeSavedMs: 4000,
        hitRate: 0.8,
        avgR2Ms: 45,
        p95R2Ms: 112.35,
        colos: ["CDG", "IAD"],
      },
      {
        bucketStart: "2026-12-11T00:00:00.000Z",
        requests: 5,
        hits: 0,
        hitsFromMain: 0,
        hitsFromSandbox: 0,
        misses: 0,
        writes: 5,
        bytesRead: 0,
        bytesWritten: 500,
        timeSavedMs: 0,
        hitRate: null,
        avgR2Ms: null,
        p95R2Ms: null,
        colos: [],
      },
    ]);
  });
});

describe("GET /v1/stats and /v1/stats/branches", () => {
  const rows = [{ tier: "rama", kind: "ci", protocol: "turbo", result: "hit", requests: 1, bytes: 10, duration_ms: 20 }];
  const analytics = fakeAnalytics(rows);
  const app = createApp({ jwks: createLocalJWKSet({ keys: [] }), analytics: analytics.factory });
  const get = (path: string, token?: string) =>
    app.request(path, token ? { headers: { authorization: `Bearer ${token}` } } : {}, env);

  it("answers with the stats key", async () => {
    const res = await get(`/v1/stats?repo=${TEST_REPO_ID}&range=24h`, TEST_STATS_KEY);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json<Record<string, unknown>>();
    expect(body).toMatchObject({ repoId: TEST_REPO_ID, range: "24h", totals: { hits: 1, timeSavedMs: 20 } });
    expect(analytics.queries.at(-1)).toContain(`index1 = '${TEST_REPO_ID}' AND timestamp > NOW() - INTERVAL '24' HOUR`);
    expect(analytics.queries.at(-1)).toContain("FROM ci_cache");
  });

  it("branches uses REUSE_ALERT_MIN_WRITES, default 7d range, and returns orphans", async () => {
    const res = await get(`/v1/stats/branches?repo=${TEST_REPO_ID}`, TEST_STATS_KEY);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      repoId: TEST_REPO_ID,
      range: "7d",
      reuseAlertMinWrites: 3,
      orphans: { mainBranchWrites: 0, mainBranchBytes: 0, noCiBranches: 0, noCiWrites: 0, noCiBytes: 0 },
      branches: [],
    });
    expect(analytics.queries.at(-1)).toContain("blob2 = 'rama'");
  });

  it("timeseries answers with default bucket per range, validates filters, and enforces repoIds", async () => {
    const res24 = await get(`/v1/stats/timeseries?repo=${TEST_REPO_ID}&range=24h&protocol=turbo&kind=ci`, TEST_STATS_KEY);
    expect(res24.status).toBe(200);
    expect(res24.headers.get("cache-control")).toBe("no-store");
    expect(await res24.json()).toMatchObject({
      repoId: TEST_REPO_ID,
      range: "24h",
      bucket: "hour",
      protocol: "turbo",
      kind: "ci",
      from: null,
      to: null,
      buckets: [],
    });
    const res7d = await get(`/v1/stats/timeseries?repo=${TEST_REPO_ID}&range=7d`, TEST_STATS_KEY);
    expect(await res7d.json()).toMatchObject({ bucket: "day" });

    // Validated from/to window
    const now = Date.now();
    const fromIso = new Date(now - 3600_000 * 6).toISOString();
    const toIsoStr = new Date(now - 60_000).toISOString();
    const ranged = await get(
      `/v1/stats/timeseries?repo=${TEST_REPO_ID}&from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIsoStr)}`,
      TEST_STATS_KEY,
    );
    expect(ranged.status).toBe(200);
    expect(await ranged.json()).toMatchObject({ bucket: "hour", from: fromIso, to: toIsoStr });

    // Bad query params -> 400
    const oldFrom = new Date(now - 100 * 24 * 3600_000).toISOString();
    for (const q of [
      `?repo=${TEST_REPO_ID}&bucket=minute`,
      `?repo=${TEST_REPO_ID}&protocol=bazel`,
      `?repo=${TEST_REPO_ID}&kind=human`,
      `?repo=${TEST_REPO_ID}&from=not-a-date`,
      `?repo=${TEST_REPO_ID}&from=${encodeURIComponent(toIsoStr)}&to=${encodeURIComponent(fromIso)}`,
      `?repo=${TEST_REPO_ID}&from=${encodeURIComponent(oldFrom)}&to=${encodeURIComponent(toIsoStr)}`,
    ]) {
      expect((await get(`/v1/stats/timeseries${q}`, TEST_STATS_KEY)).status, q).toBe(400);
    }
    expect((await get("/v1/stats/timeseries?repo=999", TEST_STATS_KEY_4242)).status).toBe(403);
  });

  it("validates repo and range", async () => {
    for (const query of ["", "?repo=abc", "?repo=0", "?repo=1;DROP", "?repo=1&range=1y", "?repo=1&range=7d'--"]) {
      expect((await get(`/v1/stats${query}`, TEST_STATS_KEY)).status, query).toBe(400);
    }
  });

  it("a key limited to one repo can't see others", async () => {
    expect((await get(`/v1/stats?repo=${TEST_REPO_ID}`, TEST_STATS_KEY_4242)).status).toBe(200);
    expect((await get("/v1/stats?repo=999", TEST_STATS_KEY_4242)).status).toBe(403);
    expect((await get("/v1/stats/branches?repo=999", TEST_STATS_KEY_4242)).status).toBe(403);
  });

  it("keys don't cross over: no session or sandbox key on stats, no stats key on the cache", async () => {
    const session = await sessionToken(main);
    expect((await get(`/v1/stats?repo=${TEST_REPO_ID}`)).status).toBe(401);
    expect((await get(`/v1/stats?repo=${TEST_REPO_ID}`, session)).status).toBe(401);
    expect((await get(`/v1/stats?repo=${TEST_REPO_ID}`, TEST_SANDBOX_KEY)).status).toBe(401);
    expect((await get(`/v1/stats/branches?repo=${TEST_REPO_ID}`, session)).status).toBe(401);
    expect((await get("/v8/artifacts/status", TEST_STATS_KEY)).status).toBe(401);
    expect((await get("/dav/.sccache_check", TEST_STATS_KEY)).status).toBe(401);
    const asSession = await app.request("/v1/session", { method: "POST", headers: { authorization: `Bearer ${TEST_STATS_KEY}` } }, env);
    expect(asSession.status).toBe(401);
  });

  it("without CF_ACCOUNT_ID/CF_API_TOKEN → 503 with no details", async () => {
    const real = createApp({ jwks: createLocalJWKSet({ keys: [] }) });
    const res = await real.request(`/v1/stats?repo=${TEST_REPO_ID}`, { headers: { authorization: `Bearer ${TEST_STATS_KEY}` } }, env);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ code: "metrics_not_configured", message: "Metrics are not configured" });
  });
});

describe("SQL API client", () => {
  it("sends the SQL to the account with the token and returns data", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Response.json({ meta: [], data: [{ requests: "3" }], rows: 1 });
    }) as unknown as typeof fetch;
    const client = cloudflareAnalytics("0123456789abcdef0123456789abcdef", "tok", fetcher);
    expect(await client.query("SELECT 1")).toEqual([{ requests: "3" }]);
    expect(calls[0]?.url).toBe("https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/analytics_engine/sql");
    expect(calls[0]?.init.method).toBe("POST");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer tok");
    expect(calls[0]?.init.body).toBe("SELECT 1");
  });

  it("API errors → generic 502", async () => {
    const failing = (async () => new Response("internal detail", { status: 500 })) as unknown as typeof fetch;
    await expect(cloudflareAnalytics("0".repeat(32), "t", failing).query("x")).rejects.toMatchObject({ status: 502 });
    const garbage = (async () => Response.json({ nope: true })) as unknown as typeof fetch;
    await expect(cloudflareAnalytics("0".repeat(32), "t", garbage).query("x")).rejects.toMatchObject({ status: 502 });
    const offline = (async () => {
      throw new TypeError("network");
    }) as unknown as typeof fetch;
    await expect(cloudflareAnalytics("0".repeat(32), "t", offline).query("x")).rejects.toMatchObject({ status: 502 });
  });
});
