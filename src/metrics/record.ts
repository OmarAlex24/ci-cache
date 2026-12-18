import type { Context } from "hono";

import type { Protocol } from "../storage/tiers.ts";
import { nowMs } from "../timing.ts";
import type { AppEnv } from "../types.ts";

export type CacheResult = "hit" | "hit-main" | "miss" | "write";

export interface CacheEvent {
  protocol: Protocol;
  result: CacheResult;
  /** Who wrote the object that was read (`ci` | `sandbox`); empty on misses and on unrelated writes. */
  writerKind: string;
  bytes: number;
  /** The artifact's stored duration (Turbo's x-artifact-duration), in ms. */
  durationMs: number;
  /** R2 I/O duration in ms (0 on edge-cache hits). */
  r2Ms?: number;
  /** Wire bytes transferred (defaults to `bytes` when omitted). */
  wireBytes?: number;
}

/**
 * Fixed column order in Analytics Engine (the /v1/stats queries depend on it):
 *   index1 = repoId
 *   blob1 = repoId, blob2 = tier, blob3 = kind, blob4 = protocol, blob5 = result,
 *   blob6 = writer-kind of the object read, blob7 = branch, blob8 = repo name (owner/repo),
 *   blob9 = cf.colo IATA code, blob10 = telemetry source label (sandbox label or CI workflow)
 *   double1 = bytes, double2 = stored duration (ms), double3 = R2 I/O ms,
 *   double4 = total Worker ms, double5 = wire bytes
 */
export const COLUMNS = {
  repoId: "blob1",
  tier: "blob2",
  kind: "blob3",
  protocol: "blob4",
  result: "blob5",
  writerKind: "blob6",
  branch: "blob7",
  /** Since /v1/stats/repos; older data points have it empty. */
  repo: "blob8",
  /** Cloudflare datacenter IATA code (cf.colo); empty on pre-upgrade rows. */
  colo: "blob9",
  /** Telemetry source label (sandbox key label or CI workflow); empty on pre-upgrade rows. */
  sourceLabel: "blob10",
  bytes: "double1",
  durationMs: "double2",
  /** R2 I/O duration in ms (0 on edge-cache hits or pre-upgrade rows). */
  r2Ms: "double3",
  /** Total Worker handling duration in ms (until response returned). */
  totalMs: "double4",
  /** Wire bytes transferred (defaults to double1 when omitted). */
  wireBytes: "double5",
} as const;

/** One data point per cache request. Never breaks the request if it fails. */
export function recordCacheEvent(c: Context<AppEnv>, event: CacheEvent): void {
  const metrics = c.env.METRICS;
  if (!metrics) return;
  const session = c.get("session");
  try {
    const rawColo = (c.req.raw.cf as { colo?: string } | undefined)?.colo;
    const colo = typeof rawColo === "string" ? rawColo : "";
    const reqStartMs = c.get("reqStartMs");
    const r2Ms = event.r2Ms !== undefined && Number.isFinite(event.r2Ms) ? Math.max(0, event.r2Ms) : 0;
    const totalMs = reqStartMs !== undefined && Number.isFinite(reqStartMs) ? Math.max(0, nowMs() - reqStartMs) : 0;
    const wireBytes =
      event.wireBytes !== undefined && Number.isFinite(event.wireBytes) ? event.wireBytes : event.bytes;
    metrics.writeDataPoint({
      indexes: [String(session.repoId)],
      blobs: [
        String(session.repoId),
        session.tier,
        session.kind,
        event.protocol,
        event.result,
        event.writerKind,
        session.branch,
        session.repo,
        colo,
        session.src ?? "",
      ],
      doubles: [
        event.bytes,
        Number.isFinite(event.durationMs) ? event.durationMs : 0,
        r2Ms,
        totalMs,
        wireBytes,
      ],
    });
  } catch {
    console.error("could not record the metric");
  }
}
