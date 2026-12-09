# Not built yet (v2) and future work

None of this exists in the engine today. Don't wire a repo as if it did.
Propose it to the engine owner as engine work when a repo needs it.

## Result replay

**Turbo already does it.** On a hit, Turbo restores a task's outputs and
replays its logs, test tasks included, through the same tiers. A `test`
task whose inputs, dependencies and env hash the same is skipped. Make sure
`turbo.json` declares test tasks with the right `inputs` and `outputs`, so
they are cacheable at all.

**Rust test results (designed, not implemented).** Skip running a test
binary when the same binary has already passed. The design:
- The key hashes:
  - the test binary;
  - its sibling binaries (anything it may spawn, such as the server or CLI
    under test);
  - the crate directory's git tree hash (fixtures, test data);
  - the arguments;
  - an **allowlist** of env variables;
  - the tool versions (rustc, nextest).
- The value: the pass result, with its output.
- **`main` always runs everything.** Replay applies only to PRs and
  sandboxes, so a flaky or environment-dependent test can't hide on main.
- It would plug in through the same tiers: a PR reads its branch, then
  `main/`.

## Smaller items

- **Native OCI v2 BuildKit cache in R2**: short-lived credentials and the registry-facing
  pieces that would let BuildKit read and write the same R2 tiers instead of the Actions
  cache, with the same tier rules. Today Docker layers stay on BuildKit `type=gha`.
