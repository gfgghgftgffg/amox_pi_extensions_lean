import { isDeepStrictEqual } from "node:util";
import { dirname, join } from "node:path";
import { rmSync } from "node:fs";
import { estimateTokens, type ContextWithSystemEvent } from "@earendil-works/pi-coding-agent";
import type { HostSnapshot } from "./host-adapter.ts";
import { DEFAULT_WORKING_SET_TOKENS } from "./config.ts";
import { markerEdits } from "./rollback.ts";
import { atomicWrite, privateDirectory } from "./memory-store.ts";
import { digest, isRecord, type MemoryRow } from "./memory-model.ts";

type Message = ContextWithSystemEvent["messages"][number];

// Match the actual hook input, never a redacted or ambiguous projection by timestamp alone.
export function requestRows(snapshot: HostSnapshot, input: readonly Message[]) {
  const candidates = new Map<number, Message[]>();
  for (const message of input) {
    if (message.role === "system") continue;
    const bucket = candidates.get(message.timestamp) ?? [];
    bucket.push(message);
    candidates.set(message.timestamp, bucket);
  }
  const owned = new Set<string>();
  for (const [i, entry] of snapshot.branch.entries()) {
    if (entry.type === "context_edit") owned.delete(entry.targetId);
    if (entry.type === "custom") for (const edit of markerEdits(snapshot.branch, i) ?? []) owned.add(edit.targetId);
  }
  const visible = new Set<string>();
  const matches = new Map<Message, string>();
  const ambiguous = new Set<Message>();
  for (const { sourceEntry, messages } of snapshot.projection) {
    const { id } = sourceEntry;
    if (messages.length === 0 && owned.has(id)) visible.add(id);
    if (messages.length !== 1 || messages[0].role === "system") continue;
    const message = messages[0];
    const found = candidates.get(message.timestamp)?.filter(m => isDeepStrictEqual(m, message));
    if (found?.length !== 1) continue;
    const actual = found[0];
    if (matches.has(actual)) ambiguous.add(actual);
    matches.set(actual, id);
  }
  for (const message of ambiguous) matches.delete(message);
  for (const id of matches.values()) visible.add(id);
  return { visible, matches };
}

export function workingLimit(configured: number | undefined, window: number | undefined) {
  return Math.min(configured ?? DEFAULT_WORKING_SET_TOKENS, window ? Math.floor(window * 0.7) : Infinity);
}

// Temporary emergency views never replace the input used to measure native edits.
export class WorkingSet {
  private folded = new Map<string, { rev: string; path: string; custom: boolean }>();

  revoke(id: string) {
    const item = this.folded.get(id);
    if (item?.custom) rmSync(item.path, { force: true });
    this.folded.delete(id);
  }

  clear() {
    for (const id of this.folded.keys()) this.revoke(id);
  }

  retain(visible: ReadonlySet<string>, rows: readonly MemoryRow[]) {
    if (!this.folded.size) return;
    const revisions = new Map(rows.map(row => [row.id, row.rev]));
    for (const [id, item] of this.folded) {
      if (!visible.has(id) || revisions.get(id) !== item.rev) this.revoke(id);
    }
  }

  project(messages: Message[], matches: Map<Message, string>, rows: readonly MemoryRow[],
    transcript: string, level: number, preview = false) {
    const index = new Map(rows.map(row => [row.id, row]));
    const output = messages.slice();
    for (const [i, message] of messages.entries()) {
      const size = estimateTokens(message);
      const id = matches.get(message);
      if (!id || size < 256) continue;
      const row = index.get(id);
      if (!row) continue;
      if (message.role !== "custom" && message.role !== "toolResult" && message.role !== "assistant") continue;
      if (message.role === "custom") {
        if (!isRecord(message.details) || message.details.freehand !== "data") continue;
      } else if (row.state !== "visible") continue;
      // Never replace an assistant's signatures, reasoning or calls with text.
      const content = message.content;
      if (typeof content !== "string" && content.some(block => block.type !== "text")) continue;
      const text = typeof content === "string" ? content : content.map(block => block.type === "text" ? block.text : "").join("\n");
      const custom = message.role !== "toolResult" || !row.textPath;
      const key = message.role === "custom" ? digest(text) : row.rev;
      const path = join(dirname(transcript), custom ? `data/${encodeURIComponent(id)}-${key.slice(0, 16)}.txt` : row.textPath!);
      const label = `[Freehand data ${id}; read a range from ${JSON.stringify(path)} for exact evidence]`;
      const excerpt = level === 1 ? `${label}\n${text.slice(0, 320)}\n[...]\n${text.slice(-320)}` : label;
      const replacement = { ...message, content: [{ type: "text" as const, text: excerpt }] };
      if (size <= estimateTokens(replacement)) continue;
      if (!preview && custom && this.folded.get(id)?.path !== path) {
        this.revoke(id);
        privateDirectory(dirname(path));
        atomicWrite(path, text, 0o400);
      }
      if (!preview) this.folded.set(id, { rev: row.rev, path, custom });
      matches.delete(message);
      matches.set(replacement, id);
      output[i] = replacement;
    }
    return output;
  }
}
