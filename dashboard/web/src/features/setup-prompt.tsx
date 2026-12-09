import { Check, Copy } from "lucide-react";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Sheet, SheetDescription, SheetFooter, SheetHeader, SheetPanel, SheetPopup, SheetTitle } from "@/components/ui/sheet";
import { toastManager } from "@/components/ui/toast";
import { buildPrompt, STACKS, type StackId } from "@/lib/prompt";

const DEFAULT_STACKS: StackId[] = ["turbo", "rust", "boat"];

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard API needs a secure context; plain http on a LAN IP falls back to execCommand.
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

export function SetupPrompt({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [stacks, setStacks] = useState<Set<StackId>>(() => new Set(DEFAULT_STACKS));
  const [copied, setCopied] = useState(false);
  const prompt = useMemo(() => buildPrompt(stacks), [stacks]);

  const toggle = (id: StackId, on: boolean) =>
    setStacks((s) => {
      const next = new Set(s);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const copy = async () => {
    const ok = await copyText(prompt);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
      toastManager.add({ title: "Prompt copied", description: "Paste it into a coding agent in the repo you want to connect.", type: "success" });
    } else {
      toastManager.add({ title: "Couldn't copy the prompt", description: "Select the text and copy it by hand.", type: "error" });
    }
  };

  return (
    <Sheet onOpenChange={onOpenChange} open={open}>
      <SheetPopup className="max-w-[600px]" side="right">
        <SheetHeader>
          <SheetTitle className="font-semibold text-lg">Setup agent prompt</SheetTitle>
          <SheetDescription>
            Paste it into any coding agent, in the repository you want to connect. It wires CI and sandboxes to ci-cache and contains no secrets.
          </SheetDescription>
        </SheetHeader>
        <SheetPanel className="flex flex-col gap-5">
          <fieldset className="flex flex-col gap-2.5">
            <legend className="mb-2.5 font-medium text-sm">What the repo builds</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {STACKS.map((s) => (
                <label
                  className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors hover:bg-accent/50 has-data-checked:border-foreground/20 has-data-checked:bg-accent/40"
                  key={s.id}
                >
                  <Checkbox checked={stacks.has(s.id)} className="mt-0.5" onCheckedChange={(on) => toggle(s.id, on === true)} />
                  <span className="flex flex-col gap-0.5">
                    <span className="font-medium text-sm leading-none">{s.label}</span>
                    <span className="text-muted-foreground text-xs">{s.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="flex min-h-0 flex-col gap-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-sm">Prompt</span>
              <span className="text-muted-foreground tabular-nums">{prompt.split("\n").length} lines</span>
            </div>
            <pre
              aria-label="Agent prompt"
              className="max-h-[46vh] overflow-auto whitespace-pre-wrap rounded-lg border bg-background/70 p-3.5 text-[12px] text-foreground/90 leading-relaxed"
              tabIndex={0}
            >
              {prompt}
            </pre>
          </div>
        </SheetPanel>
        <SheetFooter>
          <Button onClick={() => onOpenChange(false)} variant="ghost">
            Close
          </Button>
          <Button onClick={copy}>
            {copied ? <Check /> : <Copy />}
            {copied ? "Copied" : "Copy prompt"}
          </Button>
        </SheetFooter>
      </SheetPopup>
    </Sheet>
  );
}
