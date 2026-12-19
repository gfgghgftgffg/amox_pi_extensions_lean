// pi-subagents-lean: one provider-facing facade over the full subagents runtime.
// Complete operation schemas stay local and are disclosed through help on demand.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
// Upstream 0.20.0 moved to the `typebox` v1 package (host-provided peer);
// validating its schemas with the old @sinclair/typebox guard is unsupported.
import { Type } from "typebox";
import { Value } from "typebox/value";
// Use the upstream-published build; do not load its TypeScript source at startup.
import subagents from "@tintinweb/pi-subagents/dist/index.js";
import { inChildSessionContext } from "@tintinweb/pi-subagents/dist/child-context.js";
import { Text } from "@earendil-works/pi-tui";

const CHILD_CONTEXT_SERVICE = Symbol.for(
  "@gfgghgftgffg/pi-subagents-lean.context.v1",
);
const REGISTER_CHILD_CONTEXT = Symbol.for(
  "@gfgghgftgffg/pi-subagents-lean.context.register.v1",
);

// Capture at module load, not dispatch: an in-place npm update can replace both
// manifests while this factory and its upstream imports are still live.
const runtime = Object.freeze({
  leanVersion: JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version as string,
  engineVersion: JSON.parse(readFileSync(createRequire(import.meta.url).resolve("@tintinweb/pi-subagents/package.json"), "utf8")).version as string,
});

type ChildContextChecker = () => boolean;
type ChildContextService = {
  readonly version: 1;
  isChildSession(): boolean;
  [REGISTER_CHILD_CONTEXT](checker: ChildContextChecker): void;
};

function createChildContextService(): ChildContextService {
  // Each real dist module graph owns its ALS. Keep only weak references so
  // reloading does not retain graphs whose runners the host has released.
  const checkers = new Set<WeakRef<ChildContextChecker>>();
  return Object.freeze({
    version: 1,
    isChildSession(): boolean {
      let child = false;
      for (const ref of checkers) {
        const checker = ref.deref();
        if (!checker) checkers.delete(ref);
        else if (checker()) child = true;
      }
      return child;
    },
    [REGISTER_CHILD_CONTEXT](checker: ChildContextChecker): void {
      let registered = false;
      for (const ref of checkers) {
        const current = ref.deref();
        if (!current) checkers.delete(ref);
        else if (current === checker) registered = true;
      }
      if (!registered) checkers.add(new WeakRef(checker));
    },
  });
}

function registerChildContextChecker(): void {
  const services = globalThis as unknown as Record<symbol, unknown>;
  const candidate = services[CHILD_CONTEXT_SERVICE];
  const previous = candidate && typeof candidate === "object"
    ? candidate as Partial<ChildContextService> : undefined;
  let service: ChildContextService;
  if (previous?.version === 1 && typeof previous.isChildSession === "function") {
    if (typeof previous[REGISTER_CHILD_CONTEXT] === "function") {
      previous[REGISTER_CHILD_CONTEXT](inChildSessionContext);
      return;
    }
    // Upgrade the former direct-checker v1 service without losing its runner.
    service = createChildContextService();
    service[REGISTER_CHILD_CONTEXT](previous.isChildSession);
  } else {
    service = createChildContextService();
  }
  service[REGISTER_CHILD_CONTEXT](inChildSessionContext);
  services[CHILD_CONTEXT_SERVICE] = service;
}

const COLLAPSED_DISPLAY_SERVICE = Symbol.for(
  "@local/pi-collapsed-tools.display-service.v1",
);

type CollapsedDisplayTool = { name: string };
type CollapsedDisplayService = {
  readonly version: 1;
  decorate<T extends CollapsedDisplayTool>(tool: T): T;
};

function decorateWithCollapsedDisplay<T extends CollapsedDisplayTool>(tool: T): T {
  const services = globalThis as unknown as Record<PropertyKey, unknown>;
  const candidate = services[COLLAPSED_DISPLAY_SERVICE];
  if (!candidate || typeof candidate !== "object") return tool;
  const service = candidate as Partial<CollapsedDisplayService>;
  return service.version === 1 && typeof service.decorate === "function"
    ? service.decorate(tool)
    : tool;
}

type CapturedTool = ToolDefinition<any, any, any>;
type UpstreamExtension = (pi: ExtensionAPI) => void;
type FacadeOperation = "run" | "result" | "steer" | "workflow" | "help";

const FALLBACK_SUBAGENT_TYPE_DESCRIPTION = 'Agent type; op=help with input "run" lists available types.';

const FACADE_PARAMETERS = Type.Object({
  op: Type.Unsafe<FacadeOperation>({
    type: "string",
    enum: ["run", "result", "steer", "workflow", "help"],
  }),
  prompt: Type.Optional(Type.String({ description: "Task for run." })),
  description: Type.Optional(Type.String({ description: "3-5 word UI label for run." })),
  subagent_type: Type.Optional(
    Type.String({ description: FALLBACK_SUBAGENT_TYPE_DESCRIPTION }),
  ),
  run_in_background: Type.Optional(Type.Boolean({ description: "False requests an inline result." })),
  agent_id: Type.Optional(Type.String()),
  message: Type.Optional(Type.String()),
  input: Type.Optional(Type.String({ description: "JSON object string for advanced parameters." })),
});

function capturePi(pi: ExtensionAPI, tools: Map<string, CapturedTool>): ExtensionAPI {
  return new Proxy(pi, {
    get(target, property, receiver) {
      if (property === "registerTool") {
        return (tool: CapturedTool) => {
          tools.set(tool.name, tool);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function renderParams(params: Record<string, unknown>): Record<string, unknown> {
  const { op: _op, input, ...common } = params;
  if (typeof input !== "string" || !input) return common;
  try {
    const parsed = JSON.parse(input) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { ...(parsed as Record<string, unknown>), ...common }
      : common;
  } catch {
    return common;
  }
}

function getToolName(op: unknown): string {
  return op === "result" ? "get_subagent_result" : op === "steer" ? "steer_subagent" : op === "workflow" ? "SubagentWorkflow" : "Agent";
}


export function createSubagentsFacade(
  upstream: UpstreamExtension = subagents,
): (pi: ExtensionAPI) => void {
  return (pi: ExtensionAPI): void => {
    // Cached factories are activated again; always register this dist graph.
    registerChildContextChecker();
    const tools = new Map<string, CapturedTool>();
    upstream(capturePi(pi, tools));

    const raw = tools.get("Agent")?.parameters?.properties?.subagent_type?.description;
    const match = typeof raw === "string" ? raw.match(
      /^The type of specialized agent to use\. Available types: ([\s\S]*)\. Custom agents from [\s\S]* are also available\.$/
    ) : null;
    const parameters = Type.Object({
      ...FACADE_PARAMETERS.properties,
      subagent_type: Type.Optional(Type.String({
        description: match
          ? `Agent types at startup: ${match[1] || "(none)"}.`
          : FALLBACK_SUBAGENT_TYPE_DESCRIPTION,
      })),
    });

    const facadeTool: ToolDefinition<typeof FACADE_PARAMETERS, any, any> = {
      name: "subagent",
      label: "Subagent",
      description: "Run or inspect subagents and workflows.",
      parameters,
      promptGuidelines: [
        "subagent: run requires prompt, description (3-5 words), and subagent_type; workflow requires an explicit workflow request.",
        "subagent: Use JSON input for advanced options. Direct fields override input. result and steer need agent_id. steer also needs message. Use help if unclear.",
        `subagent: Await completion notifications. Never poll or sleep. If blocked, use op=result with input '{"wait":true}' (default: non-blocking). Summarize results and verify code changes.`,
      ],
      renderCall(args, theme, context) {
        const routed = renderParams(args);
        const toolName = getToolName(args.op);
        const target = tools.get(toolName);
        if (target?.renderCall) {
          return target.renderCall(routed, theme, { ...context, args: routed });
        }
        return new Text(theme.fg("toolTitle", `subagent ${args.op}`), 0, 0);
      },
      renderResult(result, options, theme, context) {
        const facadeArgs = context.args;
        const routed = renderParams(facadeArgs);
        const toolName = getToolName(facadeArgs.op);
        const target = tools.get(toolName);
        if (target?.renderResult) {
          return target.renderResult(result, options, theme, { ...context, args: routed });
        }
        const text = result.content
          .filter((entry): entry is { type: "text"; text: string } => entry.type === "text")
          .map((entry) => entry.text)
          .join("\n");
        return new Text(text, 0, 0);
      },
      async execute(callId, params, signal, onUpdate, ctx) {
        if (params.op === "help") {
          const requested = params.input?.trim();
          const helpToolName = requested === "run"
            ? "Agent"
            : requested === "result"
              ? "get_subagent_result"
              : requested === "steer"
                ? "steer_subagent"
                : requested === "workflow"
                  ? "SubagentWorkflow"
                  : undefined;
          const helpTool = helpToolName ? tools.get(helpToolName) : undefined;
          const text = helpTool
            ? `${requested} -> ${helpToolName}\n\n${helpTool.description ?? ""}\n\nParameters:\n${JSON.stringify(helpTool.parameters, null, 2)}`
            : "Subagent operations: run, result, steer, workflow. Use op=help with input set to one operation for its complete parameters.";
          return { content: [{ type: "text", text }], details: {} };
        }
        const toolName = getToolName(params.op);
        const target = tools.get(toolName);
        if (!target) {
          return {
            content: [{ type: "text", text: `subagent operation is unavailable: ${params.op}` }],
            details: {},
          };
        }
        const { op: _op, input, ...common } = params;
        let advanced: Record<string, unknown> = {};
        if (input) {
          try {
            const parsed = JSON.parse(input) as unknown;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new Error("expected a JSON object");
            }
            advanced = parsed as Record<string, unknown>;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`subagent input is invalid JSON: ${message}`);
          }
        }
        const routedParams = { ...advanced, ...common };
        const validationErrors = [...Value.Errors(target.parameters, routedParams)];
        if (validationErrors.length > 0) {
          // typebox v1 reports `instancePath`; the old guard reported `path`.
          const summary = validationErrors
            .map((error) => `${error.instancePath || "/"}: ${error.message}`)
            .join("; ");
          throw new Error(`subagent ${params.op} parameters are invalid: ${summary}`);
        }
        // Result lookup and (since 0.27) workflow validation read saved records.
        // Only minimal programmatic contexts need an empty history.
        const executionContext = (params.op === "result" || params.op === "workflow") && ctx && !ctx.sessionManager
          ? { ...ctx, sessionManager: { getBranch: () => [] } } as unknown as typeof ctx
          : ctx;
        return target.execute(callId, routedParams, signal, onUpdate, executionContext);
      },
    };
    // Pi exposes the same parameters object via getAllTools. Bind the snapshot
    // to this registration, not the process-wide child-context registry: a
    // project executor can shadow a different globally installed copy.
    const tool = decorateWithCollapsedDisplay(facadeTool);
    Object.defineProperty(tool.parameters, Symbol.for("@gfgghgftgffg/pi-subagents-lean.runtime.v1"), { value: runtime });
    pi.registerTool(tool);
  };
}

export default createSubagentsFacade();
