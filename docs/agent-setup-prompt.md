# Copy-paste agent setup prompt

Hand the prompt below to a coding agent in the repository you want to onboard. Replace the
two bracketed values. It is deliberately conservative: cache failures must make a run
slower, never red, and no token or Worker URL may be printed.

```text
Audit this repository's CI caching and wire it to our ci-cache engine. Work in small,
reviewable changes and run the repository's relevant CI/lint checks before finishing.

ci-cache engine:
- Worker URL is in the GitHub Actions secret CI_CACHE_URL. Never print it, write it into
  a committed file, or put it in a workflow variable; always reference secrets.CI_CACHE_URL.
- Engine actions are OmarAlex24/ci-cache/setup@v1, OmarAlex24/ci-cache/cache@v1,
  OmarAlex24/ci-cache/report@v1 and OmarAlex24/ci-cache/prune@v1 (or the exact pin our
  owner gives you; use the same pin for setup/cache/report).
- Repository owner that must be present in the Worker ALLOWED_OWNERS: [OWNER_OR_ORG].
- If agents use Boat/T3 Code sandboxes for this repository, say so in your summary and
  wire the Boat side described below. Our sandbox label is [SANDBOX_LABEL_OR_NONE].

First audit, without changing code:
1. List the stacks and package managers (Rust/Cargo, Turbo/pnpm/npm/yarn/bun, Go, Docker,
   Playwright, Python/uv, large generated dependency directories).
2. List every actions/cache, actions/setup-* cache, Swatinem/rust-cache, Docker type=gha
   and ad-hoc cache step; note ordering relative to toolchain setup.
3. Check total GitHub Actions cache usage with gh cache list and call out pressure near
   the 10 GB eviction limit.
4. Identify exact cache-key inputs that must match CI and sandboxes: checkout path,
   Node version (`.nvmrc`/`.node-version`/`engines.node`), package-manager version,
   Rust/Go toolchain versions, feature flags, RUSTFLAGS/GOFLAGS/CGO variables,
   turbo.json (`globalEnv`/`env` traps like `CI`/`NODE_ENV`, `envMode`, `frameworkInference`,
   `cache: false`, `.turbo` in `.gitignore`), and lockfile hashes.

Then wire CI:
1. Give cache-consuming jobs `permissions: contents: read` and `id-token: write`.
2. Run toolchain setup (`pnpm/action-setup`, `actions/setup-node`, `actions/setup-go`,
   and any Rust toolchain rename) BEFORE `ci-cache/setup@v1` so the setup-time
   fingerprint sees the job's real toolchains (while keeping `Swatinem/rust-cache`
   AFTER `ci-cache/setup@v1`). Then add:
   - id: cache
     continue-on-error: true
     uses: OmarAlex24/ci-cache/setup@v1
     with:
       url: ${{ secrets.CI_CACHE_URL }}
   Use the action defaults unless the audit shows a reason. For Rust repos,
   `mount-workdir: auto` is intentional: run later commands in
   `${{ steps.cache.outputs.workdir || github.workspace }}` so CI and sandboxes use the
   same absolute path. For Go repos, enable/setup ci-cache-go through the setup action's
   `gocache` input rather than writing a custom GOCACHEPROG.
3. Turbo/TsJs: remove Vercel TURBO_TOKEN/TURBO_TEAM configuration and let setup export
   TURBO_API/TURBO_TOKEN/TURBO_TEAM. Pin Node major (`.nvmrc` or `.node-version`), ensure
   `.turbo` is in `.gitignore`, avoid hashing `CI` or using `envMode: loose`, and do not
   print TURBO_API or the token.
4. Rust: move Swatinem/rust-cache after ci-cache/setup if it stays, set
   `cache-targets: false`, give it a fresh prefix-key, keep it to cargo sources only, and
   let ci-cache handle compiled objects through sccache. Pin the toolchain so CI and the
   sandbox use the same rustc.
5. Replace appropriate `actions/cache` restore/save pairs with
   `OmarAlex24/ci-cache/cache@v1` using the same `path`, `key` and `restore-keys` inputs.
   Good candidates are large archives such as GOMODCACHE, Playwright browsers, pnpm/uv
   stores and DuckDB or generated data directories. Keep exact-hit semantics and never
   commit credentials. Do not replace a cache when its content is not portable across CI
   machines.
6. Add as the last step:
   - if: always()
     continue-on-error: true
     uses: OmarAlex24/ci-cache/report@v1
7. Add cache maintenance with OmarAlex24/ci-cache/prune@v1 on closed pull requests and a
   schedule. Keep `dry-run: true` in the first rollout and document how to opt into
   deletion with `dry-run: false` after reviewing one dry run.
8. Docker layer caching may remain BuildKit `type=gha`; do not conflate it with ci-cache.
9. Every cache-related step must have `continue-on-error: true` or an explicit uncached
   fallback. The build must remain green when the Worker is unavailable.

If Boat/T3 Code sandboxes are used:
1. Do not mint, print, rotate or exfiltrate keys yourself unless the owner explicitly asks.
   Expect CI_CACHE_URL and CI_CACHE_SANDBOX_KEY to be provided through the environment or
   the owner's secret store.
2. Install the pinned sandbox client in the image/boot setup with the engine's
   scripts/install-sandbox.sh, using `--rust` for Rust repos and `--go` for Go repos.
3. Configure t3-boat-sentinel's per-project integration with `ciCache: true` when that
   project config is present. Do not remove existing bashEnv entries. If `bashEnv` must be
   set explicitly, it is only the absolute path `/home/user/.ci-cache/ci-cache-hook.sh`:
   never `BASH_ENV=...`, never `$HOME/...` and never a relative path.
4. In the repository's agent guide, document:
   - `bash ~/.ci-cache/ci-cache-env.sh && source ~/.ci-cache.env` on the PR branch
     (each checkout/worktree isolates its own env file under `~/.ci-cache/envs/`),
     and `source ~/.ci-cache.env` in shells that build when BASH_ENV is unavailable;
   - running `bash ~/.ci-cache/ci-cache-check.sh` (doctor) to verify session health,
     repo lint, and live sandbox-vs-CI fingerprint parity, plus `--upload-turbo` after
     Turbo builds to enable cross-side miss attribution in CI's report step;
   - on `main`/`master`, sandboxes automatically negotiate read-only `main-ro` so they
     don't write orphan branch objects.
5. Preserve parity: same checkout path, same Node/pnpm majors, same Rust toolchain/flags,
   same Go version/GOFLAGS (`-trimpath`). Use the setup step's fingerprint warnings and
   `ci-cache-check.sh` as the source of truth.

Verification required before you finish:
1. Explain exactly what the first cold main run does and do not treat it as a regression.
2. Run or inspect two warm runs where possible. The report job summary must show rows for
   Session, sccache when Rust exists, Turbo when Turbo exists, Go when ci-cache-go ran,
   Archives when ci-cache/cache ran, and Fingerprint vs sandbox.
3. Confirm no log contains the Worker URL, session tokens, sk_ keys or rk_ keys.
4. Confirm fork pull requests either are excluded or degrade cleanly without OIDC.
5. Summarize files changed, cache keys before/after, expected hit behavior, remaining cold
   paths, and any owner action still needed (secret upload, ALLOWED_OWNERS, sandbox key).
```
