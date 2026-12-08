import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { HostMemory } from "./host-adapter.ts";
import type { MemoryProposal } from "./memory-model.ts";

export const structuredToolName = "freehand_edit";
const key = Type.String({ minLength: 1, maxLength: 128 });
const position = Type.Integer({ minimum: 1 });
const edit = Type.Union([
  Type.Object({ id: key, rev: key, op: Type.Enum(["drop", "restore"] as const, { type: "string" }) }, { additionalProperties: false }),
  Type.Object({ id: key, rev: key, op: Type.Enum(["replace", "summary"] as const, { type: "string" }), text: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
]);

export function registerStructuredTool(pi: ExtensionAPI,
  currentView: (ctx: ExtensionContext) => ReturnType<HostMemory["publish"]>,
  submit: (ctx: ExtensionContext, proposal: MemoryProposal) => void,
  recall: HostMemory["recall"],
) {
  pi.registerTool({
    name: structuredToolName,
    label: "Freehand edit",
    description: "Inspect current-branch rows (limit 1–20), recall original text by scope and id (zero-based character offset, limit 1–4096), or submit edits by scope, id and rev. Summary and replace need text.",
    defaultActive: false,
    // A Bash call in this batch may append to the same transcript.
    executionMode: "sequential",
    parameters: Type.Object({
      action: Type.Enum(["inspect", "recall", "submit"] as const, { type: "string" }),
      start: Type.Optional(position), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 4096 })),
      id: Type.Optional(key), offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
      scope: Type.Optional(key), edits: Type.Optional(Type.Array(edit, { minItems: 1, maxItems: 32 })),
    }, { additionalProperties: false }),
    async execute(_id, args, signal, _update, ctx) {
      signal?.throwIfAborted();
      const view = currentView(ctx);
      if (args.action === "inspect") {
        if (args.scope !== undefined || args.edits !== undefined || args.id !== undefined || args.offset !== undefined) throw new Error("inspect accepts start and limit only");
        const limit = args.limit ?? 8;
        if (limit > 20) throw new Error("inspect limit must be at most 20 rows");
        const offset = args.start === undefined ? Math.max(0, view.rows.length - limit) : args.start - 1;
        const rows = view.rows.slice(offset, offset + limit).map(({ id, rev, role, state, toolGroup, preview }, i) =>
          ({ n: offset + i + 1, id, rev, role, state, toolGroup, preview }));
        const page = { scope: view.scope, total: view.rows.length, rows };
        return { content: [{ type: "text", text: JSON.stringify(page) }], details: {} };
      }
      if (args.action === "recall") {
        if (!args.scope || !args.id || args.edits !== undefined || args.start !== undefined) throw new Error("recall needs scope and id from inspect, with optional offset and limit");
        if (!recall) throw new Error("Recall is unavailable");
        const offset = args.offset ?? 0;
        const { text, nextOffset } = recall(ctx, args.scope, args.id, offset, args.limit ?? 1024);
        return { content: [{ type: "text", text: JSON.stringify({ offset, nextOffset }) }, { type: "text", text }], details: {} };
      }
      if (!args.scope || !args.edits || args.start !== undefined || args.limit !== undefined || args.id !== undefined || args.offset !== undefined) throw new Error("submit needs scope and edits from inspect");
      const id = `tool-${randomUUID()}`;
      submit(ctx, { type: "proposal", id, scope: args.scope, edits: args.edits });
      return { content: [{ type: "text", text: `Proposal ${id} pending turn-boundary processing.` }], details: {} };
    },
  });
}
