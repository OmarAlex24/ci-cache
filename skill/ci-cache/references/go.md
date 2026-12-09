# Go through GOCACHEPROG

ci-cache's Go cache uses Go 1.24's stable `GOCACHEPROG` protocol. The Worker endpoint is
`/v1/go/:actionId`; the client is `ci-cache-go`, a zero-dependency binary in the engine's
`cmd/ci-cache-go`. It keeps a small local L1 cache because the protocol requires every hit
and put to have an absolute `DiskPath`, then reuses the ci-cache session and tiers remotely.

## CI

```yaml
- id: cache
  continue-on-error: true
  uses: OmarAlex24/ci-cache/setup@v1
  with:
    url: ${{ secrets.CI_CACHE_URL }}
    gocache: auto        # or "true"; "false" is the default
    # gocache-source: release   # "build" tests an unreleased engine checkout
```

When enabled the action exports `GOCACHEPROG`, `CI_CACHE_GO_URL`, `CI_CACHE_GO_TOKEN`,
`CI_CACHE_GO_STATS_DIR` and, on `main-ro`, `CI_CACHE_GO_READONLY=1`. It also appends
`-trimpath` to `GOFLAGS` unless it is already there or `gocache-trimpath: "false"` is set.
If installation fails or Go is older than 1.24, the action warns and leaves Go uncached;
it never fails the job.

## Sandbox

Install the client together with the sandbox scripts:

```sh
bash scripts/install-sandbox.sh --go          # add --rust too when the repo has Rust
bash ~/.ci-cache/ci-cache-env.sh && source ~/.ci-cache.env
```

`ci-cache-env.sh` exports `GOCACHEPROG`, `CI_CACHE_GO_URL` and `CI_CACHE_GO_TOKEN` when
`ci-cache-go` is on `PATH` or at `~/.local/bin/ci-cache-go`. It preserves an existing
`GOFLAGS` and appends `-trimpath` once. With Go older than 1.24 and a root `go.mod`, it
exports `GOTOOLCHAIN=auto` unless the user already pinned `GOTOOLCHAIN`.

The hook can bootstrap the first session by itself on disposable VMs when the sandbox key
and URL are available. Set `CI_CACHE_AUTO_INIT=0` to disable that recovery path.

## What enters Go cache keys

Go's action ids already include the compiler, target, package inputs and relevant build
flags. The fingerprint comparison treats these as key inputs when `GOCACHEPROG` is active:

- Go version, `GOOS/GOARCH`, the architecture level (`GOAMD64`, `GOARM64`, ...),
  `CGO_ENABLED`, `GOEXPERIMENT` and `GOFLAGS`;
- `cc`, `CC` and `CGO_*` when cgo is enabled;
- checkout path, `GOMODCACHE` and `GOROOT` only when `-trimpath` is absent.

This is why `-trimpath` is the default: without it, sandbox and CI must use the same
absolute paths even for otherwise hermetic builds.

## Verifying hits

Run one build, then run the same build from a different checkout with a different `HOME`
and a fresh `CI_CACHE_GO_DIR` but the same `-trimpath` flags. The second run should be fast
and its stats directory should gain a `<pid>-<unixnano>.json` file with `remote_hits` and
`bytes_read` above zero. Locally repeated invocations show `local_hits` instead.

A broken Worker must be a slow build, never a red one: remote 401/429 disables the remote
for that process, 403 makes it read-only, repeated 5xx/network failures trip the circuit
breaker, and cache misses never return a protocol error to `go build`.

## Notes and limits

- Go 1.24 or newer is required. Go 1.23's experimental protocol is not the target.
- Because `-trimpath` is enabled by default, Go tests that resolve fixture files via `runtime.Caller(0)` receive a module-relative path instead of an absolute filesystem path. Resolve fixtures from the test working directory (`testdata/`, or walk up from `os.Getwd()` to `go.mod`) instead of disabling `-trimpath`.
- Remote bodies are trusted only after their SHA-256 equals the advertised output id.
- Objects larger than `CI_CACHE_GO_MAX_BYTES` (default 100 MiB) stay local.
- `CI_CACHE_GO_CLOSE_TIMEOUT` (default `15s`) bounds the upload drain at process close.
- The cache remains a cache: corrupt indexes or unreachable remote storage fall back to a
  normal compile rather than failing the build.
