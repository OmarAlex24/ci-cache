import type { DiffClass, FingerprintDiffEntry } from "../../../server/types.ts";
import { splitDiffItem } from "@/lib/format";
import { cn } from "@/lib/utils";

const CLASS_STYLE: Record<DiffClass, { label: string; className: string; help: string }> = {
  KEY: { label: "KEY", className: "border-critical/30 bg-critical/10 text-critical", help: "changes cache keys" },
  check: { label: "check", className: "border-warning/30 bg-warning/10 text-warning-foreground", help: "may change another stack's keys" },
  info: { label: "info", className: "border-border bg-muted text-muted-foreground", help: "harmless" },
};

/**
 * The sandbox's fingerprint against CI's, line by line, as scripts/fingerprint-diff.sh
 * classifies it. KEY rows are the reason CI can't reuse what the sandbox wrote.
 */
export function FingerprintDiff({ diff }: { diff: FingerprintDiffEntry[] | null }) {
  if (diff === null) {
    return (
      <div className="rounded-lg border border-dashed p-4 text-muted-foreground text-sm leading-relaxed">
        This Worker doesn't send fingerprint diffs. Compare by hand: in the sandbox run{" "}
        <code className="rounded bg-muted px-1 py-0.5 text-foreground text-xs">bash scripts/cache-fingerprint.sh &gt; sandbox.txt</code>, then{" "}
        <code className="rounded bg-muted px-1 py-0.5 text-foreground text-xs">bash scripts/fingerprint-diff.sh sandbox.txt ci.log</code> against the
        PR job's log.
      </div>
    );
  }
  if (diff.length === 0) {
    return (
      <div className="rounded-lg border border-dashed p-4 text-muted-foreground text-sm">
        The fingerprints match. Check that the sandbox ran <code className="text-foreground text-xs">ci-cache-env.sh</code> on this branch and builds at the same path as CI.
      </div>
    );
  }
  const keys = diff.filter((d) => d.class === "KEY").length;
  const ordered = [...diff].sort((a, b) => rank(a.class) - rank(b.class));
  return (
    <figure className="overflow-hidden rounded-lg border bg-background/60">
      <figcaption className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-xs">
        <span className="font-medium">Fingerprint diff · sandbox vs CI</span>
        <span className={cn("tabular-nums", keys > 0 ? "text-critical" : "text-muted-foreground")}>
          {keys === 0 ? "No input that breaks cache keys" : keys === 1 ? "1 input breaks the cache key" : `${keys} inputs break the cache key`}
        </span>
      </figcaption>
      <div className="divide-y font-mono text-xs">
        {ordered.map((entry) => {
          const style = CLASS_STYLE[entry.class];
          const { section, label } = splitDiffItem(entry.item);
          return (
            <div className="grid grid-cols-[3.75rem_1fr] gap-x-3 px-3 py-2 sm:grid-cols-[3.75rem_11rem_1fr]" key={`${entry.class}-${entry.item}`}>
              <span
                className={cn("h-5 self-start rounded border px-1.5 text-center font-medium text-[11px] leading-[18px]", style.className)}
                title={style.help}
              >
                {style.label}
              </span>
              <span className="min-w-0 self-center truncate">
                {section && <span className="text-muted-foreground">{section} · </span>}
                <span className="text-foreground">{label}</span>
              </span>
              <div className="col-span-2 mt-1.5 flex min-w-0 flex-col gap-px sm:col-span-1 sm:mt-0">
                <span className="flex min-w-0 gap-2 rounded-sm bg-diff-del/10 px-2 py-0.5">
                  <span aria-hidden className="select-none text-diff-del">−</span>
                  <span className="w-14 shrink-0 text-muted-foreground">sandbox</span>
                  <span className="min-w-0 break-all text-diff-del">{entry.sandbox || "(empty)"}</span>
                </span>
                <span className="flex min-w-0 gap-2 rounded-sm bg-diff-add/10 px-2 py-0.5">
                  <span aria-hidden className="select-none text-diff-add">+</span>
                  <span className="w-14 shrink-0 text-muted-foreground">ci</span>
                  <span className="min-w-0 break-all text-diff-add">{entry.ci || "(empty)"}</span>
                </span>
              </div>
            </div>
          );
        })}
      </div>
      {keys > 0 && (
        <p className="border-t px-3 py-2 text-muted-foreground text-xs leading-relaxed">
          Make the sandbox match CI on the KEY rows, then run{" "}
          <code className="text-foreground">bash ~/.ci-cache/ci-cache-env.sh</code> on the branch again so the next sandbox build
          writes objects CI can hit.
        </p>
      )}
    </figure>
  );
}

function rank(c: DiffClass): number {
  return c === "KEY" ? 0 : c === "check" ? 1 : 2;
}
