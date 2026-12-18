import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { costsOf, hitSplit, monthly, r2MonthlyUsd, relativeChange, reuseOf, s3EgressMonthlyUsd } from "./metrics.ts";
import { emptyCounters } from "./parse.ts";
import type { BranchRow } from "./types.ts";

const branch = (
  sandboxWrites: number,
  ciHitsOnSandboxObjects: number,
  reuseAlert = false,
  extra: Partial<BranchRow> = {},
): BranchRow => ({
  branch: "b",
  sandboxWrites,
  ciReads: Math.max(ciHitsOnSandboxObjects, 1),
  ciHits: ciHitsOnSandboxObjects,
  ciHitsOnSandboxObjects,
  reuseAlert,
  byProtocol: null,
  fingerprintDiff: null,
  ...extra,
});

describe("hitSplit", () => {
  it("splits reads into own hits, hits from main and misses", () => {
    const split = hitSplit({ ...emptyCounters(), hits: 90, hitsFromMain: 30, misses: 10 });
    assert.equal(split.rate, 0.9);
    assert.equal(split.own, 0.6);
    assert.equal(split.fromMain, 0.3);
    assert.equal(split.miss, 0.1);
  });

  it("has no rate without reads", () => {
    assert.deepEqual(hitSplit(emptyCounters()), { rate: null, own: 0, fromMain: 0, miss: 0 });
  });

  it("never reports more hits from main than hits", () => {
    const split = hitSplit({ ...emptyCounters(), hits: 5, hitsFromMain: 9, misses: 5 });
    assert.equal(split.fromMain, 0.5);
    assert.equal(split.own, 0);
  });
});

describe("reuseOf", () => {
  it("clamps per-branch weighted by sandboxWrites so a multi-run branch never masks a 0%-reuse branch", () => {
    // b1: 96/100 (clamped=96), b2: 0/40 (clamped=0, alert), b3: 30/10 (clamped=10, NOT 30!)
    const reuse = reuseOf([branch(100, 96), branch(40, 0, true), branch(10, 30)]);
    assert.equal(reuse.sandboxWrites, 150);
    assert.equal(reuse.ciHitsOnSandboxObjects, 126);
    assert.equal(reuse.alerts, 1);
    assert.equal(reuse.rate, (96 + 0 + 10) / 150);
    assert.equal(reuseOf([branch(10, 30)]).rate, 1);
  });

  it("excludes unreachable_main (main/master) and no_ci (ciReads === 0) from denominator and alerts", () => {
    const reuse = reuseOf([
      branch(500, 0, true, { branch: "main", ciReads: 0, reuseStatus: "unreachable_main" }),
      branch(300, 0, true, { branch: "master", ciReads: 5 }), // even without reuseStatus (legacy Worker)
      branch(200, 0, true, { branch: "feat/wip", ciReads: 0, reuseStatus: "no_ci" }),
      branch(100, 80, false, { branch: "feat/real", ciReads: 90, reuseStatus: "ok" }),
    ]);
    assert.equal(reuse.sandboxWrites, 100);
    assert.equal(reuse.ciHitsOnSandboxObjects, 80);
    assert.equal(reuse.alerts, 0);
    assert.equal(reuse.rate, 0.8);
  });

  it("has no rate when eligible sandboxes wrote nothing", () => {
    assert.equal(reuseOf([]).rate, null);
    assert.equal(reuseOf([branch(0, 5)]).rate, null);
    assert.equal(reuseOf([branch(50, 0, true, { branch: "feat/wip", ciReads: 0 })]).rate, null);
  });
});

describe("costs", () => {
  it("projects a range to a 30-day month", () => {
    assert.equal(monthly(7, "7d"), 30);
    assert.equal(monthly(1, "24h"), 30);
    assert.equal(monthly(5, "30d"), 5);
  });

  it("prices S3 egress at $0.09/GB", () => {
    assert.ok(Math.abs(s3EgressMonthlyUsd(1.84e12, "30d") - 165.6) < 1e-9);
  });

  it("charges R2 storage only past the free 10 GB", () => {
    assert.equal(r2MonthlyUsd(8e9, emptyCounters(), "30d"), 0);
    assert.ok(Math.abs(r2MonthlyUsd(18.2e9, emptyCounters(), "30d") - 0.123) < 1e-9);
  });

  it("charges operations past the free tiers", () => {
    // 2 M writes/month: 1 M over the free tier at $4.50/M. 11 M reads: 1 M over at $0.36/M.
    const totals = { ...emptyCounters(), writes: 2e6, hits: 10e6, misses: 1e6 };
    assert.ok(Math.abs(r2MonthlyUsd(0, totals, "30d") - (4.5 + 0.36)) < 1e-9);
  });

  it("has no R2 estimate without storage numbers", () => {
    const costs = costsOf({ ...emptyCounters(), bytesRead: 1e9 }, null, "ae_estimate", "30d");
    assert.equal(costs.r2MonthlyUsd, null);
    assert.equal(costs.storageBytes, null);
    assert.equal(costs.storageSource, null, "no source without storage numbers");
    assert.ok(costs.s3EgressMonthlyUsd > 0);
  });
});

describe("relativeChange", () => {
  it("is null against an empty period", () => {
    assert.equal(relativeChange(10, 0), null);
    assert.equal(relativeChange(15, 10), 0.5);
  });
});
