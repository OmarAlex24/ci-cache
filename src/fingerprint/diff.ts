// Pure TypeScript port of scripts/fingerprint-diff.sh: normalization, secret handling,
// stack detection, KEY/check/info classification, sorting, and label deduplication.
// Kept 100% in parity with scripts/fingerprint-diff.sh (verified by test/fingerprint-parity.test.mjs).

import type { FingerprintDiffEntry } from "../stats/queries.ts";

const ENDPOINT_LABEL = /^(?:sccache_webdav_endpoint|turbo_api|ci_cache_url|ci_cache_go_url)$/u;
const SECRET_WORD = /token|key|secret|passw|credential|auth/u;
const REDACT_KEY = /(?:sk|rk)_[A-Za-z0-9_-]+/gu;
const URL_CREDENTIALS = /:\/\/[^/@ \t]+@/gu;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z ?/u;

export interface NormalizedFingerprint {
  values: Map<string, string>;
}

function put(values: Map<string, Set<string>>, key: string, value: string): void {
  const existing = values.get(key) ?? new Set<string>();
  existing.add(value);
  values.set(key, existing);
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Raw fingerprint text → `section|label` values. Secret-looking labels are dropped or presence-only. */
export function normalizeFingerprint(text: string): NormalizedFingerprint {
  const values = new Map<string, Set<string>>();
  let section = "";
  let variables = false;
  for (const original of text.split(/\r?\n/u)) {
    const line = original.replace(/^\uFEFF/u, "").replace(TIMESTAMP, "");
    if (line.startsWith("== ")) {
      section = line.slice(3);
      if (/^m.+quina$/u.test(section)) section = "machine";
      if (section === "turbo env") section = "turbo_env";
      variables = section.startsWith("variables");
      continue;
    }
    const delimiter = variables ? line.indexOf("=") : line.indexOf(":");
    if (delimiter < 0) continue;
    let label = line.slice(0, delimiter);
    if (label === "usuario") label = "user";
    let value = line.slice(delimiter + 1).replace(/^[ \t]+|[ \t]+$/gu, "");
    const prefix = variables ? "env" : section;
    const lower = label.toLowerCase();
    if (ENDPOINT_LABEL.test(lower)) continue;
    if (SECRET_WORD.test(lower)) {
      if ((prefix === "env" && label === "TURBO_REMOTE_CACHE_SIGNATURE_KEY") || prefix === "turbo_env") {
        // Presence-only: never retain or expose raw secret values.
        value = value === "" ? "" : "<set>";
      } else {
        continue;
      }
    }
    if (/^npm (?:error|ERR)/u.test(value) || value === "(no instalado)") value = "(not installed)";
    if (value === "(sin rust-toolchain.toml)") value = "(no rust-toolchain.toml)";
    value = value.replace(REDACT_KEY, "<redacted>").replace(URL_CREDENTIALS, "://<redacted>@");
    put(values, `${prefix}|${label}`, value);
  }
  // fingerprint-diff.sh sorts the normalized lines (LC_ALL=C) before choosing a value. If a
  // malformed fingerprint repeats a label, the lexicographically first value wins.
  return {
    values: new Map(
      [...values].map(([key, alternatives]) => [key, [...alternatives].sort(compareAscii)[0] ?? ""]),
    ),
  };
}

export interface StackContext {
  rustActive: boolean;
  goActive: boolean;
  turboActive: boolean;
  cgoEnabled: boolean;
  trimpathMissing: boolean;
}

function isInstalledValue(value: string | undefined): boolean {
  if (value === undefined) return false;
  if (value === "" || value === "(missing)" || value === "(empty)" || value === "-") return false;
  return !value.startsWith("(not installed");
}

function hasPmValue(value: string | undefined): boolean {
  return (
    value !== undefined &&
    value !== "" &&
    value !== "(missing)" &&
    value !== "(empty)" &&
    value !== "(none)" &&
    value !== "-"
  );
}

function effectiveValue(values: ReadonlyMap<string, string>, ...keys: string[]): string {
  for (const key of keys) {
    const value = values.get(key);
    if (value !== undefined && value !== "" && value !== "-") return value;
  }
  return "";
}

function valueOf(values: ReadonlyMap<string, string>, key: string): string | undefined {
  const value = values.get(key);
  return value === undefined || value === "" ? undefined : value;
}

export function deriveStackContext(sandbox: NormalizedFingerprint, ci: NormalizedFingerprint): StackContext {
  const goflags = effectiveValue(ci.values, "go|GOFLAGS", "env|GOFLAGS");
  const cgo = effectiveValue(ci.values, "go|CGO_ENABLED", "env|CGO_ENABLED");
  const turboActive =
    ci.values.get("node|turbo.json") === "present" ||
    sandbox.values.get("node|turbo.json") === "present" ||
    isInstalledValue(ci.values.get("node|turbo")) ||
    isInstalledValue(sandbox.values.get("node|turbo"));
  return {
    rustActive: valueOf(ci.values, "env|RUSTC_WRAPPER") !== undefined,
    goActive: valueOf(ci.values, "env|GOCACHEPROG") !== undefined,
    turboActive,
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
    key === "env|RUSTUP_TOOLCHAIN" ||
    key.startsWith("env|RUSTC") ||
    key === "env|CC" ||
    key === "env|CXX" ||
    key === "env|CFLAGS" ||
    key.startsWith("env|CFLAGS_") ||
    key === "env|CXXFLAGS" ||
    key.startsWith("env|CXXFLAGS_") ||
    key === "env|LDFLAGS"
  );
}

const GO_BASE_KEYS = new Set([
  "go|go",
  "go|GOOS/GOARCH",
  "go|GOARCH_LEVEL",
  "go|CGO_ENABLED",
  "env|CGO_ENABLED",
  "go|GOEXPERIMENT",
  "env|GOEXPERIMENT",
  "go|GOFLAGS",
  "env|GOFLAGS",
  "go|GOWORK",
  "env|GOWORK",
  "env|GOTOOLCHAIN",
]);

const TURBO_SEMANTIC_ENV_KEYS = new Set([
  "env|TURBO_ENV_MODE",
  "env|TURBO_FORCE",
  "env|TURBO_CACHE",
  "env|TURBO_REMOTE_ONLY",
  "env|TURBO_FRAMEWORK_INFERENCE",
  "env|TURBO_REMOTE_CACHE_SIGNATURE_KEY",
]);

/** The fingerprint-diff.sh class for one normalized `section|label` item. */
export function classifyFingerprintItem(
  key: string,
  context: StackContext,
  left?: string,
  right?: string,
): "KEY" | "check" | "info" {
  if (key === "machine|arch") return "KEY";
  if (key === "machine|libc") {
    return context.rustActive || (context.goActive && context.cgoEnabled) ? "KEY" : "check";
  }
  if (key.endsWith("|checkout")) {
    return context.rustActive || (context.goActive && context.trimpathMissing) ? "KEY" : "check";
  }
  if (rustKey(key)) {
    return context.rustActive || (key === "env|CC" && context.goActive && context.cgoEnabled) ? "KEY" : "check";
  }
  if (GO_BASE_KEYS.has(key)) return context.goActive ? "KEY" : "check";
  if (key === "go|cc") return context.goActive && context.cgoEnabled ? "KEY" : "check";
  if (key.startsWith("env|CGO_")) return context.goActive && context.cgoEnabled ? "KEY" : "check";
  if (key === "go|GOMODCACHE" || key === "go|GOROOT") {
    return context.goActive && context.trimpathMissing ? "KEY" : "check";
  }
  if (key === "node|node_major") {
    return context.turboActive ? "KEY" : "check";
  }
  if (key === "node|pm_major") {
    return context.turboActive && hasPmValue(left) && hasPmValue(right) ? "KEY" : "check";
  }
  if (key === "node|turbo") {
    return context.turboActive && isInstalledValue(left) && isInstalledValue(right) ? "KEY" : "check";
  }
  if (TURBO_SEMANTIC_ENV_KEYS.has(key) || key.startsWith("turbo_env|")) {
    return context.turboActive ? "KEY" : "check";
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

/** Differences between a sandbox and a CI fingerprint, sorted and deduplicated like fingerprint-diff.sh. */
export function diffFingerprints(sandboxText: string, ciText: string): FingerprintDiffEntry[] {
  const sandbox = normalizeFingerprint(sandboxText);
  const ci = normalizeFingerprint(ciText);
  const context = deriveStackContext(sandbox, ci);
  const raw: FingerprintDiffEntry[] = [];
  for (const item of [...new Set([...sandbox.values.keys(), ...ci.values.keys()])].sort(compareAscii)) {
    const left = sandbox.values.get(item) ?? "(missing)";
    const right = ci.values.get(item) ?? "(missing)";
    if (left === right) continue;
    // Treat unset and empty as the same cache input.
    if ((left === "(missing)" && right === "") || (left === "" && right === "(missing)")) continue;
    raw.push({
      class: classifyFingerprintItem(item, context, left, right),
      item,
      sandbox: left === "" ? "(empty)" : left,
      ci: right === "" ? "(empty)" : right,
    });
  }
  const rank = { KEY: 0, check: 1, info: 2 } as const;
  raw.sort((a, b) => rank[a.class] - rank[b.class] || compareAscii(a.item, b.item));

  // Deduplicate section/env duplicate labels (RUSTFLAGS, GOFLAGS, CGO_ENABLED, etc.) after
  // sorting by (class, item) so higher-priority classes (KEY before check) and env|* win consistently.
  const seen = new Set<string>();
  const out: FingerprintDiffEntry[] = [];
  for (const entry of raw) {
    const sep = entry.item.indexOf("|");
    const label = sep >= 0 ? entry.item.slice(sep + 1) : entry.item;
    if (seen.has(label)) continue;
    seen.add(label);
    out.push(entry);
  }
  return out;
}
