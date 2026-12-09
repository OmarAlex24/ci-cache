import { ArrowLeft, ChevronDown, TriangleAlert } from "lucide-react";
import { Fragment, useState } from "react";

import { hitSplit } from "../../../server/metrics.ts";
import type { BranchProtocolReuse, BranchRow, Counters, RepoDetailResponse } from "../../../server/types.ts";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatBytes, formatCount, formatDuration, formatList, formatPct, splitRepo } from "@/lib/format";
import { protocolMeta } from "@/lib/protocols";
import { cn } from "@/lib/utils";
import { Delta, EstimateBadge, HitBar, HitLegend, Panel, ProtocolDot, ProtocolTags, SectionTitle, STORAGE_ESTIMATE_HINT } from "./common";
import { FingerprintDiff } from "./fingerprint-diff";
import { SavingsChart } from "./savings-chart";

const ACTIONS_LIMIT = 10e9;
const PERIOD = { "24h": "24h", "7d": "7 days", "30d": "30 days" } as const;

function Stat({ label, value, children }: { label: string; value: string; children?: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-2 bg-card p-4">
      <span className="text-muted-foreground text-xs">{label}</span>
      <span className="font-semibold text-2xl leading-none tracking-tight">{value}</span>
      <div className="min-h-4">{children}</div>
    </div>
  );
}

const TIER_ROWS = [
  { key: "main", label: "main", detail: "CI on main" },
  { key: "main-ro", label: "main-ro", detail: "scheduled, read only" },
  { key: "rama", label: "rama", detail: "branch CI, sandboxes" },
] as const;

const KIND_ROWS = [
  { key: "ci", label: "CI", detail: "GitHub OIDC" },
  { key: "sandbox", label: "Sandbox", detail: "agents' sk_ keys" },
] as const;

function SourceRow({ label, detail, counters }: { label: string; detail: string; counters: Counters }) {
  const hit = hitSplit(counters);
  const reads = counters.hits + counters.misses;
  return (
    <div className="grid grid-cols-[8.5rem_1fr_3.5rem] items-center gap-3 py-2">
      <div className="flex min-w-0 flex-col">
        <span className="font-mono text-xs">{label}</span>
        <span className="truncate text-[11px] text-muted-foreground">{detail}</span>
      </div>
      <div className="flex flex-col gap-1">
        <HitBar hit={hit} />
        <span className="text-[11px] text-muted-foreground tabular-nums">{formatCount(reads)} reads</span>
      </div>
      <span className="text-right text-sm tabular-nums">{formatPct(hit.rate)}</span>
    </div>
  );
}

function BranchStatus({ b, min }: { b: BranchRow; min: number | null }) {
  if (b.reuseAlert) {
    const protocols = Object.entries(b.byProtocol ?? {})
      .filter(([, r]) => r.reuseAlert)
      .sort(([, x], [, y]) => y.sandboxWrites - x.sandboxWrites)
      .map(([p]) => protocolMeta(p).label);
    return (
      <span className="inline-flex items-center gap-1 font-medium text-critical text-xs">
        <TriangleAlert aria-hidden className="size-3.5" />
        {/* Without per-protocol counts, the Worker's alert covers the whole branch. */}
        {protocols.length > 0 ? `${formatList(protocols)} not reused` : "No reuse"}
      </span>
    );
  }
  if (b.sandboxWrites === 0) return <span className="text-muted-foreground text-xs">CI only</span>;
  if (min !== null && b.sandboxWrites < min) return <span className="text-muted-foreground text-xs">Too few writes</span>;
  return <span className="text-delta-up text-xs">Reused</span>;
}

/** What CI reused of the sandbox's objects, per protocol: one reused protocol never hides another. */
function ProtocolReuse({ byProtocol }: { byProtocol: Record<string, BranchProtocolReuse> }) {
  const rows = Object.entries(byProtocol)
    .filter(([, r]) => r.sandboxWrites > 0)
    .sort(([, x], [, y]) => Number(y.reuseAlert) - Number(x.reuseAlert) || y.sandboxWrites - x.sandboxWrites);
  if (rows.length === 0) return null;
  return (
    <ul aria-label="Sandbox objects CI reused, per protocol" className="mb-3 flex flex-wrap gap-x-5 gap-y-1.5 text-xs">
      {rows.map(([p, r]) => (
        <li className={cn("inline-flex items-center gap-1.5 tabular-nums", r.reuseAlert ? "font-medium text-critical" : "text-muted-foreground")} key={p}>
          <ProtocolDot protocol={p} />
          <span className={cn(!r.reuseAlert && "text-foreground")}>{protocolMeta(p).label}</span>
          CI reused {formatCount(Math.min(r.ciHitsOnSandboxObjects, r.sandboxWrites))} of {formatCount(r.sandboxWrites)} sandbox objects
          {r.reuseAlert && <TriangleAlert aria-label="Reuse alert" className="size-3.5" />}
        </li>
      ))}
    </ul>
  );
}

function BranchTable({ branches, minWrites }: { branches: BranchRow[]; minWrites: number | null }) {
  const [open, setOpen] = useState<Set<string>>(() => new Set(branches.filter((b) => b.reuseAlert).map((b) => b.branch)));
  const toggle = (branch: string) =>
    setOpen((s) => {
      const next = new Set(s);
      if (next.has(branch)) next.delete(branch);
      else next.add(branch);
      return next;
    });

  if (branches.length === 0) {
    return <div className="mx-4 mb-4 grid h-28 place-items-center rounded-lg border border-dashed text-muted-foreground text-sm sm:mx-5 sm:mb-5">No branch traffic in this range.</div>;
  }
  return (
    <div className="overflow-x-auto">
      <Table className="min-w-[760px]">
        <TableHeader>
          <TableRow className="text-xs hover:bg-transparent">
            <TableHead>Branch</TableHead>
            <TableHead className="text-right">Sandbox writes</TableHead>
            <TableHead className="text-right">CI reads</TableHead>
            <TableHead className="text-right">CI hits</TableHead>
            <TableHead>CI hits on sandbox objects</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="w-10">
              <span className="sr-only">Fingerprint diff</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {branches.map((b) => {
            const reuse = b.sandboxWrites > 0 ? Math.min(1, b.ciHitsOnSandboxObjects / b.sandboxWrites) : null;
            const expandable = b.reuseAlert || (b.fingerprintDiff?.length ?? 0) > 0;
            const isOpen = open.has(b.branch);
            const panelId = `diff-${b.branch.replace(/[^a-zA-Z0-9_-]/gu, "-")}`;
            return (
              <Fragment key={b.branch}>
                <TableRow className={cn(b.reuseAlert && "bg-critical/[0.04]", expandable && "cursor-pointer")} onClick={expandable ? () => toggle(b.branch) : undefined}>
                  <TableCell className="py-2.5 font-mono text-xs">{b.branch}</TableCell>
                  <TableCell className="text-right text-sm tabular-nums">{formatCount(b.sandboxWrites)}</TableCell>
                  <TableCell className="text-right text-sm tabular-nums">{formatCount(b.ciReads)}</TableCell>
                  <TableCell className="text-right text-sm tabular-nums">{formatCount(b.ciHits)}</TableCell>
                  <TableCell>
                    {reuse === null ? (
                      <span className="text-muted-foreground text-xs">–</span>
                    ) : (
                      <div className="flex items-center gap-3">
                        <div className="h-1.5 w-24 overflow-hidden rounded-full bg-hit-track">
                          <div className={cn("h-full rounded-full", b.reuseAlert ? "bg-critical" : "bg-hit-own")} style={{ width: `${Math.max(reuse * 100, b.reuseAlert ? 0 : 2)}%` }} />
                        </div>
                        <span className="text-xs tabular-nums">
                          {formatCount(Math.min(b.ciHitsOnSandboxObjects, b.sandboxWrites))} · {formatPct(reuse, 0)}
                        </span>
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    <BranchStatus b={b} min={minWrites} />
                  </TableCell>
                  <TableCell>
                    {expandable && (
                      <button
                        aria-controls={panelId}
                        aria-expanded={isOpen}
                        aria-label={`${isOpen ? "Hide" : "Show"} the fingerprint diff for ${b.branch}`}
                        className="grid size-7 place-items-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggle(b.branch);
                        }}
                        type="button"
                      >
                        <ChevronDown className={cn("size-4 transition-transform", isOpen && "rotate-180")} />
                      </button>
                    )}
                  </TableCell>
                </TableRow>
                {expandable && isOpen && (
                  <TableRow className="hover:bg-transparent" id={panelId}>
                    <TableCell className="whitespace-normal bg-background/30 p-3 sm:px-4" colSpan={7}>
                      {/* The table scrolls sideways on phones; the diff stays in view. */}
                      <div className="sticky left-3 max-w-[calc(100vw-3.5rem)] sm:max-w-none">
                        {b.byProtocol && <ProtocolReuse byProtocol={b.byProtocol} />}
                        <FingerprintDiff diff={b.fingerprintDiff} />
                      </div>
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

export function RepoDetail({ data, backHref }: { data: RepoDetailResponse; backHref: string }) {
  const { owner, name } = splitRepo(data.repo, data.repoId);
  const storage = data.storage;
  const stored = storage ? storage.mainBytes + storage.ramaBytes : null;
  const protocolNames = data.protocols.map((p) => p.protocol);
  const maxProtocolBytes = Math.max(1, ...Object.values(storage?.byProtocol ?? {}).map((p) => p.bytes));
  // Only Turbo records the time a hit saves (x-artifact-duration).
  const timed = data.totals.timeSavedMs > 0 || protocolNames.includes("turbo");
  const estimate = storage?.source === "ae_estimate";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex flex-col gap-2">
          <a className="inline-flex w-fit items-center gap-1.5 rounded text-muted-foreground text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" href={backHref}>
            <ArrowLeft className="size-3.5" />
            All repositories
          </a>
          <h1 className="font-semibold text-2xl tracking-tight">
            {owner && <span className="font-normal text-muted-foreground">{owner}/</span>}
            {name}
          </h1>
        </div>
        <ProtocolTags protocols={protocolNames} />
      </div>

      <section aria-label="Repository totals" className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border lg:grid-cols-4">
        <Stat label="Time saved" value={timed ? formatDuration(data.totals.timeSavedMs) : "–"}>
          {timed ? (
            <Delta period={PERIOD[data.range]} value={data.delta.timeSavedMs} />
          ) : (
            <span className="block text-muted-foreground text-xs leading-snug">Only Turbo records it (x-artifact-duration)</span>
          )}
        </Stat>
        <Stat label="Hit rate" value={formatPct(data.hit.rate)}>
          <HitBar hit={data.hit} />
        </Stat>
        <Stat label="Sandbox → CI reuse" value={formatPct(data.reuse.rate)}>
          <span className={cn("text-xs", data.reuse.alerts > 0 ? "font-medium text-critical" : "text-muted-foreground")}>
            {data.reuse.alerts > 0
              ? `${data.reuse.alerts} branch${data.reuse.alerts > 1 ? "es" : ""} with a reuse alert`
              : `${formatCount(data.reuse.sandboxWrites)} sandbox objects`}
          </span>
        </Stat>
        <Stat label="R2 storage" value={stored === null ? "–" : formatBytes(stored)}>
          {storage && stored !== null ? (
            estimate ? (
              <span className="inline-flex items-center gap-1.5 text-muted-foreground text-xs">
                <EstimateBadge source={storage.source} />
                from bytes written, until the first R2 snapshot
              </span>
            ) : (
              <span className="text-muted-foreground text-xs tabular-nums">
                {formatPct(stored / ACTIONS_LIMIT, 0)} of a 10 GB Actions cache, kept out of it
              </span>
            )
          ) : (
            <span className="text-muted-foreground text-xs">{data.storageAvailable ? "No storage data yet" : "Needs a newer Worker"}</span>
          )}
        </Stat>
      </section>

      <Panel className="flex flex-col gap-3 p-0 sm:p-0">
        <div className="px-4 pt-4 sm:px-5 sm:pt-5">
          <SectionTitle
            hint={`Branch tier only. A reuse alert means the sandbox wrote at least ${data.reuseAlertMinWrites ?? "the minimum number of"} objects with one protocol and the branch's CI hit none of them, even if other protocols were reused: that protocol's cache keys differ between the sandbox and CI.`}
            title={`Branches · ${data.branches.length}`}
          />
        </div>
        <BranchTable branches={data.branches} minWrites={data.reuseAlertMinWrites} />
      </Panel>

      <div className="grid items-stretch gap-4 lg:grid-cols-[1.55fr_1fr]">
        <div className="flex min-w-0 flex-col gap-4">
          <Panel className="flex min-w-0 flex-col gap-3 p-0 sm:p-0">
            <div className="px-4 pt-4 sm:px-5 sm:pt-5">
              <SectionTitle hint="Counters per cache protocol in the selected range. Stored is what this repo keeps in R2 for that protocol." title="Protocols" />
            </div>
            <div className="overflow-x-auto">
              <Table className="min-w-[640px]">
                <TableHeader>
                  <TableRow className="text-xs hover:bg-transparent">
                    <TableHead>Protocol</TableHead>
                    <TableHead>Hit rate</TableHead>
                    <TableHead className="text-right">Hits</TableHead>
                    <TableHead className="text-right">From main</TableHead>
                    <TableHead className="text-right">Writes</TableHead>
                    <TableHead className="text-right">Served</TableHead>
                    <TableHead className="text-right">Time saved</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.protocols.map((p) => (
                    <TableRow key={p.protocol}>
                      <TableCell className="py-2.5">
                        <span className="inline-flex items-center gap-2 text-sm">
                          <ProtocolDot protocol={p.protocol} />
                          {protocolMeta(p.protocol).label}
                        </span>
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <HitBar className="w-16" hit={p.hit} />
                          <span className="text-xs tabular-nums">{formatPct(p.hit.rate)}</span>
                        </div>
                      </TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{formatCount(p.counters.hits)}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{formatCount(p.counters.hitsFromMain)}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{formatCount(p.counters.writes)}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{formatBytes(p.counters.bytesRead)}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">
                        {p.counters.timeSavedMs > 0 || p.protocol === "turbo" ? (
                          formatDuration(p.counters.timeSavedMs)
                        ) : (
                          <span className="text-muted-foreground">Turbo only</span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                  {data.protocols.length === 0 && (
                    <TableRow>
                      <TableCell className="py-6 text-center text-muted-foreground text-sm" colSpan={7}>
                        No traffic in this range.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          </Panel>

          <SavingsChart protocols={protocolNames} range={data.range} title="Savings over time" trend={data.trend} />
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <Panel className="flex flex-col gap-2">
            <SectionTitle hint="Tiers follow only from the verified identity: main is CI on main, main-ro is scheduled or manual runs, rama is a branch (its CI and its sandboxes)." title="Where reads come from" />
            <div className="divide-y">
              {TIER_ROWS.map((t) => (
                <SourceRow counters={data.byTier[t.key]} detail={t.detail} key={t.key} label={t.label} />
              ))}
            </div>
            <div className="divide-y border-t">
              {KIND_ROWS.map((k) => (
                <SourceRow counters={data.byKind[k.key]} detail={k.detail} key={k.key} label={k.label} />
              ))}
            </div>
            <div className="pt-1">
              <HitLegend hit={data.hit} />
            </div>
          </Panel>
          <Panel className="flex flex-1 flex-col gap-4">
            <SectionTitle
              hint={
                estimate
                  ? STORAGE_ESTIMATE_HINT
                  : storage?.source === "r2_snapshot"
                    ? "Objects in R2, from the Worker's storage cron: an exact listing of the bucket, every 6 hours. Branch prefixes expire after 7 days, main/ after 30."
                    : "Objects in R2, from /v1/stats/storage. Branch prefixes expire after 7 days, main/ after 30."
              }
              title="R2 storage"
            >
              <EstimateBadge source={storage?.source ?? null} />
            </SectionTitle>
            {storage && stored !== null ? (
              <>
                <div className="flex flex-col gap-2">
                  <div aria-hidden className="flex h-2 gap-0.5">
                    <span className="rounded-l-full bg-hit-own" style={{ width: `${(storage.mainBytes / stored) * 100}%` }} />
                    <span className="rounded-r-full bg-hit-main" style={{ width: `${(storage.ramaBytes / stored) * 100}%` }} />
                  </div>
                  <dl className="grid grid-cols-2 gap-3 text-xs">
                    <div>
                      <dt className="flex items-center gap-1.5 text-muted-foreground">
                        <span className="size-2 rounded-[2px] bg-hit-own" />
                        main/
                      </dt>
                      <dd className="mt-1 font-medium text-sm tabular-nums">{formatBytes(storage.mainBytes)}</dd>
                    </div>
                    <div>
                      <dt className="flex items-center gap-1.5 text-muted-foreground">
                        <span className="size-2 rounded-[2px] bg-hit-main" />
                        {/* The AE estimate can't count branches. */}
                        {estimate ? "ramas/" : `ramas/ · ${storage.activeBranches} branches`}
                      </dt>
                      <dd className="mt-1 font-medium text-sm tabular-nums">{formatBytes(storage.ramaBytes)}</dd>
                    </div>
                  </dl>
                </div>
                <ul className="flex flex-col gap-2.5 border-t pt-4">
                  {Object.entries(storage.byProtocol)
                    .sort(([, a], [, b]) => b.bytes - a.bytes)
                    .map(([p, v]) => (
                      <li className="grid grid-cols-[5.5rem_1fr_4.5rem] items-center gap-3 text-xs" key={p}>
                        <span className="inline-flex items-center gap-2">
                          <ProtocolDot protocol={p} />
                          {protocolMeta(p).label}
                        </span>
                        <span className="h-1.5 overflow-hidden rounded-full bg-hit-track">
                          <span className="block h-full rounded-full" style={{ width: `${(v.bytes / maxProtocolBytes) * 100}%`, background: protocolMeta(p).color }} />
                        </span>
                        <span className="text-right tabular-nums">{formatBytes(v.bytes)}</span>
                      </li>
                    ))}
                </ul>
                <p className="mt-auto text-muted-foreground text-xs tabular-nums">
                  {estimate
                    ? `${formatCount(storage.totalObjects)} writes over main/'s 30 days and ramas/'s 7.`
                    : `${formatCount(storage.totalObjects)} objects.`}{" "}
                  In GitHub's Actions cache this would use {formatPct(stored / ACTIONS_LIMIT, 0)} of the repo's 10 GB.
                </p>
              </>
            ) : (
              <div className="grid flex-1 place-items-center rounded-lg border border-dashed p-6 text-center text-muted-foreground text-sm">
                {data.storageAvailable ? "No storage snapshot yet." : "This Worker has no /v1/stats/storage. Deploy a newer ci-cache to see R2 usage per repo."}
              </div>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
