import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ExtensionContext, ProjectedSessionEntry, SessionBoundaryDraft, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildTargets, digest, isOriginal, isRecord, makeDrafts, parseOperation, parseProposal,
  type MemoryOperation, type MemoryOriginal, type MemoryProposal, type MemoryRow,
} from "./memory-model.ts";

export type { MemoryOperation, MemoryOriginal, MemoryProposal, MemoryRow } from "./memory-model.ts";

export type MemorySession = Pick<ExtensionContext["sessionManager"],
  "getSessionId" | "getEntries" | "getBranch" | "buildSessionProjection">;

export type MemoryInput = { line: string; editableIds: ReadonlySet<string> } | { proposal: MemoryProposal };

export interface MemoryOptions {
  /** Additional active user or control entries the host needs to keep intact. */
  protectedIds?: readonly string[];
  /** Mode for the view being written. A newly collected proposal inherits the more restrictive mode. */
  requireReview?: boolean;
}

export interface MemoryStageOptions extends MemoryOptions {
  /** Existing drafts from earlier handlers. Append the returned drafts after them. */
  priorDrafts?: readonly SessionBoundaryDraft[];
}

export type MemoryAdjustment = { id: string } & (
  | { op: "keep" | "drop" | "restore" }
  | { op: "replace" | "summary"; text: string }
);

export interface MemoryReceipt {
  id: string;
  status: "applied" | "rejected" | "interrupted";
  reason?: string;
}

export interface MemoryView {
  transcriptPath: string;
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
}

interface State {
  version: 1;
  pending?: MemoryProposal;
  approved?: MemoryProposal;
  viewRequiresReview?: boolean;
  publishedView?: string;
  pendingRequiresReview?: boolean;
  recovering?: string;
  submitted?: Submitted;
  receipts: MemoryReceipt[];
}

interface Snapshot {
  scope: string;
  branch: SessionEntry[];
  projected: ProjectedSessionEntry[];
  transcriptPath: string;
  statePath: string;
  targets: ReturnType<typeof buildTargets>;
}

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function atomicWrite(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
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

function writeState(snapshot: Snapshot, state: State): void {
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

function markers(branch: readonly SessionEntry[]): Submitted[] {
  return branch.flatMap((entry, index) => {
    if (entry.type !== "custom" || entry.customType !== markerType || !isRecord(entry.data)) return [];
    const { id, count, hash } = entry.data;
    if (typeof id !== "string" || typeof count !== "number" || !Number.isSafeInteger(count) ||
        count < 1 || count > index || typeof hash !== "string") return [];
    const edits = branch.slice(index - count, index).map((part) => part.type === "context_edit" ? {
      type: part.type, targetId: part.targetId, replacement: part.replacement,
    } : null);
    return digest(edits) === hash ? [{ id, count, hash }] : [];
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validate(snapshot: Snapshot, proposal: MemoryProposal) {
  if (proposal.scope !== snapshot.scope) throw new Error("Proposal scope does not match the active branch");
  return makeDrafts(proposal, snapshot.targets, snapshot.projected);
}

function readTranscript(source: string) {
  let proposal: Record<string, unknown> | undefined;
  const rows: Record<string, unknown>[] = [];
  for (const [index, line] of source.split("\n").entries()) {
    if (!line.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      throw new Error(`Invalid transcript JSON on line ${index + 1}; fix the line and try again`);
    }
    if (!isRecord(record)) throw new Error(`Invalid transcript record on line ${index + 1}`);
    if (record.type === "proposal" || "replaces" in record) {
      if (proposal) throw new Error("Submit one proposal line at a time");
      proposal = record;
    } else if (record.type === "entry") {
      rows.push(record);
    } else if (record.type !== "transcript" && record.type !== "receipt") {
      throw new Error(`Unknown transcript record on line ${index + 1}`);
    }
  }
  return { proposal, rows };
}

function rangeView(count: number, hash: string): string {
  return `${count}-${hash.slice(0, 16)}`;
}

function rangeProposal(draft: Record<string, unknown>, rows: readonly Record<string, unknown>[],
  scope: string, publishedView: string | undefined, id: string): MemoryProposal {
  const stale = "Stale Freehand view. Read the current transcript before submitting a range";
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
  const edits = rows.slice(start - 1, end).map((row, index) => parseOperation(
    index === 0 && typeof draft.content === "string"
      ? { id: row.id, rev: row.rev, op: "summary", text: draft.content }
      : { id: row.id, rev: row.rev, op: "drop" },
  ));
  return { type: "proposal", id, scope, edits };
}

/** A host should synchronize once the shell writers for a tool batch have finished. */
export class FreehandMemory {
  readonly rootDir: string;
  private lastPublished?: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
  }

  private location(session: MemorySession, branch = session.getBranch()) {
    const sessionKey = digest(session.getSessionId());
    const scope = digest([sessionKey, branchKey(branch, session.getEntries())]);
    const dir = join(this.rootDir, sessionKey, scope);
    return { scope, statePath: join(dir, "state.json"), transcriptPath: join(dir, "transcript.jsonl") };
  }

  recoveryArmed(session: MemorySession): boolean {
    const state = readState(this.location(session).statePath);
    return !!state.approved && state.approved.id === state.recovering;
  }

  private snapshot(session: MemorySession, options?: MemoryOptions): Snapshot {
    const branch = session.getBranch();
    const location = this.location(session, branch);
    const projected = session.buildSessionProjection().entries;
    return {
      ...location, branch, projected,
      targets: buildTargets(branch, projected, new Set(options?.protectedIds)),
    };
  }

  /** Collect the shell proposal, reconcile persisted Pi drafts, and refresh transcript and originals. */
  sync(session: MemorySession, options?: MemoryOptions, response?: MemoryInput): MemoryView {
    const snapshot = this.snapshot(session, options);
    const state = readState(snapshot.statePath);
    const previousState = JSON.stringify(state);
    const priorReceiptCount = state.receipts.length;
    const notices: string[] = [];
    const committed = markers(snapshot.branch);
    const applied = committed.map(({ id }): MemoryReceipt => ({ id, status: "applied" }));
    const usedIds = new Set([...applied, ...state.receipts].map(({ id }) => id));
    if (state.submitted) {
      const { id, count, hash } = state.submitted;
      const status = committed.some((item) => item.id === id && item.count === count && item.hash === hash)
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
    const open = state.approved ?? state.pending;
    if (open) {
      try {
        validate(snapshot, open);
      } catch (error) {
        const reason = errorMessage(error);
        notices.push(`${open.id}: ${reason}`);
        state.receipts.push({ id: open.id, status: "rejected", reason });
        usedIds.add(open.id);
        delete state.pending;
        delete state.approved;
        delete state.pendingRequiresReview;
        delete state.recovering;
      }
    }

    const source = readOptional(snapshot.transcriptPath) ?? "";
    let draft: Record<string, unknown> | undefined;
    let publishedRows: Record<string, unknown>[] = [];
    let preserveShellEdits = false;
    try {
      if (source !== this.lastPublished) {
        ({ proposal: draft, rows: publishedRows } = readTranscript(source));
      }
    } catch (error) {
      notices.push(errorMessage(error));
      preserveShellEdits = true;
    }
    if (response) {
      if (preserveShellEdits || draft || state.pending || state.approved) {
        throw new Error("Resolve the existing transcript changes through /freehand review before retrying");
      }
      if ("proposal" in response) {
        draft = { ...response.proposal };
      } else {
        let record: unknown;
        try { record = JSON.parse(response.line); }
        catch { throw new Error("Expected one Freehand proposal JSON line"); }
        if (!isRecord(record) || record.type !== "proposal") throw new Error("Expected one Freehand proposal JSON line");
        draft = record;
      }
    }
    if (draft) {
      const active = state.pending ?? state.approved;
      const rangeId = !response && "replaces" in draft ? `range-${randomUUID()}` : undefined;
      try {
        const proposal = rangeId
          ? rangeProposal(draft, publishedRows, snapshot.scope, state.publishedView, rangeId)
          : parseProposal(draft);
        if (usedIds.has(proposal.id) || active?.id === proposal.id) {
          throw new Error(`Proposal id ${proposal.id} has already been collected`);
        }
        if (active) {
          preserveShellEdits = true;
          throw new Error(`Resolve proposal ${active.id} before collecting ${proposal.id}`);
        }
        if (response && "editableIds" in response && proposal.edits.some(edit => edit.op === "restore" || !response.editableIds.has(edit.id))) {
          throw new Error("Target review can only shorten or drop the editable entries listed in its prompt");
        }
        validate(snapshot, proposal);
        state.pending = proposal;
        state.pendingRequiresReview = state.viewRequiresReview !== false || options?.requireReview !== false;
      } catch (error) {
        const reason = errorMessage(error);
        notices.push(reason);
        const id = rangeId ?? draft.id;
        if (!preserveShellEdits && typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(id) &&
            !usedIds.has(id) && active?.id !== id) state.receipts.push({ id, status: "rejected", reason });
      }
    }
    if (!preserveShellEdits && options?.requireReview !== undefined) state.viewRequiresReview = options.requireReview;
    const rows: MemoryRow[] = [];
    const originals = join(dirname(snapshot.transcriptPath), "originals");
    mkdirSync(originals, { recursive: true, mode: 0o700 });
    for (const { original, row } of snapshot.targets.values()) {
      rows.push(row);
      if (original && row.original) {
        const path = join(dirname(snapshot.transcriptPath), row.original);
        if (!existsSync(path)) atomicWrite(path, `${JSON.stringify(original)}\n`);
      }
    }
    const receipts = [...new Map([...applied, ...state.receipts].map((item) => [item.id, item])).values()].slice(-receiptLimit);
    let contents: string | undefined;
    if (!preserveShellEdits) {
      const numberedRows = rows.map((row, index) => ({ ...row, n: index + 1 }));
      const view = digest([snapshot.scope, numberedRows]);
      state.publishedView = view;
      const header = { type: "transcript", version: 1, scope: snapshot.scope, view: rangeView(rows.length, view),
        pending: state.pending?.id, approved: state.approved?.id, recovering: state.recovering };
      contents = [header, ...numberedRows, ...receipts.map((receipt) => ({ type: "receipt", ...receipt }))]
        .map((line) => JSON.stringify(line)).join("\n") + "\n";
    }
    if (previousState !== JSON.stringify(state)) writeState(snapshot, state);
    if (contents !== undefined && source !== contents) atomicWrite(snapshot.transcriptPath, contents);
    this.lastPublished = contents;
    return { transcriptPath: snapshot.transcriptPath, scope: snapshot.scope,
      rangeView: !preserveShellEdits && state.publishedView ? rangeView(rows.length, state.publishedView) : undefined, rows, receipts,
      newReceiptIds: state.receipts.slice(priorReceiptCount).map(receipt => receipt.id), notices,
      pending: state.pending, approved: state.approved, pendingRequiresReview: state.pendingRequiresReview !== false,
      recovering: state.recovering };
  }

  /** Fetch immutable Pi history for an active-branch ID, including compacted entries and images. */
  recall(session: MemorySession, id: string): MemoryOriginal | undefined {
    const entry = session.getBranch().find((part) => part.id === id);
    return entry && isOriginal(entry) ? structuredClone(entry) : undefined;
  }

  /** Read a bounded page from canonical text blocks, including rows shortened in the projection. */
  recallPage(session: MemorySession, scope: string, id: string, offset: number, limit: number) {
    const branch = session.getBranch();
    if (this.location(session, branch).scope !== scope) throw new Error("Recall scope does not match the active branch");
    const entry = branch.find(part => part.id === id);
    if (entry?.type !== "message" || !isOriginal(entry)) throw new Error("Expected a user, assistant or tool result row on the active branch");
    const content = entry.message.content;
    const blocks = typeof content === "string" ? [{ type: "text", text: content } as const] : content;
    let position = 0;
    let text = "";
    for (const block of blocks) {
      if (block.type !== "text") continue;
      for (const character of block.text) {
        if (position - offset === limit) return { text, nextOffset: position };
        if (position >= offset) text += character;
        position++;
      }
    }
    return { text, nextOffset: null };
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
    writeState(snapshot, state);
    return proposal;
  }

  approve(session: MemorySession, id: string, options?: MemoryOptions & { unattended?: boolean }): MemoryProposal {
    const snapshot = this.snapshot(session, options);
    const state = readState(snapshot.statePath);
    if (state.pending?.id !== id) throw new Error(`Proposal ${id} is not pending approval`);
    if (options?.unattended && state.pendingRequiresReview !== false) throw new Error(`Proposal ${id} requires review`);
    validate(snapshot, state.pending);
    state.approved = state.pending;
    delete state.pending;
    delete state.pendingRequiresReview;
    writeState(snapshot, state);
    return state.approved;
  }

  reject(session: MemorySession, id: string, reason = "Rejected during review"): void {
    const snapshot = this.snapshot(session);
    const state = readState(snapshot.statePath);
    if (state.pending?.id !== id && state.approved?.id !== id) throw new Error(`Proposal ${id} is not open`);
    delete state.pending;
    delete state.approved;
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
    validate(snapshot, state.approved);
    state.recovering = id;
    writeState(snapshot, state);
  }

  recoveryDrafts(session: MemorySession, options?: MemoryOptions) {
    const snapshot = this.snapshot(session, options);
    const state = readState(snapshot.statePath);
    if (!state.approved || state.approved.id !== state.recovering) return [];
    return validate(snapshot, state.approved);
  }

  /** Call once at a Pi boundary, return all drafts together, then sync after Pi commits. */
  stage(session: MemorySession, id: string, options?: MemoryStageOptions): SessionBoundaryDraft[] {
    const snapshot = this.snapshot(session, options);
    const state = readState(snapshot.statePath);
    if (state.approved?.id !== id) throw new Error(`Proposal ${id} is not approved`);
    if (options?.priorDrafts?.some((draft) => draft.type === "compaction" || draft.type === "context_edit")) {
      throw new Error("Pi already has context changes at this boundary. Retry at the next boundary");
    }
    const drafts = validate(snapshot, state.approved);
    const hash = digest(drafts);
    state.submitted = { id, count: drafts.length, hash };
    delete state.approved;
    delete state.recovering;
    writeState(snapshot, state);
    return [...drafts, { type: "custom", customType: markerType, data: { id, count: drafts.length, hash } }];
  }
}

export function memoryPrompt(view: Pick<MemoryView, "transcriptPath">): string {
  return [
    `Transcript file: ${JSON.stringify(view.transcriptPath)}`,
    'Range edit: append {"view":"HEADER_VIEW","replaces":[4,6],"content":"kept facts"} using the header view and row numbers n. The first row takes the summary and the rest are dropped; omit content to drop all of them, and [4] targets one row.',
    'Otherwise append {"type":"proposal","id":"fresh-id","scope":"HEADER_SCOPE","edits":[{"id":"ENTRY_ID","rev":"ENTRY_REV","op":"drop"}]} with ops drop, replace or summary (plus text), or restore for the original.',
    "Keep a toolGroup's call and results together; protected and archived rows are read-only. originals/<id>.json holds the untrimmed row.",
  ].join("\n");
}
