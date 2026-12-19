import { registerRouter, registerStageGuidance } from "./router.ts";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import * as ai from "@earendil-works/pi-ai";
import * as agent from "@earendil-works/pi-coding-agent";
import * as tui from "@earendil-works/pi-tui";
import * as typebox from "typebox";
import { registerGoalContext } from "pi-goal-x/extensions/goal-context.ts";
import { filterGoalSessionContext, isDelegatedGoalSession } from "pi-goal-x/extensions/goal-session-safety.ts";
import { isSubagentChild } from "./integration.ts";
import { createDelegationGuard } from "./delegation.ts";

const GOAL_ACTIVITY_QUERY = "amox:goal-activity:v1";

const DESCRIPTIONS: Record<string, string> = {
  create_goal: "Create and focus a persistent goal only at the user's request. mode=sisyphus follows ordered steps; token_budget caps lifetime spending, not context.",
  get_goal: "Read goal summary; section=objective|tasks|history pages full details with cursor. task_id selects a task; verbose returns full legacy output.",
  update_goal: "Complete (audited), block, or pause a goal; reason required for blocked/paused. Alternatively declare continuation; wait requires strictExecutionContract and a future ISO deadline. Reuse wait_id/deadline on recheck.",
  set_goal_tasks: "Confirm a flat parent-linked task tree; matching IDs retain progress, removed IDs are deleted. block_completion defaults false. Confirmation may end the turn for continuation.",
  update_goal_task: "Update task_id/status or ordered atomic updates; one invalid entry rejects the batch. Evidence completes contracted tasks; reason is required to skip.",
  goal_questionnaire: "Ask a batch of user-started drafting questions. recommended is zero-based; allow_custom defaults true.",
  propose_goal_draft: "Confirm a draft before execution. Preserve objective for budget-only tweaks; token_budget=null removes the cap, omit retains it. auto_continue defaults true; the user-started draft determines the mode.",
};

// Visit schema positions only: a field named 'description' or an object-valued
// default/const/enum is data, not a schema annotation to discard.
function stripDescriptions(schema: unknown): void {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return;
  const node = schema as Record<string, unknown>;
  delete node.description;
  for (const key of ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]) {
    const map = node[key];
    if (map && typeof map === "object") for (const child of Object.values(map)) stripDescriptions(child);
  }
  for (const key of ["items", "additionalProperties", "unevaluatedProperties", "contains", "propertyNames", "not", "if", "then", "else"]) {
    const child = node[key];
    if (Array.isArray(child)) child.forEach(stripDescriptions);
    else stripDescriptions(child);
  }
  for (const key of ["allOf", "anyOf", "oneOf", "prefixItems"]) {
    const children = node[key];
    if (Array.isArray(children)) children.forEach(stripDescriptions);
  }
}

type RegisteredTool = ToolDefinition<any, any, any>;
type Upstream = (pi: ExtensionAPI) => void | Promise<void>;
type Core = { state: { goal: { status: string; scheduler?: { owner: string } } | null } };

// The published dist shares its ledger listeners between every engine in Node's
// ESM cache. Load upstream's own lazy TS shell in a private graph per installation.
function goal(pi: ExtensionAPI) {
  type Ledger = {
    onGoalLedgerEvents(listener: (events: readonly unknown[]) => void): () => void;
    appendLedgerEventsBestEffort(...args: unknown[]): boolean;
  };
  let unsubscribe: (() => void) | undefined;
  // Both goal-events and goal-service import this exact relative specifier. Keep
  // upstream persistence and delivery intact, but own its stop handle on shutdown.
  const scopedLedger: Ledger = {
    onGoalLedgerEvents(listener) {
      unsubscribe?.();
      return unsubscribe = ledger.onGoalLedgerEvents(listener);
    },
    appendLedgerEventsBestEffort: (...args) => ledger.appendLedgerEventsBestEffort(...args),
  };
  const load = createJiti(import.meta.url, {
    moduleCache: false, tryNative: false,
    virtualModules: {
      "@earendil-works/pi-ai": ai, "@earendil-works/pi-coding-agent": agent,
      "@earendil-works/pi-tui": tui, typebox, "./goal-ledger-sink.ts": scopedLedger,
    },
  });
  const { shell, ledger } = load("./runtime.ts") as { shell: Upstream; ledger: Ledger };
  const installing = shell(pi);
  pi.on("session_shutdown", () => {
    // Upstream flushes on teardown and ignores shutdown from a superseded session.
    if ((pi as ExtensionAPI & { _goalCore?: { sessionOwner?: unknown } })._goalCore?.sessionOwner) return;
    unsubscribe?.();
    unsubscribe = undefined;
  });
  return installing;
}

export function createGoalFacade(upstream: Upstream = goal): Upstream {
  return (pi) => {
    if (isDelegatedGoalSession() || isSubagentChild()) {
      registerGoalContext(pi, (messages) => filterGoalSessionContext(messages, true));
      return;
    }
    const originals = new Map<string, RegisteredTool>();
    let core: Core | undefined;
    const missingScheduler = () => new Error("pi-goal-x-lean: upstream goal scheduler integration is unavailable; review the pinned runtime before enabling goal continuation.");
    let sessionId: string | undefined;
    const delegation = createDelegationGuard(pi, { currentSessionId: () => sessionId });
    let unsubscribeGoalActivity: (() => void) | undefined;
    pi.on("session_start", (_event, ctx) => {
      unsubscribeGoalActivity?.();
      unsubscribeGoalActivity = undefined;
      sessionId = ctx.sessionManager.getSessionId();
      if (ctx.mode !== "tui") return;
      unsubscribeGoalActivity = pi.events.on(GOAL_ACTIVITY_QUERY, (data) => {
        const query = data as { sessionId?: string; reportActive?: () => void } | undefined;
        if (!query || query.sessionId !== sessionId || typeof query.reportActive !== "function") return;
        const goal = core?.state.goal;
        if (goal?.status === "active" && goal.scheduler?.owner === sessionId) query.reportActive();
      });
    });
    pi.on("session_shutdown", () => {
      unsubscribeGoalActivity?.();
      unsubscribeGoalActivity = undefined;
      sessionId = undefined;
    });
    const capture: ExtensionAPI = new Proxy(pi, {
      // The shell publishes the core before replaying session and turn events.
      // Attach at that write, not when the first goal tool finishes loading.
      set(target, property, value, receiver) {
        if (property === "_goalCore" && receiver === capture) {
          if (!delegation.attach(value)) throw missingScheduler();
          core = value;
        }
        return Reflect.set(target, property, value, receiver);
      },
      get(target, property) {
        if (property === "registerTool") return (tool: RegisteredTool) => {
          // New upstream tools stay functional and unmodified until reviewed.
          if (!Object.hasOwn(DESCRIPTIONS, tool.name)) return target.registerTool(tool);
          originals.set(tool.name, tool);
          const parameters = JSON.parse(JSON.stringify(tool.parameters));
          stripDescriptions(parameters);
          return target.registerTool(delegation.wrapGoalTool({
            ...tool,
            description: DESCRIPTIONS[tool.name],
            parameters,
            promptSnippet: "",
            // Upstream policy, validation, execution mode and renderers survive.
            // The router hides routed declarations; get_goal stays direct.
          }));
        };
        const member = Reflect.get(target, property, target);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
    const finish = () => {
      // Only the pinned shell may finish installation without a core.
      if (upstream !== goal && !core) throw missingScheduler();
      registerRouter(pi, originals);
      registerStageGuidance(pi, { state: { get goal() { return core?.state.goal ?? null; } } });
    };
    const installing = upstream(capture);
    if (installing) return installing.then(finish);
    finish();
  };
}

export default createGoalFacade();
