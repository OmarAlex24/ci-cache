import { Moon, RefreshCw, Sun, TerminalSquare } from "lucide-react";
import { useEffect, useState } from "react";

import type { Range, SyncState } from "../../../server/types.ts";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip";
import { formatClock, formatRelative } from "@/lib/format";
import { cn } from "@/lib/utils";

const RANGE_LABELS: Record<Range, string> = { "24h": "24h", "7d": "7d", "30d": "30d" };

/** Two tiers, the idea the whole engine rests on: main/ above, the branches below. */
function Mark() {
  return (
    <svg aria-hidden className="size-5" fill="none" viewBox="0 0 20 20">
      <rect className="fill-foreground" height="6" rx="1.5" width="16" x="2" y="3" />
      <rect className="fill-foreground/35" height="6" rx="1.5" width="7" x="2" y="11" />
      <rect className="fill-foreground/35" height="6" rx="1.5" width="7" x="11" y="11" />
    </svg>
  );
}

function useNow(intervalMs = 15_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

function SyncStatus({ sync }: { sync: SyncState | null }) {
  const now = useNow();
  if (!sync) return <span className="h-4 w-36 animate-pulse rounded bg-muted" />;
  const failing = sync.lastError !== null;
  const tone = sync.mode === "demo" ? "demo" : failing ? "failing" : sync.configured ? "live" : "off";
  const label = { demo: "Demo", failing: "Live", live: "Live", off: "Not connected" }[tone];
  const dot = { demo: "bg-info", failing: "bg-warning", live: "bg-success", off: "bg-muted-foreground" }[tone];
  return (
    <Tooltip>
      <TooltipTrigger
        className="flex items-center gap-2 rounded-md text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
        render={<button type="button" />}
      >
        <span className="inline-flex h-6 items-center gap-1.5 rounded-md border px-2 font-medium">
          <span className={cn("size-1.5 rounded-full", dot, tone === "live" && "animate-pulse")} />
          <span className="sr-only sm:not-sr-only">{label}</span>
        </span>
        <span className="hidden text-muted-foreground tabular-nums md:inline">
          {sync.lastSyncedAt ? `Synced ${formatRelative(sync.lastSyncedAt, now)}` : "Not synced yet"}
        </span>
      </TooltipTrigger>
      <TooltipPopup className="max-w-72 leading-relaxed">
        {sync.mode === "demo"
          ? "Seeded sample data: 14 days, 5 repositories. Nothing is fetched from a Worker."
          : sync.configured
            ? `Polls the Worker every ${Math.round(sync.pollIntervalSeconds / 60)} min. Last successful poll: ${formatClock(sync.lastSyncedAt)}.`
            : "Set CI_CACHE_URL and CI_CACHE_STATS_KEY on the dashboard server to start polling."}
      </TooltipPopup>
    </Tooltip>
  );
}

export function TopBar(props: {
  range: Range;
  onRange: (range: Range) => void;
  sync: SyncState | null;
  syncing: boolean;
  onSync: () => void;
  onOpenPrompt: () => void;
  theme: "dark" | "light";
  onTheme: () => void;
  crumb?: string | undefined;
  homeHref: string;
}) {
  const canSync = props.sync !== null && (props.sync.mode === "demo" || props.sync.configured);
  return (
    <header className="sticky top-0 z-30 border-b bg-background/85 backdrop-blur-md supports-[backdrop-filter]:bg-background/70">
      <div className="mx-auto flex h-14 max-w-[1320px] items-center gap-3 px-3 sm:px-6">
        <a className="flex items-center gap-2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring" href={props.homeHref}>
          <Mark />
          <span className="whitespace-nowrap font-semibold text-[15px] tracking-tight">ci-cache</span>
        </a>
        {props.crumb && (
          <span className="hidden min-w-0 items-center gap-2 text-muted-foreground text-sm sm:flex">
            <span aria-hidden className="text-foreground/20">/</span>
            <span className="truncate text-foreground">{props.crumb}</span>
          </span>
        )}

        <div className="ml-auto flex items-center gap-1.5 sm:gap-3">
          <SyncStatus sync={props.sync} />
          <ToggleGroup
            aria-label="Time range"
            onValueChange={(value) => {
              const next = value[0] as Range | undefined;
              if (next) props.onRange(next);
            }}
            size="sm"
            value={[props.range]}
            variant="outline"
          >
            {(Object.keys(RANGE_LABELS) as Range[]).map((r) => (
              <ToggleGroupItem aria-label={`Last ${r}`} className="px-2 tabular-nums sm:px-2.5" key={r} value={r}>
                {RANGE_LABELS[r]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Button
            aria-label="Refresh"
            disabled={!canSync || props.syncing}
            onClick={props.onSync}
            size="sm"
            variant="outline"
          >
            <RefreshCw className={cn(props.syncing && "animate-spin")} />
            <span className="hidden lg:inline">Refresh</span>
          </Button>
          <Button onClick={props.onOpenPrompt} size="sm">
            <TerminalSquare />
            <span className="hidden sm:inline">Setup agent prompt</span>
          </Button>
          <Button aria-label={props.theme === "dark" ? "Use light theme" : "Use dark theme"} onClick={props.onTheme} size="icon-sm" variant="ghost">
            {props.theme === "dark" ? <Sun /> : <Moon />}
          </Button>
        </div>
      </div>
    </header>
  );
}
