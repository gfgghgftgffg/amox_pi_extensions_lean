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
  textPath?: string;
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
  retainedState: "visible" | "dropped" | "archived";
  editable: boolean;
  canRestore: boolean;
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
  throw new Error("Each edit needs drop or restore, or replace or summary with nonempty text");
}

export function parseProposal(value: Record<string, unknown>): MemoryProposal {
  if (value.type !== "proposal" || Object.keys(value).length !== 4 || !isProposalId(value.id) ||
      typeof value.scope !== "string" ||
      !Array.isArray(value.edits) || value.edits.length === 0) {
    throw new Error("Proposal needs a fresh id, scope, and a nonempty edits array");
  }
  return { type: "proposal", id: value.id, scope: value.scope, edits: value.edits.map(parseOperation) };
}

export function isProposalId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(value);
}

export function originalStem(id: string): string {
  return `v2-${digest(id)}`;
}

function preview(message: Message | undefined): string | undefined {
  const limit = 280;
  if (message?.role !== "assistant" && message?.role !== "toolResult") return undefined;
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
  visibleIds: ReadonlySet<string> | undefined,
  committedEdits: ReadonlySet<string>,
  reviewedDrops: ReadonlySet<string>,
): Map<string, Target> {
  const selected = new Map(projected.map((entry) => [entry.sourceEntry.id, entry]));
  const latestEdit = new Map<string, string>();
  const externalEdits = new Set<string>();
  for (const entry of branch) {
    if (entry.type === "context_edit" && !committedEdits.has(entry.id)) externalEdits.add(entry.targetId);
  }
  for (const { sourceEntry } of projected) {
    if (sourceEntry.type === "context_edit") latestEdit.set(sourceEntry.targetId, sourceEntry.id);
  }
  const targets = new Map<string, Target>();
  let group: string | undefined;
  let calls = new Map<string, string>();
  for (const entry of branch) {
    if (entry.type !== "message" && entry.type !== "custom_message" &&
        entry.type !== "compaction" && entry.type !== "branch_summary") continue;
    const projection = selected.get(entry.id);
    const message = projection?.messages.find((part) => part.role !== "system") ?? projection?.messages[0];
    const original = isOriginal(entry) ? entry : undefined;
    const role = entry.type === "message" ? entry.message.role : entry.type;
    const protectedEntry = !original || entry.type === "custom_message" || protectedIds.has(entry.id);
    const listed = visibleIds?.has(entry.id) ?? true;
    const retainedState = !projection ? "archived" : message ? "visible" : "dropped";
    const editId = latestEdit.get(entry.id);
    const state = protectedEntry || !listed ? "protected" : retainedState;
    const reviewedUserDrop = !!editId && reviewedDrops.has(editId);
    const unfilteredOriginal = !editId || !externalEdits.has(entry.id);
    const editable = !protectedEntry && (listed || (role === "user" &&
      (retainedState === "visible" || (retainedState === "dropped" && reviewedUserDrop))));
    const canRestore = role === "user"
      ? retainedState === "dropped" && unfilteredOriginal && (visibleIds === undefined || reviewedUserDrop)
      : unfilteredOriginal;
    let toolGroup: string | undefined;
    if (entry.type === "message" && entry.message.role === "assistant") {
      calls = new Map(toolCalls(entry.message).map((call) => [call.id, call.name]));
      group = calls.size ? entry.id : undefined;
      toolGroup = group;
    } else if (entry.type === "message" && entry.message.role === "toolResult") {
      if (calls.get(entry.message.toolCallId) === entry.message.toolName) {
        calls.delete(entry.message.toolCallId);
        toolGroup = group;
      }
    } else {
      calls.clear();
      group = undefined;
    }
    // Pi's original entries and context edits are immutable. Hash their identities, not megabytes of content.
    const row: MemoryRow = { type: "entry", id: entry.id, role, state, rev: digest([entry.id, state, editId, retainedState]) };
    if (state === "visible" || state === "dropped") {
      const description = preview(message);
      if (description) row.preview = description;
      if (toolGroup) row.toolGroup = toolGroup;
      if (unfilteredOriginal && (role === "assistant" || role === "toolResult")) {
        const stem = `originals/${originalStem(entry.id)}`;
        row.original = `${stem}.json`;
        // The host can page a visible result through this file only while its text is the original.
        if (role === "toolResult" && (!editId || state === "dropped")) row.textPath = `${stem}.txt`;
      }
    }
    targets.set(entry.id, { row, original, message, retainedState, editable, canRestore });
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
    const { row, original, message, retainedState, editable, canRestore } = target;
    if (!original || !editable) throw new Error(`Entry ${edit.id} is protected`);
    if (retainedState === "archived") throw new Error(`Entry ${edit.id} is outside Pi's retained context`);
    // Older published views can become stale even when their selected content happens to be unchanged.
    if (row.rev !== edit.rev) throw new Error(`Stale revision for ${edit.id}`);
    if (row.role === "user" && edit.op !== "drop" && edit.op !== "restore") {
      throw new Error(`User entry ${edit.id} can only be dropped or restored with explicit review`);
    }
    if (edit.op === "restore" && !canRestore) throw new Error(`Entry ${edit.id} has no eligible original to restore`);
    if (retainedState === "dropped" && edit.op !== "restore") {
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
          // Responses serializes text as a separate item. Never insert it between calls and outputs.
          const firstCall = from.content.findIndex(block => block.type === "toolCall");
          const firstText = from.content.findIndex(block => block.type === "text");
          if (firstCall >= 0 && firstText < 0) {
            throw new Error(`Tool call entry ${edit.id} has no text to shorten. Select the tool result or the complete tool group`);
          }
          const blocks = from.content.filter(block => block.type !== "text");
          const index = firstText < 0 ? blocks.length : firstCall < 0 ? firstText : Math.min(firstCall, firstText);
          replacement = { content: [...blocks.slice(0, index), text, ...blocks.slice(index)] };
        } else {
          replacement = { content: [text] };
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
