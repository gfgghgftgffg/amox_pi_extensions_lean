import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const FREEHAND_MODES = ["on", "ask", "off"] as const;
export type FreehandMode = (typeof FREEHAND_MODES)[number];
const FREEHAND_CADENCES = ["model", "perToolTurn", "threshold", "either"] as const;
type FreehandCadence = typeof FREEHAND_CADENCES[number];

export const MIN_WORKING_SET_TOKENS = 4_096;
export const DEFAULT_WORKING_SET_PERCENT = 75;
export const RESET_WORKING_SET_PERCENT = 30;
export const FIXED_WORKING_SET_CAP_PERCENT = 70;
export const UNKNOWN_WINDOW_WORKING_SET_TOKENS = 64_000;

export interface FreehandRule {
  match: string;
  mode: FreehandMode;
  threshold?: boolean;
  perToolRun?: boolean;
  toolTurnInterval?: number;
  thresholdTokens?: number;
  targetTokens?: number;
  workingSetTokens?: number;
}

export interface FreehandConfig {
  defaultMode: FreehandMode;
  manageCompaction: boolean;
  threshold: boolean;
  perToolRun: boolean;
  toolTurnInterval: number;
  thresholdTokens: number;
  targetTokens?: number;
  workingSetTokens?: number;
  showPill: boolean;
  rules: FreehandRule[];
  exclude: string[];
}

export interface FreehandModel {
  provider: string;
  id: string;
}

export interface FreehandEffectiveConfig {
  modelKey: string | undefined;
  mode: FreehandMode;
  reason: string;
  source: "excluded" | "temporary" | "exact" | "glob" | "default";
  manageCompaction: boolean;
  threshold: boolean;
  perToolRun: boolean;
  toolTurnInterval: number;
  thresholdTokens: number;
  targetTokens?: number;
  workingSetTokens?: number;
}

export function freehandConfigPath(agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent")): string {
  return join(agentDir, "freehand.json");
}

export function defaultFreehandConfig(): FreehandConfig {
  return { defaultMode: "on", manageCompaction: true, threshold: false, perToolRun: false, toolTurnInterval: 1, thresholdTokens: 650_000, showPill: true, rules: [], exclude: [] };
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return value as Record<string, unknown>;
}

function mode(value: unknown, name: string): FreehandMode {
  if (value === "on" || value === "ask" || value === "off") return value;
  throw new Error(`${name} must be on, ask, or off`);
}

function cadence(value: unknown, name: string): FreehandCadence {
  const match = FREEHAND_CADENCES.find(candidate => candidate === value);
  if (match) return match;
  throw new Error(`${name} must be model, perToolTurn, threshold or either`);
}

function cadenceSwitches(value: unknown, name: string): { threshold: boolean; perToolRun: boolean } {
  const selected = cadence(value, name);
  return {
    threshold: selected === "threshold" || selected === "either",
    perToolRun: selected === "perToolTurn" || selected === "either",
  };
}

function booleanValue(value: unknown, name: string): boolean {
  if (typeof value === "boolean") return value;
  throw new Error(`${name} must be a boolean`);
}

function expressesBooleanSwitches(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return item.threshold !== undefined || item.perToolRun !== undefined;
}

function positiveInteger(value: unknown, name: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  throw new Error(`${name} must be a positive integer within the safe range`);
}

function workingSet(value: unknown, name: string): number {
  const tokens = positiveInteger(value, name);
  if (tokens < MIN_WORKING_SET_TOKENS) throw new Error(`${name} must be a positive integer of at least ${MIN_WORKING_SET_TOKENS}`);
  return tokens;
}

function pattern(value: unknown, name: string): string {
  if (typeof value === "string" && value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value)) return value;
  throw new Error(`${name} must be a non-empty model pattern without control characters`);
}

function validateTarget(target: number | undefined, threshold: number, targetName: string, thresholdName: string): void {
  if (target !== undefined && target >= threshold) {
    throw new Error(`${targetName} (${target}) must be less than ${thresholdName} (${threshold}). Lower the target or raise the threshold.`);
  }
}

export function parseFreehandConfig(value: unknown): FreehandConfig {
  const config = record(value, "Freehand config");
  const defaults = defaultFreehandConfig();
  const { defaultMode, cadence: legacyCadence, toolTurnInterval, thresholdTokens, targetTokens, workingSetTokens, showPill, rules, exclude } = config;
  if (rules !== undefined && !Array.isArray(rules)) throw new Error("rules must be an array");
  if (exclude !== undefined && !Array.isArray(exclude)) throw new Error("exclude must be an array");
  if (showPill !== undefined && typeof showPill !== "boolean") throw new Error("showPill must be a boolean");
  const rawRules = rules ?? [];
  const usesBooleanSwitches = config.threshold !== undefined || config.perToolRun !== undefined || rawRules.some(expressesBooleanSwitches);
  const threshold = thresholdTokens === undefined ? defaults.thresholdTokens : positiveInteger(thresholdTokens, "thresholdTokens");
  const target = targetTokens === undefined ? undefined : positiveInteger(targetTokens, "targetTokens");
  const workingSetSize = workingSetTokens === undefined ? undefined : workingSet(workingSetTokens, "workingSetTokens");
  validateTarget(target, threshold, "targetTokens", "thresholdTokens");
  let legacyThreshold = defaults.threshold;
  let legacyPerToolRun = defaults.perToolRun;
  if (legacyCadence !== undefined) {
    const switches = cadenceSwitches(legacyCadence, "cadence");
    legacyThreshold = switches.threshold;
    legacyPerToolRun = switches.perToolRun;
  } else if (!usesBooleanSwitches && toolTurnInterval !== undefined) {
    legacyPerToolRun = true;
  }
  return {
    defaultMode: defaultMode === undefined ? defaults.defaultMode : mode(defaultMode, "defaultMode"),
    manageCompaction: config.manageCompaction === undefined ? defaults.manageCompaction : booleanValue(config.manageCompaction, "manageCompaction"),
    threshold: config.threshold === undefined ? legacyThreshold : booleanValue(config.threshold, "threshold"),
    perToolRun: config.perToolRun === undefined ? legacyPerToolRun : booleanValue(config.perToolRun, "perToolRun"),
    toolTurnInterval: toolTurnInterval === undefined ? defaults.toolTurnInterval : positiveInteger(toolTurnInterval, "toolTurnInterval"),
    thresholdTokens: threshold,
    ...(target === undefined ? {} : { targetTokens: target }),
    ...(workingSetSize === undefined ? {} : { workingSetTokens: workingSetSize }),
    showPill: showPill ?? defaults.showPill,
    rules: rawRules.map((value, index) => {
      const name = `rules[${index}]`;
      const rule = record(value, name);
      const match = pattern(rule.match, `${name}.match`);
      const ruleThreshold = rule.thresholdTokens === undefined ? undefined : positiveInteger(rule.thresholdTokens, `${name}.thresholdTokens`);
      const ruleTarget = rule.targetTokens === undefined ? undefined : positiveInteger(rule.targetTokens, `${name}.targetTokens`);
      const ruleWorkingSet = rule.workingSetTokens === undefined ? undefined : workingSet(rule.workingSetTokens, `${name}.workingSetTokens`);
      validateTarget(ruleTarget ?? target, ruleThreshold ?? threshold,
        `${name}.targetTokens${ruleTarget === undefined ? " (inherited)" : ""}`,
        `${name}.thresholdTokens${ruleThreshold === undefined ? " (inherited)" : ""}`);
      let legacyRuleThreshold: boolean | undefined;
      let legacyRulePerToolRun: boolean | undefined;
      if (rule.cadence !== undefined) {
        const switches = cadenceSwitches(rule.cadence, `${name}.cadence`);
        legacyRuleThreshold = switches.threshold;
        legacyRulePerToolRun = switches.perToolRun;
      } else if (!usesBooleanSwitches && legacyCadence === undefined && rule.toolTurnInterval !== undefined) {
        legacyRulePerToolRun = true;
      }
      const ruleThresholdSwitch = (rule.threshold === undefined ? undefined : booleanValue(rule.threshold, `${name}.threshold`)) ?? legacyRuleThreshold;
      const rulePerToolRunSwitch = (rule.perToolRun === undefined ? undefined : booleanValue(rule.perToolRun, `${name}.perToolRun`)) ?? legacyRulePerToolRun;
      return {
        match,
        mode: mode(rule.mode, `${name}.mode`),
        ...(ruleThresholdSwitch === undefined ? {} : { threshold: ruleThresholdSwitch }),
        ...(rulePerToolRunSwitch === undefined ? {} : { perToolRun: rulePerToolRunSwitch }),
        ...(rule.toolTurnInterval === undefined ? {} : { toolTurnInterval: positiveInteger(rule.toolTurnInterval, `${name}.toolTurnInterval`) }),
        ...(ruleThreshold === undefined ? {} : { thresholdTokens: ruleThreshold }),
        ...(ruleTarget === undefined ? {} : { targetTokens: ruleTarget }),
        ...(ruleWorkingSet === undefined ? {} : { workingSetTokens: ruleWorkingSet }),
      };
    }),
    exclude: (exclude ?? []).map((value, index) => pattern(value, `exclude[${index}]`)),
  };
}

export function loadFreehandConfig(path = freehandConfigPath()): FreehandConfig {
  try {
    return parseFreehandConfig(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaultFreehandConfig();
    throw new Error(`Cannot load Freehand config at ${path}: ${String(error)}`, { cause: error });
  }
}

export function saveFreehandConfig(config: FreehandConfig, path = freehandConfigPath()): void {
  const content = `${JSON.stringify(parseFreehandConfig(config), null, 2)}\n`;
  const tempPath = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tempPath, content, { flag: "wx", mode: 0o600 });
    renameSync(tempPath, path);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw new Error(`Cannot save Freehand config at ${path}: ${String(error)}`, { cause: error });
  }
}

export function freehandModelKey(model: FreehandModel | undefined): string | undefined {
  return model ? `${model.provider}/${model.id}` : undefined;
}

export function isFreehandGlob(match: string): boolean {
  return match.includes("*") || match.includes("?");
}

/** Match the entire, case-sensitive provider/model ID. Only * and ? are special. */
export function matchesFreehandModel(match: string, modelKey: string): boolean {
  if (!isFreehandGlob(match)) return match === modelKey;
  const pattern = [...match];
  const key = [...modelKey];
  let i = 0;
  let j = 0;
  let star = -1;
  let starEnd = 0;
  while (i < key.length) {
    if (pattern[j] === "*") {
      star = j++;
      starEnd = i;
    } else if (pattern[j] === "?" || pattern[j] === key[i]) {
      i++;
      j++;
    } else if (star !== -1) {
      j = star + 1;
      i = ++starEnd;
    } else {
      return false;
    }
  }
  while (pattern[j] === "*") j++;
  return j === pattern.length;
}

export function resolveFreehandConfig(
  config: FreehandConfig,
  modelKey: string | undefined,
  temporaryMode?: FreehandMode,
): FreehandEffectiveConfig {
  const base = {
    modelKey,
    manageCompaction: config.manageCompaction,
    threshold: config.threshold,
    perToolRun: config.perToolRun,
    toolTurnInterval: config.toolTurnInterval,
    thresholdTokens: config.thresholdTokens,
    targetTokens: config.targetTokens,
    ...(config.workingSetTokens === undefined ? {} : { workingSetTokens: config.workingSetTokens }),
  };
  if (modelKey) {
    const exclusion = config.exclude.find((match) => matchesFreehandModel(match, modelKey));
    if (exclusion) return { ...base, mode: "off", source: "excluded", reason: `Excluded by ${exclusion}` };

    const exact = config.rules.find((rule) => !isFreehandGlob(rule.match) && rule.match === modelKey);
    const rule = exact ?? config.rules.find((rule) => matchesFreehandModel(rule.match, modelKey));
    const workingSetSize = rule?.workingSetTokens ?? base.workingSetTokens;
    const schedule = {
      ...base,
      threshold: rule?.threshold ?? base.threshold,
      perToolRun: rule?.perToolRun ?? base.perToolRun,
      toolTurnInterval: rule?.toolTurnInterval ?? base.toolTurnInterval,
      thresholdTokens: rule?.thresholdTokens ?? base.thresholdTokens,
      targetTokens: rule?.targetTokens ?? base.targetTokens,
      ...(workingSetSize === undefined ? {} : { workingSetTokens: workingSetSize }),
    };
    if (temporaryMode !== undefined) {
      return { ...schedule, mode: temporaryMode, source: "temporary", reason: "Temporary choice for the selected model" };
    }
    if (rule) {
      const source = exact ? "exact" : "glob";
      return { ...schedule, mode: rule.mode, source, reason: `Matched ${source} rule ${rule.match}` };
    }
  }
  return { ...base, mode: config.defaultMode, source: "default", reason: "Default mode" };
}

export function createFreehandModelChoice() {
  let modelKey: string | undefined;
  let temporaryMode: FreehandMode | undefined;
  return {
    select(model: FreehandModel | undefined) {
      const next = freehandModelKey(model);
      if (modelKey !== next) temporaryMode = undefined;
      modelKey = next;
    },
    setTemporary(mode: FreehandMode) {
      if (modelKey) temporaryMode = mode;
    },
    restore() {
      temporaryMode = undefined;
    },
    resolve(config: FreehandConfig) {
      return resolveFreehandConfig(config, modelKey, temporaryMode);
    },
  };
}
