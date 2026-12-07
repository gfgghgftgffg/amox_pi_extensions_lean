import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createFreehandModelChoice, defaultFreehandConfig, freehandConfigPath, loadFreehandConfig, saveFreehandConfig } from "./config.ts";
import { hostSnapshot, isDelegated, type HostSnapshot } from "./host-adapter.ts";
import { installFreehandHost } from "./host-lifecycle.ts";
import { FreehandMemory, memoryShellProtocol, type MemoryAdjustment, type MemoryView } from "./memory.ts";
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

function originalText(original: ReturnType<FreehandMemory["recall"]>): string {
  if (!original) return "";
  const content = original.type === "message" ? original.message.content : original.content;
  if (typeof content === "string") return content;
  return content.map(block => {
    if (block.type === "text") return block.text;
    if (block.type === "image") return `[image ${block.mimeType}]`;
    if (block.type === "toolCall") return `[tool ${block.name}]`;
    return "";
  }).filter(Boolean).join("\n");
}

export default function freehand(pi: ExtensionAPI): void {
  if (isDelegated()) return;
  const configPath = freehandConfigPath();
  const memory = new FreehandMemory(join(dirname(configPath), "freehand-memory"));
  const choice = createFreehandModelChoice();
  let config = defaultFreehandConfig();
  let latest: MemoryView | undefined;
  let lastRun: { timestamp: number; durationMs: number; path: string } | undefined;
  let notified = new Set<string>();

  const policy = (ctx: ExtensionContext) => {
    choice.select(ctx.model);
    return choice.resolve(config);
  };

  function synchronize(snapshot: HostSnapshot, reset = false): MemoryView {
    const session = snapshot.ctx.sessionManager;
    const options = { protectedIds: protectedIds(snapshot.branch) };
    const start = Date.now();
    let next = memory.sync(session, options);
    const unapplied = next.approved ?? next.pending;
    if (reset && unapplied) {
      memory.reject(session, unapplied.id, "Freehand mode, model, or branch changed before the edit was applied");
      next = memory.sync(session, options);
    }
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
    if (!ctx.hasUI || ctx.mode !== "tui" || selected.mode !== "ask") return false;
    const view = latest;
    const proposal = view?.pending;
    if (!view || !proposal || proposal.id !== id) return false;
    const session = ctx.sessionManager;
    const leafId = session.getLeafId();
    const decisions = await reviewFreehandItems(ctx, proposal.edits.map(edit => {
      const row = view.rows.find(item => item.id === edit.id);
      return {
        id: edit.id,
        label: `${row?.role ?? "entry"} ${edit.id} · proposed ${edit.op}`,
        originalText: originalText(memory.recall(session, edit.id)),
        proposedText: "text" in edit ? edit.text : undefined,
        restoreOnly: edit.op === "restore",
        path: row?.original ? join(dirname(view.transcriptPath), row.original) : undefined,
      };
    }));
    const now = policy(ctx);
    if (ctx.signal?.aborted || session.getLeafId() !== leafId || now.modelKey !== selected.modelKey || now.mode !== selected.mode) return false;
    if (decisions.every(decision => decision.action === "keep")) {
      memory.reject(session, id);
      synchronize(snapshot);
      return false;
    }
    const adjustments: MemoryAdjustment[] = decisions.map(decision => decision.action === "shorten"
      ? { id: decision.id, op: "replace", text: decision.replacement }
      : { id: decision.id, op: decision.action });
    const options = { protectedIds: protectedIds(snapshot.branch) };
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

  pi.on("session_start", (_event, ctx) => {
    try { config = loadFreehandConfig(configPath); }
    catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
  });

  installFreehandHost(pi, {
    policy,
    memory: {
      publish(snapshot, reset) {
        const protocol = memoryShellProtocol(synchronize(snapshot, reset));
        return [protocol.read, protocol.edit, protocol.recall].join("\n");
      },
      collect(snapshot) {
        const view = synchronize(snapshot);
        if (view.approved) return { id: view.approved.id, needsReview: false };
        if (view.pending) return { id: view.pending.id, needsReview: true };
      },
      stage(proposal, snapshot) {
        const session = snapshot.ctx.sessionManager;
        const options = { protectedIds: protectedIds(snapshot.branch), priorDrafts: snapshot.drafts };
        if (latest?.pending?.id === proposal.id && policy(snapshot.ctx).mode === "on") {
          memory.approve(session, proposal.id, options);
        }
        const edits = memory.stage(session, proposal.id, options);
        latest = undefined;
        return edits;
      },
    },
    review: (proposal, snapshot) => review(proposal.id, snapshot),
  });

  const ui = createFreehandUI({
    getState: ctx => ({ config, configPath, effective: policy(ctx), pendingCount: latest?.pending?.edits.length, lastRun }),
    setTemporaryMode(mode, ctx) { policy(ctx); choice.setTemporary(mode); },
    restoreModelChoice: () => choice.restore(),
    updateConfig(next) { saveFreehandConfig(next, configPath); config = next; },
    async reviewPending(ctx) {
      if (!ctx.isIdle()) { ctx.ui.notify("Wait for the current turn to settle.", "warning"); return; }
      if (!latest?.pending || policy(ctx).mode !== "ask") { ctx.ui.notify("Freehand has no proposal waiting for review.", "info"); return; }
      await review(latest.pending.id, hostSnapshot(ctx));
    },
  });
  pi.on("session_start", (_event, ctx) => ui.start(ctx));
  pi.on("session_shutdown", (_event, ctx) => ui.stop(ctx));
  pi.on("model_select", (_event, ctx) => { latest = undefined; ui.refresh(ctx); });
  pi.on("session_tree", (_event, ctx) => { latest = undefined; ui.refresh(ctx); });
  pi.on("agent_settled", (_event, ctx) => ui.refresh(ctx));
  pi.registerCommand("freehand", { description: "Configure Freehand and review context edits", handler: ui.command });
  pi.registerShortcut(FREEHAND_SHORTCUT, {
    description: "Open Freehand options",
    handler: ctx => ui.command("", ctx),
  });
}
