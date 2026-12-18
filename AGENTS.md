# AGENTS.md

ci-cache is a Cloudflare Worker (Hono) on R2 that serves a Turbo remote cache
(`/v8/artifacts`), an sccache WebDAV backend (`/dav/`), the Go build cache (`/v1/go/` for
`GOCACHEPROG`) and portable archives (`/v1/archive/` for `cache/action.yml`) per repository.
A `main/` tier is written only by CI on main, and per-branch tiers are written by agents' sandboxes (`sk_` keys, any provider)
and by PR CI (GitHub OIDC). Metrics are a read-only JSON API (`/v1/stats*`, `rk_` keys,
[`openapi.yaml`](openapi.yaml)). The details are in [`README.md`](README.md).

## Deploy your own instance

0. A Cloudflare account with R2 enabled (dashboard, once; it needs a payment method on file)
   and a workers.dev subdomain, or a zone for `--domain`: README "Before you start:
   Cloudflare". `bootstrap.sh` checks both before changing anything and says what's missing.
1. `pnpm install && pnpm wrangler login` (or `CLOUDFLARE_API_TOKEN`; with several accounts,
   `CLOUDFLARE_ACCOUNT_ID`).
2. `bash scripts/bootstrap.sh --allowed-owners <owner[,owner]> --dry-run` (needs no wrangler
   and no login): read the commands, then run it without `--dry-run`. Add
   `--location weur|enam|wnam|apac|…` (next to whoever compiles; only for a new bucket),
   `--domain <host>` to serve it on your own hostname instead of workers.dev (also activates
   `caches.default` edge caching, which `.workers.dev` skips), and `--with-stats` with
   `CF_ACCOUNT_ID` and `CF_API_TOKEN` in the environment if you want `/v1/stats`. For
   multi-region production latency, also enable **R2 Local Uploads**
   (`pnpm wrangler r2 bucket local-uploads enable <bucket>`). Note the Worker name it prints:
   reruns take `--name <it>`.
3. Save the printed URL as the GitHub Actions **secret** `CI_CACHE_URL` (repo or org) and,
   if you use sandboxes, as `CI_CACHE_URL` in their environment. Done.

## Connect a repo

1. `gh secret set CI_CACHE_URL --repo <owner/repo>`; the owner must be in the Worker's
   `ALLOWED_OWNERS`.
2. In the workflow: `permissions: id-token: write`, toolchain setup (`pnpm/action-setup`,
   `actions/setup-node`, `actions/setup-go`, Rust toolchain rename) **before** `ci-cache/setup`
   so fingerprints see real versions, `setup` with `continue-on-error: true` (and
   `Swatinem/rust-cache` **after** `setup`), the build in
   `${{ steps.cache.outputs.workdir || github.workspace }}`, and the `report` step last with
   `if: always()` and `continue-on-error: true` (example below).
3. Sandboxes (optional, any provider): `skill/ci-cache/scripts/mint-sandbox-key.sh
   <owner/repo> [label]` (one key per label, never printed; or `node scripts/new-key.mjs
   sandbox <repoId> <owner/repo> <label>` where nobody reads the terminal), merge the hash
   entry into `SANDBOX_KEYS` (`pnpm wrangler secret put SANDBOX_KEYS --name <worker>`: it
   replaces the whole map), give the sandbox `CI_CACHE_URL` and `CI_CACHE_SANDBOX_KEY`, and
   install the client with `scripts/install-sandbox.sh` (pinned by ref, SHA-256 checked;
   README "Sandboxes"). In Boat, `skill/ci-cache/scripts/connect-sandbox.sh` does all of it.
   The agent runs `bash ~/.ci-cache/ci-cache-env.sh && source ~/.ci-cache.env` once on its
   branch; a launcher that can set `BASH_ENV=$HOME/.ci-cache/ci-cache-hook.sh` covers later
   shells, otherwise they source `~/.ci-cache.env` manually. If the sandbox clones elsewhere
   than `/home/user/<repo>`, set the action's `workdir-path` to that path.
4. Verify: the setup log says `ci-cache: session rama` on a PR, the job summary has the
   ci-cache table, and the second run on the same branch shows hits in every enabled protocol.

**No hits?** In this order:
- `ci-cache cache key mismatch` warnings and the "sandbox vs CI fingerprint" table in the job
  summary: each row is an input (`RUSTFLAGS`, toolchain, path, `CARGO_HOME`…) that differs
  between the sandbox and CI. Align them.
- The report table: the sccache hit rate, Turbo tasks from cache, and the fingerprint row
  (`no sandbox fingerprint for this branch` means the sandbox didn't run `ci-cache-env.sh` on
  that branch, or `cache-fingerprint.sh` isn't next to it).
- `GET /v1/stats/branches?repo=<repoId>&includeDiff=true` with an `rk_` key: `reuseAlert: true`
  means a non-main branch protocol wrote >= N, CI read it (`ciReads > 0`), and reused none of it;
  check `partialReuseAlert`, `reuseStatus`, `orphans`, and the redacted fingerprint diff.
- `GET /v1/stats/timeseries?repo=<repoId>&range=7d` reports hourly/daily `hitRate`, `avgR2Ms`,
  `p95R2Ms` and active `colos` (plus `X-CI-Cache-Colo` on `POST /v1/session`).
- In sandboxes, run `bash ~/.ci-cache/ci-cache-check.sh [--strict] [--upload-turbo]` to verify
  session health, static `turbo.json`/Rust/Go hygiene, live parity vs CI, and upload a sanitized
  Turbo digest for cross-side miss attribution in `report@v1`.
- `GET /v1/stats/storage` reports exact R2 bytes/objects from the six-hour cron, or the AE
  estimate before its first snapshot.
- The tier: `main-ro` (schedule, dispatch) never writes; fork PRs get no OIDC token.

## Layout

| Path | What lives there |
| --- | --- |
| `src/app.ts` | Hono app: mounts every route module, error handler |
| `src/session/` | `POST /v1/session`: OIDC verification, `sk_` keys, the tier policy (`policy.ts`), HMAC session tokens, `requireSession` |
| `src/turbo/`, `src/dav/`, `src/go/`, `src/archive/` | the four cache protocols |
| `src/ratelimit.ts` | per-IP rate limit on requests without a valid credential (`BAD_CREDENTIAL_LIMITER`); valid credentials never reach it |
| `src/storage/tiers.ts` | tier → R2 read/write prefixes (`main/…`, `ramas/…`), including where fingerprints live |
| `src/fingerprint/` | `PUT`/`GET /v1/fingerprint` and `/v1/fingerprint/turbo`: cache fingerprints and sanitized Turbo run digests |
| `src/metrics/record.ts` | one Analytics Engine data point per cache request (`blob1..blob10`, `double1..double5`; `blob1..8`/`double1..2` fixed) |
| `src/stats/` | `/v1/stats`, `/v1/stats/branches` (`includeDiff`, `orphans`), `/v1/stats/timeseries`, `/v1/stats/repos`, `/v1/stats/storage` |
| `src/storage/maintenance.ts` | six-hour cron: cursor-resumable R2 inventory, exact storage snapshot in `main/0/`, archive generation pruning |
| `setup/` | the composite GitHub Action (`action.yml` + `setup.sh` + `fingerprint-compare.sh`) |
| `report/` | the report action (`action.yml` + `report.sh`): job summary table, per-task Turbo breakdown, late-job toolchain drift check, cross-side Turbo miss attribution |
| `cache/` | the portable archive restore/save action (`action.yml` + `lib/`) |
| `prune/` | the GitHub Actions cache cleanup action (`action.yml` + `prune.sh`) |
| `scripts/` | `bootstrap.sh` (deploy your own instance), `ci-cache-env.sh` (per-checkout/worktree sandbox sessions + `main-ro` + stacked `--base`), `ci-cache-hook.sh` (fast-path silent `BASH_ENV` loader), `ci-cache-check.sh` (doctor CLI + `--upload-turbo`), `install-sandbox.sh` (installs them, SHA-256 checked; `--check-sums` after changing a file it installs), `cache-fingerprint.sh`, `fingerprint-diff.sh` and `job-durations.sh` (the skill keeps identical copies), `new-key.mjs`, `mint-session.mjs`, `e2e/` |
| `test/` | vitest in the Workers runtime (`@cloudflare/vitest-pool-workers`) |
| `skill/ci-cache/` | Claude Code skill that onboards other repos onto this engine; a plugin (`.claude-plugin/plugin.json`) listed by the repo's marketplace (`.claude-plugin/marketplace.json`; `claude plugin validate .`) |
| `openapi.yaml` | the API contract; keep it in sync with `src/` |

## Commands

```sh
pnpm install
cp .dev.vars.example .dev.vars   # once; e2e needs a SESSION_SECRET in it
pnpm check                       # typecheck + oxlint + vitest
pnpm e2e                         # real turbo, sccache, ci-cache-env.sh and setup.sh against wrangler dev
pnpm lint:openapi                # redocly lint of openapi.yaml
pnpm lint:sh                     # shellcheck of the client scripts + the installer's SHA-256 sums
```

Never run `pnpm run deploy`, `scripts/bootstrap.sh` (without `--dry-run`), `wrangler secret
put` or `wrangler r2 …` against a real account unless the owner asks for it: they write to
production. `pnpm e2e:bootstrap` tests the bootstrap with a fake `wrangler`.

## Invariants (do not break)

- **The client never picks its tier.** The tier follows only from the verified identity
  (`src/session/policy.ts`). No request field, header or query parameter may choose or
  upgrade it.
- **`main/` is written only by CI on main**: an OIDC token whose event is in
  `MAIN_WRITE_EVENTS` on a ref in `MAIN_REFS`. Sandbox keys never write to `main/` (on
  `MAIN_REFS`, `SANDBOX_MAIN_READONLY` narrows them to read-only `main-ro`); `main-ro` never writes.
- **Analytics Engine column order is fixed.** `blob1..blob8` and `double1..double2` keep
  their exact meaning and order; new telemetry is strictly additive (`blob9..blob10`,
  `double3..double5`) so 90-day historical rows stay valid.
- **Wire values are fixed.** The branch tier's wire value is `rama`, its R2 prefix is
  `ramas/`, its lifecycle rule is `ramas-7d`, and the SQL filters on `'rama'`. The action's
  input and output names and every env var name (`TURBO_*`, `SCCACHE_WEBDAV_*`,
  `CI_CACHE_*`) are part of the contract too. Renaming any of them orphans stored objects or
  breaks existing clients.
- **Tokens and keys are never logged**: not session tokens, `sk_`, `rk_`, OIDC tokens nor
  `SESSION_SECRET`. Not in Worker errors, scripts, tests' output, PRs or commits. Errors are
  generic JSON. Cache fingerprints are uploaded, so `cache-fingerprint.sh` must keep
  filtering secrets out.
- **Storage internals stay under `main/0/`**. The cron scan state and snapshot are not
  repository objects, but they must remain under `main/` so lifecycle coverage stays
  complete. Never move cache objects outside `main/<repoId>/` or
  `ramas/<repoId>/<branchKey>/`.
- **New endpoints require a session** and only touch the session's own tier and branch
  (`src/storage/tiers.ts`), never a prefix outside `main/` and `ramas/`: the content lifecycle
  rules must keep covering everything (`abort-mpu-1d` only aborts incomplete uploads). `/v1/fingerprint` is the model.
- **Bad credentials are rate limited, valid ones never** (`src/ratelimit.ts`): the limiter
  is only consulted after a credential was rejected. Keep it that way: CI runners share IPs.
- **Fail loudly, degrade at the caller.** `setup.sh` and `ci-cache-env.sh` exit non-zero
  with a clear message when they can't get a session (no OIDC permission, 401, Worker down);
  keep it that way. Only an sccache server that won't start degrades inside the action (a
  warning, no `RUSTC_WRAPPER`), and so do the diagnostics (`mount-workdir: auto`, the
  fingerprint upload and comparison, the report action): they log and exit 0. Workflows put
  `continue-on-error: true` on the action step, so a cache problem makes a run slower, never
  red.

## Connecting a repo to ci-cache (details)

**CI** (GitHub Actions). The job needs `id-token: write`. Put the action before any
`Swatinem/rust-cache` step:

```yaml
permissions:
  contents: read
  id-token: write
jobs:
  ci:
    runs-on: boat-large                    # or any Linux runner
    steps:
      - uses: actions/checkout@v5
      - id: cache
        continue-on-error: true            # a cache problem is a slower run, never a red one
        uses: OmarAlex24/ci-cache/setup@v1   # or a full commit SHA
        with:
          url: ${{ secrets.CI_CACHE_URL }}    # a secret, not a variable: GitHub masks it in logs
          # mount-workdir: auto (default): with a Cargo.toml, build at /home/user/<repo> like sandboxes
      - working-directory: ${{ steps.cache.outputs.workdir || github.workspace }}
        run: |
          pnpm turbo run build test
          cargo build --locked
      - if: always()                       # job summary: hits, misses, fingerprint check
        continue-on-error: true
        uses: OmarAlex24/ci-cache/report@v1  # the same ref as setup
```

The repo's owner must be in the Worker's `ALLOWED_OWNERS`, or `/v1/session` answers 403.
`CI_CACHE_URL` is an Actions **secret**, not a variable: GitHub masks it in logs, so the
Worker's URL never shows up in a public repo's runs (the action also `::add-mask::`s it).

**Sandbox** (any shell with an `sk_` key: Boat, a container, a VM). Mint a key with
`skill/ci-cache/scripts/mint-sandbox-key.sh <owner/repo> [label]` (one per label, stored
without printing it) or `node scripts/new-key.mjs sandbox <repoId> <owner/repo> <label>` (it
prints the key once: run it where nobody reads the terminal), merge the hash entry into
`SANDBOX_KEYS`, and give the sandbox `CI_CACHE_URL` and `CI_CACHE_SANDBOX_KEY`. Install the
client, then, in the repo, on the PR's branch:

```sh
ref=v1.0.0   # a release tag (immutable) or a full commit SHA
curl -fsSL "https://raw.githubusercontent.com/OmarAlex24/ci-cache/$ref/scripts/install-sandbox.sh" |
  bash -s -- --ref "$ref" [--rust]
bash ~/.ci-cache/ci-cache-env.sh && source ~/.ci-cache.env
# later agent shells: the launcher can use BASH_ENV=$HOME/.ci-cache/ci-cache-hook.sh;
# otherwise source ~/.ci-cache.env in each one (it renews on a git switch and before the 6 h expiry)
```

Sandbox and CI must build at the same absolute path: `/home/user/<repo>` by default, or the
action's `workdir-path`. Provider recipes follow the template in
[`CONTRIBUTING.md`](CONTRIBUTING.md).

**Exported variables** (by the action to `$GITHUB_ENV`, by `ci-cache-env.sh` to
`~/.ci-cache.env`):
- `TURBO_API`, `TURBO_TOKEN`, `TURBO_TEAM` (plus `TURBO_CACHE=local:rw,remote:r` on
  `main-ro`);
- with Rust: `RUSTC_WRAPPER=sccache`, `SCCACHE_WEBDAV_ENDPOINT`, `SCCACHE_WEBDAV_TOKEN`,
  `SCCACHE_WEBDAV_DISABLE_CREATE_DIR=true`, `CARGO_INCREMENTAL=0`;
- with Go: `GOCACHEPROG`, `CI_CACHE_GO_URL`, `CI_CACHE_GO_TOKEN`, `CI_CACHE_GO_STATS_DIR`
  (and `CI_CACHE_GO_READONLY=1` on `main-ro`);
- `TURBO_RUN_SUMMARY=true` (for the report action; not if the job sets it);
- action outputs: `tier`, `branch`, `expires-at`, `workdir`, `fingerprint-compare`.

**Check that it hits:**
- the action logs `ci-cache: session <tier> (branch <branch>) until <expiry>`: `rama` on a
  PR, `main` on a push to main;
- `sccache --show-stats`: Rust hit rate above ~95 % on a warm PR;
- turbo prints `cache hit, replaying logs` per task;
- `GET /v1/stats/branches?repo=<repoId>` with an `rk_` key: `ciHitsOnSandboxObjects` close
  to `sandboxWrites` and `reuseAlert: false` after a sandbox build on the PR's branch
  (`includeDiff=true` explains remaining alert branches);
- on a branch, the action compares CI's cache fingerprint with the one the sandbox uploaded:
  every `ci-cache cache key mismatch` warning (and row in the job summary) is a reason to
  miss. By hand: `bash scripts/cache-fingerprint.sh > sandbox.txt` in the sandbox,
  `gh run view <id> --log > ci.log`, then `bash scripts/fingerprint-diff.sh sandbox.txt ci.log`
  (every `KEY` line is a reason to miss).

The [`skill/ci-cache`](skill/ci-cache) skill does all of this step by step (audit, keys,
Rust/Turbo/Docker wiring, sandboxes, measurement). Its scripts read `CI_CACHE_URL`,
`CI_CACHE_REPO` and `CI_CACHE_ALLOWED_OWNERS`.
