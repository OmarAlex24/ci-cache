import { CloudOff, DatabaseZap, RotateCw, TriangleAlert } from "lucide-react";

import type { SyncState } from "../../../server/types.ts";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { formatRelative } from "@/lib/format";

export function OverviewSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading" className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-2 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div className="flex flex-col gap-3 bg-card p-5" key={i}>
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-7 w-28" />
            <Skeleton className="h-3 w-40" />
          </div>
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-[1.55fr_1fr]">
        <Skeleton className="h-[360px] rounded-xl" />
        <Skeleton className="h-[360px] rounded-xl" />
      </div>
      <Skeleton className="h-[280px] rounded-xl" />
    </div>
  );
}

/** The dashboard server can't be reached (stopped, offline): keep what's on screen, offer a retry. */
export function ServerErrorBanner({ message, onRetry, hasData }: { message: string; onRetry: () => void; hasData: boolean }) {
  return (
    <Alert variant="error">
      <CloudOff />
      <AlertTitle>{message}</AlertTitle>
      <AlertDescription>
        {hasData ? "Showing the last data it sent. " : ""}Check that <code className="text-xs">pnpm start</code> is still running and that you're online.
      </AlertDescription>
      <AlertAction>
        <Button onClick={onRetry} size="sm" variant="outline">
          <RotateCw />
          Retry
        </Button>
      </AlertAction>
    </Alert>
  );
}

/** The last poll of the Worker failed: the data is from the last good poll. */
export function PollErrorBanner({ sync, onRetry, retrying }: { sync: SyncState; onRetry: () => void; retrying: boolean }) {
  if (!sync.lastError) return null;
  return (
    <Alert variant="warning">
      <TriangleAlert />
      <AlertTitle>The last poll of the Worker failed</AlertTitle>
      <AlertDescription>
        <span className="font-mono text-xs">{sync.lastError}</span>
        <span>{sync.lastSyncedAt ? `Showing snapshots from the last good poll, ${formatRelative(sync.lastSyncedAt)}.` : "No poll has succeeded yet."}</span>
      </AlertDescription>
      <AlertAction>
        <Button disabled={retrying} onClick={onRetry} size="sm" variant="outline">
          <RotateCw className={retrying ? "animate-spin" : undefined} />
          Retry now
        </Button>
      </AlertAction>
    </Alert>
  );
}

const SETUP = `export CI_CACHE_URL=https://ci-cache.<subdomain>.workers.dev
export CI_CACHE_STATS_KEY=rk_…   # node scripts/new-key.mjs stats dashboard
pnpm start`;

export function EmptyState({ sync, onSync, syncing }: { sync: SyncState; onSync: () => void; syncing: boolean }) {
  const waiting = sync.configured;
  return (
    <Empty className="rounded-xl border border-dashed bg-card/40 py-16">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <DatabaseZap />
        </EmptyMedia>
        <EmptyTitle>{waiting ? "No snapshots yet" : "Connect the dashboard to your Worker"}</EmptyTitle>
        <EmptyDescription>
          {waiting
            ? sync.lastError
              ? "The Worker hasn't answered a poll yet. Fix the error above, then poll again."
              : "The first poll runs at startup. If the Worker had no cache traffic in this range, there's nothing to show yet."
            : "The server polls the Worker's read-only stats API with a stats key. Both stay on the server: the browser never sees them."}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="max-w-xl">
        {waiting ? (
          <Button disabled={syncing} onClick={onSync} variant="outline">
            <RotateCw className={syncing ? "animate-spin" : undefined} />
            Poll now
          </Button>
        ) : (
          <div className="flex w-full flex-col gap-3 text-left">
            <pre className="overflow-x-auto rounded-lg border bg-background/70 p-3.5 text-xs leading-relaxed">{SETUP}</pre>
            <p className="text-center text-muted-foreground text-xs">
              Mint the key from a ci-cache checkout and add its hash to <code>STATS_KEYS</code>. To look around first:{" "}
              <code className="text-foreground">pnpm start:demo</code>.
            </p>
          </div>
        )}
      </EmptyContent>
    </Empty>
  );
}
