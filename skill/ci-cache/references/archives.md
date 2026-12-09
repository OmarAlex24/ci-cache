# Portable archive cache (`/v1/archive`, `CICA0001`)

The archive protocol is ci-cache's universal, actions/cache-shaped cache. It is for
directory trees and files that are not already served by Turbo (`/v8`), sccache (`/dav`)
or Go (`/v1/go`): a pnpm store, `node_modules` in simple repositories, tool caches,
virtualenvs, downloaded browsers or generated dependency metadata.

## Trust and storage model

The client never chooses a tier or an R2 prefix. Every request carries the session token
from `POST /v1/session`; the Worker derives `main`, `main-ro` or `rama` from that identity.
`main-ro` writes receive 403, branch sessions write only their branch prefix, and branch
reads fall back to `main/`. Bad credentials remain rate limited; valid ones are not.

Each archive has an immutable manifest under `archive/keys/<encoded-key>`, a payload under
`archive/blobs/<blob-id>` and a best-effort same-tier content-hash pointer under
`archive/hashes/<sha256>`. A second save of the same key returns `exists`; a second save of
identical content in the same tier can return `deduplicated` and upload zero bytes. Manifests
are committed atomically. If two writers race, the loser deletes its payload and receives 409.
A retried upload that already committed its own payload also receives 409, but the Worker
recognizes the matching manifest and leaves that live payload in place.

Uploads use a separate one-hour `X-Upload-Token` (`v: "upload-v1"`) signed with the same
server secret but domain-separated from session tokens. It is bound to repository, tier,
branch, identity kind, key, blob, size, hashes and multipart upload id. It cannot be used as
a session token, and a session token cannot upload archive bytes.

Objects larger than the single-shot threshold use R2 multipart upload. Non-final parts have
a uniform size; the final part is exactly the remainder. Incomplete multipart uploads are
aborted by clients on failure and by the `abort-mpu-1d` bucket lifecycle rule after one day.

## Archive format

`CICA0001` is a zero-dependency Node 24 format: a zstd stream containing an 8-byte magic,
a JSON manifest and one framed POSIX/PAX tar stream per logical root. Roots are resolved in
this strict order:

1. `@workspace` — checked first because on Boat `/home/user/<repo>` is inside `$HOME`;
2. `@toolcache` — inside `RUNNER_TOOL_CACHE` when set;
3. `@home` — `~` or other paths inside `HOME`;
4. `@abs` — every other absolute path.

Tar preserves intra-root hardlinks, symlinks, modes and mtimes. It never creates cross-root
hardlinks, so a workspace/home boundary or a bind mount cannot produce EXDEV failures.
Missing input paths are skipped with a log line; a save with no matching files is a clean
no-op. `actions/cache`-style multiline paths, globs and `!excludes` are supported.

Before extraction, every tar/PAX/GNU-longname header is validated. The extractor rejects
absolute paths, `..` traversal, NUL bytes, block/character devices, FIFOs and hardlink or
symlink parent traversal; it strips setuid/setgid bits. The client verifies the full SHA-256
before extraction and verifies every downloaded chunk against the manifest's per-part hashes.
A corrupted chunk is retried with `X-Archive-Retry: 1` so Analytics Engine counts the logical
archive download only once.

## GitHub Actions

Use `OmarAlex24/ci-cache/cache@<ref>` for restore plus post-job save, or the split
`cache/restore` and `cache/save` actions. They use `node24` and no npm dependencies.
The normal wiring is still to run `OmarAlex24/ci-cache/setup@<ref>` first; the archive
actions reuse its `CI_CACHE_URL` and `CI_CACHE_TOKEN` environment variables and can fall
back to GitHub OIDC when setup did not run.

```yaml
- uses: OmarAlex24/ci-cache/cache@v1
  continue-on-error: true
  with:
    path: |
      ~/.cache/pnpm
      node_modules
      !node_modules/.cache
    key: linux-${{ hashFiles('pnpm-lock.yaml') }}
    restore-keys: |
      linux-
```

Outputs mirror actions/cache: `cache-hit` is `"true"` only for an exact primary-key hit,
plus `cache-primary-key`, `cache-matched-key` and `cache-tier`. `lookup-only` only resolves;
`fail-on-cache-miss` is opt-in. By default an exact hit is not saved again, and `main-ro`
never saves. Cache failures are warnings and exit 0 so a cache problem slows a job but does
not make it red.

## Sandbox CLI

`scripts/install-sandbox.sh` installs the same zero-dependency implementation under
`~/.ci-cache/` and creates `~/.ci-cache/ci-cache-archive.mjs`:

```sh
node ~/.ci-cache/ci-cache-archive.mjs save \
  --key linux-toolcache-$(git rev-parse HEAD) \
  --path node_modules --path ~/.cache/tool

node ~/.ci-cache/ci-cache-archive.mjs restore \
  --key linux-toolcache-$(git rev-parse HEAD) \
  --restore-keys linux-toolcache- \
  --path node_modules --path ~/.cache/tool
```

The CLI reads `CI_CACHE_URL` and `CI_CACHE_TOKEN` from the environment or the values exported
by `~/.ci-cache.env`. It prints no URL or token. Cache errors are warnings and exit 0 unless
`--strict` is passed. When `RUNNER_TEMP` is set it appends one JSON line per operation to
`$RUNNER_TEMP/ci-cache/archives.jsonl` for diagnostics.
