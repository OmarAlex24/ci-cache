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
}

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

    const range = url.searchParams.get("range") ?? "7d";
    const scale = { "1h": 0.05, "24h": 1, "7d": 7, "30d": 30 }[range] ?? 1;
    const protocols = options.legacy
      ? { turbo: counters(scale * 0.4), sccache: counters(scale * 0.6) }
      : { turbo: counters(scale * 0.3), sccache: counters(scale * 0.4), go: counters(scale * 0.2), archive: counters(scale * 0.1) };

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
        const alert = { branch: "feat/alert", sandboxWrites: 40, ciReads: 50, ciHits: 20, ciHitsOnSandboxObjects: 0, reuseAlert: true };
        const fine = { branch: "feat/fine", sandboxWrites: 100, ciReads: 120, ciHits: 115, ciHitsOnSandboxObjects: 90, reuseAlert: false };
        const extra = options.legacy
          ? {}
          : {
              byProtocol: { go: { sandboxWrites: 40, ciHitsOnSandboxObjects: 0 } },
              fingerprintDiff: ["KEY\tgo|go\tgo1.23.4\tgo1.27.4"],
            };
        return json({
          repoId: Number(url.searchParams.get("repo")),
          range,
          generatedAt: new Date().toISOString(),
          reuseAlertMinWrites: 20,
          branches: [{ ...alert, ...extra }, fine],
        });
      }
      case "/v1/stats/storage":
        if (options.legacy) return json({ code: "not_found", message: "Not found" }, 404);
        return json({
          generatedAt: new Date().toISOString(),
          bucketBilledBytes: 12e9,
          repos: [
            { repoId: 11, repo: "acme/widgets", mainBytes: 8e9, ramaBytes: 2e9, totalObjects: 900, activeBranches: 2, byProtocol: { go: { bytes: 1e9, objects: 9 } } },
            { repoId: 22, repo: null, mainBytes: 1e9, ramaBytes: 1e9, totalObjects: 100, activeBranches: 1, byProtocol: {} },
          ],
        });
      default:
        return json({ code: "not_found", message: "Not found" }, 404);
    }
  };
  return { fetch: fetchImpl, requests };
}
