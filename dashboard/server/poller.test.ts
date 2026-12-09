import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { lastSyncRun, latestBranches, latestSnapshots, latestStorage, openDatabase } from "./db.ts";
import { pollOnce } from "./poller.ts";
import { buildOverview } from "./report.ts";
import { fakeWorker, SECRET_KEY, SECRET_URL } from "./testing.ts";
import type { SyncState } from "./types.ts";

const state: SyncState = { mode: "live", configured: true, lastSyncedAt: null, lastError: null, storageAvailable: true, pollIntervalSeconds: 300 };

function dump(db: ReturnType<typeof openDatabase>): string {
  return ["snapshots", "branch_snapshots", "storage_snapshots", "sync_runs"]
    .map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all()))
    .join("\n");
}

describe("pollOnce", () => {
  it("stores a legacy Worker's answers and treats a missing storage endpoint as unavailable", async () => {
    const db = openDatabase(":memory:");
    const worker = fakeWorker({ legacy: true });
    const result = await pollOnce({ db, baseUrl: `${SECRET_URL}/`, statsKey: SECRET_KEY, fetch: worker.fetch });
    assert.deepEqual(result, { ok: true, error: null, storageAvailable: false });

    const protocols = new Set(latestSnapshots(db, "7d").map((r) => r.protocol));
    assert.deepEqual([...protocols].sort(), ["all", "sccache", "turbo"]);
    assert.equal(latestStorage(db).length, 0);
    const branches = latestBranches(db, "7d");
    assert.equal(branches.length, 4); // 2 branches × 2 repos
    assert.equal(branches.find((b) => b.reuseAlert)?.fingerprintDiff, null);
    assert.ok(worker.requests.includes("/v1/stats/branches?repo=11&range=7d&includeDiff=true"));
    assert.equal(lastSyncRun(db)?.storageAvailable, false);

    const overview = buildOverview(db, "7d", state);
    assert.equal(overview.hasData, true);
    assert.equal(overview.costs.r2MonthlyUsd, null);
    assert.deepEqual(overview.protocols.map((p) => p.protocol), ["turbo", "sccache"]);
    assert.equal(overview.protocols[0]?.reuse, null);
  });

  it("stores go, archive, storage and fingerprint diffs from a newer Worker", async () => {
    const db = openDatabase(":memory:");
    const result = await pollOnce({ db, baseUrl: SECRET_URL, statsKey: SECRET_KEY, fetch: fakeWorker().fetch });
    assert.equal(result.ok, true);
    assert.equal(result.storageAvailable, true);

    const overview = buildOverview(db, "7d", state);
    assert.deepEqual(overview.protocols.map((p) => p.protocol), ["turbo", "sccache", "go", "archive"]);
    assert.equal(overview.costs.storageBytes, 12e9);
    assert.deepEqual(overview.alerts.map((a) => [a.repo, a.branch, a.firstKeyDiff?.item]), [
      ["acme/widgets", "feat/alert", "env|RUSTFLAGS"],
      [null, "feat/alert", "env|RUSTFLAGS"],
    ]);
    assert.equal(overview.protocols.find((p) => p.protocol === "sccache")?.reuse, 0);
    assert.equal(overview.protocols.find((p) => p.protocol === "archive")?.reuse, 1);
  });

  it("keeps each protocol's reuse alert, so a reused archive can't hide unreused sccache objects", async () => {
    const db = openDatabase(":memory:");
    await pollOnce({ db, baseUrl: SECRET_URL, statsKey: SECRET_KEY, fetch: fakeWorker().fetch });

    const stored = latestBranches(db, "7d", 11).find((b) => b.branch === "feat/alert");
    assert.equal(stored?.reuseAlert, true);
    assert.equal(stored?.ciHitsOnSandboxObjects, 4, "the branch as a whole did reuse something");
    assert.deepEqual(stored?.byProtocol?.sccache, { sandboxWrites: 200, ciReads: 230, ciHits: 100, ciHitsOnSandboxObjects: 0, reuseAlert: true });
    assert.deepEqual(stored?.byProtocol?.archive, { sandboxWrites: 4, ciReads: 20, ciHits: 20, ciHitsOnSandboxObjects: 4, reuseAlert: false });

    // The alert names the protocol that CI never reused, not the whole branch.
    const alert = buildOverview(db, "7d", state).alerts.find((a) => a.repoId === 11);
    assert.deepEqual(alert?.protocols, [{ protocol: "sccache", sandboxWrites: 200 }]);
    assert.equal(alert?.sandboxWrites, 204);
  });

  it("names no protocol for a legacy Worker's alert, which covers the whole branch", async () => {
    const db = openDatabase(":memory:");
    await pollOnce({ db, baseUrl: SECRET_URL, statsKey: SECRET_KEY, fetch: fakeWorker({ legacy: true }).fetch });
    const alert = buildOverview(db, "7d", state).alerts.find((a) => a.repoId === 11);
    assert.equal(alert?.branch, "feat/alert");
    assert.deepEqual(alert?.protocols, []);
  });

  it("keeps whether storage is the exact R2 snapshot or the Analytics Engine estimate", async () => {
    for (const source of ["r2_snapshot", "ae_estimate"] as const) {
      const db = openDatabase(":memory:");
      await pollOnce({ db, baseUrl: SECRET_URL, statsKey: SECRET_KEY, fetch: fakeWorker({ storageSource: source }).fetch });
      assert.deepEqual(latestStorage(db).map((s) => [s.repoId, s.source, s.mainBytes]), [
        [11, source, 8e9],
        [22, source, 1e9],
      ]);
      const overview = buildOverview(db, "7d", state);
      assert.equal(overview.costs.storageSource, source);
      assert.equal(overview.costs.storageBytes, 12e9);
      assert.deepEqual(overview.repos.map((r) => r.storage?.source), [source, source]);
    }
  });

  it("records a rejected key without the URL or the key", async () => {
    const db = openDatabase(":memory:");
    const result = await pollOnce({ db, baseUrl: SECRET_URL, statsKey: "rk_wrong", fetch: fakeWorker().fetch });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /^GET \/v1\/stats\/repos answered 401: the stats key was rejected/u);
    const stored = dump(db);
    assert.ok(!stored.includes("secret-host"));
    assert.ok(!stored.includes("rk_"));
    assert.equal(latestSnapshots(db, "7d").length, 0);
  });

  it("keeps the hostname out of network errors", async () => {
    const db = openDatabase(":memory:");
    const result = await pollOnce({ db, baseUrl: SECRET_URL, statsKey: SECRET_KEY, fetch: fakeWorker({ networkError: true }).fetch });
    assert.equal(result.ok, false);
    assert.equal(result.error, "GET /v1/stats/repos failed (ENOTFOUND)");
    assert.ok(!dump(db).includes("secret-host"));
  });

  it("explains a Worker without Analytics Engine credentials", async () => {
    const db = openDatabase(":memory:");
    const result = await pollOnce({ db, baseUrl: SECRET_URL, statsKey: SECRET_KEY, fetch: fakeWorker({ status: 503 }).fetch });
    assert.match(result.error ?? "", /answered 503: the Worker has no CF_ACCOUNT_ID or CF_API_TOKEN/u);
    assert.match(lastSyncRun(db)?.error ?? "", /and \d+ more/u);
  });
});
