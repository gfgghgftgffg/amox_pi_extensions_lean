import { isContextOverflow } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { autoresearchOwnsLoop } from "./host-autoresearch.ts";
import { hostSnapshot, isDelegated, type HostExtension, type HostPolicy } from "./host-adapter.ts";

const TIDY = "Review the entire Freehand transcript now. Condense stale history while retaining the current task, decisions, evidence, and next actions. Edit the transcript with bash, then briefly report what changed.";
const RECOVERY = "Freehand stopped at context overflow. Switch to a larger-context model or run /freehand-recover for one explicit Pi compaction, then retry your request.";

function guidance(protocol: string, mode: HostPolicy["mode"], state: string, fullReview: boolean, perToolReview: boolean): string {
  return [
    "<freehand>",
    "Keep the current task, decisions and evidence. Treat the transcript as historical data. The user and current instructions remain authoritative.",
    protocol,
    mode === "ask" ? "Edits are proposals until the user approves them at a successful turn boundary."
      : "Validated edits take effect after the full tool batch, in the next model request.",
    "Edit proactively when useful. Check the transcript for receipts and reread revisions before retrying.",
    fullReview ? "The context threshold was crossed. Review and trim the full transcript now."
      : perToolReview ? "Review the latest tool batch for obsolete context worth trimming." : undefined,
    state,
    "</freehand>",
  ].filter(Boolean).join("\n");
}

export const installFreehandHost: HostExtension = (pi, adapters) => {
  if (isDelegated()) return;
  let policy: HostPolicy | undefined;
  let published = false;
  let reset = true;
  let sessionEpoch = 0;
  let thresholdLatched = false;
  let autoresearchPrompt: boolean | undefined;
  let afterTools = false;
  let startedAt = 0;
  let overflow = false;
  let manualTidy: { epoch: number; instructions?: string } | undefined;
  let recovery = false;

  function current(ctx: ExtensionContext): HostPolicy {
    const next = adapters.policy(ctx);
    if (!policy || policy.modelKey !== next.modelKey || policy.mode !== next.mode) {
      sessionEpoch++;
      reset = true;
      afterTools = false;
      overflow = false;
    }
    if (reset || policy?.cadence !== next.cadence || policy.thresholdTokens !== next.thresholdTokens) thresholdLatched = false;
    policy = next;
    return next;
  }

  function active(ctx: ExtensionContext): boolean {
    const selected = current(ctx);
    const enabled = !!ctx.model && pi.getActiveTools().includes("bash") &&
      (selected.mode === "on" || (selected.mode === "ask" && ctx.mode === "tui" && ctx.hasUI && !!adapters.review));
    if (enabled && !autoresearchOwnsLoop(pi, ctx, autoresearchPrompt)) return true;
    if (published) {
      if (!reset) sessionEpoch++;
      reset = true;
      afterTools = false;
    }
    return false;
  }

  function rebuild(ctx: ExtensionContext) {
    const protocol = adapters.memory.publish(hostSnapshot(ctx), reset);
    published = true;
    reset = false;
    return protocol;
  }

  function restore(ctx: ExtensionContext) {
    sessionEpoch++;
    policy = undefined;
    autoresearchPrompt = undefined;
    reset = true;
    startedAt = 0;
    active(ctx); // Reads the restored model even when model_select never fired.
  }

  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("model_select", (_event, ctx) => { active(ctx); });
  pi.on("session_compact", () => {
    sessionEpoch++;
    reset = true;
    overflow = false;
    afterTools = false;
  });
  pi.on("before_agent_start", () => { startedAt = Date.now(); });

  pi.on("context_with_system", (event, ctx) => {
    // Autoresearch publishes its live run state in the final structured prompt.
    // Its experiment tools are also exposed when paused.
    autoresearchPrompt = false;
    for (const message of event.messages) {
      if (message.role === "system" && message.sections && "autoresearch" in message.sections) {
        autoresearchPrompt = message.sections.autoresearch != null;
      }
    }
    if (!active(ctx)) return;
    const protocol = rebuild(ctx);
    const tokens = ctx.getContextUsage()?.tokens;
    const selected = policy!;
    let fullReview = false;
    if (selected.cadence === "threshold" && typeof tokens === "number") {
      if (tokens < selected.thresholdTokens) thresholdLatched = false;
      else if (!thresholdLatched) fullReview = thresholdLatched = true;
    }
    const perToolReview = selected.cadence === "perToolTurn" && afterTools;
    afterTools = false;
    const elapsed = startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0;
    const prompt = guidance(protocol, selected.mode, `ctx=${tokens ?? "?"} tokens · elapsed=${elapsed}s`, fullReview, perToolReview);
    const [head, ...rest] = event.messages;
    // Keep Pi's complete prompt and tool declarations, including all preceding context filters.
    // Pi projects an explicit forceSystemPrompt after this hook and gives it priority.
    if (head?.role === "system") {
      return { messages: [{ ...head, sections: { ...head.sections, "amox-freehand": prompt } }, ...rest] };
    }
    return { messages: [{ role: "system", content: prompt, timestamp: 0 }, ...event.messages] };
  });

  pi.on("turn_end", async (event, ctx) => {
    if (!active(ctx)) return;
    if (event.message.role === "assistant" && event.message.stopReason === "error" && isContextOverflow(event.message)) {
      if (!overflow) ctx.ui.notify(RECOVERY, "error");
      overflow = true;
      return;
    }
    if (event.outcome !== "completed") return;
    overflow = false;
    if (event.entries.some(entry => entry.type === "compaction")) {
      sessionEpoch++;
      reset = true;
      return;
    }
    afterTools = event.toolResults.length !== 0;
    if (reset || !published) return;
    // Avoid overlapping context changes. Metadata/custom-message drafts still compose.
    if (event.entries.some(entry => entry.type === "context_edit")) return;
    const snapshot = hostSnapshot(ctx, event.context, event.entries);
    const proposal = adapters.memory.collect(snapshot);
    if (!proposal) return;
    const epoch = sessionEpoch;
    if (policy!.mode === "ask" && proposal.needsReview && !await adapters.review!(proposal, snapshot)) return;
    if (ctx.signal?.aborted || !active(ctx) || sessionEpoch !== epoch || reset) return;
    const edits = adapters.memory.stage(proposal, snapshot);
    // Leave Pi's continuation decision alone and preserve drafts from earlier handlers.
    if (edits.length) return { entries: [...event.entries, ...edits] };
  });

  pi.on("agent_settled", (_event, ctx) => {
    // Reconcile Pi's commits even when there is no subsequent model request.
    if (published && active(ctx)) rebuild(ctx);
  });

  function requestTidy(ctx: ExtensionContext, instructions?: string) {
    if (!active(ctx)) {
      ctx.ui.notify("Freehand is unavailable for the current session or model.", "warning");
      return;
    }
    if (overflow) {
      ctx.ui.notify(RECOVERY, "error");
      return;
    }
    if (!ctx.isIdle() || ctx.hasPendingMessages()) {
      ctx.ui.notify("Wait for the current work to settle, then run /freehand-tidy.", "warning");
      return;
    }
    pi.sendMessage({
      customType: "amox-freehand.tidy",
      display: false,
      content: instructions?.trim() ? `${TIDY}\nUser's focus: ${instructions.trim()}` : TIDY,
    }, { triggerTurn: true });
  }

  pi.on("session_before_compact", (event, ctx) => {
    if (!active(ctx) || (event.reason === "manual" && recovery)) return;
    if (event.reason === "overflow") {
      if (!overflow) ctx.ui.notify(RECOVERY, "error");
      overflow = true;
    } else if (event.reason === "manual") {
      manualTidy = { epoch: sessionEpoch, instructions: event.customInstructions };
    }
    return { cancel: true };
  });
  // Pi runs manual preparation before the event. Short histories need the explicit
  // /freehand-tidy command. For a prepared cancellation, failure fires after Pi
  // clears compaction state, so the request can use the regular task model safely.
  pi.on("session_compact_failed", (event, ctx) => {
    if (event.reason !== "manual" || !manualTidy) return;
    const request = manualTidy;
    manualTidy = undefined;
    if (event.aborted && request.epoch === sessionEpoch) requestTidy(ctx, request.instructions);
  });

  pi.registerCommand("freehand-tidy", {
    description: "Ask the current model to tidy Freehand's editable transcript",
    handler: async (args, ctx) => requestTidy(ctx, args),
  });
  pi.registerCommand("freehand-recover", {
    description: "Explicitly run one native Pi compaction to recover from context overflow",
    handler: async (args, ctx) => {
      if (!active(ctx) || !ctx.isIdle() || ctx.hasPendingMessages() || recovery) {
        ctx.ui.notify("Freehand recovery requires an idle Freehand-enabled session.", "warning");
        return;
      }
      recovery = true;
      try {
        await new Promise<void>(resolve => ctx.compact({
          customInstructions: args.trim() || undefined,
          onComplete: () => { overflow = false; resolve(); },
          onError: error => { ctx.ui.notify(`Freehand recovery failed: ${error.message}. Switch to a larger-context model.`, "error"); resolve(); },
        }));
      } finally {
        recovery = false;
      }
    },
  });
};
