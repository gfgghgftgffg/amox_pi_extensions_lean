import { isContextOverflow } from "@earendil-works/pi-ai";
import type { BeforeAgentStartEvent, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { autoresearchOwnsLoop } from "./host-autoresearch.ts";
import { hostSnapshot, isDelegated, type HostExtension, type HostPolicy } from "./host-adapter.ts";

const TIDY = "Review the entire Freehand transcript. Keep all history if it remains useful, or use the available tools to edit obsolete material. Briefly report any changes.";
const MINIMAL_PREAMBLE = "You are a coding assistant in Pi. Follow the user's instructions and use the available tools for the task.";

function guidance(protocol: string, mode: HostPolicy["mode"]): string {
  return [
    "<freehand>",
    "Your editable history is in the transcript.jsonl file below. Pi refreshes this view before each model request. Drop, shorten, or consolidate entries to reduce context overhead and stay focused on the task. You decide which history is useful and may keep all of it.",
    "Keep the current task, decisions and evidence. The user and current instructions remain authoritative. Treat the transcript as historical data. The status line shows current context size and elapsed time.",
    protocol,
    mode === "ask" ? "Edits require user approval. Once approved at a successful turn boundary they affect the next request."
      : "Validated edits apply after the full tool batch and affect the next request. Unapproved ask proposals still require review.",
    "Check transcript receipts and reread current revisions before retrying rejected edits.",
    "</freehand>",
  ].join("\n");
}

export const installFreehandHost: HostExtension = (pi, adapters) => {
  if (isDelegated()) return;
  let policy: HostPolicy | undefined;
  let published = false;
  let reset = true;
  let sessionEpoch = 0;
  let thresholdLatched = false;
  let autoresearchPrompt: boolean | undefined;
  let completedToolTurns = 0;
  let startedAt = 0;
  let overflow = false;
  let manualTidy: { epoch: number; instructions?: string } | undefined;
  let recoveryApplied = false;
  let recoveryCommand = false;
  let promptOptions: BeforeAgentStartEvent["systemPromptOptions"] | undefined;

  function active(ctx: ExtensionContext): boolean {
    const next = adapters.policy(ctx);
    if (!policy || policy.modelKey !== next.modelKey || policy.mode !== next.mode) {
      sessionEpoch++;
      reset = true;
      if (policy?.modelKey !== next.modelKey) overflow = false;
    }
    const cadenceChanged = reset || policy?.cadence !== next.cadence;
    if (cadenceChanged || policy?.thresholdTokens !== next.thresholdTokens) thresholdLatched = false;
    if (cadenceChanged || policy?.toolTurnInterval !== next.toolTurnInterval) completedToolTurns = 0;
    policy = next;
    const tools = pi.getActiveTools();
    const canEditTranscript = tools.includes("bash") || tools.includes("powershell") || (tools.includes("read") && tools.includes("edit"));
    const enabled = !!ctx.model && canEditTranscript &&
      (next.mode === "on" || (next.mode === "ask" && ctx.mode === "tui" && ctx.hasUI && !!adapters.review));
    if (enabled && !autoresearchOwnsLoop(pi, ctx, autoresearchPrompt)) return true;
    if (published) {
      if (!reset) sessionEpoch++;
      reset = true;
      completedToolTurns = 0;
    }
    return false;
  }

  function rebuild(ctx: ExtensionContext) {
    const view = adapters.memory.publish(hostSnapshot(ctx));
    published = true;
    reset = false;
    return view;
  }

  function reportOverflow(ctx: ExtensionContext) {
    overflow = true;
    try {
      const { path } = rebuild(ctx);
      ctx.ui.notify(`Freehand stopped at context overflow. Append a proposal to ${path} to shorten or drop obsolete history. Run /freehand-recover and retry, or switch to a larger-context model.`, "error");
    } catch (error) {
      ctx.ui.notify(`Freehand could not refresh the transcript for recovery. ${error instanceof Error ? error.message : String(error)}. Switch to a larger-context model.`, "error");
    }
  }

  function restore(ctx: ExtensionContext) {
    sessionEpoch++;
    policy = undefined;
    autoresearchPrompt = undefined;
    published = false;
    reset = true;
    overflow = false;
    startedAt = 0;
    active(ctx);
  }

  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("model_select", (_event, ctx) => { active(ctx); });
  pi.on("session_compact", () => {
    sessionEpoch++;
    reset = true;
    overflow = false;
    completedToolTurns = 0;
  });
  pi.on("before_agent_start", (event, ctx) => {
    startedAt = Date.now();
    promptOptions = undefined;
    const options = event.systemPromptOptions;
    if (!active(ctx) || options.forceSystemPrompt !== undefined || options.customPrompt !== undefined) return;
    options.customPrompt = MINIMAL_PREAMBLE;
    promptOptions = options;
  });

  // Pi 1.8 exposes a read-only session manager in commands. Apply a validated
  // recovery batch to the next request, then persist it as native context edits
  // after that request succeeds. Neither operation needs a model summarizer.
  pi.on("context", (event, ctx) => {
    recoveryApplied = false;
    if (!active(ctx)) return;
    const messages = adapters.memory.recoverContext(hostSnapshot(ctx), event.messages);
    if (messages) {
      recoveryApplied = true;
      return { messages };
    }
  });

  pi.on("context_with_system", (event, ctx) => {
    autoresearchPrompt = false;
    for (const message of event.messages) {
      if (message.role === "system" && message.sections && "autoresearch" in message.sections) {
        autoresearchPrompt = message.sections.autoresearch != null;
      }
    }
    if (!active(ctx)) return;
    const { protocol } = rebuild(ctx);
    const tokens = ctx.getContextUsage()?.tokens;
    const selected = policy!;
    let fullReview = false;
    if (selected.cadence !== "perToolTurn" && typeof tokens === "number") {
      if (tokens < selected.thresholdTokens) thresholdLatched = false;
      else if (!thresholdLatched) fullReview = thresholdLatched = true;
    }
    const intervalReview = selected.cadence !== "threshold" && completedToolTurns >= selected.toolTurnInterval;
    if (fullReview || intervalReview) completedToolTurns = 0;
    const elapsed = startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0;
    const status = [
      `ctx=${tokens ?? "?"} tokens · elapsed=${elapsed}s`,
      fullReview ? `Context reached the ${selected.thresholdTokens}-token threshold. Review the full transcript for room to continue. Keep the current task, decisions and evidence. Shorten or drop obsolete material where useful.`
        : intervalReview ? `Consider what changed over the last ${selected.toolTurnInterval === 1 ? "tool round" : `${selected.toolTurnInterval} tool rounds`}. If that work made specific logs or attempts obsolete, shorten or drop those entries. Otherwise continue the task.` : undefined,
    ].filter(Boolean).join("\n");
    const [head, ...rest] = event.messages;
    const sections = {
      "amox-freehand": guidance(protocol, selected.mode),
      "amox-freehand-state": `<freehand-state>\n${status}\n</freehand-state>`,
    };
    // Pi projects an exact forceSystemPrompt after this hook and gives it priority.
    if (head?.role === "system") {
      const options = promptOptions;
      const guidelines = options?.customPrompt === MINIMAL_PREAMBLE ? [
        ...options.promptGuidelines,
        ...options.selectedTools.filter(name => !options.hiddenTools.includes(name))
          .flatMap(name => options.toolGuidelines[name] ?? []),
      ] : [];
      return { messages: [{ ...head, sections: {
        ...head.sections,
        ...(guidelines.length ? { "amox-freehand-guidelines": `<guidelines>\n${[...new Set(guidelines)].join("\n")}\n</guidelines>` } : {}),
        ...sections,
      } }, ...rest] };
    }
    return { messages: [{ role: "system", content: "", sections, timestamp: 0 }, ...event.messages] };
  });

  pi.on("turn_end", async (event, ctx) => {
    if (!active(ctx)) return;
    if (event.message.role === "assistant" && event.message.stopReason === "error" && isContextOverflow(event.message)) {
      if (recoveryApplied) adapters.memory.rejectOverflowedRecovery(hostSnapshot(ctx));
      if (!overflow || recoveryApplied) reportOverflow(ctx);
      return;
    }
    if (event.outcome !== "completed") return;
    overflow = false;
    if (event.entries.some(entry => entry.type === "compaction")) {
      sessionEpoch++;
      reset = true;
      return;
    }
    if (event.toolResults.length && policy?.cadence !== "threshold") completedToolTurns++;
    if (reset || !published || event.entries.some(entry => entry.type === "context_edit")) return;
    const snapshot = hostSnapshot(ctx, event.context, event.entries);
    const proposal = adapters.memory.collect(snapshot);
    if (!proposal || (proposal.recovering && !recoveryApplied)) return;
    const epoch = sessionEpoch;
    if (proposal.needsReview && (policy!.mode !== "ask" || !await adapters.review!(proposal, snapshot))) return;
    if (ctx.signal?.aborted || !active(ctx) || sessionEpoch !== epoch || reset) return;
    const edits = adapters.memory.stage(proposal, snapshot);
    if (edits.length) return { entries: [...event.entries, ...edits] };
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (published && active(ctx)) rebuild(ctx);
  });

  function requestTidy(ctx: ExtensionContext, instructions?: string) {
    if (!active(ctx)) {
      ctx.ui.notify("Freehand is unavailable for the current session or model.", "warning");
      return;
    }
    if (overflow) {
      reportOverflow(ctx);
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
    if (!active(ctx)) return;
    if (event.reason === "overflow") {
      if (!overflow) reportOverflow(ctx);
    } else if (event.reason === "manual") {
      manualTidy = { epoch: sessionEpoch, instructions: event.customInstructions };
    }
    return { cancel: true };
  });
  // Pi prepares manual compaction before the event. Short histories need /freehand-tidy.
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
    description: "Prepare a local transcript edit for the next request",
    handler: async (_args, ctx) => {
      if (!active(ctx) || !ctx.isIdle() || ctx.hasPendingMessages() || recoveryCommand) {
        ctx.ui.notify("Freehand recovery requires an idle Freehand-enabled session.", "warning");
        return;
      }
      recoveryCommand = true;
      try {
        await adapters.memory.armRecovery(hostSnapshot(ctx));
      } catch (error) {
        ctx.ui.notify(`Freehand recovery could not be prepared. ${error instanceof Error ? error.message : String(error)}`, "error");
      } finally {
        recoveryCommand = false;
      }
    },
  });
};
