# ci-cache dashboard

A small local dashboard for a ci-cache Worker: time saved, hit rates, sandbox → CI reuse,
R2 storage and what it costs, per repository and per branch, with the fingerprint diff
behind every reuse alert. It's a separate app that reads the Worker's read-only stats API
([`../openapi.yaml`](../openapi.yaml)). The Worker stays API-only: no UI, no cookies, no
login.

![Overview](docs/overview.png)

| Repo detail with a fingerprint diff | Setup agent prompt |
| --- | --- |
| ![Repo detail](docs/repo-detail.png) | ![Setup agent prompt](docs/setup-prompt.png) |

## Quickstart

Node 24 or later, pnpm 12.

```sh
cd dashboard
pnpm install
pnpm build

# Look around with 14 days of sample data (5 repos, 4 protocols, one reuse alert):
pnpm start:demo                # or DEMO_MODE=1 pnpm start

# Against your Worker:
export CI_CACHE_URL=https://ci-cache.<subdomain>.workers.dev
export CI_CACHE_STATS_KEY=rk_…
pnpm start                     # http://127.0.0.1:4280
```

The stats key is an `rk_` key from the Worker's `STATS_KEYS`. Mint one from the repo root
with `node scripts/new-key.mjs stats dashboard` and merge its hash into `STATS_KEYS`. A key
limited to some `repoIds` makes the dashboard show only those repos. `/v1/stats` also needs
`CF_ACCOUNT_ID` and `CF_API_TOKEN` on the Worker (`bootstrap.sh --with-stats`).

**Development.** `pnpm dev` runs the API server (restarted on change) and Vite with HMR on
http://localhost:5173, which proxies `/api` to it. `pnpm dev:demo` does the same with demo
data.

**Docker.**

```sh
docker build -t ci-cache-dashboard dashboard
docker run --rm -p 4280:4280 -e DEMO_MODE=1 ci-cache-dashboard
docker run --rm -p 4280:4280 -e CI_CACHE_URL -e CI_CACHE_STATS_KEY \
  -v ci-cache-dashboard:/app/data ci-cache-dashboard
```

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `CI_CACHE_URL` | | The Worker's URL. Server-side only. |
| `CI_CACHE_STATS_KEY` | | An `rk_` stats key. Server-side only. |
| `DEMO_MODE` | | `1` (or `--demo`) seeds sample data instead of polling. |
| `POLL_INTERVAL_SECONDS` | `300` | How often to poll the Worker (minimum 30). |
| `PORT` | `4280` | |
| `HOST` | `127.0.0.1` | The dashboard has no login, so it listens on loopback only. The Docker image sets `0.0.0.0`. |
| `DB_PATH` | `data/dashboard.sqlite` | `data/demo.sqlite` in demo mode, so sample data never mixes with real snapshots. |

## How it works

```
Worker /v1/stats*  ──rk_ key──▶  poller (server/poller.ts)  ──▶  SQLite (node:sqlite)
                                                                     │
browser  ◀── /api/overview, /api/repos/:id, POST /api/sync ── server/api.ts
```

**Polling.** At startup, then every `POLL_INTERVAL_SECONDS`, and when you press Refresh
(`POST /api/sync`), the server asks the Worker for:

- `GET /v1/stats/repos?range=` for `1h`, `24h`, `7d` and `30d`;
- `GET /v1/stats?repo=&range=` for every repo in each range;
- `GET /v1/stats/branches?repo=&range=&includeDiff=true` for `24h`, `7d` and `30d`;
- `GET /v1/stats/storage`.

A poll is written in one transaction, so a page never shows half of one.

**Tables** ([`server/db.ts`](server/db.ts)):

- `snapshots`: one counter set per answer. Dimensions the Worker doesn't cross are stored as
  `all`. A `byTier` row has `protocol = 'all'`, a `byProtocol` row has `tier = 'all'`, and
  the totals row is `all` everywhere.
- `storage_snapshots`, `branch_snapshots` (with the per-protocol reuse and the fingerprint
  diff as JSON), and `sync_runs` (when, whether it worked, the error).

**KPIs vs trend.** The KPI strip shows the Worker's own aggregate for the selected range,
taken from the latest poll. The savings chart is built from history: for each hour (`24h`
view) or UTC day (`7d`, `30d`), the last poll of a `1h` or `24h` window. Deltas compare
those buckets with the previous period of the same length, and appear only once that period
is fully recorded.

**Retention.** `7d`/`30d` snapshots, branches and storage keep only their latest poll. `1h`
snapshots keep one poll per hour for 48 h; `24h` snapshots keep one poll per day for 62 days.

**Estimates** ([`server/metrics.ts`](server/metrics.ts)):

- *S3 egress avoided*: bytes served × $0.09/GB, projected to 30 days. R2 has no egress fee.
- *R2 cost*: storage past the free 10 GB at $0.015/GB-month, plus Class A writes past
  1 M/month ($4.50/M) and Class B reads past 10 M/month ($0.36/M). A branch-tier miss reads
  two prefixes, so the reads are a floor.
- *Actions cache*: the R2 bytes as a share of GitHub's 10 GB per-repository cache limit,
  which ci-cache keeps free.
- *Time saved* is Turbo's only: the Worker stores each artifact's `x-artifact-duration` and
  adds it up on hits. sccache, Go and archive requests carry no duration, so their savings
  show in the hit rate and in data served, not in time.
- *R2 storage* is exact when `/v1/stats/storage` answers `source: "r2_snapshot"` (the
  Worker's 6-hourly storage cron). Before the cron's first run it answers `"ae_estimate"`:
  Analytics Engine write bytes over each tier's lifecycle window, shown with an *Estimate*
  badge.

## Older and newer Workers

The parser ([`server/parse.ts`](server/parse.ts)) takes every field as optional:

| The Worker | The dashboard |
| --- | --- |
| `byProtocol` with only `turbo` and `sccache` (current `main`) | Shows the protocols that exist. `go`, `archive` and any future protocol appear when reported. |
| `/v1/stats/storage` answers 404 | Not an error: storage panels say they need a newer Worker. |
| No `fingerprintDiff` on branches | The alert row explains how to diff by hand with `scripts/fingerprint-diff.sh`. |
| No per-branch `byProtocol` | Per-protocol reuse shows `–`, and an alert says CI hit none of the branch's objects, which is what that Worker's alert means. |

Newer fields, as read: per branch `byProtocol: { <protocol>: { sandboxWrites, ciReads,
ciHits, ciHitsOnSandboxObjects, reuseAlert } }` and `fingerprintDiff`. Alerts are per
protocol: a branch whose archives were reused but whose sccache objects weren't names
sccache. The diff can be `fingerprint-diff.sh`'s
`FP_FORMAT=tsv` lines (`class⇥item⇥sandbox⇥ci`), `{ class, item, sandbox, ci }` objects, or
`item: sandbox=… ci=…` strings. `/v1/stats/storage` is read as `{ source, bucketBilledBytes, repos: [{ repoId, repo,
totalObjects, main: { bytes, objects }, rama: { bytes, objects, branches }, activeBranches,
byProtocol: { <p>: { bytes, objects } } }] }`, with flat `mainBytes`/`ramaBytes` also
accepted. The `source` is stored with each repo's row.

## Security

- `CI_CACHE_URL` and `CI_CACHE_STATS_KEY` stay in the server process. They are never logged,
  stored in SQLite, or sent to the browser.
- Poll errors are stored as `GET <path> answered <status>` or `failed (<code>)`, without the
  host. Node's DNS errors carry the hostname, so only the error code is kept.
- The tests check that no API response or header contains the key, an `rk_` prefix, or the
  Worker's host, including after a rejected key and an unreachable Worker.
- The page loads only its own bundle under a strict CSP (`script-src 'self'`, no CDN, no
  inline scripts). API answers are `no-store`. The server listens on loopback by default.

## Development

```sh
pnpm check          # typecheck (server + web) + oxlint + node --test + vite build
pnpm test           # server tests: schema, ingestion, legacy vs new payloads, costs, empty/error states, no key leaks
pnpm screenshots    # needs a build: drives the demo with headless Chrome, writes docs/*.png,
                    # and checks the unconfigured, unreachable-Worker and server-gone states
```

The server runs TypeScript directly (Node 24 type stripping), so it has no build step. The
web app is React 19, Vite, Tailwind CSS v4, [coss ui](https://coss.com/ui) primitives
(Base UI) and [Bklit charts](https://bklit.com/charts). The components are copied into
`web/src/components/{ui,charts}`, shadcn-style, so they're ours to change. Two were edited:
`radar-labels.tsx` anchors side labels away from the chart, and the theme tokens live in
`web/src/styles.css`.

To add more: `pnpm dlx shadcn@latest add @coss/<name>` lands in `web/src/components/ui`.
`@bklit/<name>` writes to a fixed `components/charts/` at the dashboard root, so move the
new files into `web/src/components/charts/` afterwards.

Protocol colours follow a fixed order (turbo, sccache, go, archive), checked for colour
vision deficiencies in light and dark mode. The radar emphasizes one protocol at a time,
because four overlapping polygons can't stay distinguishable for every reader. The table
next to it carries every value.
