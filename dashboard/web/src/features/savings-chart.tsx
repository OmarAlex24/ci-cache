import { curveMonotoneX } from "d3-shape";
import { useMemo, useState } from "react";

import type { Range, TrendPoint } from "../../../server/types.ts";
import { Area, AreaChart } from "@/components/charts/area-chart";
import { Grid } from "@/components/charts/grid";
import { ChartTooltip } from "@/components/charts/tooltip";
import { XAxis } from "@/components/charts/x-axis";
import { YAxis } from "@/components/charts/y-axis";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { formatBytes, formatDuration } from "@/lib/format";
import { protocolMeta } from "@/lib/protocols";
import { Panel, ProtocolDot, SectionTitle } from "./common";

type Metric = "timeSavedMs" | "bytesRead";

const METRICS: Record<Metric, { label: string; format: (v: number) => string }> = {
  timeSavedMs: { label: "Time saved", format: formatDuration },
  bytesRead: { label: "Data served", format: (v) => formatBytes(v) },
};

/**
 * The unit the chart plots in, picked from the tallest stack, so d3's "nice" ticks land on
 * round values (1h, 2h…, 50 GB, 100 GB…) instead of round milliseconds or bytes.
 */
function unitFor(metric: Metric, max: number): { div: number; suffix: string } {
  if (metric === "timeSavedMs") return max >= 2 * 3_600_000 ? { div: 3_600_000, suffix: "h" } : { div: 60_000, suffix: "m" };
  if (max >= 2e12) return { div: 1e12, suffix: " TB" };
  if (max >= 2e9) return { div: 1e9, suffix: " GB" };
  return { div: 1e6, suffix: " MB" };
}

function bucketLabel(t: string, range: Range): string {
  const d = new Date(t);
  return range === "24h"
    ? d.toLocaleTimeString("en-US", { hour: "numeric", hour12: false, timeZone: "UTC" }) + ":00"
    : d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

export function SavingsChart({ trend, protocols, range, title = "Savings over time" }: { trend: TrendPoint[]; protocols: string[]; range: Range; title?: string }) {
  const [metric, setMetric] = useState<Metric>("timeSavedMs");
  const m = METRICS[metric];

  // Only protocols that contribute to this metric: only Turbo reports task time.
  const series = useMemo(
    () => protocols.filter((p) => trend.some((point) => (point.byProtocol[p]?.[metric] ?? 0) > 0)),
    [protocols, trend, metric],
  );
  const unit = useMemo(
    () => unitFor(metric, Math.max(0, ...trend.map((point) => series.reduce((sum, p) => sum + (point.byProtocol[p]?.[metric] ?? 0), 0)))),
    [trend, series, metric],
  );
  const data = useMemo(
    () =>
      trend.map((point) => ({
        date: new Date(point.t),
        ...Object.fromEntries(series.map((p) => [p, (point.byProtocol[p]?.[metric] ?? 0) / unit.div])),
      })),
    [trend, series, metric, unit],
  );
  const labels = useMemo(() => trend.map((p) => bucketLabel(p.t, range)), [trend, range]);
  const total = trend.reduce((sum, p) => sum + p[metric], 0);

  return (
    <Panel className="flex min-w-0 flex-1 flex-col gap-4">
      <SectionTitle
        hint={`${range === "24h" ? "Hourly" : "Daily"} totals from the dashboard's own snapshots, stacked by protocol. Each point is the last poll of its ${range === "24h" ? "hour" : "day"}.`}
        title={title}
      >
        <ToggleGroup
          aria-label="Metric"
          onValueChange={(value) => {
            const next = value[0] as Metric | undefined;
            if (next) setMetric(next);
          }}
          size="sm"
          value={[metric]}
          variant="outline"
        >
          <ToggleGroupItem className="px-2.5" value="timeSavedMs">
            Time saved
          </ToggleGroupItem>
          <ToggleGroupItem className="px-2.5" value="bytesRead">
            Data served
          </ToggleGroupItem>
        </ToggleGroup>
      </SectionTitle>

      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
        {/* The average of the plotted points; the KPI above has the Worker's exact total. */}
        <div className="flex items-baseline gap-2">
          <span className="font-semibold text-xl tracking-tight">{m.format(trend.length > 0 ? total / trend.length : 0)}</span>
          <span className="text-muted-foreground text-xs">per {range === "24h" ? "hour" : "day"} on average</span>
        </div>
        <ul aria-label="Protocols" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground text-xs">
          {series.map((p) => (
            <li className="inline-flex items-center gap-1.5" key={p}>
              <ProtocolDot protocol={p} />
              {protocolMeta(p).label}
            </li>
          ))}
        </ul>
      </div>
      {metric === "timeSavedMs" && (
        <p className="-mt-2 text-muted-foreground text-xs">
          Turbo only: the task time Turbo recorded (x-artifact-duration) for each artifact hit. sccache, Go and archive hits record no duration; their savings show in the hit rate and in Data served.
        </p>
      )}

      {data.length < 2 || series.length === 0 ? (
        <div className="grid min-h-56 flex-1 place-items-center rounded-lg border border-dashed p-6 text-center text-muted-foreground text-sm">
          {data.length < 2
            ? "The trend needs two polls in different " + (range === "24h" ? "hours" : "days") + "."
            : metric === "timeSavedMs"
              ? "No Turbo hits in this range, and only Turbo records the time a hit saves. Switch to Data served."
              : `No ${m.label.toLowerCase()} reported in this range.`}
        </div>
      ) : (
        <div className="-mx-1 flex min-h-64 flex-1 flex-col">
        <AreaChart
          animationDuration={700}
          className="h-full min-h-64 flex-1"
          data={data}
          style={{ aspectRatio: "auto" }}
          key={`${metric}-${range}-${series.join(",")}`}
          margin={{ top: 12, right: 8, bottom: 28, left: 48 }}
          stacked
        >
          <Grid horizontal />
          {series.map((p) => (
            <Area
              curve={curveMonotoneX}
              dataKey={p}
              fill={protocolMeta(p).color}
              fillOpacity={0.22}
              gradientToOpacity={0.04}
              key={p}
              stroke={protocolMeta(p).color}
              strokeWidth={1.5}
            />
          ))}
          <YAxis formatValue={(v) => (v <= 0 ? "" : `${+v.toFixed(1)}${unit.suffix}`)} numTicks={5} />
          <XAxis labels={labels} numTicks={range === "24h" ? 6 : Math.min(7, data.length)} />
          <ChartTooltip
            dateLabels={labels}
            rows={(point) =>
              series.map((p) => ({
                color: protocolMeta(p).color,
                label: protocolMeta(p).label,
                value: m.format(Number(point[p] ?? 0) * unit.div),
              }))
            }
            showDatePill={false}
          />
        </AreaChart>
        </div>
      )}
    </Panel>
  );
}
