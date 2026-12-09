import { ArrowDownRight, ArrowUpRight, Info } from "lucide-react";
import type { ReactNode } from "react";

import type { HitSplit, StorageSource } from "../../../server/types.ts";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip";
import { formatPct } from "@/lib/format";
import { protocolMeta } from "@/lib/protocols";
import { cn } from "@/lib/utils";

/** Reads split three ways: answered by the reader's own tier, by main/, or missed. */
export function HitBar({ hit, className }: { hit: HitSplit; className?: string }) {
  const own = hit.own * 100;
  const main = hit.fromMain * 100;
  const label =
    hit.rate === null
      ? "No reads"
      : `${formatPct(hit.own)} own tier, ${formatPct(hit.fromMain)} from main, ${formatPct(hit.miss)} missed`;
  return (
    <div aria-label={label} className={cn("flex h-1.5 w-full gap-0.5", className)} role="img">
      {own > 0 && <span className="h-full rounded-l-full bg-hit-own" style={{ width: `${own}%` }} />}
      {main > 0 && <span className={cn("h-full bg-hit-main", own <= 0 && "rounded-l-full")} style={{ width: `${main}%` }} />}
      <span className={cn("h-full min-w-0.5 flex-1 rounded-r-full bg-hit-track", own + main <= 0 && "rounded-l-full")} />
    </div>
  );
}

export function HitLegend({ hit }: { hit: HitSplit }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs">
      <LegendItem swatch="bg-hit-own">{formatPct(hit.own, 0)} own</LegendItem>
      <LegendItem swatch="bg-hit-main">{formatPct(hit.fromMain, 0)} from main</LegendItem>
      <LegendItem swatch="bg-hit-track">{formatPct(hit.miss, 0)} miss</LegendItem>
    </div>
  );
}

function LegendItem({ swatch, children }: { swatch: string; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 tabular-nums">
      <span className={cn("size-2 rounded-[2px]", swatch)} />
      {children}
    </span>
  );
}

export function ProtocolDot({ protocol, className }: { protocol: string; className?: string }) {
  return <span aria-hidden className={cn("inline-block size-2 shrink-0 rounded-full", className)} style={{ background: protocolMeta(protocol).color }} />;
}

export function ProtocolTags({ protocols }: { protocols: string[] }) {
  if (protocols.length === 0) return <span className="text-muted-foreground text-xs">–</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {protocols.map((p) => (
        <span className="inline-flex h-5 items-center gap-1.5 rounded-md border bg-background/40 px-1.5 text-xs" key={p}>
          <ProtocolDot protocol={p} className="size-1.5" />
          {protocolMeta(p).label}
        </span>
      ))}
    </div>
  );
}

/** A change against the previous period; `points` for percentage-point deltas. */
export function Delta({ value, points = false, period }: { value: number | null; points?: boolean; period: string }) {
  if (value === null || !Number.isFinite(value)) {
    return <span className="text-muted-foreground text-xs">No previous {period} to compare</span>;
  }
  const up = value >= 0;
  const Icon = up ? ArrowUpRight : ArrowDownRight;
  const text = points ? `${up ? "+" : "−"}${Math.abs(value * 100).toFixed(1)} pts` : `${up ? "+" : "−"}${Math.abs(value * 100).toFixed(1)}%`;
  return (
    <span className="inline-flex items-center gap-1 text-xs">
      <span className={cn("inline-flex items-center gap-0.5 font-medium tabular-nums", up ? "text-delta-up" : "text-delta-down")}>
        <Icon aria-hidden className="size-3.5" />
        {text}
      </span>
      <span className="text-muted-foreground">vs previous {period}</span>
    </span>
  );
}

export function Hint({ label, className }: { label: ReactNode; className?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        aria-label="More information"
        className={cn("inline-flex cursor-help rounded-sm text-muted-foreground/70 outline-none hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring", className)}
        render={<button type="button" />}
      >
        <Info className="size-3.5" />
      </TooltipTrigger>
      <TooltipPopup className="max-w-72 leading-relaxed">{label}</TooltipPopup>
    </Tooltip>
  );
}

export function SectionTitle({ title, children, hint }: { title: string; children?: ReactNode; hint?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-1.5">
        <h2 className="font-medium text-sm">{title}</h2>
        {hint && <Hint label={hint} />}
      </div>
      {children}
    </div>
  );
}

export const STORAGE_ESTIMATE_HINT =
  "Estimated from the bytes written (main/ over 30 days, ramas/ over 7) until the Worker's storage cron finishes its first exact R2 listing; it runs every 6 hours. Overwritten, deduplicated or expired objects make the estimate differ from R2.";

/** Marks storage numbers that are Analytics Engine write estimates, not the cron's exact R2 listing. */
export function EstimateBadge({ source }: { source: StorageSource | null }) {
  if (source !== "ae_estimate") return null;
  return (
    <span
      className="inline-flex h-[18px] shrink-0 items-center rounded border border-warning/30 bg-warning/10 px-1.5 font-medium text-[11px] text-warning-foreground"
      title={STORAGE_ESTIMATE_HINT}
    >
      Estimate
    </span>
  );
}

export function Panel({ className, children }: { className?: string; children: ReactNode }) {
  return <section className={cn("rounded-xl border bg-card p-4 sm:p-5", className)}>{children}</section>;
}
