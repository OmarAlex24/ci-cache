import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createApp } from "./api.ts";
import { latestBranches, openDatabase } from "./db.ts";
import { DEMO_REPOS, seedDemo, touchDemo } from "./demo.ts";
import { pollOnce } from "./poller.ts";
import { fakeWorker, SECRET_KEY, SECRET_URL } from "./testing.ts";
import type { OverviewResponse, RepoDetailResponse } from "./types.ts";

function demoApp() {
  const db = openDatabase(":memory:");
  seedDemo(db);
  return createApp({ db, mode: "demo", configured: true, pollIntervalSeconds: 300, sync: async () => touchDemo(db) });
}

describe("demo mode", () => {
  it("serves an overview with every section filled", async () => {
    const res = await demoApp().request("/api/overview?range=7d");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = (await res.json()) as OverviewResponse;
    assert.equal(body.mode, "demo");
    assert.equal(body.hasData, true);
    assert.equal(body.repos.length, 5);
    assert.deepEqual(body.protocols.map((p) => p.protocol), ["turbo", "sccache", "go", "archive"]);
    assert.equal(body.trend.length, 7);
    assert.ok(body.delta.timeSavedMs !== null, "7d has a full previous week");
    assert.equal(body.alerts.length, 1);
    assert.equal(body.alerts[0]?.branch, "feat/duckdb-ingest");
    assert.deepEqual(body.alerts[0]?.firstKeyDiff, { class: "KEY", item: "go|go", sandbox: "go1.23.4", ci: "go1.27.4" });
    assert.ok(body.costs.storageBytes !== null && body.costs.storageBytes > 18e9);
    assert.ok((body.hit.rate ?? 0) > 0.85);
  });

  it("uses hourly buckets for 24h and has no 30d delta with 14 days of history", async () => {
    const app = demoApp();
    const day = (await (await app.request("/api/overview?range=24h")).json()) as OverviewResponse;
    assert.equal(day.trend.length, 24);
    const month = (await (await app.request("/api/overview?range=30d")).json()) as OverviewResponse;
    assert.equal(month.trend.length, 14);
    assert.equal(month.delta.timeSavedMs, null);
  });

  it("serves a repo's detail with tiers, kinds, branches and storage", async () => {
    const atlas = DEMO_REPOS.find((r) => r.repo.endsWith("/atlas"))!;
    const res = await demoApp().request(`/api/repos/${atlas.repoId}?range=7d`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as RepoDetailResponse;
    assert.equal(body.repo, "OmarAlex24/atlas");
    assert.deepEqual(body.protocols.map((p) => p.protocol), ["go", "archive"]);
    assert.ok(body.byTier.rama.hits > 0 && body.byTier.main.hits > 0);
    assert.ok(body.byKind.sandbox.hits > 0);
    const alert = body.branches.find((b) => b.reuseAlert);
    assert.equal(alert?.fingerprintDiff?.length, 3);
    assert.equal(body.storage?.mainBytes, 2.6e9);
    assert.equal(body.reuseAlertMinWrites, 20);
  });

  it("names the protocol behind the demo's alert: Go is never reused, the archives are", async () => {
    const app = demoApp();
    const overview = (await (await app.request("/api/overview?range=7d")).json()) as OverviewResponse;
    assert.deepEqual(overview.alerts[0]?.protocols.map((p) => p.protocol), ["go"]);
    const atlas = DEMO_REPOS.find((r) => r.repo.endsWith("/atlas"))!;
    const detail = (await (await app.request(`/api/repos/${atlas.repoId}?range=7d`)).json()) as RepoDetailResponse;
    const alert = detail.branches.find((b) => b.reuseAlert);
    assert.equal(alert?.byProtocol?.go?.reuseAlert, true);
    assert.equal(alert?.byProtocol?.go?.ciHitsOnSandboxObjects, 0);
    assert.equal(alert?.byProtocol?.archive?.reuseAlert, false);
    assert.ok((alert?.byProtocol?.archive?.ciHitsOnSandboxObjects ?? 0) > 0);
    // src/fingerprint/diff.ts classes GOFLAGS as KEY when GOCACHEPROG is active in CI.
    assert.equal(alert?.fingerprintDiff?.find((d) => d.item === "go|GOFLAGS")?.class, "KEY");
  });

  it("keeps the demo's branch rows shaped like the Worker's", () => {
    const db = openDatabase(":memory:");
    seedDemo(db);
    for (const range of ["24h", "7d", "30d"] as const) {
      for (const b of latestBranches(db, range)) {
        const rows = Object.values(b.byProtocol ?? {});
        for (const key of ["sandboxWrites", "ciReads", "ciHits", "ciHitsOnSandboxObjects"] as const) {
          assert.equal(b[key], rows.reduce((sum, r) => sum + r[key], 0), `${range} ${b.branch} ${key} is the sum over protocols`);
        }
        assert.equal(b.reuseAlert, rows.some((r) => r.reuseAlert), `${range} ${b.branch} alerts when a protocol does`);
        for (const r of rows) assert.ok(r.ciHitsOnSandboxObjects <= r.ciHits && r.ciHits <= r.ciReads, `${range} ${b.branch}`);
      }
    }
  });

  it("reports time saved for Turbo only, like the Worker", async () => {
    const overview = (await (await demoApp().request("/api/overview?range=30d")).json()) as OverviewResponse;
    for (const p of overview.protocols) {
      if (p.protocol === "turbo") assert.ok(p.counters.timeSavedMs > 0, "turbo reports x-artifact-duration");
      else assert.equal(p.counters.timeSavedMs, 0, `${p.protocol} records no duration`);
    }
    for (const point of overview.trend) {
      for (const [p, v] of Object.entries(point.byProtocol)) if (p !== "turbo") assert.equal(v.timeSavedMs, 0);
    }
  });

  it("answers 400 for a bad range or id and 404 for an unknown repo", async () => {
    const app = demoApp();
    assert.equal((await app.request("/api/overview?range=90d")).status, 400);
    assert.equal((await app.request("/api/repos/abc")).status, 400);
    assert.equal((await app.request("/api/repos/123")).status, 404);
    assert.equal((await app.request("/api/nope")).status, 404);
  });

  it("refreshes the timestamp on sync", async () => {
    const app = demoApp();
    const before = ((await (await app.request("/api/overview")).json()) as OverviewResponse).lastSyncedAt;
    const res = await app.request("/api/sync", { method: "POST" });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; lastSyncedAt: string };
    assert.equal(body.ok, true);
    assert.ok(Date.parse(body.lastSyncedAt) > Date.parse(before ?? ""));
  });
});

describe("live mode", () => {
  it("never sends the Worker's URL or the stats key to the browser", async () => {
    const db = openDatabase(":memory:");
    const worker = fakeWorker();
    const sync = () => pollOnce({ db, baseUrl: SECRET_URL, statsKey: SECRET_KEY, fetch: worker.fetch });
    await sync();
    const app = createApp({ db, mode: "live", configured: true, pollIntervalSeconds: 300, sync });
    const bodies = await Promise.all(
      [
        app.request("/api/overview?range=24h"),
        app.request("/api/overview?range=7d"),
        app.request("/api/overview?range=30d"),
        app.request("/api/repos/11?range=7d"),
        app.request("/api/repos/22?range=30d"),
        app.request("/api/sync", { method: "POST" }),
      ].map(async (p) => {
        const res = await p;
        assert.equal(res.status, 200);
        return `${JSON.stringify([...res.headers])}${await res.text()}`;
      }),
    );
    for (const body of bodies) {
      assert.ok(!body.includes(SECRET_KEY), "no key");
      assert.ok(!body.includes("rk_"), "no rk_ prefix at all");
      assert.ok(!body.includes("secret-host"), "no Worker host");
    }
  });

  it("serves per-protocol alerts and an AE storage estimate as such", async () => {
    const db = openDatabase(":memory:");
    const sync = () => pollOnce({ db, baseUrl: SECRET_URL, statsKey: SECRET_KEY, fetch: fakeWorker({ storageSource: "ae_estimate" }).fetch });
    await sync();
    const app = createApp({ db, mode: "live", configured: true, pollIntervalSeconds: 300, sync });

    const overview = (await (await app.request("/api/overview?range=7d")).json()) as OverviewResponse;
    assert.equal(overview.costs.storageSource, "ae_estimate");
    assert.deepEqual(overview.alerts.find((a) => a.repoId === 11)?.protocols, [{ protocol: "sccache", sandboxWrites: 200 }]);

    const detail = (await (await app.request("/api/repos/11?range=7d")).json()) as RepoDetailResponse;
    assert.equal(detail.storage?.source, "ae_estimate");
    const alert = detail.branches.find((b) => b.reuseAlert);
    assert.equal(alert?.byProtocol?.sccache?.reuseAlert, true);
    assert.equal(alert?.byProtocol?.archive?.reuseAlert, false);
  });

  it("reports an empty database and a failed poll without crashing", async () => {
    const db = openDatabase(":memory:");
    const sync = () => pollOnce({ db, baseUrl: SECRET_URL, statsKey: "rk_bad", fetch: fakeWorker().fetch });
    const app = createApp({ db, mode: "live", configured: true, pollIntervalSeconds: 300, sync });
    const empty = (await (await app.request("/api/overview")).json()) as OverviewResponse;
    assert.equal(empty.hasData, false);
    assert.deepEqual(empty.repos, []);
    assert.deepEqual(empty.trend, []);
    assert.equal(empty.hit.rate, null);
    assert.equal(empty.lastSyncedAt, null);

    const res = await app.request("/api/sync", { method: "POST" });
    const body = (await res.json()) as { ok: boolean; lastError: string };
    assert.equal(body.ok, false);
    assert.match(body.lastError, /401/u);
    assert.ok(!body.lastError.includes("rk_"));
  });

  it("refuses a cross-site sync", async () => {
    const db = openDatabase(":memory:");
    const app = createApp({ db, mode: "live", configured: true, pollIntervalSeconds: 300, sync: async () => assert.fail("no sync") });
    const res = await app.request("/api/sync", { method: "POST", headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(res.status, 403);
  });

  it("refuses to sync when the Worker isn't configured", async () => {
    const db = openDatabase(":memory:");
    const app = createApp({ db, mode: "live", configured: false, pollIntervalSeconds: 300, sync: async () => assert.fail("no sync") });
    const res = await app.request("/api/sync", { method: "POST" });
    assert.equal(res.status, 409);
    const overview = (await (await app.request("/api/overview")).json()) as OverviewResponse;
    assert.equal(overview.configured, false);
  });
});
