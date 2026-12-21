import { isDeepStrictEqual } from "node:util";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import {
  buildSessionProjection, type ContextEditEntry, type SessionBoundaryDraft, type SessionEntry, type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { HostSnapshot } from "./host-adapter.ts";
import { digest, isOriginal, isRecord } from "./memory-model.ts";

const memoryMarker = "amox-pi-freehand.memory-v1";
const rollbackMarker = "amox-pi-freehand.rollback-v1";

const historyRejections = [
  // OpenAI Chat Completions and Responses.
  /messages with role ['"]tool['"] must be a response to a preceding message with ['"]tool_calls['"]/i,
  /an assistant message with ['"]tool_calls['"] must be followed by tool messages/i,
  /no tool (?:output found for (?:function|tool) call|call found for function call output)\b/i,
  // Anthropic Messages.
  /unexpected tool_use_id found in tool_result blocks/i,
  /tool_use ids were found without tool_result blocks immediately after/i,
  /tool_result block must have a corresponding tool_use block in the previous message/i,
  /thinking or redacted_thinking blocks in the latest assistant message cannot be modified/i,
  // Gemini function calls.
  /function response turn (?:must come|comes) immediately after a function call turn/i,
  /number of function response parts (?:must be|is) equal to the number of function call parts/i,
  // Role ordering and an empty history.
  /(?:first message|conversation) must (?:be a user message|start with a user message|have role ['"]user['"])/i,
  /roles must alternate between ['"]?user['"]? and ['"]?assistant['"]?/i,
  /\bmessages:\s*at least one message is required\b/i,
];

function rejectsHistory(event: TurnEndEvent): boolean {
  const { message } = event;
  if (event.outcome !== "error" || message.role !== "assistant" || message.stopReason !== "error") return false;
  const error = message.errorMessage?.trim();
  if (!error || isContextOverflow(message) || isRetryableAssistantError(message)) return false;
  const status = /^(?:Error:\s*)?(?:[\w .-]+ error \(|HTTP(?: status)? )?([1-5]\d{2})\b/i.exec(error)?.[1];
  if (status && status !== "400" && status !== "422") return false;
  if (/\b(?:authentication_error|invalid_api_key|permission_error|unauthorized|forbidden)\b/i.test(error)) return false;
  return historyRejections.some(pattern => pattern.test(error));
}

function acceptedAssistant(entry: SessionEntry): boolean {
  if (entry.type !== "message" || entry.message.role !== "assistant") return false;
  const { stopReason } = entry.message;
  return stopReason === "stop" || stopReason === "toolUse" || stopReason === "length" || stopReason === "deferred";
}

/** Gets the contiguous persisted edits covered by a validated Freehand marker. */
export function markerEdits(branch: readonly SessionEntry[], index: number): ContextEditEntry[] | undefined {
  const marker = branch[index];
  if (marker?.type !== "custom" || marker.customType !== memoryMarker || !isRecord(marker.data)) return;
  const { id, count, hash } = marker.data;
  if (typeof id !== "string" || !id || typeof count !== "number" || !Number.isSafeInteger(count) ||
      count < 1 || count > index || typeof hash !== "string") return;
  const edits = branch.slice(index - count, index);
  if (!edits.every(entry => entry.type === "context_edit") || new Set(edits.map(edit => edit.targetId)).size !== count) return;
  const drafts = edits.map(({ type, targetId, replacement }) => ({ type, targetId, replacement }));
  if (digest(drafts) === hash) return edits;
}

function affectsHistory(entry: SessionEntry): boolean {
  return entry.type === "message" || entry.type === "custom_message" || entry.type === "context_edit" ||
    entry.type === "compaction" || entry.type === "branch_summary" ||
    (entry.type === "custom" && (entry.customType === memoryMarker || entry.customType === rollbackMarker));
}

/** Returns only additional drafts. Continuation and any failed-response omission belong to the caller. */
export function providerDecision(snapshot: HostSnapshot, event: TurnEndEvent): { entries: SessionBoundaryDraft[]; rolledBack: boolean } | undefined {
  if (!rejectsHistory(event) || event.toolResults.length || event.toolResultEntryIds.length) return;
  if ([...snapshot.drafts, ...event.entries].some(draft => draft.type === "compaction" || draft.type === "context_edit")) return;

  const { branch } = snapshot;
  let failedIndex = branch.length - 1;
  while (failedIndex >= 0 && !affectsHistory(branch[failedIndex])) failedIndex--;
  const failed = branch[failedIndex];
  if (failed?.type !== "message" || failed.id !== event.messageEntryId || !isDeepStrictEqual(failed.message, event.message)) return;
  const current = new Map(snapshot.projection.map(entry => [entry.sourceEntry.id, entry]));
  if (!isDeepStrictEqual(current.get(failed.id)?.messages, [failed.message])) return;

  const markerEntryIds: string[] = [];
  const editIds = new Set<string>();
  const latestEdits = new Map<string, ContextEditEntry>();
  let firstEdit = failedIndex;
  for (let index = failedIndex - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry.type === "compaction" || entry.type === "branch_summary" || acceptedAssistant(entry) ||
        (entry.type === "custom" && entry.customType === rollbackMarker)) break;
    if (entry.type !== "custom" || entry.customType !== memoryMarker) continue;
    const edits = markerEdits(branch, index);
    if (!edits) return;
    firstEdit = index - edits.length;
    markerEntryIds.unshift(entry.id);
    for (const edit of edits) {
      editIds.add(edit.id);
      if (!latestEdits.has(edit.targetId)) latestEdits.set(edit.targetId, edit);
    }
    index = firstEdit;
  }
  if (!latestEdits.size) return;

  // A disjoint edit (such as omitting Freehand's review turn) stays in place.
  // A foreign overwrite of any rollback target makes the batch ambiguous.
  if (branch.slice(firstEdit, failedIndex).some(entry => entry.type === "context_edit" &&
      !editIds.has(entry.id) && latestEdits.has(entry.targetId))) return;

  const before = new Map(buildSessionProjection(branch.slice(0, firstEdit)).entries.map(entry => [entry.sourceEntry.id, entry]));
  const effectiveEdits = new Map<string, string>();
  for (const { sourceEntry } of snapshot.projection) {
    if (sourceEntry.type === "context_edit") effectiveEdits.set(sourceEntry.targetId, sourceEntry.id);
  }
  const entries: SessionBoundaryDraft[] = [];
  for (const [targetId, edit] of latestEdits) {
    const prior = before.get(targetId);
    const now = current.get(targetId);
    if (!prior || !now || prior.sourceEntry.type !== "message" || !isOriginal(prior.sourceEntry) ||
        effectiveEdits.get(targetId) !== edit.id || !isDeepStrictEqual(prior.sourceEntry, now.sourceEntry)) return;
    if (isDeepStrictEqual(prior.messages, now.messages)) continue;
    const message = prior.messages[0];
    if (message && message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") return;
    entries.push({ type: "context_edit", targetId, replacement: message ? { content: structuredClone(message.content) } : null });
  }
  if (!entries.length) return;
  entries.push({ type: "custom", customType: rollbackMarker, data: { markerEntryIds, failedEntryId: failed.id } });
  return { entries, rolledBack: true };
}
