import { useCallback, useEffect, useState } from "react";

import type { SyncState } from "../../server/types.ts";
import { toastManager } from "@/components/ui/toast";
import { postSync, useResource, type OverviewResponse, type Range, type RepoDetailResponse } from "@/lib/api";
import { splitRepo } from "@/lib/format";
import { hrefFor, useRoute } from "@/lib/route";
import { cn } from "@/lib/utils";
import { AlertStrip, KpiStrip } from "./features/kpis";
import { ProtocolRadar } from "./features/protocol-radar";
import { RepoDetail } from "./features/repo-detail";
import { RepoTable } from "./features/repo-table";
import { SavingsChart } from "./features/savings-chart";
import { SetupPrompt } from "./features/setup-prompt";
import { EmptyState, OverviewSkeleton, PollErrorBanner, ServerErrorBanner } from "./features/states";
import { TopBar } from "./features/top-bar";

type Theme = "dark" | "light";

function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem("ci-cache-theme") === "light" ? "light" : "dark"));
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    localStorage.setItem("ci-cache-theme", theme);
  }, [theme]);
  return [theme, () => setTheme((t) => (t === "dark" ? "light" : "dark"))];
}

function Overview({ data, range }: { data: OverviewResponse; range: Range }) {
  const protocols = data.protocols.map((p) => p.protocol);
  return (
    <div className="flex flex-col gap-4">
      <AlertStrip alerts={data.alerts} hrefFor={(a) => hrefFor({ view: "repo", repoId: a.repoId, range })} />
      <KpiStrip
        costs={data.costs}
        delta={data.delta}
        hit={data.hit}
        range={range}
        reuse={data.reuse}
        storageAvailable={data.storageAvailable}
        timeSavedMs={data.totals.timeSavedMs}
      />
      <div className="grid gap-4 lg:grid-cols-[1.55fr_1fr]">
        <SavingsChart protocols={protocols} range={range} trend={data.trend} />
        <ProtocolRadar protocols={data.protocols} />
      </div>
      <RepoTable hrefFor={(repoId) => hrefFor({ view: "repo", repoId, range })} repos={data.repos} storageAvailable={data.storageAvailable} />
    </div>
  );
}

export function App() {
  const [route, navigate] = useRoute();
  const [theme, toggleTheme] = useTheme();
  const [promptOpen, setPromptOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const overview = useResource<OverviewResponse>(route.view === "overview" ? `/api/overview?range=${route.range}` : null);
  const detail = useResource<RepoDetailResponse>(route.view === "repo" ? `/api/repos/${route.repoId}?range=${route.range}` : null);
  const active = route.view === "overview" ? overview : detail;
  const sync: SyncState | null = active.data;

  const onSync = useCallback(async () => {
    setSyncing(true);
    try {
      const result = await postSync();
      if (result.ok) toastManager.add({ title: result.mode === "demo" ? "Demo data refreshed" : "Synced with the Worker", type: "success" });
      else toastManager.add({ title: "Poll failed", description: result.lastError ?? undefined, type: "error" });
    } catch (error) {
      toastManager.add({ title: "Couldn't sync", description: error instanceof Error ? error.message : undefined, type: "error" });
    } finally {
      setSyncing(false);
      active.reload();
    }
  }, [active]);

  const crumb =
    route.view === "repo" ? (detail.data ? splitRepo(detail.data.repo, detail.data.repoId).name : `#${route.repoId}`) : undefined;

  useEffect(() => {
    document.title = crumb ? `${crumb} · ci-cache` : "ci-cache";
  }, [crumb]);

  return (
    <div className="min-h-dvh">
      <TopBar
        crumb={crumb}
        homeHref={hrefFor({ view: "overview", range: route.range })}
        onOpenPrompt={() => setPromptOpen(true)}
        onRange={(range) => navigate({ ...route, range })}
        onSync={onSync}
        onTheme={toggleTheme}
        range={route.range}
        sync={sync}
        syncing={syncing}
        theme={theme}
      />
      <main className="mx-auto flex max-w-[1320px] flex-col gap-4 px-4 py-5 sm:px-6 sm:py-6">
        {active.error && <ServerErrorBanner hasData={active.data !== null} message={active.error.status === 404 ? "No snapshots for this repository" : active.error.message} onRetry={active.reload} />}
        {sync && <PollErrorBanner onRetry={onSync} retrying={syncing} sync={sync} />}

        <div className={cn("transition-opacity", active.refreshing && active.data && "opacity-70")}>
          {route.view === "overview" ? (
            overview.data ? (
              overview.data.hasData ? (
                <Overview data={overview.data} range={route.range} />
              ) : (
                <EmptyState onSync={onSync} sync={overview.data} syncing={syncing} />
              )
            ) : (
              !overview.error && <OverviewSkeleton />
            )
          ) : detail.data ? (
            <RepoDetail backHref={hrefFor({ view: "overview", range: route.range })} data={detail.data} />
          ) : (
            !detail.error && <OverviewSkeleton />
          )}
        </div>
      </main>
      <SetupPrompt onOpenChange={setPromptOpen} open={promptOpen} />
    </div>
  );
}
