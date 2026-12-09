import { ArrowRight, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";

import type { Alert, Costs, Delta as DeltaValues, FingerprintDiffEntry, HitSplit, Range, Reuse } from "../../../server/types.ts";
import { Button } from "@/components/ui/button";
import { formatBytes, formatCount, formatDuration, formatList, formatPct, formatUsd, splitDiffItem, splitRepo } from "@/lib/format";
import { protocolMeta } from "@/lib/protocols";
import { Delta, EstimateBadge, Hint, HitBar, HitLegend, STORAGE_ESTIMATE_HINT } from "./common";

const PERIOD: Record<Range, string> = { "24h": "24h", "7d": "7 days", "30d": "30 days" };

function Kpi({ label, hint, value, children }: { label: string; hint: ReactNode; value: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-3 bg-card p-4 sm:p-5">
      <div className="flex items-center gap-1.5 text-muted-foreground text-xs">
        <span>{label}</span>
        <Hint label={hint} />
      </div>
      <div className="font-semibold text-[28px] leading-none tracking-tight">{value}</div>
      <div className="flex min-h-9 flex-col justify-end gap-1.5">{children}</div>
    </div>
  );
}

export function KpiStrip(props: {
  range: Range;
  timeSavedMs: number;
  hit: HitSplit;
  reuse: Reuse;
  costs: Costs;
  delta: DeltaValues;
  storageAvailable: boolean;
}) {
  const { range, hit, reuse, costs, delta } = props;
  const period = PERIOD[range];
  return (
    <section
      aria-label="Savings"
      className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-2 lg:grid-cols-4"
    >
      <Kpi
        hint="The task time Turbo recorded for each artifact (x-artifact-duration), added up over every Turbo hit. sccache, Go and archive requests carry no duration, so the Worker records none for them: their savings show in the hit rate and in data served."
        label="Time saved"
        value={formatDuration(props.timeSavedMs)}
      >
        <span className="text-muted-foreground text-xs leading-snug">
          Turbo's x-artifact-duration. sccache, Go and archives count in hit rate and data served.
        </span>
        <Delta period={period} value={delta.timeSavedMs} />
      </Kpi>

      <Kpi
        hint="Hits ÷ (hits + misses) across every repo. “From main” counts branch reads that main/ answered when the branch had nothing yet."
        label="Cache hit rate"
        value={formatPct(hit.rate)}
      >
        <HitBar hit={hit} />
        <HitLegend hit={hit} />
      </Kpi>

      <Kpi
        hint="Of the objects agents' sandboxes wrote on a branch, the share that the branch's PR CI then hit. An alert means CI reused none of what the sandbox wrote with one protocol, even if other protocols were reused."
        label="Sandbox → CI reuse"
        value={formatPct(reuse.rate)}
      >
        <span className="text-muted-foreground text-xs tabular-nums">
          {reuse.sandboxWrites > 0
            ? `${formatCount(Math.min(reuse.ciHitsOnSandboxObjects, reuse.sandboxWrites))} of ${formatCount(reuse.sandboxWrites)} sandbox objects hit by CI`
            : "No sandbox writes in this range"}
        </span>
        {reuse.alerts > 0 ? (
          <span className="inline-flex items-center gap-1.5 font-medium text-critical text-xs">
            <TriangleAlert aria-hidden className="size-3.5" />
            {reuse.alerts === 1 ? "1 branch with a reuse alert" : `${reuse.alerts} branches with reuse alerts`}
          </span>
        ) : (
          <span className="text-muted-foreground text-xs">No reuse alerts</span>
        )}
      </Kpi>

      <Kpi
        hint={
          <>
            Bytes served on hits. R2 has no egress fee: the comparison is what the same bytes would cost leaving S3 ($0.09/GB), projected to a month. The R2 estimate is storage past the free 10 GB at $0.015/GB-month plus operations past the free tier.
            {costs.storageSource === "ae_estimate" && ` R2 storage: ${STORAGE_ESTIMATE_HINT}`}
          </>
        }
        label="Data served"
        value={formatBytes(costs.bytesServed)}
      >
        <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs tabular-nums">
          {costs.storageBytes !== null ? (
            <>
              <span className="text-foreground">{formatBytes(costs.storageBytes)} in R2</span>
              <EstimateBadge source={costs.storageSource} />
              <span className="text-muted-foreground">· ~{formatUsd(costs.r2MonthlyUsd)}/mo</span>
            </>
          ) : (
            <span className="text-muted-foreground">{props.storageAvailable ? "R2 storage: no data yet" : "R2 storage needs a newer Worker"}</span>
          )}
        </span>
        <span className="text-muted-foreground text-xs tabular-nums">vs ~{formatUsd(costs.s3EgressMonthlyUsd)}/mo as S3 egress</span>
      </Kpi>
    </section>
  );
}

/** One diff line inline: `go  go1.23.4 → go1.27.4`. */
export function DiffInline({ entry }: { entry: FingerprintDiffEntry }) {
  const { label } = splitDiffItem(entry.item);
  return (
    <span className="inline-flex min-w-0 items-center gap-2 font-mono text-xs">
      <span className="text-muted-foreground">{label}</span>
      <span className="truncate text-diff-del line-through decoration-diff-del/50">{entry.sandbox || "(empty)"}</span>
      <ArrowRight aria-label="in CI" className="size-3 shrink-0 text-muted-foreground" />
      <span className="truncate text-diff-add">{entry.ci || "(empty)"}</span>
    </span>
  );
}

export function AlertStrip({ alerts, hrefFor }: { alerts: Alert[]; hrefFor: (alert: Alert) => string }) {
  const first = alerts[0];
  if (!first) return null;
  const { name } = splitRepo(first.repo, first.repoId);
  return (
    <section
      aria-label="Reuse alerts"
      className="flex flex-col gap-3 rounded-xl border border-critical/25 bg-critical/[0.06] px-4 py-3 sm:flex-row sm:items-center sm:gap-4"
    >
      <div className="flex min-w-0 items-start gap-3 sm:items-center">
        <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-critical sm:mt-0" />
        <div className="flex min-w-0 flex-col gap-1 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-3">
          <span className="font-medium text-sm">
            <span className="sr-only">Reuse alert: </span>
            {name} <span className="font-mono font-normal text-muted-foreground text-xs">{first.branch}</span>
          </span>
          <span className="text-muted-foreground text-sm">
            {first.protocols.length > 0
              ? `CI reused none of the ${formatList(first.protocols.map((p) => `${formatCount(p.sandboxWrites)} ${protocolMeta(p.protocol).label}`))} objects the sandbox wrote`
              : // A Worker without per-protocol counts alerts only when the whole branch went unused.
                `CI hit none of the ${formatCount(first.sandboxWrites)} objects the sandbox wrote`}
          </span>
          {first.firstKeyDiff && <DiffInline entry={first.firstKeyDiff} />}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-3 sm:ml-auto">
        {alerts.length > 1 && <span className="text-muted-foreground text-xs">+{alerts.length - 1} more</span>}
        <Button render={<a href={hrefFor(first)} />} size="sm" variant="outline">
          Inspect branch
          <ArrowRight />
        </Button>
      </div>
    </section>
  );
}
