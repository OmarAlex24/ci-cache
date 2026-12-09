import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { insertSnapshot, insertStorage, latestSnapshots, latestStorage, openDatabase, prune, trendRows } from "./db.ts";
import { emptyCounters } from "./parse.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const c = (hits: number) => ({ ...emptyCounters(), hits });

function tables(db: ReturnType<typeof openDatabase>): string[] {
  return (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as { name: string }[]).map((r) => r.name);
}

function columns(db: ReturnType<typeof openDatabase>, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name);
}

describe("schema", () => {
  it("creates the snapshot tables with the documented columns", () => {
    const db = openDatabase(":memory:");
    assert.deepEqual(tables(db), ["branch_snapshots", "snapshots", "storage_snapshots", "sync_runs"]);
    for (const col of ["captured_at", "range", "repo_id", "repo_name", "protocol", "tier", "kind", "hits", "hits_from_main", "misses", "writes", "bytes_read", "bytes_written", "time_saved_ms"]) {
      assert.ok(columns(db, "snapshots").includes(col), `snapshots.${col}`);
    }
    for (const col of ["main_bytes", "rama_bytes", "total_objects", "active_branches", "by_protocol_json", "bucket_billed_bytes"]) {
      assert.ok(columns(db, "storage_snapshots").includes(col), `storage_snapshots.${col}`);
    }
    for (const col of ["branch", "sandbox_writes", "ci_reads", "ci_hits", "ci_hits_on_sandbox", "reuse_alert", "protocol_json", "fingerprint_diff_json"]) {
      assert.ok(columns(db, "branch_snapshots").includes(col), `branch_snapshots.${col}`);
    }
  });

  it("is idempotent", () => {
    const db = openDatabase(":memory:");
    db.exec("CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY)");
    assert.equal(tables(db).length, 4);
  });

  it("adds storage_snapshots.source to a file created before it existed", () => {
    const file = join(mkdtempSync(join(tmpdir(), "ci-cache-dashboard-")), "old.sqlite");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE storage_snapshots (id INTEGER PRIMARY KEY, captured_at INTEGER NOT NULL, repo_id INTEGER NOT NULL, repo_name TEXT,
      main_bytes REAL NOT NULL DEFAULT 0, rama_bytes REAL NOT NULL DEFAULT 0, total_objects REAL NOT NULL DEFAULT 0,
      active_branches INTEGER NOT NULL DEFAULT 0, by_protocol_json TEXT NOT NULL DEFAULT '{}', bucket_billed_bytes REAL)`);
    old.close();
    const db = openDatabase(file);
    assert.ok(columns(db, "storage_snapshots").includes("source"));
    const repo = { repoId: 1, repo: "a/b", source: "ae_estimate" as const, mainBytes: 5, ramaBytes: 1, totalObjects: 2, activeBranches: 0, byProtocol: {} };
    insertStorage(db, 1000, repo, null);
    assert.equal(latestStorage(db)[0]?.source, "ae_estimate");
    db.close();
    assert.ok(columns(openDatabase(file), "storage_snapshots").includes("source"), "reopening is a no-op");
  });
});

describe("reads", () => {
  it("returns only the latest poll of a range", () => {
    const db = openDatabase(":memory:");
    insertSnapshot(db, { capturedAt: 1000, range: "7d", repoId: 1, repoName: "a/b", counters: c(1) });
    insertSnapshot(db, { capturedAt: 2000, range: "7d", repoId: 1, repoName: "a/b", counters: c(2) });
    insertSnapshot(db, { capturedAt: 2000, range: "7d", repoId: 1, repoName: "a/b", protocol: "turbo", counters: c(3) });
    insertSnapshot(db, { capturedAt: 3000, range: "30d", repoId: 1, repoName: "a/b", counters: c(9) });
    const rows = latestSnapshots(db, "7d");
    assert.deepEqual(rows.map((r) => [r.protocol, r.counters.hits]), [["all", 2], ["turbo", 3]]);
    assert.deepEqual(latestSnapshots(db, "24h"), []);
  });

  it("buckets the trend by the last poll of each day, summed over repos", () => {
    const db = openDatabase(":memory:");
    const day0 = 100 * DAY;
    // Two polls on day 0 for repo 1: only the later one counts.
    insertSnapshot(db, { capturedAt: day0 + HOUR, range: "24h", repoId: 1, repoName: null, counters: c(5) });
    insertSnapshot(db, { capturedAt: day0 + 20 * HOUR, range: "24h", repoId: 1, repoName: null, counters: c(7) });
    insertSnapshot(db, { capturedAt: day0 + 3 * HOUR, range: "24h", repoId: 2, repoName: null, counters: c(1) });
    insertSnapshot(db, { capturedAt: day0 + DAY + HOUR, range: "24h", repoId: 1, repoName: null, counters: c(4) });
    const rows = trendRows(db, "24h", day0).filter((r) => r.protocol === "all");
    assert.deepEqual(rows.map((r) => [r.bucket, r.counters.hits]), [
      [day0, 8],
      [day0 + DAY, 4],
    ]);
    assert.deepEqual(trendRows(db, "24h", day0, 2).map((r) => r.counters.hits), [1]);
  });
});

describe("prune", () => {
  it("keeps the last poll per hour and day, and only the latest 7d/30d poll", () => {
    const db = openDatabase(":memory:");
    const now = 200 * DAY;
    for (let i = 0; i < 6; i++) {
      // Six polls 10 minutes apart, three hours ago (in one clock hour).
      insertSnapshot(db, { capturedAt: now - 3 * HOUR + i * 600_000 - ((now - 3 * HOUR) % HOUR), range: "1h", repoId: 1, repoName: null, counters: c(i) });
      insertSnapshot(db, { capturedAt: now - i * 600_000, range: "7d", repoId: 1, repoName: null, counters: c(i) });
    }
    insertSnapshot(db, { capturedAt: now - 3 * DAY, range: "1h", repoId: 1, repoName: null, counters: c(99) });
    insertSnapshot(db, { capturedAt: now - 70 * DAY, range: "24h", repoId: 1, repoName: null, counters: c(99) });
    prune(db, now);
    const count = (range: string) => (db.prepare(`SELECT COUNT(*) AS n FROM snapshots WHERE range = ?`).get(range) as { n: number }).n;
    assert.equal(count("1h"), 1);
    assert.equal(count("7d"), 1);
    assert.equal(count("24h"), 0);
    assert.equal(latestSnapshots(db, "7d")[0]?.counters.hits, 0); // the newest poll (i = 0)
  });
});
