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
) {
  pi.registerTool({
    name: structuredToolName,
    label: "Freehand edit",
    description: "Inspect current-branch row metadata (latest by default), or submit one batch using its scope and entry IDs/revisions. Summary and replace need text.",
    defaultActive: false,
    // A Bash call in this batch may append to the same transcript.
    executionMode: "sequential",
    parameters: Type.Object({
      action: Type.Enum(["inspect", "submit"] as const, { type: "string" }),
      start: Type.Optional(position), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
      role: Type.Optional(Type.Enum(["user", "assistant", "toolResult"] as const, { type: "string", description: "Inspect rows of this role. start is an absolute row number." })),
      scope: Type.Optional(key), edits: Type.Optional(Type.Array(edit, { minItems: 1, maxItems: 32 })),
    }, { additionalProperties: false }),
    async execute(_id, args, signal, _update, ctx) {
      signal?.throwIfAborted();
      const view = currentView(ctx);
      if (args.action === "inspect") {
        if (args.scope !== undefined || args.edits !== undefined) throw new Error("inspect accepts start, limit and role only");
        const limit = args.limit ?? 8;
        const latest = args.start === undefined;
        const step = latest ? -1 : 1;
        const first = latest ? view.rows.length - 1 : args.start! - 1;
        const rows = [];
        for (let i = first; i >= 0 && i < view.rows.length && rows.length < limit; i += step) {
          const { id, rev, role, state, toolGroup } = view.rows[i];
          if (args.role === undefined || args.role === role) rows.push({ n: i + 1, id, rev, role, state, toolGroup });
        }
        if (latest) rows.reverse();
        const page = { scope: view.scope, total: view.rows.length, rows };
        return { content: [{ type: "text", text: JSON.stringify(page) }], details: {} };
      }
      if (!args.scope || !args.edits || args.start !== undefined || args.limit !== undefined || args.role !== undefined) throw new Error("submit needs scope and edits from inspect");
      const id = `tool-${randomUUID()}`;
      submit(ctx, { type: "proposal", id, scope: args.scope, edits: args.edits });
      return { content: [{ type: "text", text: `Proposal ${id} pending turn-boundary processing.` }], details: {} };
    },
  });
}
