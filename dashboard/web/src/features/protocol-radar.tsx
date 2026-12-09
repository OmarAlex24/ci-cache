import { useMemo, useState } from "react";

import type { ProtocolSummary } from "../../../server/types.ts";
import { RadarArea } from "@/components/charts/radar-area";
import { RadarAxis } from "@/components/charts/radar-axis";
import { RadarChart } from "@/components/charts/radar-chart";
import { RadarGrid } from "@/components/charts/radar-grid";
import { RadarLabels } from "@/components/charts/radar-labels";
import { formatBytes, formatPct } from "@/lib/format";
import { protocolMeta } from "@/lib/protocols";
import { cn } from "@/lib/utils";
import { Panel, ProtocolDot, SectionTitle } from "./common";

// Short labels, the same words as the table below, so they fit beside the polygon on a phone.
const METRICS = [
  { key: "hit", label: "Hit rate" },
  { key: "reuse", label: "Reuse" },
  { key: "main", label: "From main" },
  { key: "bandwidth", label: "Served" },
  { key: "payoff", label: "Hits/write" },
];

const AXIS_HELP =
  "Hit rate: hits ÷ reads. Reuse: share of sandbox objects that PR CI hit. From main: share of hits main/ answered for a branch. Served and hits per write are relative to the busiest protocol (100).";

/**
 * Four protocols overlap on one radar, which no categorical palette keeps apart for every
 * reader. So one protocol is emphasized in its colour and the rest stay neutral outlines;
 * the table beside it carries every value.
 */
export function ProtocolRadar({ protocols }: { protocols: ProtocolSummary[] }) {
  const [active, setActive] = useState(0);
  const [hovered, setHovered] = useState<number | null>(null);
  const focus = hovered ?? active;

  const data = useMemo(() => {
    const maxBytes = Math.max(1, ...protocols.map((p) => p.counters.bytesRead));
    const payoff = protocols.map((p) => (p.counters.writes > 0 ? p.counters.hits / p.counters.writes : 0));
    const maxPayoff = Math.max(1e-9, ...payoff);
    return protocols.map((p, i) => ({
      label: protocolMeta(p.protocol).label,
      values: {
        hit: (p.hit.rate ?? 0) * 100,
        reuse: (p.reuse ?? 0) * 100,
        main: p.counters.hits > 0 ? (Math.min(p.counters.hitsFromMain, p.counters.hits) / p.counters.hits) * 100 : 0,
        bandwidth: (p.counters.bytesRead / maxBytes) * 100,
        payoff: (payoff[i]! / maxPayoff) * 100,
      },
    }));
  }, [protocols]);

  // Neutral outlines first, the emphasized protocol last so it paints on top.
  const order = protocols.map((_, i) => i).sort((a, b) => (a === focus ? 1 : b === focus ? -1 : a - b));

  return (
    <Panel className="flex min-w-0 flex-col gap-4">
      <SectionTitle hint={AXIS_HELP} title="Protocol efficiency" />
      {protocols.length === 0 ? (
        <div className="grid h-56 place-items-center rounded-lg border border-dashed text-muted-foreground text-sm">No protocol traffic in this range.</div>
      ) : (
        <div className="flex flex-col items-center gap-4">
          <div className="w-full max-w-[280px] sm:max-w-[320px]">
            <RadarChart
              data={data.map((d, i) => ({ ...d, color: i === focus ? protocolMeta(protocols[i]!.protocol).color : "var(--hit-main)" }))}
              hoveredIndex={hovered === null ? null : hovered}
              levels={4}
              margin={56}
              metrics={METRICS}
              onHoverChange={setHovered}
            >
              <RadarGrid showLabels={false} />
              <RadarAxis />
              <RadarLabels fontSize={10.5} offset={26} />
              {order.map((i) => (
                <RadarArea index={i} key={protocols[i]!.protocol} showPoints={i === focus} />
              ))}
            </RadarChart>
          </div>

          <table className="w-full text-xs">
            <caption className="sr-only">Per-protocol values behind the radar</caption>
            <thead>
              <tr className="text-muted-foreground">
                <th className="pb-1.5 text-left font-normal">Protocol</th>
                <th className="pb-1.5 text-right font-normal">Hit rate</th>
                <th className="pb-1.5 text-right font-normal">Reuse</th>
                <th className="pb-1.5 text-right font-normal">Served</th>
              </tr>
            </thead>
            <tbody>
              {protocols.map((p, i) => (
                <tr
                  aria-current={i === focus ? "true" : undefined}
                  className={cn(
                    "cursor-pointer border-t transition-colors hover:bg-accent/60",
                    i === focus ? "text-foreground" : "text-muted-foreground",
                  )}
                  key={p.protocol}
                  onClick={() => setActive(i)}
                  onFocus={() => setHovered(i)}
                  onBlur={() => setHovered(null)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setActive(i);
                    }
                  }}
                  onMouseEnter={() => setHovered(i)}
                  onMouseLeave={() => setHovered(null)}
                  tabIndex={0}
                >
                  <td className="py-1.5">
                    <span className="inline-flex items-center gap-2">
                      <ProtocolDot className={cn(i !== focus && "opacity-60")} protocol={p.protocol} />
                      <span className={cn(i === focus && "font-medium")}>{protocolMeta(p.protocol).label}</span>
                    </span>
                  </td>
                  <td className="py-1.5 text-right tabular-nums">{formatPct(p.hit.rate)}</td>
                  <td className="py-1.5 text-right tabular-nums">{p.reuse === null ? "–" : formatPct(p.reuse, 0)}</td>
                  <td className="py-1.5 text-right tabular-nums">{formatBytes(p.counters.bytesRead)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
