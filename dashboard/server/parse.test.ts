import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseBranches, parseFingerprintDiff, parseRepos, parseStats, parseStorage } from "./parse.ts";

const counters = (hits: number) => ({
  requests: hits * 2,
  hits,
  hitsFromMain: 1,
  misses: 2,
  writes: 3,
  bytesRead: 4,
  bytesWritten: 5,
  timeSavedMs: 6,
  hitRate: 0.5,
});

describe("parseStats", () => {
  it("keeps only the protocols a legacy Worker reports", () => {
    const legacy = {
      repoId: 1,
      range: "7d",
      totals: counters(10),
      byTier: { main: counters(1), "main-ro": counters(2), rama: counters(3) },
      byKind: { ci: counters(4), sandbox: counters(5) },
      byProtocol: { turbo: counters(6), sccache: counters(7) },
    };
    const stats = parseStats(legacy);
    assert.deepEqual(Object.keys(stats.byProtocol), ["turbo", "sccache"]);
    assert.equal(stats.totals.hits, 10);
    assert.equal(stats.byTier["main-ro"].hits, 2);
    assert.equal(stats.byKind.sandbox.hits, 5);
    // hitRate and requests are recomputed, not stored
    assert.equal("hitRate" in stats.totals, false);
  });

  it("reads go and archive from a newer Worker", () => {
    const stats = parseStats({
      totals: counters(10),
      byProtocol: { turbo: counters(1), sccache: counters(2), go: counters(3), archive: counters(4) },
    });
    assert.deepEqual(Object.keys(stats.byProtocol), ["turbo", "sccache", "go", "archive"]);
    assert.equal(stats.byProtocol.archive?.hits, 4);
  });

  it("turns garbage into zeros and ignores keys that can't be protocols", () => {
    const stats = parseStats({
      totals: { hits: "12", misses: -4, writes: Number.NaN, bytesRead: null },
      byTier: "nope",
      byProtocol: { "Bad Key": counters(1), "__proto__": counters(2), turbo: 5 },
    });
    assert.equal(stats.totals.hits, 12);
    assert.equal(stats.totals.misses, 0);
    assert.equal(stats.totals.writes, 0);
    assert.equal(stats.byTier.main.hits, 0);
    assert.deepEqual(Object.keys(stats.byProtocol), ["turbo"]);
    assert.equal(stats.byProtocol.turbo?.hits, 0);
  });

  it("survives a non-object body", () => {
    for (const body of [null, "x", 3, []]) assert.equal(parseStats(body).totals.hits, 0);
  });
});

describe("parseRepos", () => {
  it("drops entries without a valid repoId", () => {
    const repos = parseRepos({
      repos: [
        { repoId: 42, repo: "acme/widgets", totals: counters(3), reuseAlerts: 1 },
        { repoId: 0, repo: "zero" },
        { repoId: "x" },
        { repoId: 7, repo: null },
      ],
    });
    assert.deepEqual(
      repos.map((r) => [r.repoId, r.repo, r.reuseAlerts]),
      [
        [42, "acme/widgets", 1],
        [7, null, 0],
      ],
    );
  });

  it("returns [] for an empty or missing list", () => {
    assert.deepEqual(parseRepos({ repos: [] }), []);
    assert.deepEqual(parseRepos({}), []);
  });
});

describe("parseBranches", () => {
  it("marks breakdowns null on a legacy Worker", () => {
    const { branches, reuseAlertMinWrites } = parseBranches({
      reuseAlertMinWrites: 20,
      branches: [{ branch: "feat/x", sandboxWrites: 30, ciReads: 10, ciHits: 5, ciHitsOnSandboxObjects: 0, reuseAlert: true }],
    });
    assert.equal(reuseAlertMinWrites, 20);
    assert.equal(branches[0]?.reuseAlert, true);
    assert.equal(branches[0]?.byProtocol, null);
    assert.equal(branches[0]?.fingerprintDiff, null);
  });

  it("reads the per-protocol reuse and the fingerprint diff", () => {
    const { branches } = parseBranches({
      branches: [
        {
          branch: "feat/duckdb",
          sandboxWrites: 40,
          reuseAlert: "yes", // only a real true raises the alert
          byProtocol: { go: { sandboxWrites: 38, ciHitsOnSandboxObjects: 0 } },
          fingerprintDiff: [{ class: "KEY", item: "go|go", sandbox: "go1.23.4", ci: "go1.27.4" }],
        },
        { branch: "", sandboxWrites: 1 },
      ],
    });
    assert.equal(branches.length, 1);
    assert.equal(branches[0]?.reuseAlert, false);
    assert.deepEqual(branches[0]?.byProtocol, { go: { sandboxWrites: 38, ciHitsOnSandboxObjects: 0 } });
    assert.deepEqual(branches[0]?.fingerprintDiff, [{ class: "KEY", item: "go|go", sandbox: "go1.23.4", ci: "go1.27.4" }]);
  });
});

describe("parseFingerprintDiff", () => {
  it("accepts fingerprint-diff.sh TSV lines", () => {
    assert.deepEqual(parseFingerprintDiff("KEY\trust|rustc\trustc 1.95.0\trustc 1.96.0\ninfo\tmachine|kernel\t6.8\t6.11\n"), [
      { class: "KEY", item: "rust|rustc", sandbox: "rustc 1.95.0", ci: "rustc 1.96.0" },
      { class: "info", item: "machine|kernel", sandbox: "6.8", ci: "6.11" },
    ]);
  });

  it("accepts the `item: sandbox=… ci=…` form and maps", () => {
    assert.deepEqual(parseFingerprintDiff(["go: sandbox=go1.23.4 ci=go1.27.4"]), [
      { class: "check", item: "go", sandbox: "go1.23.4", ci: "go1.27.4" },
    ]);
    assert.deepEqual(parseFingerprintDiff({ RUSTFLAGS: { class: "KEY", left: "", right: "-Dwarnings" } }), [
      { class: "KEY", item: "RUSTFLAGS", sandbox: "", ci: "-Dwarnings" },
    ]);
  });

  it("returns null when there is no diff and [] when nothing parses", () => {
    assert.equal(parseFingerprintDiff(undefined), null);
    assert.deepEqual(parseFingerprintDiff([42, null, "not a diff"]), []);
  });
});

describe("parseStorage", () => {
  it("reads flat and nested repo shapes", () => {
    const storage = parseStorage({
      bucketBilledBytes: 18_300_000_000,
      repos: [
        { repoId: 1, repo: "a/b", mainBytes: 10, ramaBytes: 5, totalObjects: 3, activeBranches: 2, byProtocol: { turbo: { bytes: 15, objects: 3 } } },
        { repoId: 2, main: { bytes: 7, objects: 1 }, rama: { bytes: 3, objects: 2, branches: 4 }, byProtocol: { go: 10 } },
      ],
    });
    assert.equal(storage.bucketBilledBytes, 18_300_000_000);
    assert.deepEqual(
      storage.repos.map((r) => [r.repoId, r.mainBytes, r.ramaBytes, r.totalObjects, r.activeBranches]),
      [
        [1, 10, 5, 3, 2],
        [2, 7, 3, 3, 4],
      ],
    );
    assert.deepEqual(storage.repos[1]?.byProtocol, { go: { bytes: 10, objects: 0 } });
  });

  it("has no billed bytes when the Worker doesn't send them", () => {
    assert.equal(parseStorage({ repos: [] }).bucketBilledBytes, null);
  });
});
