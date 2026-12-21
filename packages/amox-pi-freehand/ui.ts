import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_WORKING_SET_PERCENT,
  FREEHAND_MODES,
  MIN_WORKING_SET_TOKENS,
  isFreehandGlob,
  parseFreehandConfig,
  type FreehandConfig,
  type FreehandEffectiveConfig,
  type FreehandMode,
} from "./config.ts";
import { workingLimit } from "./working-set.ts";
import { displayLabel, terminalText } from "./ui-review.ts";
import { parseReplayRates, replayBranch, replaySummary } from "./replay.ts";

export { reviewFreehandItems, type FreehandReviewDecision, type FreehandReviewItem } from "./ui-review.ts";

export const FREEHAND_STATUS_KEY = "freehand";
export const FREEHAND_SHORTCUT = "alt+shift+f";
const STARLINE_API = Symbol.for("pi-starline.pill-api.v1");

export interface FreehandUIState {
  config: FreehandConfig;
  effective: FreehandEffectiveConfig;
  configPath: string;
  pendingCount?: number;
  lastRun?: { timestamp: number; durationMs?: number; path?: string };
}

export interface FreehandUIHost {
  getState(ctx: ExtensionContext): FreehandUIState;
  setTemporaryMode(mode: FreehandMode, ctx: ExtensionContext): void | Promise<void>;
  restoreModelChoice(ctx: ExtensionContext): void | Promise<void>;
  updateConfig(config: FreehandConfig, ctx: ExtensionContext): void | Promise<void>;
  reviewPending(ctx: ExtensionContext): void | Promise<void>;
}

// Starline is optional. Only its published v1 bridge is used.
interface PillAnchor {
  key?: string;
  startColumn?: number;
  endColumn?: number;
  centerColumn: number;
  terminalWidth: number;
  background: string;
  foreground: string;
}
interface BubbleHandle {
  refresh(): void;
  close(): void;
  isOpen(): boolean;
}
type BubbleLine = string | { text: string; onSelect(): void };
interface StarlineApi {
  version: 1;
  register(key: string, action: (event: { ctx: ExtensionContext; pill?: PillAnchor }) => void | Promise<void>): () => void;
  showBubble(ctx: ExtensionContext, content: () => { title: string; body: BubbleLine[]; hint: string }, pill?: PillAnchor): BubbleHandle | undefined;
}

function starline(ctx: ExtensionContext): StarlineApi | undefined {
  if (ctx.mode !== "tui" || !ctx.hasUI) return undefined;
  const api = (globalThis as Record<symbol, unknown>)[STARLINE_API] as StarlineApi | undefined;
  return api?.version === 1 ? api : undefined;
}

function heading({ effective }: FreehandUIState): string {
  const { modelKey, mode, reason } = effective;
  return `${modelKey ? displayLabel(modelKey) : "No model selected"} · ${mode}\n${displayLabel(reason)}`;
}

function detailLines(ctx: ExtensionContext, state: FreehandUIState): string[] {
  const { threshold, perToolRun, toolTurnInterval, thresholdTokens, targetTokens, workingSetTokens } = state.effective;
  const context = ctx.getContextUsage();
  const { lastRun } = state;
  const time = lastRun ? new Date(lastRun.timestamp).toLocaleString() : "Never";
  const duration = lastRun?.durationMs === undefined ? "" : ` (${lastRun.durationMs} ms)`;
  const sessionPath = ctx.sessionManager.getSessionFile();
  const window = context?.contextWindow ?? ctx.model?.contextWindow;
  const workingSet = workingLimit(workingSetTokens, window);
  const budgetSource = workingSetTokens === undefined
    ? window ? ` (auto: ${DEFAULT_WORKING_SET_PERCENT}% of window)` : " (unknown window fallback)"
    : workingSet < workingSetTokens ? ` (capped from ${workingSetTokens.toLocaleString()})` : "";
  return [
    ...heading(state).split("\n"),
    `Manage Pi compaction: ${state.effective.manageCompaction ? "on" : "off"}`,
    `Working set: ${workingSet.toLocaleString()} tokens${budgetSource}`,
    ...(state.effective.manageCompaction && workingSetTokens === undefined && window
      ? [threshold || perToolRun
        ? "Review cycle: prepare 30% · explicit reminders · require 75% · reset <30%"
        : "Review cycle: prepare 30% · optional 40% · recommend 60% · require 75% · reset <30%"] : []),
    `Threshold review: ${threshold ? `on at ${thresholdTokens.toLocaleString()} context tokens` : "off"}`,
    ...(threshold && targetTokens !== undefined ? [`Target: below ${targetTokens.toLocaleString()} estimated input tokens`] : []),
    `Per-tool-run reminder: ${perToolRun ? `every ${toolTurnInterval} completed tool round${toolTurnInterval === 1 ? "" : "s"}` : "off"}`,
    `Context: ${context?.tokens == null ? "Unknown" : `${context.tokens.toLocaleString()} / ${context.contextWindow.toLocaleString()} tokens`}`,
    `Pending review: ${state.pendingCount ?? 0}`,
    `Last run: ${time}${duration}`,
    ...(lastRun?.path ? [`Last run path: ${displayLabel(lastRun.path)}`] : []),
    `Config: ${displayLabel(state.configPath)}`,
    `Session: ${sessionPath ? displayLabel(sessionPath) : "Ephemeral"}`,
  ];
}

type MenuAction = { text: string; run(): void | Promise<void> };

export function createFreehandUI(host: FreehandUIHost) {
  let unregister: (() => void) | undefined;
  let bubble: BubbleHandle | undefined;
  let inDialog = false;

  function refresh(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    const { config, effective, pendingCount = 0 } = host.getState(ctx);
    ctx.ui.setStatus(FREEHAND_STATUS_KEY, config.showPill ? `FH: ${effective.mode}${pendingCount ? ` · ${pendingCount} pending` : ""}` : undefined);
    bubble?.refresh();
  }

  function report(ctx: ExtensionContext, error: unknown): void {
    ctx.ui.notify(`Freehand: ${terminalText(error instanceof Error ? error.message : String(error))}`, "error");
  }

  async function run(ctx: ExtensionContext, action: () => void | Promise<void>): Promise<void> {
    if (inDialog) return;
    inDialog = true;
    try {
      await action();
      refresh(ctx);
    } catch (error) {
      report(ctx, error);
    } finally {
      inDialog = false;
    }
  }

  async function pickMode(ctx: ExtensionContext, title: string): Promise<FreehandMode | undefined> {
    const selected = await ctx.ui.select(title, [...FREEHAND_MODES]);
    return FREEHAND_MODES.find((mode) => mode === selected);
  }

  async function setTemporary(ctx: ExtensionContext, chosen?: FreehandMode): Promise<void> {
    const { modelKey, source, reason } = host.getState(ctx).effective;
    if (!modelKey || source === "excluded") {
      ctx.ui.notify(modelKey ? displayLabel(reason) : "Select a model first.", "warning");
      return;
    }
    const mode = chosen ?? await pickMode(ctx, `Temporary mode for ${displayLabel(modelKey)}`);
    if (!mode) return;
    const current = host.getState(ctx).effective;
    if (current.modelKey !== modelKey || current.source === "excluded") {
      ctx.ui.notify("The model or exclusion changed. Reopen the Freehand menu.", "warning");
      return;
    }
    await host.setTemporaryMode(mode, ctx);
  }

  async function saveModelRule(ctx: ExtensionContext): Promise<void> {
    const { effective: { modelKey } } = host.getState(ctx);
    if (!modelKey || isFreehandGlob(modelKey)) {
      ctx.ui.notify("An exact rule requires a selected model ID without * or ?.", "warning");
      return;
    }
    const mode = await pickMode(ctx, `Save rule for ${displayLabel(modelKey)}`);
    if (!mode) return;
    const { config, effective } = host.getState(ctx);
    if (effective.modelKey !== modelKey) {
      ctx.ui.notify("The selected model changed. Reopen the Freehand menu.", "warning");
      return;
    }
    const index = config.rules.findIndex(({ match }) => match === modelKey);
    const rules = [...config.rules];
    if (index === -1) rules.push({ match: modelKey, mode });
    else rules[index] = { ...rules[index], mode };
    await host.updateConfig({ ...config, rules }, ctx);
    await host.restoreModelChoice(ctx);
  }

  async function editList(ctx: ExtensionContext, key: "rules" | "exclude"): Promise<void> {
    const { config } = host.getState(ctx);
    const isRules = key === "rules";
    const title = isRules ? "Model rules · JSON array · first exact or first glob wins" : "Permanent exclusions · JSON array of model patterns";
    const edited = await ctx.ui.editor(title, JSON.stringify(config[key], null, 2));
    if (edited === undefined) return;
    const current = host.getState(ctx).config;
    if (JSON.stringify(config[key]) !== JSON.stringify(current[key])) {
      ctx.ui.notify("This list changed. Reopen its editor to avoid overwriting changes.", "warning");
      return;
    }
    await host.updateConfig(parseFreehandConfig({ ...current, [key]: JSON.parse(edited) }), ctx);
  }

  async function settings(ctx: ExtensionContext): Promise<void> {
    const { config } = host.getState(ctx);
    const defaultMode = `Default mode · ${config.defaultMode}`;
    const manageCompaction = `Manage Pi compaction · ${config.manageCompaction ? "on" : "off"}`;
    const workingSetTokens = config.workingSetTokens === undefined
      ? `Working set · auto (${DEFAULT_WORKING_SET_PERCENT}% of window)`
      : `Working set · ${config.workingSetTokens.toLocaleString()} tokens`;
    const threshold = `Threshold review · ${config.threshold ? "on" : "off"}`;
    const perToolRun = `Per-tool-run reminder · ${config.perToolRun ? "on" : "off"}`;
    const thresholdTokens = `Threshold · ${config.thresholdTokens.toLocaleString()} context tokens`;
    const target = `Target · ${config.targetTokens?.toLocaleString() ?? "unset"}`;
    const interval = `Tool turn interval · ${config.toolTurnInterval}`;
    const showPill = `Show FH pill · ${config.showPill ? "yes" : "no"}`;
    const selected = await ctx.ui.select("Freehand defaults", [
      defaultMode,
      manageCompaction,
      workingSetTokens,
      threshold,
      perToolRun,
      ...(config.threshold ? [thresholdTokens, target] : []),
      ...(config.perToolRun ? [interval] : []),
      showPill,
    ]);
    let patch: Partial<FreehandConfig>;
    if (selected === defaultMode) {
      const mode = await pickMode(ctx, "Default mode");
      if (!mode) return;
      patch = { defaultMode: mode };
    } else if (selected === manageCompaction) {
      patch = { manageCompaction: !config.manageCompaction };
    } else if (selected === workingSetTokens) {
      const value = await ctx.ui.input(
        `Working set tokens (minimum ${MIN_WORKING_SET_TOKENS.toLocaleString()}, blank for auto: ${DEFAULT_WORKING_SET_PERCENT}% of window)`,
        config.workingSetTokens?.toString(),
      );
      if (value === undefined) return;
      patch = { workingSetTokens: value.trim() ? Number(value) : undefined };
    } else if (selected === threshold) {
      patch = { threshold: !config.threshold };
    } else if (selected === perToolRun) {
      patch = { perToolRun: !config.perToolRun };
    } else if (selected === interval) {
      const value = await ctx.ui.input("Completed tool rounds between reminders", String(config.toolTurnInterval));
      if (value === undefined) return;
      patch = { toolTurnInterval: Number(value) };
    } else if (selected === thresholdTokens) {
      const value = await ctx.ui.input("Context token threshold", String(config.thresholdTokens));
      if (value === undefined) return;
      patch = { thresholdTokens: Number(value) };
    } else if (selected === target) {
      const value = await ctx.ui.input("Target input tokens after threshold review (blank to unset)", config.targetTokens?.toString());
      if (value === undefined) return;
      patch = { targetTokens: value.trim() ? Number(value) : undefined };
    } else if (selected === showPill) {
      patch = { showPill: !config.showPill };
    } else return;
    await host.updateConfig(parseFreehandConfig({ ...host.getState(ctx).config, ...patch }), ctx);
  }

  function menuActions(ctx: ExtensionContext, state: FreehandUIState): MenuAction[] {
    const actions: MenuAction[] = [
      { text: "Context, time and paths", run: () => ctx.ui.notify(detailLines(ctx, host.getState(ctx)).join("\n"), "info") },
    ];
    if (state.effective.modelKey) {
      if (state.effective.source !== "excluded") actions.push({ text: "Switch mode temporarily", run: () => setTemporary(ctx) });
      actions.push({ text: "Save model rule", run: () => saveModelRule(ctx) });
      if (state.effective.source === "temporary") actions.push({ text: "Restore model choice", run: () => host.restoreModelChoice(ctx) });
    }
    actions.push(
      { text: `Manage rules (${state.config.rules.length})`, run: () => editList(ctx, "rules") },
      { text: `Manage exclusions (${state.config.exclude.length})`, run: () => editList(ctx, "exclude") },
      { text: "Defaults and pill visibility", run: () => settings(ctx) },
      { text: `Review pending items (${state.pendingCount ?? 0})`, run: () => host.reviewPending(ctx) },
    );
    return actions;
  }

  async function open(ctx: ExtensionContext, pill?: PillAnchor): Promise<void> {
    if (!ctx.hasUI || inDialog) return;
    bubble?.close();
    const api = starline(ctx);
    if (api) {
      bubble = api.showBubble(ctx, () => {
        const state = host.getState(ctx);
        return {
          title: "Freehand",
          body: [
            ...heading(state).split("\n"), "",
            ...menuActions(ctx, state).map(({ text, run: action }) => ({ text, onSelect: () => { void run(ctx, action); } })),
          ],
          hint: "↑↓  Enter  Esc",
        };
      }, pill);
      if (bubble?.isOpen()) return;
    }
    await run(ctx, async () => {
      const state = host.getState(ctx);
      const actions = menuActions(ctx, state);
      const selected = await ctx.ui.select(`Freehand\n${heading(state)}`, actions.map(({ text }) => text));
      await actions.find(({ text }) => text === selected)?.run();
    });
  }

  return {
    start(ctx: ExtensionContext): void {
      unregister?.();
      bubble?.close();
      bubble = undefined;
      unregister = starline(ctx)?.register(FREEHAND_STATUS_KEY, ({ ctx: current, pill }) =>
        open(current, pill).catch((error) => report(current, error)));
      refresh(ctx);
    },
    refresh,
    stop(ctx: ExtensionContext): void {
      bubble?.close();
      bubble = undefined;
      unregister?.();
      unregister = undefined;
      if (ctx.hasUI) ctx.ui.setStatus(FREEHAND_STATUS_KEY, undefined);
    },
    async command(args: string, ctx: ExtensionContext): Promise<void> {
      if (!ctx.hasUI) return;
      const command = args.trim();
      const mode = FREEHAND_MODES.find((mode) => mode === command);
      if (!command) await open(ctx).catch((error) => report(ctx, error));
      else if (mode) await run(ctx, () => setTemporary(ctx, mode));
      else if (command === "restore") await run(ctx, () => host.restoreModelChoice(ctx));
      else if (command === "review") await run(ctx, () => host.reviewPending(ctx));
      else if (command === "status") await run(ctx, () => ctx.ui.notify(detailLines(ctx, host.getState(ctx)).join("\n"), "info"));
      else if (command === "replay" || command.startsWith("replay ")) await run(ctx, () => {
        const csv = command.slice("replay".length).trim();
        const price = csv ? parseReplayRates(ctx.model && `${ctx.model.provider}/${ctx.model.id}`, csv) : undefined;
        ctx.ui.notify(replaySummary(replayBranch(ctx.sessionManager.getBranch(), price)), "info");
      });
      else ctx.ui.notify("Usage: /freehand [status|on|ask|off|restore|review|replay]", "warning");
    },
  };
}
