import { useCallback, useEffect, useRef, useState } from "react";

import type { OverviewResponse, Range, RepoDetailResponse, SyncResponse } from "../../../server/types.ts";

export type { OverviewResponse, RepoDetailResponse, Range };

export class ApiError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null) {
    super(message);
    this.status = status;
  }
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "application/json" }, ...(signal ? { signal } : {}) });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError("Can't reach the dashboard server", null);
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string } | null;
    throw new ApiError(body?.message ?? `The dashboard server answered ${res.status}`, res.status);
  }
  return (await res.json()) as T;
}

export interface Resource<T> {
  data: T | null;
  error: ApiError | null;
  /** True only before the first answer; refetches keep showing the previous data. */
  loading: boolean;
  refreshing: boolean;
  reload: () => void;
}

const REFRESH_MS = 60_000;

/** Fetches `url`, refetches every minute and on reload(); keeps the last good answer on error. */
export function useResource<T>(url: string | null): Resource<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [tick, setTick] = useState(0);
  const lastUrl = useRef<string | null>(null);

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    // A new URL (another range or repo) is a fresh load, not a refresh of the old data.
    if (lastUrl.current !== url) setData(null);
    lastUrl.current = url;
    setRefreshing(true);
    getJson<T>(url, controller.signal)
      .then((body) => {
        setData(body);
        setError(null);
      })
      .catch((e: unknown) => {
        if (e instanceof DOMException && e.name === "AbortError") return;
        setError(e instanceof ApiError ? e : new ApiError("Unexpected answer from the dashboard server", null));
      })
      .finally(() => {
        if (!controller.signal.aborted) setRefreshing(false);
      });
    return () => controller.abort();
  }, [url, tick]);

  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), REFRESH_MS);
    return () => clearInterval(id);
  }, []);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading: data === null && error === null, refreshing, reload };
}

export async function postSync(): Promise<SyncResponse> {
  let res: Response;
  try {
    res = await fetch("/api/sync", { method: "POST", headers: { accept: "application/json" } });
  } catch {
    throw new ApiError("Can't reach the dashboard server", null);
  }
  const body = (await res.json().catch(() => null)) as SyncResponse | null;
  if (!body) throw new ApiError(`The dashboard server answered ${res.status}`, res.status);
  return body;
}
