// The "Setup agent prompt": a self-contained brief a coding agent can follow in any repo to
// wire ci-cache end to end. It names secrets, it never contains them. Kept in line with the
// engine's docs/agent-setup-prompt.md, setup/action.yml, cache/action.yml and report/report.sh.

import { formatList } from "./format";

export const STACKS = [
  { id: "turbo", label: "Turbo / pnpm", hint: "Task outputs, pnpm store" },
  { id: "rust", label: "Rust", hint: "sccache over WebDAV" },
  { id: "go", label: "Go", hint: "GOCACHEPROG, GOMODCACHE" },
  { id: "archives", label: "Large archives", hint: "Playwright, uv, DuckDB, toolchains" },
  { id: "boat", label: "Boat sandbox", hint: "t3-boat-sentinel agents" },
] as const;

export type StackId = (typeof STACKS)[number]["id"];

const ENGINE = "https://github.com/OmarAlex24/ci-cache";

/** The report action's job-summary row for each stack (report/report.sh). */
const REPORT_ROWS: [StackId, string][] = [
  ["turbo", "Turbo"],
  ["rust", "sccache"],
  ["go", "Go"],
  ["archives", "Archives"],
];

export function buildPrompt(stacks: ReadonlySet<StackId>): string {
  const steps: string[] = [];
  const step = (title: string, lines: string[]) => {
    steps.push([`${steps.length + 1}. ${title}`, ...lines.map((l) => `   - ${l}`)].join("\n"));
  };

  step("Audit first, without changing code", [
    "List the stacks and package managers, and every `actions/cache`, `actions/setup-*` cache, `Swatinem/rust-cache`, Docker `type=gha` and ad-hoc cache step, with its position relative to the toolchain setup.",
    "Run `gh cache list` and call out pressure near the 10 GB Actions cache limit.",
    "Note every cache-key input that must match between CI and sandboxes: checkout path, toolchain versions, RUSTFLAGS/GOFLAGS/CGO variables, package-manager versions, lockfile hashes.",
  ]);

  step("CI (GitHub Actions)", [
    "Confirm the secret exists: `gh secret list | grep CI_CACHE_URL`. If it's missing, stop and ask me to run `gh secret set CI_CACHE_URL` (the repo's owner must be in the Worker's ALLOWED_OWNERS). Reference it only as `${{ secrets.CI_CACHE_URL }}`.",
    "In every job that builds: `permissions: { contents: read, id-token: write }`.",
    `Right after \`actions/checkout\`${stacks.has("go") ? " and `actions/setup-go`" : ""}, before any \`Swatinem/rust-cache\`: a step with \`id: cache\`, \`continue-on-error: true\`, \`uses: OmarAlex24/ci-cache/setup@v1\`, \`with: url: \${{ secrets.CI_CACHE_URL }}\`.`,
    "Run the build steps in `working-directory: ${{ steps.cache.outputs.workdir || github.workspace }}`.",
    "Last step: `if: always()`, `continue-on-error: true`, `uses: OmarAlex24/ci-cache/report@v1`.",
  ]);

  if (stacks.has("turbo")) {
    step("Turbo / pnpm", [
      "Run tasks through `turbo run …`. `setup@v1` exports TURBO_API, TURBO_TOKEN and TURBO_TEAM: remove any Vercel TURBO_TOKEN/TURBO_TEAM configuration and never print these values.",
      "Declare every task's `outputs` in turbo.json and keep outputs deterministic (no timestamps or absolute paths baked into artifacts).",
      "pnpm store: drop `cache: pnpm` from `actions/setup-node` and restore the store with `OmarAlex24/ci-cache/cache@v1` instead: `path` from a step that writes `pnpm store path` to `$GITHUB_OUTPUT`, `key: pnpm-store-${{ runner.os }}-<pnpm version>-${{ hashFiles('pnpm-lock.yaml') }}`.",
      "With `mount-workdir` (repos with Rust), set pnpm's `store-dir` inside the workdir before installing: pnpm can't hard-link from a store on the other side of the bind mount (EXDEV) and downloads everything again.",
    ]);
  }

  if (stacks.has("rust")) {
    step("Rust (sccache)", [
      "Keep the action's `sccache: auto` (it detects Cargo.toml) and `mount-workdir: auto`, and build with `--locked`.",
      "Don't set RUSTC_WRAPPER or CARGO_INCREMENTAL yourself; the action exports them.",
      "If `Swatinem/rust-cache` stays, put it after the setup step with `cache-targets: false` and a fresh `prefix-key`: it keeps cargo sources, sccache keeps the compiled objects.",
      "Pin the toolchain in rust-toolchain.toml and keep RUSTFLAGS and CARGO_HOME identical in CI and sandboxes: each difference changes the cache keys.",
    ]);
  }

  if (stacks.has("go")) {
    step("Go", [
      "Pin the exact Go patch version in go.mod (`go 1.27.4`, or a `toolchain go1.27.4` line) so CI and sandboxes compile with the same Go: another version changes every cache key.",
      "Before the setup step: `actions/setup-go` with `go-version-file: go.mod` and `cache: false`. The setup step needs Go 1.24 or newer on PATH to enable the Go cache, and `cache: false` keeps setup-go out of the Actions cache.",
      "On the setup step: `gocache: true`. It installs ci-cache-go, exports GOCACHEPROG and, with `gocache-trimpath: true` (the default), appends `-trimpath` to GOFLAGS so checkout paths stay out of the keys. Don't write your own GOCACHEPROG.",
      "Module downloads: restore GOMODCACHE (`~/go/pkg/mod`) with `OmarAlex24/ci-cache/cache@v1`, `key: gomod-${{ runner.os }}-${{ hashFiles('**/go.sum') }}`.",
      "Keep GOFLAGS, CGO_ENABLED and GOEXPERIMENT identical in CI and sandboxes.",
    ]);
  }

  if (stacks.has("archives")) {
    step("Large archives (Playwright, uv, DuckDB, toolchains)", [
      "Replace `actions/cache` for large, portable directories with `OmarAlex24/ci-cache/cache@v1`, keeping the same `path`, `key` and `restore-keys`: Playwright's Chromium (`~/.cache/ms-playwright`), the uv cache, DuckDB extensions and data, Go toolchains under `$RUNNER_TOOL_CACHE`. When restore and save are separate steps or jobs, use `OmarAlex24/ci-cache/cache/restore@v1` and `OmarAlex24/ci-cache/cache/save@v1`.",
      "Paths under the workspace, `$RUNNER_TOOL_CACHE` and `$HOME` are stored relative to those roots and restored under the reader's own, so archives move between runners and sandboxes without HOME overrides or symlinks.",
      "Key each archive on its lockfile or version (Playwright version, uv.lock, DuckDB version, go.mod), never on the date. Keep a cache in actions/cache only when its content isn't portable across machines.",
    ]);
  }

  if (stacks.has("boat")) {
    const flags = [stacks.has("rust") && "--rust", stacks.has("go") && "--go"].filter((f) => f !== false);
    step("Sandbox (Boat / t3-boat-sentinel)", [
      "Don't mint, print or rotate keys yourself. The sandbox gets CI_CACHE_URL and CI_CACHE_SANDBOX_KEY from the owner (ci-cache's `skill/ci-cache/scripts/connect-sandbox.sh` does it); never print them.",
      `Install the pinned client in the image or boot setup: the engine's \`scripts/install-sandbox.sh --ref <tag or SHA>${flags.map((f) => ` ${f}`).join("")}\` (\`--rust\` for Rust repos, \`--go\` for Go repos).`,
      "In the project's t3-boat-sentinel config: `boatEnvironment: <env>` and `ciCache: true`, or an explicit `bashEnv: /home/user/.ci-cache/ci-cache-hook.sh`. bashEnv is an absolute path: never `BASH_ENV=…` and never `$HOME/…`, nothing expands it.",
      "The hook loads the session in every non-interactive shell. In a fresh disposable VM it also starts it: the first shell command in the checkout, on a named branch, runs `ci-cache-env.sh` by itself (`CI_CACHE_AUTO_INIT=0` turns that off).",
      "Document the fallback in the repo's agent guide: without the hook, `bash ~/.ci-cache/ci-cache-env.sh && source ~/.ci-cache.env` once on the PR's branch, then `source ~/.ci-cache.env` in each shell that builds.",
      "Clone and build at `/home/user/<repo>`, the path CI mounts with `mount-workdir` (or set the action's `workdir-path` to the sandbox's path).",
    ]);
  }

  step("Actions cache cleanup", [
    "Add a workflow with `OmarAlex24/ci-cache/prune@v1`: `mode: pr-closed` on `pull_request: types: [closed]` and `mode: sweep` on a schedule, with `permissions: { actions: write, contents: read, pull-requests: read }` and `continue-on-error: true`.",
    "Leave `dry-run: true` (the default) for the first run, and say in the PR how to switch to `dry-run: false` after reviewing its table.",
  ]);

  const rows = REPORT_ROWS.filter(([id]) => stacks.has(id)).map(([, row]) => row);
  step("Verify", [
    "Push and open a PR. The setup log must say `ci-cache: session rama`. The first run on main is cold by design.",
    `Re-run the job on the same branch: the report's job summary must show hits in ${rows.length > 0 ? `the ${formatList(rows)} rows` : "the rows of this repo's stacks (Turbo, sccache, Go, Archives)"}, and the Fingerprint vs sandbox row must have no \`ci-cache cache key mismatch\`.`,
    "Ask me to check `GET /v1/stats/branches?repo=<repoId>&includeDiff=true` after a sandbox build on the branch (it needs an `rk_` key you don't have): no protocol may have `reuseAlert: true`.",
    "Confirm no log shows the Worker URL, a session token or a key, and that fork PRs (no OIDC token) still build, uncached. Put the hit rates in the PR description.",
  ]);

  return [
    `Connect this repository to ci-cache (${ENGINE}): a remote build cache on Cloudflare R2 for GitHub Actions and coding-agent sandboxes. Work on a new branch and open a pull request.`,
    "",
    `Read the engine's AGENTS.md ("Connect a repo") first. If the ci-cache Claude Code skill is available (\`/plugin install ci-cache@ci-cache\`), use it for the audit and the wiring.`,
    "",
    "Rules:",
    "- Never print, log or commit CI_CACHE_URL, sk_ or rk_ keys, or session tokens. CI_CACHE_URL is an Actions secret, not a variable.",
    "- A cache problem must make a run slower, never red: `continue-on-error: true` on every ci-cache step (setup, cache, report, prune).",
    "- Pin every engine action (setup, cache, report, prune) to the same ref (`@v1` or a full commit SHA).",
    "",
    steps.join("\n\n"),
  ].join("\n");
}
