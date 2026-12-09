// Pure TypeScript port of scripts/fingerprint-diff.sh: normalization, secret handling and
// KEY/check/info classification. The CI fingerprint decides which stacks are active: a
// non-empty env|RUSTC_WRAPPER activates Rust inputs and env|GOCACHEPROG activates Go inputs.

import type { FingerprintDiffEntry } from "../stats/queries.ts";

const SECRET_LABEL = /token|key|secret|passw|credential|auth|^(?:sccache_webdav_endpoint|turbo_api|ci_cache_url|ci_cache_go_url)$/u;
const REDACT_KEY = /(?:sk|rk)_[A-Za-z0-9_-]+/gu;
const URL_CREDENTIALS = /:\/\/[^/@\s]+@/gu;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z ?/u;

interface Normalized {
  values: Map<string, string>;
}

function put(values: Map<string, Set<string>>, key: string, value: string): void {
  const existing = values.get(key) ?? new Set<string>();
  existing.add(value);
  values.set(key, existing);
}

/** Raw fingerprint text → `section|label` values. Secret-looking labels are dropped. */
export function normalizeFingerprint(text: string): Normalized {
  const values = new Map<string, Set<string>>();
  let section = "";
  let variables = false;
  for (const original of text.split(/\r?\n/u)) {
    const line = original.replace(/^\uFEFF/u, "").replace(TIMESTAMP, "");
    if (line.startsWith("== ")) {
      section = line.slice(3);
      if (/^m.+quina$/u.test(section)) section = "machine";
      variables = section.startsWith("variables");
      continue;
    }
    const delimiter = variables ? line.indexOf("=") : line.indexOf(":");
    if (delimiter < 0) continue;
    let label = line.slice(0, delimiter);
    if (label === "usuario") label = "user";
    let value = line.slice(delimiter + 1).trim();
    if (SECRET_LABEL.test(label.toLowerCase())) continue;
    if (/^npm (?:error|ERR)/u.test(value) || value === "(no instalado)") value = "(not installed)";
    if (value === "(sin rust-toolchain.toml)") value = "(no rust-toolchain.toml)";
    value = value.replace(REDACT_KEY, "<redacted>").replace(URL_CREDENTIALS, "://<redacted>@");
    put(values, `${variables ? "env" : section}|${label}`, value);
  }
  // fingerprint-diff.sh sorts the normalized lines before choosing a value. If a malformed
  // fingerprint repeats a label, the lexicographically first value is the comparable one.
  return {
    values: new Map(
      [...values].map(([key, alternatives]) => [key, [...alternatives].sort()[0] ?? ""]),
    ),
  };
}

interface StackContext {
  rustActive: boolean;
  goActive: boolean;
  cgoEnabled: boolean;
  trimpathMissing: boolean;
}

function valueOf(values: ReadonlyMap<string, string>, key: string): string | undefined {
  const value = values.get(key);
  return value === undefined || value === "" ? undefined : value;
}

function stackContext(ci: Normalized): StackContext {
  const goflags = ci.values.get("go|GOFLAGS") ?? ci.values.get("env|GOFLAGS") ?? "";
  const cgo = ci.values.get("go|CGO_ENABLED") ?? ci.values.get("env|CGO_ENABLED") ?? "";
  return {
    rustActive: valueOf(ci.values, "env|RUSTC_WRAPPER") !== undefined,
    goActive: valueOf(ci.values, "env|GOCACHEPROG") !== undefined,
    cgoEnabled: cgo === "1",
    trimpathMissing: !` ${goflags} `.includes(" -trimpath "),
  };
}

function rustKey(key: string): boolean {
  return (
    key.endsWith("|HOME") ||
    key.startsWith("rust|") ||
    key.startsWith("env|CARGO_") ||
    key === "env|RUSTFLAGS" ||
    key === "env|RUSTDOCFLAGS" ||
    key.startsWith("env|RUSTC") ||
    key === "env|CC" ||
    key === "env|CXX" ||
    key === "env|CFLAGS" ||
    key === "env|CXXFLAGS" ||
    key === "env|LDFLAGS"
  );
}

function goBaseKey(key: string): boolean {
  return new Set([
    "go|go",
    "go|GOOS/GOARCH",
    "go|GOARCH_LEVEL",
    "go|CGO_ENABLED",
    "env|CGO_ENABLED",
    "go|GOEXPERIMENT",
    "env|GOEXPERIMENT",
    "go|GOFLAGS",
    "env|GOFLAGS",
  ]).has(key);
}

/** The fingerprint-diff.sh class for one normalized `section|label` item. */
export function classifyFingerprintItem(key: string, context: StackContext): "KEY" | "check" | "info" {
  if (key.endsWith("|checkout")) {
    return context.rustActive || (context.goActive && context.trimpathMissing) ? "KEY" : "check";
  }
  if (rustKey(key)) {
    return context.rustActive || (key === "env|CC" && context.goActive && context.cgoEnabled) ? "KEY" : "check";
  }
  if (goBaseKey(key)) return context.goActive ? "KEY" : "check";
  if (key === "go|cc") return context.goActive && context.cgoEnabled ? "KEY" : "check";
  if (key.startsWith("env|CGO_")) return context.goActive && context.cgoEnabled ? "KEY" : "check";
  if (key === "go|GOMODCACHE" || key === "go|GOROOT") {
    return context.goActive && context.trimpathMissing ? "KEY" : "check";
  }
  if (
    key.endsWith("|vCPU / RAM") ||
    key.endsWith("|kernel") ||
    key.startsWith("env|SCCACHE_") ||
    key.startsWith("env|TURBO_") ||
    key.endsWith("|pnpm store") ||
    key.endsWith("|GOCACHE")
  ) {
    return "info";
  }
  return "check";
}

/** Differences between a sandbox and a CI fingerprint, sorted like fingerprint-diff.sh. */
export function diffFingerprints(sandboxText: string, ciText: string): FingerprintDiffEntry[] {
  const sandbox = normalizeFingerprint(sandboxText);
  const ci = normalizeFingerprint(ciText);
  const context = stackContext(ci);
  const out: FingerprintDiffEntry[] = [];
  for (const item of [...new Set([...sandbox.values.keys(), ...ci.values.keys()])].sort()) {
    const left = sandbox.values.get(item) ?? "(missing)";
    const right = ci.values.get(item) ?? "(missing)";
    if (left === right) continue;
    // setup/fingerprint-compare.sh treats unset and empty as the same cache input.
    if ((left === "(missing)" && right === "") || (left === "" && right === "(missing)")) continue;
    out.push({
      class: classifyFingerprintItem(item, context),
      item,
      sandbox: left === "" ? "(empty)" : left,
      ci: right === "" ? "(empty)" : right,
    });
  }
  const rank = { KEY: 0, check: 1, info: 2 } as const;
  return out.sort((a, b) => rank[a.class] - rank[b.class] || a.item.localeCompare(b.item));
}
