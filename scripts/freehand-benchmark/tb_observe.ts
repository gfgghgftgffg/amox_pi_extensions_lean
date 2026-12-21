import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function observe(pi: ExtensionAPI) {
  const file = join(process.env.PI_CODING_AGENT_DIR!, "receipt.jsonl");
  const allowed = process.env.TB_TOOLS!.split(",");
  const emit = (data: object) => appendFileSync(file, JSON.stringify(data) + "\n");
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.cwd = process.env.TB_CWD!;
    const command = pi.getCommands().find(c => c.source === "extension" && c.name === "freehand");
    const editor = allowed.includes("freehand_edit")
      ? pi.getAllTools().find(t => t.name === "freehand_edit")?.sourceInfo.path : undefined;
    emit({ event: "load", source: command?.sourceInfo.path ?? null, tools: pi.getActiveTools().sort(), editor });
  });
  let compacting = false;
  pi.on("session_before_compact", () => { compacting = true; });
  pi.on("session_compact", () => { compacting = false; });
  pi.on("session_compact_failed", () => { compacting = false; });
  pi.on("before_provider_request", (event) => {
    // Limit the actual wire payload too, including any provider-added hosted tools.
    const payload = event.payload as { tools?: { type?: string; name?: string; function?: {name?: string} }[] };
    // Pi's native summarizer sends requests without a task tool loadout.
    if (compacting && !payload.tools?.length) { emit({ event: "summary_request" }); return; }
    if (!Array.isArray(payload?.tools)) { emit({ event: "invalid_loadout" }); return { ...payload, tools: [] }; }
    const tools = payload.tools.filter(t => (!t.type || t.type === "function" || t.type === "custom") &&
      allowed.includes(t.name ?? t.function?.name ?? ""));
    const names = tools.map(t => t.name ?? t.function?.name).sort();
    emit({ event: "request", tools: names });
    return { ...payload, tools };
  });
  pi.on("agent_settled", (_event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    const usage = ctx.getContextUsage();
    emit({ event: "settled", context_edits: branch.filter(e => e.type === "context_edit").length,
      compactions: branch.filter(e => e.type === "compaction").length,
      xi_edit_batches: branch.filter(e => e.type === "custom" && e.customType === "freehand-edit").length,
      li_tool_calls: branch.filter(e => e.type === "message" && e.message.role === "toolResult" &&
        e.message.toolName === "context_freehand").length,
      final_context_tokens: usage?.tokens ?? null, context_window: usage?.contextWindow ?? null });
  });
}
