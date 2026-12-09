// A fake Worker for the tests: answers /v1/stats* like openapi.yaml, as a legacy Worker
// (turbo + sccache, no storage, no diffs) or a newer one (go, archive, storage, diffs).

export const SECRET_URL = "https://ci-cache-secret-host.example.workers.dev";
export const SECRET_KEY = "rk_test_0123456789abcdefSECRET";

const counters = (scale: number) => ({
  requests: 130 * scale,
  hits: 90 * scale,
  hitsFromMain: 30 * scale,
  misses: 10 * scale,
  writes: 30 * scale,
  bytesRead: 9e8 * scale,
  bytesWritten: 3e8 * scale,
  timeSavedMs: 60_000 * scale,
  hitRate: 0.9,
});

export interface FakeWorkerOptions {
  legacy?: boolean;
  /** Status for every request (simulates a rejected key or an outage). */
  status?: number;
  /** Throw like fetch does when the host can't be resolved. */
  networkError?: boolean;
  /** /v1/stats/storage's `source`: the cron's R2 listing (default) or the AE estimate before it. */
  storageSource?: "r2_snapshot" | "ae_estimate";
}

const branchProtocol = (sandboxWrites: number, ciReads: number, ciHits: number, ciHitsOnSandboxObjects: number, reuseAlert: boolean) => ({
  sandboxWrites,
  ciReads,
  ciHits,
  ciHitsOnSandboxObjects,
  reuseAlert,
});

const storageRepo = (repoId: number, repo: string | null, main: number, rama: number, branches: number, byProtocol: Record<string, unknown>) => ({
  repoId,
  repo,
  totalBytes: main + rama,
  totalObjects: Math.round((main + rama) / 1e7),
  main: { bytes: main, objects: Math.round(main / 1e7) },
  rama: { bytes: rama, objects: Math.round(rama / 1e7), branches },
  activeBranches: branches,
  byProtocol,
});

export function fakeWorker(options: FakeWorkerOptions = {}) {
  const requests: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push(url.pathname + url.search);
    if (options.networkError) {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${url.hostname}`), { code: "ENOTFOUND" }),
      });
    }
    const auth = new Headers(init?.headers).get("authorization");
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (auth !== `Bearer ${SECRET_KEY}`) return json({ code: "unauthorized", message: "Missing or invalid token" }, 401);
    if (options.status) return json({ code: "error", message: "Nope" }, options.status);

    const estimate = options.storageSource === "ae_estimate";
    const range = url.searchParams.get("range") ?? "7d";
    const scale = { "1h": 0.05, "24h": 1, "7d": 7, "30d": 30 }[range] ?? 1;
    // Only Turbo records a duration (x-artifact-duration): all of the totals' time saved is Turbo's.
    const turbo = (share: number) => ({ ...counters(scale * share), timeSavedMs: counters(scale).timeSavedMs });
    const untimed = (share: number) => ({ ...counters(scale * share), timeSavedMs: 0 });
    const protocols = options.legacy
      ? { turbo: turbo(0.4), sccache: untimed(0.6) }
      : { turbo: turbo(0.3), sccache: untimed(0.4), go: untimed(0.2), archive: untimed(0.1) };

    switch (url.pathname) {
      case "/v1/stats/repos":
        return json({
          range,
          generatedAt: new Date().toISOString(),
          reuseAlertMinWrites: 20,
          repos: [
            { repoId: 11, repo: "acme/widgets", lastSeenAt: new Date().toISOString(), totals: counters(scale), reuseAlerts: 1 },
            { repoId: 22, repo: null, lastSeenAt: null, totals: counters(scale / 2), reuseAlerts: 0 },
          ],
        });
      case "/v1/stats":
        return json({
          repoId: Number(url.searchParams.get("repo")),
          range,
          generatedAt: new Date().toISOString(),
          totals: counters(scale),
          byTier: { main: counters(scale * 0.3), "main-ro": counters(scale * 0.1), rama: counters(scale * 0.6) },
          byKind: { ci: counters(scale * 0.7), sandbox: counters(scale * 0.3) },
          byProtocol: protocols,
        });
      case "/v1/stats/branches": {
        const repoId = Number(url.searchParams.get("repo"));
        const meta = { repoId, range, generatedAt: new Date().toISOString(), reuseAlertMinWrites: 20 };
        if (options.legacy) {
          // main's Worker: no per-protocol breakdown, and an alert means CI hit none of the branch's objects.
          return json({
            ...meta,
            branches: [
              { branch: "feat/alert", sandboxWrites: 40, ciReads: 50, ciHits: 20, ciHitsOnSandboxObjects: 0, reuseAlert: true },
              { branch: "feat/fine", sandboxWrites: 100, ciReads: 120, ciHits: 115, ciHitsOnSandboxObjects: 90, reuseAlert: false },
            ],
          });
        }
        // src/stats/queries.ts: totals summed over protocols, alerts per protocol, the branch's
        // alert if any protocol alerts. Here sccache's 200 objects were never reused, archive's 4 were.
        return json({
          ...meta,
          branches: [
            {
              branch: "feat/alert",
              sandboxWrites: 204,
              ciReads: 250,
              ciHits: 120,
              ciHitsOnSandboxObjects: 4,
              reuseAlert: true,
              byProtocol: {
                turbo: branchProtocol(0, 0, 0, 0, false),
                sccache: branchProtocol(200, 230, 100, 0, true),
                go: branchProtocol(0, 0, 0, 0, false),
                archive: branchProtocol(4, 20, 20, 4, false),
              },
              fingerprintDiff: [{ class: "KEY", item: "env|RUSTFLAGS", sandbox: "(missing)", ci: "-D warnings" }],
            },
            {
              branch: "feat/fine",
              sandboxWrites: 100,
              ciReads: 120,
              ciHits: 115,
              ciHitsOnSandboxObjects: 90,
              reuseAlert: false,
              byProtocol: {
                turbo: branchProtocol(100, 120, 115, 90, false),
                sccache: branchProtocol(0, 0, 0, 0, false),
                go: branchProtocol(0, 0, 0, 0, false),
                archive: branchProtocol(0, 0, 0, 0, false),
              },
              fingerprintDiff: null,
            },
          ],
        });
      }
      case "/v1/stats/storage":
        if (options.legacy) return json({ code: "not_found", message: "Not found" }, 404);
        return json({
          generatedAt: new Date().toISOString(),
          source: options.storageSource ?? "r2_snapshot",
          bucketBilledBytes: null,
          pruned: { keys: 0, blobs: 0, bytes: 0 },
          // StorageRepoStats (src/storage/maintenance.ts). The AE estimate can't count branches.
          repos: [
            storageRepo(11, "acme/widgets", 8e9, 2e9, estimate ? 0 : 2, { go: { bytes: 1e9, objects: 9 } }),
            storageRepo(22, null, 1e9, 1e9, estimate ? 0 : 1, {}),
          ],
        });
      default:
        return json({ code: "not_found", message: "Not found" }, 404);
    }
  };
  return { fetch: fetchImpl, requests };
}
