// The "Setup agent prompt": a self-contained brief a coding agent can follow in any repo to
// wire ci-cache end to end. It names secrets, it never contains them.

export const STACKS = [
  { id: "turbo", label: "Turbo / pnpm", hint: "TS/JS monorepo tasks" },
  { id: "rust", label: "Rust", hint: "sccache over WebDAV" },
  { id: "go", label: "Go", hint: "Go build and test cache" },
  { id: "archives", label: "Large archives", hint: "Playwright, uv, DuckDB" },
  { id: "boat", label: "Boat sandbox", hint: "t3-boat-sentinel agents" },
] as const;

export type StackId = (typeof STACKS)[number]["id"];

const ENGINE = "https://github.com/OmarAlex24/ci-cache";

export function buildPrompt(stacks: ReadonlySet<StackId>): string {
  const steps: string[] = [];
  const step = (title: string, lines: string[]) => {
    steps.push([`${steps.length + 1}. ${title}`, ...lines.map((l) => `   - ${l}`)].join("\n"));
  };

  step("CI (GitHub Actions)", [
    "Confirm the secret exists: `gh secret list | grep CI_CACHE_URL`. If it's missing, stop and ask me to run `gh secret set CI_CACHE_URL` (the repo's owner must be in the Worker's ALLOWED_OWNERS).",
    "In every job that builds: `permissions: { contents: read, id-token: write }`.",
    "Right after `actions/checkout` (before any `Swatinem/rust-cache`): a step with `id: cache`, `continue-on-error: true`, `uses: OmarAlex24/ci-cache/setup@v1`, `with: url: ${{ secrets.CI_CACHE_URL }}`.",
    "Run the build steps in `working-directory: ${{ steps.cache.outputs.workdir || github.workspace }}`.",
    "Last step: `if: always()`, `continue-on-error: true`, `uses: OmarAlex24/ci-cache/report@v1` (same ref as setup).",
  ]);

  if (stacks.has("turbo")) {
    step("Turbo / pnpm", [
      "Run tasks through `turbo run …`; the action exports TURBO_API, TURBO_TOKEN and TURBO_TEAM. Don't set TURBO_* yourself.",
      "Declare every task's `outputs` in turbo.json and keep outputs deterministic (no timestamps or absolute paths baked into artifacts).",
      "Installs aren't cached by ci-cache: keep `actions/setup-node` caching for the pnpm store.",
    ]);
  }

  if (stacks.has("rust")) {
    step("Rust (sccache)", [
      "Keep the action's `sccache: auto` (it detects Cargo.toml) and build with `--locked`.",
      "Don't set RUSTC_WRAPPER or CARGO_INCREMENTAL yourself; the action exports them.",
      "Keep RUSTFLAGS, the toolchain (rust-toolchain.toml) and CARGO_HOME identical between CI and sandboxes: each difference changes the cache keys.",
    ]);
  }

  if (stacks.has("go")) {
    step("Go", [
      `Check the "Supported technologies" table in ${ENGINE}#supported-technologies for the release you pin. If Go is supported there, wire it exactly as documented; otherwise skip it and say so in the PR.`,
      "Pin the Go toolchain (`toolchain` in go.mod) so CI and sandboxes compile with the same Go: a different version means no cache hits.",
    ]);
  }

  if (stacks.has("archives")) {
    step("Large archives (Playwright browsers, uv environments, DuckDB extensions)", [
      `Check ${ENGINE}#supported-technologies for archive support in the release you pin and follow it if present; otherwise keep these in actions/cache and say so in the PR.`,
      "Key each archive on its lockfile or version (playwright version, uv.lock, DuckDB version), never on the date.",
    ]);
  }

  if (stacks.has("boat")) {
    step("Sandbox (Boat / t3-boat-sentinel)", [
      "From a ci-cache checkout, run `skill/ci-cache/scripts/connect-sandbox.sh`: it mints a sandbox key, merges its hash into SANDBOX_KEYS and gives the sandbox CI_CACHE_URL and CI_CACHE_SANDBOX_KEY. Never print the key.",
      "In the sandbox, on the PR's branch, before building: `bash ~/.ci-cache/ci-cache-env.sh && source ~/.ci-cache.env`. Later shells load it through `BASH_ENV=$HOME/.ci-cache/ci-cache-hook.sh`, or source ~/.ci-cache.env again.",
      "Build at `/home/user/<repo>`, the same absolute path CI uses (or set the action's `workdir-path` to the sandbox's path).",
    ]);
  }

  step("Verify", [
    "Push and open a PR. The setup log must say `ci-cache: session rama`, and the job summary must show the ci-cache table.",
    "Re-run the job on the same branch: the second run should show sccache and/or Turbo hits.",
    "Treat every `ci-cache cache key mismatch` warning as a reason to miss and fix it. Put the hit rates in the PR description.",
  ]);

  return [
    `Connect this repository to ci-cache (${ENGINE}): a remote build cache on Cloudflare R2 for GitHub Actions and coding-agent sandboxes. Work on a new branch and open a pull request.`,
    "",
    `Read the engine's AGENTS.md ("Connect a repo") first. If the ci-cache Claude Code skill is available (\`/plugin install ci-cache@ci-cache\`), use it for the audit and the wiring.`,
    "",
    "Rules:",
    "- Never print, log or commit CI_CACHE_URL, sk_ or rk_ keys, or session tokens. CI_CACHE_URL is an Actions secret, not a variable.",
    "- A cache problem must make a run slower, never red: `continue-on-error: true` on both ci-cache steps.",
    "- Pin both actions to the same ref (`@v1` or a full commit SHA).",
    "",
    steps.join("\n\n"),
  ].join("\n");
}
