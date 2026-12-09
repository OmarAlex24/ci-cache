import { ArrowDown, ArrowUp, ChevronRight, TriangleAlert } from "lucide-react";
import { useMemo, useState } from "react";

import type { RepoSummary } from "../../../server/types.ts";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatBytes, formatDuration, formatPct, splitRepo } from "@/lib/format";
import { cn } from "@/lib/utils";
import { EstimateBadge, HitBar, Panel, ProtocolTags, SectionTitle } from "./common";

type SortKey = "repo" | "hit" | "timeSaved" | "reuse" | "storage" | "alerts";

const VALUE: Record<SortKey, (r: RepoSummary) => number | string> = {
  repo: (r) => (r.repo ?? `#${r.repoId}`).toLowerCase(),
  hit: (r) => r.hit.rate ?? -1,
  timeSaved: (r) => r.totals.timeSavedMs,
  reuse: (r) => r.reuse.rate ?? -1,
  storage: (r) => (r.storage ? r.storage.mainBytes + r.storage.ramaBytes : -1),
  alerts: (r) => r.reuseAlerts,
};

function SortHead({ label, column, sort, onSort, align = "left" }: { label: string; column: SortKey; sort: { key: SortKey; desc: boolean }; onSort: (k: SortKey) => void; align?: "left" | "right" }) {
  const active = sort.key === column;
  const Icon = sort.desc ? ArrowDown : ArrowUp;
  return (
    <TableHead aria-sort={active ? (sort.desc ? "descending" : "ascending") : "none"} className={cn(align === "right" && "text-right")}>
      <button
        className={cn(
          "-mx-1 inline-flex items-center gap-1 rounded px-1 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          active && "text-foreground",
        )}
        onClick={() => onSort(column)}
        type="button"
      >
        {label}
        <Icon aria-hidden className={cn("size-3", active ? "opacity-100" : "opacity-0")} />
      </button>
    </TableHead>
  );
}

export function RepoTable({ repos, hrefFor, storageAvailable }: { repos: RepoSummary[]; hrefFor: (repoId: number) => string; storageAvailable: boolean }) {
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "timeSaved", desc: true });
  const sorted = useMemo(() => {
    const get = VALUE[sort.key];
    return [...repos].sort((a, b) => {
      const x = get(a);
      const y = get(b);
      const cmp = typeof x === "string" ? x.localeCompare(String(y)) : x - Number(y);
      return sort.desc ? -cmp : cmp;
    });
  }, [repos, sort]);
  const onSort = (key: SortKey) => setSort((s) => ({ key, desc: s.key === key ? !s.desc : key !== "repo" }));
  const maxStorage = Math.max(1, ...repos.map((r) => (r.storage ? r.storage.mainBytes + r.storage.ramaBytes : 0)));

  return (
    <Panel className="flex flex-col gap-3 p-0 sm:p-0">
      <div className="px-4 pt-4 sm:px-5 sm:pt-5">
        <SectionTitle hint="Click a repository for its tiers, branches and fingerprint diffs." title={`Repositories · ${repos.length}`} />
      </div>
      <div className="overflow-x-auto">
        <Table className="min-w-[860px]">
          <TableHeader>
            <TableRow className="text-xs hover:bg-transparent">
              <SortHead column="repo" label="Repository" onSort={onSort} sort={sort} />
              <TableHead>Protocols</TableHead>
              <SortHead column="hit" label="Hit rate" onSort={onSort} sort={sort} />
              <SortHead align="right" column="timeSaved" label="Time saved" onSort={onSort} sort={sort} />
              <SortHead align="right" column="reuse" label="Sandbox reuse" onSort={onSort} sort={sort} />
              <SortHead column="storage" label="R2 storage" onSort={onSort} sort={sort} />
              <SortHead align="right" column="alerts" label="Alerts" onSort={onSort} sort={sort} />
              <TableHead className="w-8" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {sorted.map((r) => {
              const { owner, name } = splitRepo(r.repo, r.repoId);
              const href = hrefFor(r.repoId);
              const stored = r.storage ? r.storage.mainBytes + r.storage.ramaBytes : null;
              return (
                <TableRow
                  className="group cursor-pointer"
                  key={r.repoId}
                  onClick={(e) => {
                    if (!(e.target as HTMLElement).closest("a")) window.location.hash = href.slice(1);
                  }}
                >
                  <TableCell className="py-3">
                    <a className="flex flex-col rounded outline-none focus-visible:ring-2 focus-visible:ring-ring" href={href}>
                      <span className="font-medium text-sm">{name}</span>
                      <span className="text-muted-foreground text-xs">{owner ?? `repo ${r.repoId}`}</span>
                    </a>
                  </TableCell>
                  <TableCell>
                    <ProtocolTags protocols={r.protocols} />
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <HitBar className="w-24" hit={r.hit} />
                      <span className="w-12 text-sm tabular-nums">{formatPct(r.hit.rate)}</span>
                    </div>
                  </TableCell>
                  <TableCell className="text-right text-sm tabular-nums">
                    {r.totals.timeSavedMs > 0 || r.protocols.includes("turbo") ? (
                      formatDuration(r.totals.timeSavedMs)
                    ) : (
                      <span className="text-muted-foreground" title="Only Turbo records the time a hit saves">
                        –
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="text-right text-sm tabular-nums">
                    {r.reuse.rate === null ? <span className="text-muted-foreground">–</span> : formatPct(r.reuse.rate, 0)}
                  </TableCell>
                  <TableCell>
                    {stored === null || !r.storage ? (
                      <span className="text-muted-foreground text-xs">{storageAvailable ? "–" : "Needs a newer Worker"}</span>
                    ) : (
                      <div className="flex flex-col gap-1">
                        <div aria-hidden className="flex h-1 w-28 gap-0.5">
                          <span className="rounded-l-full bg-hit-own" style={{ width: `${(r.storage.mainBytes / maxStorage) * 100}%` }} />
                          <span className="rounded-r-full bg-hit-main" style={{ width: `${(r.storage.ramaBytes / maxStorage) * 100}%` }} />
                        </div>
                        <span className="inline-flex items-center gap-1.5 text-xs tabular-nums">
                          {formatBytes(stored)}
                          <span className="text-muted-foreground">
                            · main {formatBytes(r.storage.mainBytes)} · ramas {formatBytes(r.storage.ramaBytes)}
                          </span>
                          <EstimateBadge source={r.storage.source} />
                        </span>
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    {r.reuseAlerts > 0 ? (
                      <span className="inline-flex items-center gap-1 font-medium text-critical text-sm tabular-nums">
                        <TriangleAlert aria-hidden className="size-3.5" />
                        {r.reuseAlerts}
                        <span className="sr-only">reuse alerts</span>
                      </span>
                    ) : (
                      <span className="text-muted-foreground text-sm tabular-nums">0</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <ChevronRight aria-hidden className="size-4 text-muted-foreground/50 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </Panel>
  );
}
