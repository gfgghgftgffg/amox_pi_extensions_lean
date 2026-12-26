import { dirname, join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { ContextEditableContent, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createFreehandModelChoice, defaultFreehandConfig, freehandConfigPath, loadFreehandConfig, saveFreehandConfig, type FreehandConfig } from "./config.ts";
import { hostSnapshot, isDelegated, type HostSnapshot } from "./host-adapter.ts";
import { installFreehandHost } from "./host-lifecycle.ts";
import { FreehandMemory, memoryPrompt, type MemoryAdjustment, type MemoryInput, type MemoryView } from "./memory.ts";
import { createFreehandUI, FREEHAND_SHORTCUT, reviewFreehandItems } from "./ui.ts";

export { installFreehandHost } from "./host-lifecycle.ts";
export type { HostAdapters, HostMemory, HostPolicy, HostProposal, HostSnapshot } from "./host-adapter.ts";

function protectedIds(branch: readonly SessionEntry[]): string[] {
  const protect = new Set<string>();
  let currentUser: string | undefined;
  let failedCalls = new Set<string>();
  const omitted = new Set<string>();
  for (const entry of branch) {
    if (entry.type === "context_edit" && entry.replacement === null) omitted.add(entry.targetId);
  }
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "user") currentUser = entry.id;
    if (message.role === "assistant") {
      failedCalls = new Set();
      if (message.stopReason === "error" || message.stopReason === "aborted" ||
          (message.stopReason === "length" && omitted.has(entry.id))) {
        protect.add(entry.id);
        for (const block of message.content) if (block.type === "toolCall") failedCalls.add(block.id);
      }
    }
    if (message.role === "toolResult" && failedCalls.has(message.toolCallId)) protect.add(entry.id);
  }
  if (currentUser) protect.add(currentUser);
  return [...protect];
}

function reviewText(content: ContextEditableContent | undefined): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content.map(block => {
    if (block.type === "text") return block.text;
    if (block.type === "image") return `[image ${block.mimeType}]`;
    if (block.type === "toolCall") return `[tool ${block.name}] ${JSON.stringify(block.arguments)}`;
    return `[${block.type}]`;
  }).filter(Boolean).join("\n");
}

// Pi replaces the extension on /reload but keeps the same session manager.
const reloadKey = Symbol.for("amox-pi-freehand.reload-config.v1");
type ReloadConfigs = WeakMap<ExtensionContext["sessionManager"], { path: string; config: FreehandConfig }>;
const reloadConfigs = ((globalThis as typeof globalThis & { [reloadKey]?: ReloadConfigs })[reloadKey] ??= new WeakMap());

export default function freehand(pi: ExtensionAPI): void {
  if (isDelegated()) return;
  const configPath = freehandConfigPath();
  const persistent = new FreehandMemory(join(dirname(configPath), "freehand-memory"));
  let memory = persistent;
  let ephemeral: string | undefined;
  let visibleIds: ReadonlySet<string> = new Set();
  const choice = createFreehandModelChoice();
  const disabledConfig: FreehandConfig = { ...defaultFreehandConfig(), defaultMode: "off", manageCompaction: false };
  let config: FreehandConfig | undefined;
  let configError: string | undefined;
  let latest: MemoryView | undefined;
  let lastRun: { timestamp: number; durationMs: number; path: string } | undefined;
  let notified = new Set<string>();

  const policy = (ctx: ExtensionContext) => {
    choice.select(ctx.model);
    return choice.resolve(config ?? disabledConfig);
  };

  const memoryOptions = (snapshot: HostSnapshot) => ({
    protectedIds: protectedIds(snapshot.branch),
    visibleIds,
    requireReview: policy(snapshot.ctx).mode !== "on",
  });

  function synchronize(snapshot: HostSnapshot, response?: MemoryInput): MemoryView {
    const start = Date.now();
    if (!snapshot.ctx.sessionManager.getSessionFile() && !ephemeral) {
      mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
      ephemeral = mkdtempSync(join(dirname(configPath), ".freehand-"));
      memory = new FreehandMemory(ephemeral);
    }
    const next = memory.sync(snapshot.ctx.sessionManager, memoryOptions(snapshot), response);
    const notices = new Set(next.notices);
    for (const notice of notices) if (!notified.has(notice)) snapshot.ctx.ui.notify(notice, "warning");
    notified = notices;
    lastRun = { timestamp: start, durationMs: Date.now() - start, path: next.transcriptPath };
    latest = next;
    return next;
  }

  async function review(id: string, snapshot: HostSnapshot): Promise<boolean> {
    const ctx = snapshot.ctx;
    const selected = policy(ctx);
    if (!ctx.hasUI || ctx.mode !== "tui" || selected.mode === "off") return false;
    const view = latest;
    const proposal = view?.pending;
    if (!view || !proposal || proposal.id !== id) return false;
    const session = ctx.sessionManager;
    const leafId = session.getLeafId();
    const decisions = await reviewFreehandItems(ctx, proposal.edits.map(edit => {
      const row = view.rows.find(item => item.id === edit.id);
      const original = memory.recall(session, edit.id);
      const current = snapshot.projection.find(entry => entry.sourceEntry.id === edit.id)?.messages[0];
      const visible = current?.role === "user" || current?.role === "assistant" || current?.role === "toolResult";
      return {
        id: edit.id,
        op: edit.op,
        userMessage: row?.role === "user",
        label: `${row?.role ?? "entry"} ${edit.id} · proposed ${edit.op}`,
        currentText: visible ? reviewText(current.content) : "[absent from context]",
        originalText: reviewText(original?.type === "message" ? original.message.content : original?.content),
        proposedText: "text" in edit ? edit.text : undefined,
        path: row?.original ? join(dirname(view.transcriptPath), row.original) : undefined,
      };
    }));
    const now = policy(ctx);
    if (!decisions || ctx.signal?.aborted || session.getLeafId() !== leafId || now.modelKey !== selected.modelKey || now.mode !== selected.mode) return false;
    if (decisions.every(decision => decision.action === "keep")) {
      memory.reject(session, id);
      synchronize(snapshot);
      return false;
    }
    // Accepted items keep the exact operation and text already in the proposal.
    const adjustments: MemoryAdjustment[] = [];
    for (const decision of decisions) {
      if (decision.action === "accept") continue;
      adjustments.push(decision.action === "shorten"
        ? { id: decision.id, op: "replace", text: decision.replacement }
        : { id: decision.id, op: decision.action });
    }
    const options = memoryOptions(snapshot);
    try {
      memory.review(session, id, adjustments, options);
      memory.approve(session, id, options);
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
      return false;
    }
    synchronize(snapshot);
    return true;
  }

  pi.on("session_start", (event, ctx) => {
    const previous = reloadConfigs.get(ctx.sessionManager);
    reloadConfigs.delete(ctx.sessionManager);
    try {
      config = loadFreehandConfig(configPath);
      configError = undefined;
    } catch (error) {
      config = event.reason === "reload" && previous?.path === configPath ? previous.config : undefined;
      choice.restore();
      const action = config ? "Using the last valid configuration." : "Freehand is disabled.";
      configError = `${error instanceof Error ? error.message : String(error)}. ${action} Fix the file and run /reload.`;
      ctx.ui.notify(configError, "error");
    }
  });

  installFreehandHost(pi, {
    policy,
    memory: {
      publish(snapshot, visible) {
        if (visible) visibleIds = visible;
        const view = synchronize(snapshot);
        return { path: view.transcriptPath, proposalPath: view.proposalPath, protocol: memoryPrompt(view), scope: view.scope, rangeView: view.rangeView,
          rows: view.rows, receipts: view.receipts, newReceiptIds: view.newReceiptIds, hasOpenProposal: !!(view.approved || view.pending) };
      },
      submit(snapshot, proposal) {
        const view = synchronize(snapshot, { proposal });
        if (view.pending?.id !== proposal.id) {
          throw new Error(view.receipts.find(item => item.id === proposal.id)?.reason ?? "Freehand rejected the proposal");
        }
      },
      collect(snapshot, response) {
        const view = synchronize(snapshot, response);
        if (view.approved) return { id: view.approved.id, needsReview: false, recovering: view.recovering === view.approved.id };
        if (view.pending) return { id: view.pending.id, needsReview: view.pendingRequiresReview || policy(snapshot.ctx).mode === "ask" };
      },
      stage(proposal, snapshot, check) {
        const session = snapshot.ctx.sessionManager;
        const options = { ...memoryOptions(snapshot), priorDrafts: snapshot.drafts, check };
        if (latest?.pending?.id === proposal.id) {
          if (proposal.needsReview || policy(snapshot.ctx).mode !== "on") return [];
          memory.approve(session, proposal.id, { ...options, unattended: true });
        }
        const edits = memory.stage(session, proposal.id, options);
        latest = undefined;
        return edits;
      },
      async armRecovery(snapshot) {
        const { ctx } = snapshot;
        const session = ctx.sessionManager;
        const view = synchronize(snapshot);
        const proposal = view.approved ?? view.pending;
        if (!proposal) {
          ctx.ui.notify(`Read ${view.transcriptPath}, append a proposal to ${view.proposalPath}, then run /freehand-recover.`, "warning");
          return false;
        }
        if (proposal.edits.some(edit => edit.op === "restore")) {
          ctx.ui.notify("Freehand recovery can only shorten or drop visible history. Resolve the restore proposal through /freehand review first.", "warning");
          return false;
        }
        const leafId = session.getLeafId();
        const mode = policy(ctx);
        const options = memoryOptions(snapshot);
        if (view.pending) {
          if (view.pendingRequiresReview || mode.mode === "ask") {
            if (!await review(proposal.id, snapshot)) return false;
          } else {
            memory.approve(session, proposal.id, { ...options, unattended: true });
          }
        }
        const now = policy(ctx);
        if (!ctx.isIdle() || ctx.hasPendingMessages() || session.getLeafId() !== leafId || now.mode !== mode.mode || now.modelKey !== mode.modelKey) return false;
        memory.armRecovery(session, proposal.id, options);
        synchronize(snapshot);
        ctx.ui.notify(`Freehand recovery is ready. Retry your request.`, "info");
        return true;
      },
      rejectOverflowedRecovery(snapshot) {
        const view = synchronize(snapshot);
        if (view.recovering && view.approved?.id === view.recovering) {
          memory.reject(snapshot.ctx.sessionManager, view.recovering, "The reduced request still exceeded the model window. Submit a new, shorter proposal.");
        }
      },
      recoveryArmed: ctx => memory.recoveryArmed(ctx.sessionManager),
      recoverContext(snapshot, messages, matches) {
        const drafts = memory.recoveryDrafts(snapshot.ctx.sessionManager, memoryOptions(snapshot));
        if (!drafts.length) return;
        const replacements = new Map(drafts.map(draft => [draft.targetId, draft.replacement]));
        const matchedIds = new Set(matches.values());
        for (const draft of drafts) {
          if (!matchedIds.has(draft.targetId)) {
            throw new Error(`Cannot identify Freehand recovery target ${draft.targetId} in the active request context`);
          }
        }
        return messages.flatMap(message => {
          const id = matches.get(message);
          if (!id) return [message];
          const replacement = replacements.get(id);
          if (replacement === undefined) return [message];
          // Check later provider filters against the approved view, not its source.
          matches.delete(message);
          if (replacement === null) return [];
          const revised = { ...message, content: replacement.content } as typeof message;
          matches.set(revised, id);
          return [revised];
        });
      },
    },
    review: (proposal, snapshot) => review(proposal.id, snapshot),
  });

  const ui = createFreehandUI({
    getState: ctx => ({ config: config ?? disabledConfig, configPath, effective: policy(ctx), pendingCount: latest?.pending?.edits.length, lastRun }),
    setTemporaryMode(mode, ctx) {
      if (!config && configError) throw new Error(configError);
      policy(ctx);
      choice.setTemporary(mode);
    },
    restoreModelChoice: () => choice.restore(),
    updateConfig(next) {
      if (configError) throw new Error(configError);
      saveFreehandConfig(next, configPath);
      config = next;
    },
    async reviewPending(ctx) {
      if (!ctx.isIdle()) { ctx.ui.notify("Wait for the current turn to settle.", "warning"); return; }
      if (policy(ctx).mode === "off") { ctx.ui.notify("Enable Freehand to review the pending proposal.", "info"); return; }
      const snapshot = hostSnapshot(ctx);
      const view = synchronize(snapshot);
      if (!view.pending) { ctx.ui.notify("Freehand has no proposal waiting for review.", "info"); return; }
      await review(view.pending.id, snapshot);
    },
  });
  pi.on("session_start", (_event, ctx) => ui.start(ctx));
  pi.on("session_shutdown", (event, ctx) => {
    if (event.reason === "reload" && config) reloadConfigs.set(ctx.sessionManager, { path: configPath, config });
    ui.stop(ctx);
    latest = undefined;
    visibleIds = new Set();
    if (ephemeral) {
      rmSync(ephemeral, { recursive: true, force: true });
      ephemeral = undefined;
      memory = persistent;
    }
  });
  pi.on("model_select", (_event, ctx) => { latest = undefined; ui.refresh(ctx); });
  pi.on("session_tree", (_event, ctx) => { latest = undefined; visibleIds = new Set(); ui.refresh(ctx); });
  pi.on("agent_settled", (_event, ctx) => ui.refresh(ctx));
  pi.registerCommand("freehand", { description: "Configure Freehand and review context edits", handler: ui.command });
  pi.registerShortcut(FREEHAND_SHORTCUT, {
    description: "Open Freehand options",
    handler: ctx => ui.command("", ctx),
  });
}
