# ADR 0001: Go and archive caches on the universal ci-cache backend

Status: accepted
Date: 2026-06-24

## Context

ci-cache already proves the two properties that matter for ephemeral CI and agent
sandboxes: objects are scoped by a server-verified identity, and a branch can reuse what
`main` or its own sandbox wrote without being able to poison `main`. Turbo and sccache use
that model through `/v8/` and `/dav/`. Rust and JavaScript are not the whole build, though:
Go builds have the same cold-start cost, and several repos also need to reuse large,
portable build products that do not belong to either protocol.

Go 1.24 stabilised `GOCACHEPROG`, a JSON-lines subprocess protocol. It is a good fit for a
remote cache, with one important constraint: every hit and every put must materialise the
object on a local absolute path (`DiskPath`). A pure proxy is therefore impossible; the
client needs a small local disk cache even when the authoritative copy is remote.

## Decision

### One backend, several cache protocols

Keep the existing Worker, session, tier, R2 and metrics architecture as the universal
cache backend. Protocols adapt client formats; they never choose identities or tiers.

- `POST /v1/session` remains the only session issuer.
- `/v1/go/:actionId` stores one complete Go object per action under the same layout as
  the existing protocols: `main/<repoId>/go/` for CI on `main`, and
  `ramas/<repoId>/<branchKey>/go/` for branch work. Branch reads fall back to `main/`;
  `main-ro` reads but never writes.
- Go does not reuse `/dav/`. A Go-specific namespace keeps Analytics Engine
  `protocol="go"` measurements separate from sccache's WebDAV traffic, carries the object
  metadata explicitly in `x-go-output-id` and `x-go-time-ns`, and stores each action as a
  single object. A WebDAV adaptation would need an action-pointer object plus a separate
  content-addressed object; the `ramas-7d` and `main-30d` expiry rules could then delete
  one half of that pair and leave a dangling pointer.
- The action id is exactly 64 hexadecimal characters. Uploads also carry a verified
  `x-go-output-id` and an optional nanosecond timestamp in metadata. The Worker streams
  bodies to R2 and keeps the existing size, content-length, metrics, rate-limit and
  error-shape invariants.
- `/v1/archive/*` is reserved for large portable archives. It will use Worker-proxied R2
  multipart uploads rather than forcing large objects through memory or a single request.
  Archives use the `CICA0001` format: framed tar streams compressed with zstd. Paths are
  grouped into the four portable roots `@workspace`, `@toolcache`, `@home` and `@abs`, so
  extraction can recreate machine-local locations without baking one machine's absolute
  prefixes into the format. The tiering and authorization remain server-side.

The client never picks a tier. `main/` is written only by trusted main CI. The wire values
`rama` and `ramas/` remain fixed.

### `ci-cache-go`

Add `cmd/ci-cache-go`, a zero-dependency Go stdlib binary implementing `GOCACHEPROG`.

- It writes the capability handshake before any network I/O.
- It stores objects in a local L1 cache and a small action-index so repeated commands in
  one job do not pay a network round trip for objects already materialised locally.
- Remote hits are written atomically to L1 only after the response metadata is valid and
  the body SHA-256 matches the output id. Bytes are never trusted before verification.
- Puts answer synchronously from L1 and upload asynchronously on a bounded pool. `close`
  drains uploads up to a bounded deadline and always succeeds.
- Credentials and the Worker URL come only from the environment. Remote failures degrade
  to local builds: misses never break a build, 401/429 disable the remote for the process,
  403 makes it read-only, and repeated transport/5xx failures trip a circuit breaker.
- Optional per-process JSON statistics are written atomically on close.

The GitHub action installs the binary from SHA-256-checked release assets by default, or
builds it from the checkout for pre-release end-to-end testing. Sandbox installation uses
the same release verification and can also build from source.

### CI, sandboxes and disposable VMs

The setup action is opt-in for Go (`gocache: true` or `auto`). It exports the session in
the protocol-neutral `CI_CACHE_URL`/`CI_CACHE_TOKEN` form as well as the Go-specific
`GOCACHEPROG`, `CI_CACHE_GO_URL` and `CI_CACHE_GO_TOKEN`; `main-ro` is read-only. It adds
`-trimpath` by default because otherwise absolute checkout, module-cache and GOROOT paths
needlessly partition Go cache keys. Failure to install or an old Go toolchain only emits a
warning and leaves the build uncached.

Sandbox sessions export the same variables when `ci-cache-go` is installed. The silent
`BASH_ENV` hook gains auto-init: on a disposable VM, if the env file is absent but the
sandbox key, Worker URL, installer copy and a named git branch are present, it bootstraps
the session under the existing lock and backoff rules. This is required for
`t3-boat-sentinel`-style shells whose first command already runs inside a checkout. The
hook remains silent, preserves the wrapped command's status, redacts credentials, and can
be disabled with `CI_CACHE_AUTO_INIT=0`.

Cache fingerprints become stack-scoped: Rust inputs warn when `RUSTC_WRAPPER` is active;
Go inputs warn when `GOCACHEPROG` is active. Path-like Go inputs matter only when
`-trimpath` is absent; cgo compiler inputs matter only when cgo is enabled.

### Observability and retention

Keep one Analytics Engine data point per cache request and add `go` as a protocol value.
The stats API shapes per-protocol counters without moving existing columns. Each protocol
gets a branch-level `reuseAlert` so operators can see when a sandbox wrote objects that CI
never reused.

R2 lifecycle remains the primary retention mechanism: `ramas-7d` and `main-30d` expire
objects, while the bucket's `abort-mpu-1d` lifecycle rule aborts incomplete multipart
uploads after one day. In addition, a six-hour R2 storage cron will prune superseded
archive generations and their unreferenced blobs, then write a storage snapshot. The cron
is not the incomplete-upload cleaner, and it must operate only inside `main/` and `ramas/`
so existing lifecycle coverage and tenant isolation are preserved.

### Operations surface

- `dashboard/` will be a standalone SQLite-backed read-only dashboard. It must not become
  a write path or a second source of authorization truth.
- `docs/agent-setup-prompt.md` will be the canonical copy-paste prompt for connecting an
  agent repository: checkout path, sandbox key delivery, installer pinning, first session,
  hook configuration, Go/Rust/Turbo choices and verification.
- Documentation and the skill must state what each protocol caches, which inputs enter
  keys, and how to prove reuse with real second-run builds.

## Cost model

R2 cost is dominated by stored bytes and multipart/object operations, not by cache hits.
Go objects are usually small compared with archive payloads, but action fan-out means the
number of objects can be large. The cost controls are therefore:

1. branch objects expire quickly under the existing `ramas/` lifecycle rule;
2. only trusted main CI can write long-lived `main/` objects;
3. archive uploads use multipart so large files do not require retrying a whole object;
4. oversized or unstable inputs are client-opt-out rather than backend-special-cased;
5. stats measure bytes read/written and reuse by branch before increasing retention.

The expected trade is a small R2 storage/operation cost for much larger savings in runner
minutes and sandbox wall time.

## Migration stack

1. **PR 1 (`feat/go-cacheprog`)**: `/v1/go`, `ci-cache-go`, opt-in action and sandbox
   integration, auto-init hook, fingerprint parity, release workflow, ADR and e2e proof.
2. **PR 2**: `/v1/archive/*`, multipart helpers, the `CICA0001` archive client and the
   shared `cache/` action surface that reuses `CI_CACHE_URL`/`CI_CACHE_TOKEN`.
3. **Follow-up observability**: per-protocol `reuseAlert`, R2 storage cron and dashboard.
4. **Adoption**: update `docs/agent-setup-prompt.md` and the skill, then onboard repos one
   at a time with fingerprints and second-run hit-rate checks.

Each layer is independently revertable and must not require stored-object migration.

## Rollback

Rollback is deliberately simple because authorization and layout did not change:

- Disable Go in a repo by removing `gocache` or unsetting `GOCACHEPROG`; builds continue
  with Go's normal local cache.
- Disable sandbox auto-init with `CI_CACHE_AUTO_INIT=0`, or remove `BASH_ENV`.
- Revert the Worker route without deleting objects. Existing R2 objects are inert and
  expire through lifecycle rules.
- Revert the action or pin repos to the previous action ref. Release assets are additive.
- If archive rollout later fails, stop writes by removing the client variables; incomplete
  multipart uploads are aborted by R2's `abort-mpu-1d` lifecycle rule.

No rollback path requires logging or exposing session tokens, sandbox keys, read keys or
`SESSION_SECRET`.

## Consequences

Positive: Go builds can reuse work across ephemeral CI runners and sandboxes, large archive
support has a clear compatible home, and operators get a coherent cost/reuse picture.

Negative: `GOCACHEPROG` still requires local disk materialisation, so very small or highly
compressing artefacts may not benefit on every job. The asynchronous upload design means a
runner disappearing before `close` can lose branch writes, which is acceptable for a cache.
Multipart archive support adds operational complexity and must be implemented without
weakening the tier invariants.
