import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import type { ExtensionContext, ProjectedSessionEntry, SessionBoundaryDraft, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildTargets, digest, isOriginal, isProposalId, isRecord, makeDrafts, parseOperation, parseProposal,
  type MemoryOperation, type MemoryOriginal, type MemoryProposal, type MemoryRow,
} from "./memory-model.ts";
import { atomicWrite, claimInbox, OriginalStore, privateDirectory, readOptional } from "./memory-store.ts";

export type { MemoryOperation, MemoryOriginal, MemoryProposal, MemoryRow } from "./memory-model.ts";

export type MemorySession = Pick<ExtensionContext["sessionManager"],
  "getSessionId" | "getEntries" | "getBranch" | "buildSessionProjection">;

/** Only invalid model replies are skippable. Storage and boundary errors still stop the review. */
export class InvalidReviewResponse extends Error {}

export type MemoryInput = { line: string; editableIds: ReadonlySet<string> } | { proposal: MemoryProposal };

export interface MemoryOptions {
  /** Additional active user or control entries the host needs to keep intact. */
  protectedIds?: readonly string[];
  /** Entries still visible in the host projection, including retained IDs the host previously exposed. */
  visibleIds?: ReadonlySet<string>;
  /** Mode for the view being written. A newly collected proposal inherits the more restrictive mode. */
  requireReview?: boolean;
}

export interface MemoryStageOptions extends MemoryOptions {
  /** Existing drafts from earlier handlers. Append the returned drafts after them. */
  priorDrafts?: readonly SessionBoundaryDraft[];
  check?: (drafts: readonly SessionBoundaryDraft[]) => void;
}

export type MemoryAdjustment = { id: string } & (
  | { op: "keep" | "drop" | "restore" }
  | { op: "replace" | "summary"; text: string }
);

export interface MemoryReceipt {
  id: string;
  status: "applied" | "rejected" | "interrupted" | "rolled_back";
  reason?: string;
}

export interface MemoryView {
  transcriptPath: string;
  proposalPath: string;
  scope: string;
  rangeView?: string;
  rows: MemoryRow[];
  pending?: MemoryProposal;
  approved?: MemoryProposal;
  pendingRequiresReview: boolean;
  recovering?: string;
  receipts: MemoryReceipt[];
  newReceiptIds: readonly string[];
  notices: string[];
}

const markerType = "amox-pi-freehand.memory-v1";
const receiptLimit = 12;

interface Submitted {
  id: string;
  count: number;
  hash: string;
  reviewed?: boolean;
}

interface State {
  version: 1;
  pending?: MemoryProposal;
  approved?: MemoryProposal;
  approvedWithReview?: boolean;
  viewRequiresReview?: boolean;
  publishedView?: string;
  pendingRequiresReview?: boolean;
  recovering?: string;
  submitted?: Submitted;
  receipts: MemoryReceipt[];
}

interface Snapshot {
  scope: string;
  sessionDir: string;
  projected: ProjectedSessionEntry[];
  transcriptPath: string;
  proposalPath: string;
  statePath: string;
  targets: ReturnType<typeof buildTargets>;
  committed: Committed[];
}

interface Committed extends Submitted {
  markerId: string;
  rolledBack?: boolean;
  edits: Extract<SessionEntry, { type: "context_edit" }>[];
}

function readState(path: string): State {
  const data = readOptional(path);
  if (data === undefined) return { version: 1, receipts: [] };
  try {
    const state = JSON.parse(data) as State;
    if (state.version !== 1 || !Array.isArray(state.receipts)) throw new Error("unsupported state format");
    return state;
  } catch (error) {
    throw new Error(`Cannot read Freehand state at ${path}`, { cause: error });
  }
}

function writeState(snapshot: Pick<Snapshot, "statePath">, state: State): void {
  atomicWrite(snapshot.statePath, `${JSON.stringify(state)}\n`);
}

/** A first-child continuation keeps its scope. Alternate children start their own scopes. */
function branchKey(branch: readonly SessionEntry[], entries: readonly SessionEntry[]): string {
  const firstChild = new Map<string | null, string>();
  for (const entry of entries) {
    if (!firstChild.has(entry.parentId)) firstChild.set(entry.parentId, entry.id);
  }
  const leaf = branch.at(-1);
  // Navigating back to a point with descendants must not consume that descendant's proposals.
  if (leaf && firstChild.has(leaf.id)) return `cursor:${leaf.id}`;
  if (!leaf && firstChild.has(null)) return "cursor:root";
  let key = "main";
  for (const entry of branch) {
    if (firstChild.get(entry.parentId) !== entry.id) key = `branch:${entry.id}`;
  }
  return key;
}

function markers(branch: readonly SessionEntry[], cache: WeakMap<SessionEntry, Committed | null>): Committed[] {
  const reverted = new Set<string>();
  const result = branch.flatMap((entry, index) => {
    if (entry.type === "custom" && entry.customType === "amox-pi-freehand.rollback-v1" && isRecord(entry.data) && Array.isArray(entry.data.markerEntryIds)) {
      for (const id of entry.data.markerEntryIds) if (typeof id === "string") reverted.add(id);
    }
    if (entry.type !== "custom" || entry.customType !== markerType || !isRecord(entry.data)) return [];
    const cached = cache.get(entry);
    if (cached !== undefined) return cached ? [cached] : [];
    const { id, count, hash, reviewed } = entry.data;
    if (typeof id !== "string" || typeof count !== "number" || !Number.isSafeInteger(count) ||
        count < 1 || count > index || typeof hash !== "string") return [];
    const edits = branch.slice(index - count, index).filter(part => part.type === "context_edit");
    const match = edits.length === count && digest(edits.map(({ type, targetId, replacement }) => ({
      type, targetId, replacement,
    }))) === hash;
    const marker = match ? { id, count, hash, reviewed: reviewed === true, edits, markerId: entry.id } : null;
    cache.set(entry, marker);
    return marker ? [marker] : [];
  });
  return result.map(marker => reverted.has(marker.markerId) ? { ...marker, rolledBack: true } : marker);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function needsUserReview(snapshot: Snapshot, proposal: MemoryProposal): boolean {
  return proposal.edits.some(edit => snapshot.targets.get(edit.id)?.row.role === "user");
}

function validate(snapshot: Snapshot, proposal: MemoryProposal, approvedWithReview?: boolean) {
  if (proposal.scope !== snapshot.scope) throw new Error("Proposal scope does not match the active branch");
  if (approvedWithReview === false && needsUserReview(snapshot, proposal)) {
    throw new Error(`Proposal ${proposal.id} requires explicit review for user entries`);
  }
  const drafts = makeDrafts(proposal, snapshot.targets, snapshot.projected);
  // A new proposal ID, revision or ordering does not change what the provider sees.
  const rejected = snapshot.committed.filter(marker => marker.rolledBack && marker.count === drafts.length);
  if (rejected.length && !proposal.edits.some(edit => edit.op === "restore")) {
    const fingerprint = (edits: readonly Pick<typeof drafts[number], "targetId" | "replacement">[]) =>
      digest(edits.map(({ targetId, replacement }) => [targetId, replacement] as const).sort(([a], [b]) => a.localeCompare(b)));
    const candidate = fingerprint(drafts);
    if (rejected.some(marker => fingerprint(marker.edits) === candidate)) {
      throw new Error("The provider already rejected this history change. Choose a different edit.");
    }
  }
  return drafts;
}

interface InputLine {
  path: string;
  line: number;
  raw: string;
  draft?: Record<string, unknown>;
  reason?: string;
}

function readInputs(path: string, source: string, rows?: Record<string, unknown>[], lineOffset = 0): InputLine[] {
  const inputs: InputLine[] = [];
  const lines = source.split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const input: InputLine = { path, line: lineOffset + index + 1, raw: index + 1 < lines.length ? `${line}\n` : line };
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      input.reason = "Invalid JSON. Put each proposal on one line";
    }
    if (!input.reason) {
      if (!isRecord(record)) input.reason = "Expected a proposal JSON object";
      else if (record.type === "proposal" || "replaces" in record) input.draft = record;
      else if (rows && record.type === "entry") {
        rows.push(record);
        continue;
      } else if (rows && (record.type === "transcript" || record.type === "receipt")) continue;
      else input.reason = "Expected a proposal with type 'proposal' or a numbered range with 'replaces'";
    }
    inputs.push(input);
  }
  return inputs;
}

function rangeView(count: number, hash: string): string {
  return `${count}-${hash.slice(0, 16)}`;
}

function rangeProposal(draft: Record<string, unknown>, rows: readonly Record<string, unknown>[],
  snapshot: Snapshot, publishedView: string | undefined, id: string): MemoryProposal {
  const { scope, targets } = snapshot;
  const stale = "Stale Freehand view. Copy the exact view string from line 1 of the current transcript and recheck the target row numbers";
  if (!publishedView || digest([scope, rows]) !== publishedView) throw new Error(stale);
  let viewCount = rows.length;
  if (draft.view !== publishedView.slice(0, 16) && draft.view !== rangeView(viewCount, publishedView)) {
    const match = typeof draft.view === "string" ? /^(\d+)-[a-f0-9]{16}$/.exec(draft.view) : null;
    viewCount = Number(match?.[1]);
    // Extra rows appended since the model read the view do not renumber its entries.
    if (!Number.isSafeInteger(viewCount) || viewCount < 1 || viewCount > rows.length ||
        draft.view !== rangeView(viewCount, digest([scope, rows.slice(0, viewCount)]))) throw new Error(stale);
  }
  const range = draft.replaces;
  if (!Array.isArray(range) || (range.length !== 1 && range.length !== 2) ||
      range.some(value => typeof value !== "number" || !Number.isSafeInteger(value))) {
    throw new Error("replaces must be an inclusive range of numbered transcript entries");
  }
  const [start, end = start] = range;
  if (start < 1 || end < start || end > viewCount) {
    throw new Error("replaces must be an inclusive range of numbered transcript entries");
  }
  if (Object.keys(draft).some(key => key !== "view" && key !== "replaces" && key !== "content") ||
      ("content" in draft && (typeof draft.content !== "string" || !draft.content.trim()))) {
    throw new Error("A range proposal accepts view, replaces, and optional nonempty content");
  }
  const selected = rows.slice(start - 1, end);
  const first = selected[0];
  let summary = first;
  let preservedGroup: unknown;
  if (typeof draft.content === "string" && first.role === "assistant" && first.toolGroup === first.id &&
      selected[1]?.toolGroup === first.id) {
    const group = selected.filter(row => row.toolGroup === first.id);
    const call = typeof first.id === "string" ? targets.get(first.id)?.message : undefined;
    const calls = call?.role === "assistant" ? call.content.filter(block => block.type === "toolCall") : [];
    const results = group.slice(1).map(row => typeof row.id === "string" ? targets.get(row.id) : undefined);
    const resultCalls = new Map(results.flatMap(result => result?.message?.role === "toolResult"
      ? [[result.message.toolCallId, result.message.toolName] as const] : []));
    if (calls.length !== results.length || calls.length !== resultCalls.size ||
        !calls.every(call => resultCalls.get(call.id) === call.name) || group.some(row => typeof row.id !== "string" ||
          targets.get(row.id)?.row.state !== "visible" || targets.get(row.id)?.row.rev !== row.rev)) {
      throw new Error("A tool-group range summary needs the whole current call/result group");
    }
    summary = group[1];
    preservedGroup = first.id;
  }
  const edits = selected.filter(row => row === summary || !preservedGroup || row.toolGroup !== preservedGroup).map(row => parseOperation(
    row === summary && typeof draft.content === "string"
      ? { id: row.id, rev: row.rev, op: "summary", text: draft.content }
      : { id: row.id, rev: row.rev, op: "drop" },
  ));
  return { type: "proposal", id, scope, edits };
}

/** A host should synchronize once the shell writers for a tool batch have finished. */
export class FreehandMemory {
  readonly rootDir: string;
  private readonly originals = new OriginalStore();
  private readonly markerCache = new WeakMap<SessionEntry, Committed | null>();
  private lastPublished?: { path: string; content: string; rows: Record<string, unknown>[]; lineCount: number };

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
  }

  private location(session: MemorySession, branch = session.getBranch()) {
    const sessionKey = digest(session.getSessionId());
    const scope = digest([sessionKey, branchKey(branch, session.getEntries())]);
    const sessionDir = join(this.rootDir, sessionKey);
    const dir = join(sessionDir, scope);
    return { scope, sessionDir, statePath: join(dir, "state.json"), transcriptPath: join(dir, "transcript.jsonl"),
      proposalPath: join(dir, "proposals.jsonl") };
  }

  recoveryArmed(session: MemorySession): boolean {
    const state = readState(this.prepare(session).statePath);
    return !!state.approved && state.approved.id === state.recovering;
  }

  private snapshot(session: MemorySession, options?: MemoryOptions): Snapshot {
    const branch = session.getBranch();
    const location = this.prepare(session, branch);
    const projected = session.buildSessionProjection().entries;
    const committed = markers(branch, this.markerCache);
    const committedEdits = new Set<string>();
    const reviewedDrops = new Set<string>();
    for (const marker of committed) {
      for (const edit of marker.edits) {
        committedEdits.add(edit.id);
        if (marker.reviewed && edit.replacement === null) reviewedDrops.add(edit.id);
      }
    }
    return {
      ...location, committed, projected,
      targets: buildTargets(branch, projected, new Set(options?.protectedIds), options?.visibleIds, committedEdits, reviewedDrops),
    };
  }

  private prepare(session: MemorySession, branch?: SessionEntry[]) {
    const location = this.location(session, branch);
    privateDirectory(this.rootDir);
    privateDirectory(location.sessionDir);
    privateDirectory(dirname(location.statePath));
    return location;
  }

  /** Collect the shell proposal, reconcile persisted Pi drafts, and refresh transcript and originals. */
  sync(session: MemorySession, options?: MemoryOptions, response?: MemoryInput): MemoryView {
    const snapshot = this.snapshot(session, options);
    const state = readState(snapshot.statePath);
    const previousState = JSON.stringify(state);
    const priorReceiptCount = state.receipts.length;
    const notices: string[] = [];
    const committed = snapshot.committed;
    const applied = committed.map(({ id, rolledBack }): MemoryReceipt => ({ id, status: rolledBack ? "rolled_back" : "applied" }));
    const usedIds = new Set([...applied, ...state.receipts].map(({ id }) => id));
    if (state.submitted) {
      const { id, count, hash } = state.submitted;
      const status = committed.some((item) => item.id === id && item.count === count && item.hash === hash &&
        (!state.submitted?.reviewed || item.reviewed))
        ? "applied" : "interrupted";
      const receipt: MemoryReceipt = { id, status };
      if (status === "interrupted") {
        receipt.reason = "Pi did not persist the complete batch. Check the transcript before proposing fresh edits";
        notices.push(`${id}: ${receipt.reason}`);
      }
      state.receipts.push(receipt);
      usedIds.add(id);
      delete state.submitted;
    }
    for (const marker of committed) {
      if (!marker.rolledBack) continue;
      const receipt = state.receipts.find(r => r.id === marker.id);
      if (receipt) receipt.status = "rolled_back";
    }
    const open = state.approved ?? state.pending;
    if (open) {
      try {
        validate(snapshot, open, state.approved ? state.approvedWithReview === true : undefined);
        if (state.pending && needsUserReview(snapshot, state.pending)) state.pendingRequiresReview = true;
      } catch (error) {
        const reason = errorMessage(error);
        notices.push(`${open.id}: ${reason}`);
        state.receipts.push({ id: open.id, status: "rejected", reason });
        usedIds.add(open.id);
        delete state.pending;
        delete state.approved;
        delete state.approvedWithReview;
        delete state.pendingRequiresReview;
        delete state.recovering;
      }
    }

    const inbox = claimInbox(snapshot.proposalPath);
    const source = readOptional(snapshot.transcriptPath) ?? "";
    const published = this.lastPublished?.path === snapshot.transcriptPath && source.startsWith(this.lastPublished.content)
      ? this.lastPublished : undefined;
    const publishedRows = published ? [...published.rows] : [];
    const inputs = [
      ...readInputs(snapshot.proposalPath, inbox?.contents ?? ""),
      ...readInputs(snapshot.transcriptPath, source.slice(published?.content.length ?? 0), publishedRows, published?.lineCount),
    ];

    const collect = (draft: Record<string, unknown>, id: string | undefined, direct?: MemoryInput) => {
      const active = state.pending ?? state.approved;
      const proposal = id && "replaces" in draft
        ? rangeProposal(draft, publishedRows, snapshot, state.publishedView, id)
        : parseProposal(draft);
      if (usedIds.has(proposal.id) || active?.id === proposal.id) {
        throw new Error(`Proposal id ${proposal.id} has already been collected. Use a fresh id to retry`);
      }
      if (active) throw new Error(`Resolve proposal ${active.id} through /freehand review, then resubmit with a fresh id`);
      if (direct && "editableIds" in direct && proposal.edits.some(edit => edit.op === "restore" || !direct.editableIds.has(edit.id))) {
        throw new Error("Target review can only shorten or drop the editable entries listed in its prompt");
      }
      validate(snapshot, proposal);
      state.pending = proposal;
      state.pendingRequiresReview = needsUserReview(snapshot, proposal) ||
        state.viewRequiresReview !== false || options?.requireReview !== false;
    };

    for (const input of inputs) {
      const { draft } = input;
      const rangeId = draft && "replaces" in draft && draft.type !== "proposal" ? `range-${randomUUID()}` : undefined;
      try {
        if (!draft) throw new Error(input.reason);
        collect(draft, rangeId);
      } catch (error) {
        const reason = errorMessage(error);
        const fingerprint = digest([basename(input.path), input.raw]);
        const invalidId = `invalid-${fingerprint}`;
        let id = !rangeId && isProposalId(draft?.id) ? draft.id : invalidId;
        const occupied = (candidate: string) => usedIds.has(candidate) || state.pending?.id === candidate || state.approved?.id === candidate;
        if (draft && id !== invalidId && occupied(id)) {
          try { parseProposal(draft); }
          catch { id = invalidId; }
        }
        const rejectedDir = join(dirname(input.path), "rejected");
        privateDirectory(rejectedDir);
        const saved = join(rejectedDir, `${fingerprint}.txt`);
        if (readOptional(saved) === undefined) atomicWrite(saved, input.raw);
        if (occupied(id)) {
          if (draft && id === draft.id) notices.push(reason);
          continue;
        }
        const detail = `${basename(input.path)} line ${input.line}: ${reason}. Saved to ${saved}. Resubmit via proposals.jsonl`;
        notices.push(detail);
        state.receipts.push({ id, status: "rejected", reason: detail });
        usedIds.add(id);
      }
    }
    let responseError: unknown;
    if (response) {
      try {
        if ("proposal" in response) collect({ ...response.proposal }, undefined, response);
        else {
          const [input, ...extra] = readInputs("model response", response.line);
          if (!input?.draft || input.draft.type !== "proposal" || extra.length) {
            throw new Error("Expected one Freehand proposal JSON line");
          }
          collect(input.draft, undefined, response);
        }
      } catch (error) {
        if ("proposal" in response) {
          const { id } = response.proposal;
          const reason = errorMessage(error);
          notices.push(reason);
          if (isProposalId(id) && !usedIds.has(id) && state.pending?.id !== id && state.approved?.id !== id) {
            state.receipts.push({ id, status: "rejected", reason });
          }
        } else responseError = error;
      }
    }
    if (options?.requireReview !== undefined) state.viewRequiresReview = options.requireReview;
    const rows = [...snapshot.targets.values()].map(({ row }) => row);
    this.originals.publish(snapshot.sessionDir, dirname(snapshot.transcriptPath), snapshot.targets.values(), options?.visibleIds !== undefined);
    // Inherited commits can lack a local receipt. Keep the local journal in arrival order.
    const localIds = new Set(state.receipts.map(receipt => receipt.id));
    const receipts = [...applied.filter(receipt => !localIds.has(receipt.id)), ...state.receipts].slice(-receiptLimit);
    const numberedRows = rows.map((row, index) => ({ ...row, n: index + 1 }));
    const view = digest([snapshot.scope, numberedRows]);
    state.publishedView = view;
    const header = { type: "transcript", version: 1, scope: snapshot.scope, view: rangeView(rows.length, view),
      editHelp: 'Append one JSON line to proposals.jsonl. For a range use this view and row numbers n. With content, the first row takes the summary and remaining rows are dropped. A complete starting tool group keeps its calls and results and summarizes in the first result. For individual edits append {"type":"proposal","id":"fresh-id","scope":"HEADER_SCOPE","edits":[{"id":"ENTRY_ID","rev":"ENTRY_REV","op":"drop"}]}. Ops: drop, restore, replace or summary (with text). Keep tool groups paired. User entries can only be dropped or restored with explicit review. Read original and textPath relative to this transcript.',
      pending: state.pending?.id, approved: state.approved?.id, recovering: state.recovering };
    const contents = [header, ...numberedRows, ...receipts.map((receipt) => ({ type: "receipt", ...receipt }))]
      .map((line) => JSON.stringify(line)).join("\n") + "\n";
    if (previousState !== JSON.stringify(state)) writeState(snapshot, state);
    if (source !== contents) atomicWrite(snapshot.transcriptPath, contents);
    inbox?.finish();
    this.lastPublished = { path: snapshot.transcriptPath, content: contents, rows: numberedRows, lineCount: 1 + rows.length + receipts.length };
    if (responseError) throw new InvalidReviewResponse(errorMessage(responseError));
    return { transcriptPath: snapshot.transcriptPath, proposalPath: snapshot.proposalPath, scope: snapshot.scope,
      rangeView: header.view, rows, receipts,
      newReceiptIds: state.receipts.slice(priorReceiptCount).map(receipt => receipt.id), notices,
      pending: state.pending, approved: state.approved, pendingRequiresReview: state.pendingRequiresReview !== false,
      recovering: state.recovering };
  }

  /** Fetch immutable Pi history for an active-branch ID, including compacted entries and images. */
  recall(session: MemorySession, id: string): MemoryOriginal | undefined {
    const entry = session.getBranch().find((part) => part.id === id);
    return entry && isOriginal(entry) ? structuredClone(entry) : undefined;
  }

  /** Replace or remove selected operations while retaining the original review revisions. */
  review(session: MemorySession, id: string, adjustments: readonly MemoryAdjustment[], options?: MemoryOptions): MemoryProposal {
    const snapshot = this.snapshot(session, options);
    const state = readState(snapshot.statePath);
    if (state.pending?.id !== id) throw new Error(`Proposal ${id} is not pending review`);
    const edits = new Map(state.pending.edits.map((edit) => [edit.id, edit]));
    const seen = new Set<string>();
    for (const adjustment of adjustments) {
      const { id: entryId, op } = adjustment;
      const original = edits.get(entryId);
      if (!original || seen.has(entryId)) throw new Error(`Invalid review adjustment for ${entryId}`);
      seen.add(entryId);
      if (op === "keep") edits.delete(entryId);
      else edits.set(entryId, parseOperation({ ...adjustment, rev: original.rev }));
    }
    if (!edits.size) throw new Error("No edits remain; reject the proposal instead");
    const proposal = { ...state.pending, edits: [...edits.values()] };
    validate(snapshot, proposal);
    state.pending = proposal;
    if (needsUserReview(snapshot, proposal)) state.pendingRequiresReview = true;
    writeState(snapshot, state);
    return proposal;
  }

  approve(session: MemorySession, id: string, options?: MemoryOptions & { unattended?: boolean }): MemoryProposal {
    const snapshot = this.snapshot(session, options);
    const state = readState(snapshot.statePath);
    if (state.pending?.id !== id) throw new Error(`Proposal ${id} is not pending approval`);
    if (options?.unattended && (state.pendingRequiresReview !== false || needsUserReview(snapshot, state.pending))) {
      throw new Error(`Proposal ${id} requires review`);
    }
    validate(snapshot, state.pending, !options?.unattended);
    state.approved = state.pending;
    state.approvedWithReview = !options?.unattended;
    delete state.pending;
    delete state.pendingRequiresReview;
    writeState(snapshot, state);
    return state.approved;
  }

  reject(session: MemorySession, id: string, reason = "Rejected during review"): void {
    const snapshot = this.prepare(session);
    const state = readState(snapshot.statePath);
    if (state.pending?.id !== id && state.approved?.id !== id) throw new Error(`Proposal ${id} is not open`);
    delete state.pending;
    delete state.approved;
    delete state.approvedWithReview;
    delete state.pendingRequiresReview;
    delete state.recovering;
    state.receipts.push({ id, status: "rejected", reason });
    writeState(snapshot, state);
  }

  armRecovery(session: MemorySession, id: string, options?: MemoryOptions): void {
    const snapshot = this.snapshot(session, options);
    const state = readState(snapshot.statePath);
    if (state.approved?.id !== id) throw new Error(`Proposal ${id} is not approved`);
    if (state.approved.edits.some(edit => edit.op === "restore")) throw new Error("Recovery can only shorten or drop visible history");
    validate(snapshot, state.approved, state.approvedWithReview === true);
    state.recovering = id;
    writeState(snapshot, state);
  }

  recoveryDrafts(session: MemorySession, options?: MemoryOptions) {
    const snapshot = this.snapshot(session, options);
    const state = readState(snapshot.statePath);
    if (!state.approved || state.approved.id !== state.recovering) return [];
    return validate(snapshot, state.approved, state.approvedWithReview === true);
  }

  /** Call once at a Pi boundary, return all drafts together, then sync after Pi commits. */
  stage(session: MemorySession, id: string, options?: MemoryStageOptions): SessionBoundaryDraft[] {
    const snapshot = this.snapshot(session, options);
    const state = readState(snapshot.statePath);
    if (state.approved?.id !== id) throw new Error(`Proposal ${id} is not approved`);
    if (options?.priorDrafts?.some((draft) => draft.type === "compaction" || draft.type === "context_edit")) {
      throw new Error("Pi already has context changes at this boundary. Retry at the next boundary");
    }
    const reviewed = state.approvedWithReview === true;
    const drafts = validate(snapshot, state.approved, reviewed);
    try {
      options?.check?.(drafts);
    } catch (error) {
      this.reject(session, id, errorMessage(error));
      throw error;
    }
    const hash = digest(drafts);
    const submitted = { id, count: drafts.length, hash, ...(reviewed ? { reviewed } : {}) };
    state.submitted = submitted;
    delete state.approved;
    delete state.approvedWithReview;
    delete state.recovering;
    writeState(snapshot, state);
    return [...drafts, { type: "custom", customType: markerType, data: submitted }];
  }
}

export function memoryPrompt(view: Pick<MemoryView, "transcriptPath" | "proposalPath">): string {
  return [
    `Transcript file: ${JSON.stringify(view.transcriptPath)}`,
    `Proposal inbox: ${JSON.stringify(view.proposalPath)}`,
    'To edit branch history, read the transcript header and target rows. Append one JSON line to the inbox: copy "view" from line 1, set "replaces" to the inclusive pair of row numbers (n), and "content" to the summary. For a log use the toolResult row number twice, not the assistant call. Omit content to drop the range. See the header for other edits and originals.',
  ].join("\n");
}
