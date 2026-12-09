// Protocol identity: one fixed colour per protocol (never by rank), validated as an adjacent
// categorical order in both modes. Unknown protocols from a newer Worker share a neutral.

export interface ProtocolMeta {
  label: string;
  /** What it caches, in the user's words. */
  detail: string;
  color: string;
}

const META: Record<string, ProtocolMeta> = {
  turbo: { label: "Turbo", detail: "Turborepo task outputs", color: "var(--proto-turbo)" },
  sccache: { label: "sccache", detail: "Rust compile units", color: "var(--proto-sccache)" },
  go: { label: "Go", detail: "Go build and test cache", color: "var(--proto-go)" },
  archive: { label: "Archive", detail: "Playwright, uv, DuckDB and other large archives", color: "var(--proto-archive)" },
};

export function protocolMeta(protocol: string): ProtocolMeta {
  return META[protocol] ?? { label: protocol, detail: "Reported by the Worker", color: "var(--proto-other)" };
}
