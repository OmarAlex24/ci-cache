import { describe, expect, it } from "vitest";

import { diffFingerprints, normalizeFingerprint } from "../src/fingerprint/diff.ts";

describe("diffFingerprints: stack-aware classification and parity", () => {
  it("promotes Turbo/Node KEY inputs when turbo.json is present (never from TURBO_API alone)", () => {
    const base = (overrides: {
      turboJson?: string;
      nodeMajor?: string;
      node?: string;
      pmMajor?: string;
      turbo?: string;
      envMode?: string;
      team?: string;
      sigKey?: string;
    }) => `== machine
arch:         x86_64
kernel:       6.18.0
libc:         glibc 2.39
checkout:     /home/user/web
== node
node:         ${overrides.node ?? "v22.14.0"}
node_major:   ${overrides.nodeMajor ?? "v22"}
pm_major:     ${overrides.pmMajor ?? "pnpm@10"}
turbo.json:   ${overrides.turboJson ?? "present"}
turbo:        ${overrides.turbo ?? "2.11.10"}
== variables that go into the keys
TURBO_API=https://hidden.workers.dev
TURBO_TEAM=${overrides.team ?? "web"}
TURBO_ENV_MODE=${overrides.envMode ?? "strict"}
${overrides.sigKey !== undefined ? `TURBO_REMOTE_CACHE_SIGNATURE_KEY=${overrides.sigKey}\n` : ""}`;

    // Active Turbo repo: node_major, pm_major, both-installed turbo, TURBO_ENV_MODE, signature key are KEY.
    const diff = diffFingerprints(
      base({ node: "v24.1.0", nodeMajor: "v24", pmMajor: "pnpm@9", turbo: "2.10.0", envMode: "loose", team: "a" }),
      base({ node: "v22.14.0", nodeMajor: "v22", pmMajor: "pnpm@10", turbo: "2.11.10", envMode: "strict", team: "b", sigKey: "super-secret-value" }),
    );
    const byItem = new Map(diff.map((d) => [d.item, d]));
    expect(byItem.get("node|node_major")?.class).toBe("KEY");
    expect(byItem.get("node|pm_major")?.class).toBe("KEY");
    expect(byItem.get("node|turbo")?.class).toBe("KEY");
    expect(byItem.get("env|TURBO_ENV_MODE")?.class).toBe("KEY");
    expect(byItem.get("env|TURBO_REMOTE_CACHE_SIGNATURE_KEY")).toEqual({
      class: "KEY",
      item: "env|TURBO_REMOTE_CACHE_SIGNATURE_KEY",
      sandbox: "(missing)",
      ci: "<set>",
    });
    expect(JSON.stringify(diff)).not.toContain("super-secret-value");
    expect(byItem.get("node|node")?.class).toBe("check");
    expect(byItem.get("env|TURBO_TEAM")?.class).toBe("info");

    // Pre-install CI (turbo not installed yet): node|turbo downgrades to check, node_major stays KEY.
    const preInstall = diffFingerprints(
      base({ nodeMajor: "v24", pmMajor: "(none)", turbo: "2.11.10" }),
      base({ nodeMajor: "v22", turbo: "(not installed)" }).replace("pm_major:     pnpm@10\n", ""),
    );
    expect(preInstall.find((d) => d.item === "node|turbo")?.class).toBe("check");
    expect(preInstall.find((d) => d.item === "node|pm_major")?.class).toBe("check");
    expect(preInstall.find((d) => d.item === "node|node_major")?.class).toBe("KEY");

    // No turbo.json and turbo not installed on either side: TURBO_API alone must NOT activate Turbo.
    const inactive = diffFingerprints(
      base({ turboJson: "absent", turbo: "(not installed)", nodeMajor: "v24", pmMajor: "pnpm@9", envMode: "loose" }),
      base({ turboJson: "absent", turbo: "(not installed)", nodeMajor: "v22", pmMajor: "pnpm@10", envMode: "strict" }),
    );
    expect(inactive.some((d) => d.class === "KEY")).toBe(false);
  });

  it("classifies turbo_env|* as KEY, redacts secret names to <set>, and deduplicates against env|*", () => {
    const sb = `== machine
arch: x86_64
== node
turbo.json: present
== turbo_env
CI: false
MY_API_KEY: raw-sandbox-secret
PUBLIC_ORIGIN: http://localhost:3000
== variables that go into the keys
CI=false
`;
    const ci = `== machine
arch: x86_64
== node
turbo.json: present
== turbo_env
CI: true
MY_API_KEY: raw-ci-secret
PUBLIC_ORIGIN: https://prod.example
== variables that go into the keys
CI=true
`;
    const diff = diffFingerprints(sb, ci);
    // MY_API_KEY is <set> on both sides -> no diff and never leaks either secret!
    expect(JSON.stringify(diff)).not.toMatch(/raw-sandbox-secret|raw-ci-secret/);
    // CI appears in both turbo_env|CI (KEY) and env|CI (check); dedup keeps KEY once!
    const ciEntries = diff.filter((d) => d.item.endsWith("|CI"));
    expect(ciEntries).toEqual([
      { class: "KEY", item: "turbo_env|CI", sandbox: "false", ci: "true" },
    ]);
    expect(diff.find((d) => d.item === "turbo_env|PUBLIC_ORIGIN")?.class).toBe("KEY");
  });

  it("classifies machine|arch as always KEY and machine|libc based on Rust or Go+CGO", () => {
    const mk = (arch: string, libc: string, extraEnv = "") => `== machine
arch: ${arch}
libc: ${libc}
== variables that go into the keys
${extraEnv}
`;
    const plain = diffFingerprints(mk("arm64", "musl"), mk("x86_64", "glibc 2.39"));
    expect(plain.find((d) => d.item === "machine|arch")?.class).toBe("KEY");
    expect(plain.find((d) => d.item === "machine|libc")?.class).toBe("check");

    const rust = diffFingerprints(mk("x86_64", "musl"), mk("x86_64", "glibc 2.39", "RUSTC_WRAPPER=sccache"));
    expect(rust.find((d) => d.item === "machine|libc")?.class).toBe("KEY");

    const goCgo = diffFingerprints(
      mk("x86_64", "musl"),
      mk("x86_64", "glibc 2.39", "GOCACHEPROG=/bin/go-cache\nCGO_ENABLED=1"),
    );
    expect(goCgo.find((d) => d.item === "machine|libc")?.class).toBe("KEY");
  });

  it("falls back from empty or '-' go|GOFLAGS and go|CGO_ENABLED to env|* and classifies GOWORK/GOTOOLCHAIN", () => {
    const sb = `== machine
arch: x86_64
checkout: /workspace/a
libc: glibc 2.39
== go
GOFLAGS: -
CGO_ENABLED: -
GOWORK: /workspace/a/go.work
== variables that go into the keys
GOCACHEPROG=/opt/ci-cache-go
GOFLAGS=-trimpath
CGO_ENABLED=1
GOTOOLCHAIN=local
GOWORK=/workspace/a/go.work
`;
    const ci = `== machine
arch: x86_64
checkout: /workspace/b
libc: glibc 2.41
== go
GOFLAGS:
CGO_ENABLED: -
GOWORK: off
== variables that go into the keys
GOCACHEPROG=/opt/ci-cache-go
GOFLAGS=-trimpath
CGO_ENABLED=1
GOTOOLCHAIN=auto
GOWORK=off
`;
    const diff = diffFingerprints(sb, ci);
    // -trimpath came from env|GOFLAGS fallback -> checkout is check, not KEY!
    expect(diff.find((d) => d.item === "machine|checkout")?.class).toBe("check");
    // CGO_ENABLED=1 came from env|CGO_ENABLED fallback -> libc is KEY!
    expect(diff.find((d) => d.item === "machine|libc")?.class).toBe("KEY");
    expect(diff.find((d) => d.item === "env|GOTOOLCHAIN")?.class).toBe("KEY");
    // GOWORK deduplicated to a single KEY entry!
    expect(diff.filter((d) => d.item.endsWith("|GOWORK"))).toEqual([
      { class: "KEY", item: "env|GOWORK", sandbox: "/workspace/a/go.work", ci: "off" },
    ]);
  });

  it("deduplicates section/env duplicates and handles Rust RUSTUP_TOOLCHAIN and CXXFLAGS", () => {
    const sb = `== rust
RUSTFLAGS: -D warnings
CARGO_INCREMENTAL: 0
CARGO_HOME: /a/.cargo
== variables that go into the keys
RUSTC_WRAPPER=sccache
RUSTFLAGS=-D warnings
CARGO_INCREMENTAL=0
CARGO_HOME=/a/.cargo
RUSTUP_TOOLCHAIN=1.87.0
CXXFLAGS=-O2
`;
    const ci = `== rust
RUSTFLAGS: -C debuginfo=0
CARGO_INCREMENTAL: 1
CARGO_HOME: /b/.cargo
== variables that go into the keys
RUSTC_WRAPPER=sccache
RUSTFLAGS=-C debuginfo=0
CARGO_INCREMENTAL=1
CARGO_HOME=/b/.cargo
RUSTUP_TOOLCHAIN=1.88.0
CXXFLAGS=-O3
`;
    const diff = diffFingerprints(sb, ci);
    expect(diff.filter((d) => d.item.endsWith("|RUSTFLAGS"))).toHaveLength(1);
    expect(diff.filter((d) => d.item.endsWith("|CARGO_INCREMENTAL"))).toHaveLength(1);
    expect(diff.filter((d) => d.item.endsWith("|CARGO_HOME"))).toHaveLength(1);
    expect(diff.find((d) => d.item === "env|RUSTUP_TOOLCHAIN")?.class).toBe("KEY");
    expect(diff.find((d) => d.item === "env|CXXFLAGS")?.class).toBe("KEY");
  });

  it("normalizes BOM, CRLF, timestamps, Spanish labels, and credentials", () => {
    const raw =
      "\uFEFF2026-12-18T10:00:00.123Z == máquina\r\n" +
      "2026-12-18T10:00:00.124Z usuario: dev\r\n" +
      "== rust\r\n" +
      "toolchain: (sin rust-toolchain.toml)\r\n" +
      "== node\r\n" +
      "turbo: (no instalado)\r\n" +
      "== variables that go into the keys\r\n" +
      "NODE_OPTIONS=--proxy=https://alice:pw@proxy.example sk_123456\r\n";
    const norm = normalizeFingerprint(raw);
    expect(norm.values.get("machine|user")).toBe("dev");
    expect(norm.values.get("rust|toolchain")).toBe("(no rust-toolchain.toml)");
    expect(norm.values.get("node|turbo")).toBe("(not installed)");
    expect(norm.values.get("env|NODE_OPTIONS")).toBe("--proxy=https://<redacted>@proxy.example <redacted>");
  });
});
