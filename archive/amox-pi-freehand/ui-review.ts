import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripVTControlCharacters } from "node:util";

export interface FreehandReviewItem {
  id: string;
  label: string;
  /** Text currently shown in context; the adapter marks absent entries explicitly. */
  currentText: string;
  originalText: string;
  proposedText?: string;
  userMessage?: boolean;
  op: "summary" | "replace" | "drop" | "restore";
  path?: string;
}

export type FreehandReviewDecision =
  | { id: string; action: "keep" | "drop" | "restore" | "accept" }
  | { id: string; action: "shorten"; replacement: string };

type ReviewContext = Pick<ExtensionContext, "mode" | "hasUI" | "signal"> & {
  ui: Pick<ExtensionContext["ui"], "select" | "editor" | "notify">;
};

const previewLimit = 160;

export function terminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n?/g, "\n").replace(/(?![\n\t])\p{Cc}/gu, "");
}

export function displayLabel(text: string): string {
  return terminalText(text).replace(/\s+/gu, " ").trim();
}

function previewText(text: string): string {
  const label = displayLabel(text);
  if (!label) return "[empty]";
  return label.length <= previewLimit ? label : `${label.slice(0, previewLimit - 1)}…`;
}

function proposedPreview(item: FreehandReviewItem): string {
  if (item.op === "drop") return "[drop from context]";
  if (item.op === "restore") return `[restore original] ${previewText(item.originalText)}`;
  return item.proposedText === undefined ? "[no proposed text]" : previewText(item.proposedText);
}

function proposedFull(item: FreehandReviewItem): string {
  if (item.op === "drop") return "[Drop from context]";
  if (item.op === "restore") return terminalText(item.originalText);
  return item.proposedText === undefined ? "" : terminalText(item.proposedText);
}

function decisionPreview(decision: FreehandReviewDecision, item: FreehandReviewItem): string {
  if (decision.action === "accept") {
    return item.proposedText === undefined
      ? `accept ${item.op}`
      : `accept ${item.op}: ${previewText(item.proposedText)}`;
  }
  if (decision.action === "shorten") return `shorten: ${previewText(decision.replacement)}`;
  if (decision.action === "drop") return "drop from context";
  if (decision.action === "restore") return "restore original";
  return "keep";
}

/** Dismissing review leaves the proposal pending. Applying all keep choices rejects it. */
export async function reviewFreehandItems(
  ctx: ReviewContext,
  items: readonly FreehandReviewItem[],
): Promise<FreehandReviewDecision[] | undefined> {
  const keep: FreehandReviewDecision[] = items.map(({ id }) => ({ id, action: "keep" }));
  if (!ctx.hasUI || ctx.mode !== "tui" || items.length === 0 || ctx.signal?.aborted) return;

  const decisions = [...keep];
  const apply = "Apply review choices";
  const discard = "Leave pending";
  const dialog = { signal: ctx.signal, blockedKind: "question" as const };
  while (!ctx.signal?.aborted) {
    const labels = items.map((item, index) =>
      `${index + 1}. [${decisionPreview(decisions[index], item)}] ${displayLabel(item.label)}`,
    );
    const selected = await ctx.ui.select("Freehand review · choose an item", [...labels, apply, discard], dialog);
    if (ctx.signal?.aborted || selected === undefined || selected === discard) return;
    if (selected === apply) return decisions;
    const index = labels.indexOf(selected);
    if (index === -1) return;

    const item = items[index];
    const { id, label, path, currentText, originalText, op } = item;
    const title = displayLabel(label);
    const where = path ? `\nPath: ${displayLabel(path)}` : "";
    const prompt = `Review ${title}${where}\nCurrent: ${previewText(currentText)}` +
      `\nProposed (${op}): ${proposedPreview(item)}\nDecision: ${decisionPreview(decisions[index], item)}`;
    const actions = op === "restore"
      ? ["View current", "View original", "Skip restore", "Restore original", "Back"]
      : ["Accept proposed change", "View current", "View proposed", "Keep current", "Drop from context",
        ...(item.userMessage ? [] : ["Shorten with editable replacement"]), "Back"];
    const choice = await ctx.ui.select(prompt, actions, dialog);
    if (ctx.signal?.aborted) return;
    if (choice === "View current") {
      await ctx.ui.editor(`Current · ${title} (changes discarded)`, terminalText(currentText));
    } else if (choice === "View proposed") {
      await ctx.ui.editor(`Proposed · ${title} (changes discarded)`, proposedFull(item));
    } else if (choice === "View original") {
      await ctx.ui.editor(`Original · ${title} (changes discarded)`, terminalText(originalText));
    } else if (choice === "Accept proposed change") {
      decisions[index] = { id, action: "accept" };
    } else if (choice === "Keep current" || choice === "Skip restore") {
      decisions[index] = { id, action: "keep" };
    } else if (choice === "Restore original") {
      decisions[index] = { id, action: "restore" };
    } else if (choice === "Drop from context") {
      decisions[index] = { id, action: "drop" };
    } else if (choice === "Shorten with editable replacement") {
      const prefill = decisions[index].action === "shorten"
        ? decisions[index].replacement
        : item.proposedText ?? currentText;
      const replacement = await ctx.ui.editor(`Replacement · ${title}`, terminalText(prefill));
      if (replacement === undefined || ctx.signal?.aborted) continue;
      if (!replacement.trim()) {
        ctx.ui.notify("Enter a replacement or choose Drop from context.", "warning");
      } else if (replacement === currentText) {
        decisions[index] = { id, action: "keep" };
      } else {
        decisions[index] = { id, action: "shorten", replacement };
      }
    }
  }
}
