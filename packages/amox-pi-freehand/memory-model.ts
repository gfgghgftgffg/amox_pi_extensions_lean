import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ContextEditableContent,
  ContextEditEntryDraft,
  ProjectedSessionEntry,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";

export type MemoryOperation = { id: string; rev: string } & (
  | { op: "drop" | "restore" }
  | { op: "replace" | "summary"; text: string }
);

export interface MemoryProposal {
  type: "proposal";
  id: string;
  scope: string;
  edits: MemoryOperation[];
}

export interface MemoryRow {
  type: "entry";
  id: string;
  rev: string;
  role: string;
  state: "visible" | "dropped" | "archived" | "protected";
  preview?: string;
  original?: string;
  toolGroup?: string;
}

export type MemoryOriginal = SessionEntry & (
  | { type: "message"; message: { role: "user" | "assistant" | "toolResult" } }
  | { type: "custom_message" }
);

type Message = ProjectedSessionEntry["messages"][number];
interface Target {
  row: MemoryRow;
  original?: MemoryOriginal;
  message?: Message;
}

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function isOriginal(entry: SessionEntry): entry is MemoryOriginal {
  return entry.type === "custom_message" || (entry.type === "message" && (
    entry.message.role === "user" || entry.message.role === "assistant" || entry.message.role === "toolResult"
  ));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseOperation(value: unknown): MemoryOperation {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.rev !== "string") {
    throw new Error("Each edit needs an entry id and rev");
  }
  const { id, rev, op, text } = value;
  if ((op === "drop" || op === "restore") && Object.keys(value).length === 3) {
    return { id, rev, op };
  }
  if ((op === "replace" || op === "summary") && Object.keys(value).length === 4 &&
      typeof text === "string" && text.trim()) {
    return { id, rev, op, text };
  }
  throw new Error(`Invalid ${String(op)} edit for ${id}`);
}

export function parseProposal(value: Record<string, unknown>): MemoryProposal {
  if (Object.keys(value).length !== 4 || typeof value.id !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(value.id) || typeof value.scope !== "string" ||
      !Array.isArray(value.edits) || value.edits.length === 0) {
    throw new Error("Proposal needs a fresh id, scope, and a nonempty edits array");
  }
  return { type: "proposal", id: value.id, scope: value.scope, edits: value.edits.map(parseOperation) };
}

function preview(message: Message | undefined): string | undefined {
  const limit = 280;
  if (!message || message.role === "system") return undefined;
  if (message.role === "compactionSummary" || message.role === "branchSummary") {
    return message.summary.slice(0, limit);
  }
  if (!("content" in message)) return undefined;
  if (typeof message.content === "string") return message.content.slice(0, limit);
  let text = "";
  for (const block of message.content) {
    if (block.type === "text") text += block.text.slice(0, limit);
    if (block.type === "image") text += ` [image ${block.mimeType}]`;
    if (block.type === "toolCall") text += ` [tool ${block.name}]`;
    if (text.length >= limit) break;
  }
  return text.slice(0, limit);
}

function toolCalls(message: Message | undefined) {
  return message?.role === "assistant" ? message.content.filter((block) => block.type === "toolCall") : [];
}

export function buildTargets(
  branch: readonly SessionEntry[],
  projected: readonly ProjectedSessionEntry[],
  protectedIds: ReadonlySet<string>,
): Map<string, Target> {
  const selected = new Map(projected.map((entry) => [entry.sourceEntry.id, entry]));
  const latestEdit = new Map<string, string>();
  for (const { sourceEntry } of projected) {
    if (sourceEntry.type === "context_edit") latestEdit.set(sourceEntry.targetId, sourceEntry.id);
  }
  const targets = new Map<string, Target>();
  let group: string | undefined;
  let calls = new Set<string>();
  for (const entry of branch) {
    if (entry.type !== "message" && entry.type !== "custom_message" &&
        entry.type !== "compaction" && entry.type !== "branch_summary") continue;
    const projection = selected.get(entry.id);
    const message = projection?.messages.find((part) => part.role !== "system") ?? projection?.messages[0];
    const original = isOriginal(entry) ? entry : undefined;
    const role = entry.type === "message" ? entry.message.role : entry.type;
    const isProtected = !original || entry.type === "custom_message" || protectedIds.has(entry.id);
    const state = isProtected ? "protected" : !projection ? "archived" : message ? "visible" : "dropped";
    const description = preview(message);
    let toolGroup: string | undefined;
    if (entry.type === "message" && entry.message.role === "assistant") {
      calls = new Set(toolCalls(entry.message).map((call) => call.id));
      group = calls.size ? entry.id : undefined;
      toolGroup = group;
    } else if (entry.type === "message" && entry.message.role === "toolResult") {
      if (calls.delete(entry.message.toolCallId)) toolGroup = group;
    } else {
      calls.clear();
      group = undefined;
    }
    const row: MemoryRow = { type: "entry", id: entry.id, role, state, rev: digest([
      entry.id, state, latestEdit.get(entry.id), isProtected ? undefined : message,
    ]) };
    if (description) row.preview = description;
    if (toolGroup) row.toolGroup = toolGroup;
    if (original) row.original = `originals/${encodeURIComponent(entry.id)}.json`;
    targets.set(entry.id, { row, original, message });
  }
  return targets;
}

/** Identify new protocol defects without rejecting an unrelated existing malformed or incomplete turn. */
function pairDefects(messages: Iterable<readonly [string, Message | undefined]>): Set<string> {
  const defects = new Set<string>();
  let expected = new Map<string, { id: string; name: string }>();
  const finish = () => {
    for (const [callId, call] of expected) defects.add(`missing result for ${call.id}/${callId}`);
    expected = new Map();
  };
  for (const [id, message] of messages) {
    if (!message) continue;
    if (message.role === "toolResult") {
      const call = expected.get(message.toolCallId);
      if (!call || call.name !== message.toolName) defects.add(`unpaired result ${id}`);
      else expected.delete(message.toolCallId);
      continue;
    }
    finish();
    for (const call of toolCalls(message)) {
      if (expected.has(call.id)) defects.add(`duplicate call ${id}/${call.id}`);
      expected.set(call.id, { id, name: call.name });
    }
  }
  finish();
  return defects;
}

function originalContent(entry: MemoryOriginal): ContextEditableContent {
  if (entry.type === "custom_message") return entry.content ?? [];
  const message = entry.message;
  if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
    return message.content ?? [];
  }
  throw new Error(`Entry ${entry.id} has no editable original content`);
}

export function makeDrafts(
  proposal: MemoryProposal,
  targets: ReadonlyMap<string, Target>,
  projected: readonly ProjectedSessionEntry[],
): ContextEditEntryDraft[] {
  const drafts: ContextEditEntryDraft[] = [];
  const updates = new Map<string, Message | undefined>();
  for (const edit of proposal.edits) {
    if (updates.has(edit.id)) throw new Error(`Conflicting edits for ${edit.id}`);
    const target = targets.get(edit.id);
    if (!target) throw new Error(`Entry ${edit.id} is outside the active branch`);
    const { row, original, message } = target;
    if (!original || row.state === "protected") throw new Error(`Entry ${edit.id} is protected`);
    if (row.state === "archived") throw new Error(`Entry ${edit.id} is outside Pi's retained context`);
    if (row.rev !== edit.rev) throw new Error(`Stale revision for ${edit.id}`);
    if (row.state === "dropped" && edit.op !== "restore") {
      throw new Error(`Entry ${edit.id} is dropped. Restore it first`);
    }
    let replacement: ContextEditEntryDraft["replacement"];
    let after: Message | undefined;
    if (edit.op === "drop") {
      replacement = null;
    } else {
      if (original.type !== "message") throw new Error(`Entry ${edit.id} is protected`);
      const from = message ?? original.message;
      if (from.role !== "user" && from.role !== "assistant" && from.role !== "toolResult") {
        throw new Error(`Entry ${edit.id} has unsupported content`);
      }
      if (edit.op === "restore") {
        replacement = { content: structuredClone(originalContent(original)) };
      } else if ("text" in edit) {
        const text = { type: "text" as const, text: edit.text };
        if (from.role === "assistant") {
          // Keep opaque reasoning and call blocks in their original order.
          const blocks = from.content.filter((block) => block.type !== "text");
          const index = from.content.findIndex((block) => block.type === "text");
          replacement = { content: [...blocks.slice(0, index < 0 ? blocks.length : index), text,
            ...blocks.slice(index < 0 ? blocks.length : index)] };
        } else {
          replacement = { content: from.role === "user" ? edit.text : [text] };
        }
      } else {
        throw new Error(`Unsupported edit for ${edit.id}`);
      }
      if (message && isDeepStrictEqual(from.content, replacement.content)) {
        throw new Error(`Entry ${edit.id} already has the requested content`);
      }
      after = { ...from, content: replacement.content } as Message;
    }
    updates.set(edit.id, after);
    drafts.push({ type: "context_edit", targetId: edit.id, replacement });
  }
  const current = projected.flatMap<[string, Message | undefined]>(({ sourceEntry, messages }) =>
    messages.length ? messages.map((message) => [sourceEntry.id, message]) : [[sourceEntry.id, undefined]],
  );
  const candidate = pairDefects(current.map(([id, message]) => [id, updates.has(id) ? updates.get(id) : message]));
  if (candidate.size === 0) return drafts;
  const baseline = pairDefects(current);
  for (const defect of candidate) {
    if (!baseline.has(defect)) throw new Error(`Tool call/result mismatch: ${defect}`);
  }
  return drafts;
}
