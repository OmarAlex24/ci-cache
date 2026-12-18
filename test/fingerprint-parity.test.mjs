import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { diffFingerprints } from "../src/fingerprint/diff.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIFF_SH = join(ROOT, "scripts", "fingerprint-diff.sh");

function runBashDiff(sandboxText, ciText, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ci-cache-fp-parity-"));
  try {
    const left = join(dir, "sandbox.txt");
    const right = join(dir, "ci.txt");
    writeFileSync(left, sandboxText, "utf8");
    writeFileSync(right, ciText, "utf8");
    const res = spawnSync("bash", [DIFF_SH, left, right], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        LANG: "en_US.UTF-8",
        FP_FORMAT: "tsv",
        ...extraEnv,
      },
    });
    assert.ok(res.status === 0 || res.status === 1, `unexpected exit code ${res.status}: ${res.stderr}`);
    const entries = res.stdout
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => {
        const [cls, item, sandbox, ci] = line.split("\t");
        return { class: cls, item, sandbox, ci };
      });
    return { status: res.status, entries };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const FIXTURES = [
  {
    name: "1. Turbo/Node active repo: node_major, pm_major, turbo, semantic vs plumbing env",
    sandbox: `== machine
arch:         x86_64
kernel:       6.18.0-sandbox
libc:         glibc 2.39
vCPU / RAM:   4 / 8.0 GB
== node
node:         v24.2.0
node_major:   v24
pm_major:     pnpm@9
turbo.json:   present
turbo:        2.10.0
pnpm store:   /home/user/.pnpm-store
== variables that go into the keys
TURBO_ENV_MODE=loose
TURBO_FORCE=true
TURBO_TEAM=sandbox-team
TURBO_RUN_SUMMARY=true
`,
    ci: `== machine
arch:         x86_64
kernel:       6.8.0-ci
libc:         glibc 2.41
vCPU / RAM:   8 / 32.0 GB
== node
node:         v22.14.0
node_major:   v22
pm_major:     pnpm@10
turbo.json:   present
turbo:        2.11.10
pnpm store:   /runner/.pnpm-store
== variables that go into the keys
TURBO_ENV_MODE=strict
TURBO_TEAM=ci-team
TURBO_TELEMETRY_DISABLED=1
TURBO_REMOTE_CACHE_SIGNATURE_KEY=ci-signing-secret
`,
  },
  {
    name: "2. Turbo pre-install on CI (turbo missing on CI => check, node_major => KEY)",
    sandbox: `== machine
arch:         x86_64
== node
node:         v24.0.0
node_major:   v24
turbo.json:   present
turbo:        2.11.10
`,
    ci: `== machine
arch:         x86_64
== node
node:         v22.12.0
node_major:   v22
turbo.json:   present
turbo:        (not installed)
`,
  },
  {
    name: "3. turbo_env section, secret presence-only, and CI deduplication against env|CI",
    sandbox: `== machine
arch:         x86_64
== node
turbo.json:   present
== turbo_env
CI: false
STRIPE_SECRET_KEY: sk_test_abc
NEXT_PUBLIC_API: https://staging.example
TURBO_API: https://worker-a.workers.dev
== variables that go into the keys
CI=false
NODE_ENV=development
`,
    ci: `== machine
arch:         x86_64
== node
turbo.json:   present
== turbo_env
CI: true
NEXT_PUBLIC_API: https://prod.example
TURBO_API: https://worker-b.workers.dev
== variables that go into the keys
CI=true
NODE_ENV=production
`,
  },
  {
    name: "4. Rust active repo: RUSTFLAGS, RUSTUP_TOOLCHAIN, CXXFLAGS, libc, checkout, dedup",
    sandbox: `== machine
HOME:         /home/user
checkout:     /home/user/app
arch:         x86_64
libc:         glibc 2.39
== rust
rustc:        rustc 1.87.0
RUSTFLAGS:    -D warnings
CARGO_INCREMENTAL: 0
CARGO_HOME:   /home/user/.cargo
== variables that go into the keys
RUSTC_WRAPPER=sccache
RUSTFLAGS=-D warnings
CARGO_INCREMENTAL=0
CARGO_HOME=/home/user/.cargo
RUSTUP_TOOLCHAIN=1.87.0
CXXFLAGS=-O2
SCCACHE_IDLE_TIMEOUT=0
`,
    ci: `== machine
HOME:         /home/runner
checkout:     /home/runner/app
arch:         x86_64
libc:         musl 1.2.5
== rust
rustc:        rustc 1.88.0
RUSTFLAGS:    -C debuginfo=0
CARGO_INCREMENTAL: 1
CARGO_HOME:   /home/runner/.cargo
== variables that go into the keys
RUSTC_WRAPPER=sccache
RUSTFLAGS=-C debuginfo=0
CARGO_INCREMENTAL=1
CARGO_HOME=/home/runner/.cargo
RUSTUP_TOOLCHAIN=1.88.0
CXXFLAGS=-O3
SCCACHE_IDLE_TIMEOUT=600
`,
  },
  {
    name: "5. Go active with go|GOFLAGS='-' fallback to env|GOFLAGS=-trimpath, GOWORK & GOTOOLCHAIN",
    sandbox: `== machine
checkout:     /home/user/svc
arch:         x86_64
libc:         glibc 2.39
== go
go:           go version go1.24.1 linux/amd64
GOOS/GOARCH:  linux/amd64
GOARCH_LEVEL: v1
CGO_ENABLED:  0
GOFLAGS:      -
GOWORK:       /home/user/svc/go.work
GOCACHE:      /home/user/.cache/go-build
== variables that go into the keys
GOCACHEPROG=/home/user/.local/bin/ci-cache-go
GOFLAGS=-trimpath
GOTOOLCHAIN=local
GOWORK=/home/user/svc/go.work
`,
    ci: `== machine
checkout:     /runner/work/svc
arch:         x86_64
libc:         glibc 2.41
== go
go:           go version go1.24.2 linux/amd64
GOOS/GOARCH:  linux/amd64
GOARCH_LEVEL: v1
CGO_ENABLED:  0
GOFLAGS:
GOWORK:       off
GOCACHE:      /runner/.cache/go-build
== variables that go into the keys
GOCACHEPROG=/opt/ci-cache-go
GOFLAGS=-trimpath
GOTOOLCHAIN=auto
GOWORK=off
`,
  },
  {
    name: "6. Go active with CGO_ENABLED fallback (empty -> env|CGO_ENABLED=1) and no -trimpath",
    sandbox: `== machine
checkout:     /home/user/cgo
arch:         x86_64
libc:         glibc 2.39
== go
go:           go version go1.24.2 linux/amd64
CGO_ENABLED:  -
GOFLAGS:      -mod=readonly
GOMODCACHE:   /home/user/go/pkg/mod
GOROOT:       /usr/local/go
cc:           gcc 13.2
== variables that go into the keys
GOCACHEPROG=/opt/ci-cache-go
CGO_ENABLED=1
CGO_CFLAGS=-O2
CC=gcc
`,
    ci: `== machine
checkout:     /runner/cgo
arch:         x86_64
libc:         musl
== go
go:           go version go1.24.2 linux/amd64
CGO_ENABLED:
GOFLAGS:      -mod=vendor
GOMODCACHE:   /runner/go/pkg/mod
GOROOT:       /opt/go
cc:           clang 18.1
== variables that go into the keys
GOCACHEPROG=/opt/ci-cache-go
CGO_ENABLED=1
CGO_CFLAGS=-O3
CC=clang
`,
  },
  {
    name: "7. Cross-arch mismatch with NO active stack => machine|arch is still KEY",
    sandbox: `== machine
arch:         aarch64
libc:         glibc 2.39
== rust
RUSTFLAGS:    -D warnings
== node
node_major:   v24
turbo.json:   absent
turbo:        (not installed)
`,
    ci: `== machine
arch:         x86_64
libc:         glibc 2.41
== rust
RUSTFLAGS:    -C debuginfo=0
== node
node_major:   v22
turbo.json:   absent
turbo:        (not installed)
`,
  },
  {
    name: "8. Unset vs empty treated identically across sections and env",
    sandbox: `== machine
arch:         x86_64
== rust
RUSTFLAGS:
== go
GOFLAGS:
== variables that go into the keys
RUSTC_WRAPPER=sccache
GOCACHEPROG=/opt/ci-cache-go
`,
    ci: `== machine
arch:         x86_64
== rust
RUSTFLAGS:
== go
GOFLAGS:
== variables that go into the keys
RUSTC_WRAPPER=sccache
GOCACHEPROG=/opt/ci-cache-go
RUSTFLAGS=
GOFLAGS=
TURBO_FORCE=
`,
  },
  {
    name: "9. Secret filtering and URL credential + sk_/rk_ redaction",
    sandbox: `== machine
arch:         x86_64
== variables that go into the keys
RUSTC_WRAPPER=sccache
NODE_OPTIONS=--proxy=https://bob:topsecret@proxy.a.test sk_sandbox_secret999
AWS_SECRET_ACCESS_KEY=never-show-sandbox
TURBO_API=https://a.workers.dev
SCCACHE_WEBDAV_ENDPOINT=https://a.workers.dev/dav
CI_CACHE_GO_URL=https://a.workers.dev
`,
    ci: `== machine
arch:         x86_64
== variables that go into the keys
RUSTC_WRAPPER=sccache
NODE_OPTIONS=--proxy=https://ci:othersecret@proxy.b.test rk_stats_secret888
AWS_SECRET_ACCESS_KEY=never-show-ci
TURBO_API=https://b.workers.dev
SCCACHE_WEBDAV_ENDPOINT=https://b.workers.dev/dav
CI_CACHE_GO_URL=https://b.workers.dev
`,
  },
  {
    name: "10. BOM, CRLF, ISO timestamps, and legacy Spanish fingerprint labels",
    sandbox:
      "\uFEFF2026-12-18T11:00:00.001Z == máquina\r\n" +
      "2026-12-18T11:00:00.002Z usuario: alice uid=1000\r\n" +
      "arch: x86_64\r\n" +
      "== rust\r\n" +
      "toolchain: (sin rust-toolchain.toml)\r\n" +
      "== node\r\n" +
      "turbo: (no instalado)\r\n",
    ci:
      "2026-12-18T11:00:05.500Z == machine\n" +
      "2026-12-18T11:00:05.501Z user: bob uid=1001\n" +
      "arch: x86_64\n" +
      "== rust\n" +
      "toolchain: (no rust-toolchain.toml)\n" +
      "== node\n" +
      "turbo: (not installed)\n",
  },
  {
    name: "11. Multi-stack repo (Rust + Go + Turbo all active) verifies exact ASCII sort & dedup",
    sandbox: `== machine
HOME:         /home/user
checkout:     /home/user/mono
arch:         x86_64
kernel:       6.18.0-a
vCPU / RAM:   4 / 8 GB
== rust
rustc:        rustc 1.87.0
RUSTFLAGS:    -D warnings
== node
node_major:   v24
pm_major:     pnpm@9
turbo.json:   present
turbo:        2.10.0
== go
go:           go version go1.24.0 linux/amd64
GOFLAGS:      -mod=mod
GOCACHE:      /tmp/go-a
== turbo_env
FEATURE_FLAG: on
== variables that go into the keys
RUSTC_WRAPPER=sccache
GOCACHEPROG=/opt/ci-cache-go
RUSTFLAGS=-D warnings
GOFLAGS=-mod=mod
TURBO_TEAM=a
`,
    ci: `== machine
HOME:         /home/ci
checkout:     /home/ci/mono
arch:         x86_64
kernel:       6.18.0-b
vCPU / RAM:   16 / 64 GB
== rust
rustc:        rustc 1.88.0
RUSTFLAGS:    -C lto=thin
== node
node_major:   v22
pm_major:     pnpm@10
turbo.json:   present
turbo:        2.11.10
== go
go:           go version go1.24.2 linux/amd64
GOFLAGS:      -trimpath
GOCACHE:      /tmp/go-b
== turbo_env
FEATURE_FLAG: off
== variables that go into the keys
RUSTC_WRAPPER=sccache
GOCACHEPROG=/opt/ci-cache-go
RUSTFLAGS=-C lto=thin
GOFLAGS=-trimpath
TURBO_TEAM=b
`,
  },
  {
    name: "12. Info-only differences (kernel, vCPU / RAM, GOCACHE) exit 0 with no KEYs",
    sandbox: `== machine
arch:         x86_64
kernel:       6.18.0-sandbox
vCPU / RAM:   4 / 8.0 GB
== node
node_major:   v22
turbo.json:   present
pnpm store:   /a/store
== go
GOCACHE:      /a/go-build
== variables that go into the keys
TURBO_TEAM=a
SCCACHE_LOG=info
`,
    ci: `== machine
arch:         x86_64
kernel:       6.8.0-ci
vCPU / RAM:   16 / 64.0 GB
== node
node_major:   v22
turbo.json:   present
pnpm store:   /b/store
== go
GOCACHE:      /b/go-build
== variables that go into the keys
TURBO_TEAM=b
SCCACHE_LOG=warn
`,
  },
];

for (const fixture of FIXTURES) {
  test(`Bash <-> TS fingerprint diff parity: ${fixture.name}`, () => {
    const tsEntries = diffFingerprints(fixture.sandbox, fixture.ci);
    const { status, entries: bashEntries } = runBashDiff(fixture.sandbox, fixture.ci);
    assert.deepStrictEqual(bashEntries, tsEntries);
    const hasKey = tsEntries.some((entry) => entry.class === "KEY");
    assert.equal(status, hasKey ? 1 : 0, `exit code must be ${hasKey ? 1 : 0} when hasKey=${hasKey}`);
  });
}
