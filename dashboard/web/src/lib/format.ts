// Number formatting for the dashboard. Decimal units (GB = 1e9) match R2 and S3 billing.

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

export function formatBytes(bytes: number, digits = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const exp = Math.min(UNITS.length - 1, Math.floor(Math.log10(bytes) / 3));
  const value = bytes / 10 ** (exp * 3);
  const d = exp === 0 ? 0 : value >= 100 ? 0 : digits + (value < 10 && exp >= 4 ? 1 : 0);
  return `${value.toFixed(d)} ${UNITS[exp]}`;
}

/** 24h 12m, 4h 19m, 12m, 45s. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0m";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.round(ms / 1000)}s`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function formatPct(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "–";
  return `${(value * 100).toFixed(digits)}%`;
}

export function formatCount(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

/** "Go", "Go and sccache", "Go, sccache and Turbo" (no serial comma, like the rest of the copy). */
export function formatList(items: string[]): string {
  return new Intl.ListFormat("en-GB", { type: "conjunction" }).format(items);
}

export function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "–";
  if (value === 0) return "$0";
  if (value < 1) return `$${value.toFixed(2)}`;
  if (value < 100) return `$${value.toFixed(1)}`;
  return `$${Math.round(value).toLocaleString("en-US")}`;
}

export function formatRelative(iso: string | null, now = Date.now()): string {
  if (!iso) return "never";
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

export function formatClock(iso: string | null): string {
  if (!iso) return "–";
  return new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
}

/** `owner/repo` → { owner, name }; a null name shows the numeric id. */
export function splitRepo(repo: string | null, repoId: number): { owner: string | null; name: string } {
  if (!repo) return { owner: null, name: `#${repoId}` };
  const i = repo.indexOf("/");
  return i === -1 ? { owner: null, name: repo } : { owner: repo.slice(0, i), name: repo.slice(i + 1) };
}

/** fingerprint-diff.sh items are `section|label`; show the label, and the section when it adds something. */
export function splitDiffItem(item: string): { section: string | null; label: string } {
  const i = item.indexOf("|");
  if (i === -1) return { section: null, label: item };
  const section = item.slice(0, i);
  const label = item.slice(i + 1);
  return { section: section === label || section === "env" ? null : section, label };
}
