import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripVTControlCharacters } from "node:util";

export interface FreehandReviewItem {
  id: string;
  label: string;
  originalText: string;
  proposedText?: string;
  path?: string;
  restoreOnly?: boolean;
}

export type FreehandReviewDecision =
  | { id: string; action: "keep" | "drop" | "restore" }
  | { id: string; action: "shorten"; replacement: string };

type ReviewContext = Pick<ExtensionContext, "mode" | "hasUI" | "signal"> & {
  ui: Pick<ExtensionContext["ui"], "select" | "editor" | "notify">;
};

export function terminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n?/g, "\n").replace(/(?![\n\t])\p{Cc}/gu, "");
}

export function displayLabel(text: string): string {
  return terminalText(text).replace(/\s+/gu, " ").trim();
}

/** Return explicit keep decisions on cancellation, abort, or in a non-TUI run. */
export async function reviewFreehandItems(
  ctx: ReviewContext,
  items: readonly FreehandReviewItem[],
): Promise<FreehandReviewDecision[]> {
  const keep: FreehandReviewDecision[] = items.map(({ id }) => ({ id, action: "keep" }));
  if (!ctx.hasUI || ctx.mode !== "tui" || items.length === 0 || ctx.signal?.aborted) return keep;

  const decisions = [...keep];
  const apply = "Apply review choices";
  const discard = "Cancel and keep all originals";
  const dialog = { signal: ctx.signal, blockedKind: "question" as const };
  while (!ctx.signal?.aborted) {
    const labels = items.map((item, index) => `${index + 1}. [${decisions[index].action}] ${displayLabel(item.label)}`);
    const selected = await ctx.ui.select("Freehand review · choose an item", [...labels, apply, discard], dialog);
    if (ctx.signal?.aborted || selected === undefined || selected === discard) return keep;
    if (selected === apply) return decisions;
    const index = labels.indexOf(selected);
    if (index === -1) return keep;

    const { id, label, path, originalText, proposedText, restoreOnly } = items[index];
    const title = displayLabel(label);
    const where = path ? `\nPath: ${displayLabel(path)}` : "";
    const current = decisions[index];
    const actions = restoreOnly
      ? ["View original", "Skip restore", "Restore original", "Back"]
      : ["View original", "Keep original", "Drop from context", "Shorten with editable replacement", "Back"];
    const choice = await ctx.ui.select(`Review ${title}${where}`, actions, dialog);
    if (ctx.signal?.aborted) return keep;
    if (choice === "View original") {
      await ctx.ui.editor(`Original · ${title} (changes discarded)`, terminalText(originalText));
    } else if (choice === "Keep original" || choice === "Skip restore") {
      decisions[index] = { id, action: "keep" };
    } else if (choice === "Restore original") {
      decisions[index] = { id, action: "restore" };
    } else if (choice === "Drop from context") {
      decisions[index] = { id, action: "drop" };
    } else if (choice === "Shorten with editable replacement") {
      const prefill = current.action === "shorten" ? current.replacement : proposedText ?? originalText;
      const replacement = await ctx.ui.editor(`Replacement · ${title}`, terminalText(prefill));
      if (replacement === undefined || ctx.signal?.aborted) continue;
      if (!replacement.trim()) {
        ctx.ui.notify("Enter a replacement or choose Drop from context.", "warning");
      } else if (replacement === originalText) {
        decisions[index] = { id, action: "keep" };
      } else {
        decisions[index] = { id, action: "shorten", replacement };
      }
    }
  }
  return keep;
}
