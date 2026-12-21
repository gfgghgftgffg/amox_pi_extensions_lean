import { isDeepStrictEqual } from "node:util";
import { buildSessionProjection, estimateTokens, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { markerEdits } from "./rollback.ts";

/** USD per million tokens. For implicit caches, a miss costs the input rate. */
export interface Rates {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface PriceOverride extends Rates { model: string }

const buckets = ["input", "cacheRead", "cacheWrite", "output"] as const;
const million = 1_000_000;
const valid = (n: number) => Number.isFinite(n) && n >= 0;

export function parseReplayRates(model: string | undefined, csv: string | undefined): PriceOverride {
  const fields = csv?.split(",") ?? [];
  if (!model || !/^[^/]+\/.+/.test(model) || fields.length !== 4 || fields.some(v => !v.trim() || !valid(Number(v))) || !Number(fields[0])) {
    throw new Error("Expected a provider/model and input,read,write,output rates in USD per million tokens");
  }
  const [input, cacheRead, cacheWrite, output] = fields.map(Number);
  return { model, input, cacheRead, cacheWrite, output };
}

export function editEconomics(saved: number, rewritten: number, requests: number, rates?: Pick<Rates, "input" | "cacheRead" | "cacheWrite">) {
  if (!rates || ![rates.input, rates.cacheRead, rates.cacheWrite].every(valid) || !rates.input) {
    return { readSavingsUSD: null, rewriteCostUSD: null, rewritePremiumUSD: null, netUSD: null, breakEvenRequests: null };
  }
  // A rewritten prefix would otherwise have been read, not free. Never charge the
  // whole cache write on top of an already counted cache read.
  const perRequest = saved * rates.cacheRead;
  const write = rates.cacheWrite || rates.input;
  const premium = rewritten * Math.max(0, write - rates.cacheRead);
  // Decimal rates can put an exact tie a few ulps above the integer boundary.
  const ratio = perRequest > 0 ? premium / perRequest : null;
  const net = perRequest * requests - premium;
  const tolerance = 8 * Number.EPSILON;
  return {
    readSavingsUSD: perRequest * requests / million,
    rewriteCostUSD: rewritten * write / million,
    rewritePremiumUSD: premium / million,
    netUSD: Math.abs(net) <= tolerance * premium ? 0 : net / million,
    breakEvenRequests: ratio === null ? null : Math.max(1, Math.ceil(ratio - tolerance * ratio)),
  };
}

function counters() {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
}

function modelTotals() {
  return { requests: 0, peakInput: 0, missingUsage: 0, ...counters(), costs: counters(), missingCost: false };
}

type Totals = ReturnType<typeof modelTotals>;

// Use historical bucket prices, not today's catalog. A relay reporting all zeros
// does not imply free service. Never apply a price override to a different model.
function prices(model: string, totals: Totals, override?: PriceOverride) {
  if (override?.model === model) return override;
  if (totals.missingUsage || totals.missingCost || !totals.input || !totals.costs.input || !totals.cacheRead || !totals.costs.cacheRead) return;
  const rate = (k: keyof Rates) => totals[k] ? totals.costs[k] * million / totals[k] : 0;
  return { input: rate("input"), cacheRead: rate("cacheRead"), cacheWrite: rate("cacheWrite"), output: rate("output") };
}

function usageCost(model: string, totals: Totals, override?: PriceOverride) {
  if (totals.missingUsage) return null;
  if (override?.model === model) return buckets.reduce((sum, k) => sum + totals[k] * override[k], 0) / million;
  return totals.missingCost ? null : buckets.reduce((sum, k) => sum + totals.costs[k], 0);
}

interface Window {
  model: string;
  batches: number;
  targets: number;
  savedTokens: number;
  rewriteTokens: number;
  nextNonReadTokens: number | null;
  requests: number;
}

/** Compare native projections; never open original sidecars or emit message content.
 * Multiple batches before one call invalidate only one common suffix. Exclude
 * messages not yet sent to the provider from the previously cached portion. */
function measure(branch: SessionEntry[], start: number, end: number, targets: Set<string>, previousRequest: number) {
  const before = buildSessionProjection(branch.slice(0, start)).entries;
  const after = buildSessionProjection(branch.slice(0, end)).entries;
  const originals = new Map(before.filter(e => targets.has(e.sourceEntry.id)).map(e => [e.sourceEntry.id, e.messages]));
  const sent = new Set(branch.slice(0, previousRequest).map(entry => entry.id));
  const size = (messages: typeof before[number]["messages"]) => messages.reduce((n, m) => n + estimateTokens(m), 0);
  let changed = false, savedTokens = 0, rewriteTokens = 0;
  for (const { sourceEntry, messages } of after) {
    const original = originals.get(sourceEntry.id);
    const cached = sent.has(sourceEntry.id);
    if (original && !isDeepStrictEqual(original, messages)) {
      savedTokens += size(original) - size(messages);
      if (cached) changed = true;
    }
    if (changed && cached) rewriteTokens += size(messages);
  }
  return { savedTokens, rewriteTokens };
}

/** Input must be one chronological parent chain, not every node in a session tree. */
export function replayBranch(branch: SessionEntry[], override?: PriceOverride) {
  if (override && (!override.model || !override.input || !buckets.every(k => valid(override[k])))) throw new Error("Invalid replay prices");
  const rolledBack = new Set<string>();
  const owned = new Set<string>();
  const batchesById = new Map<string, string[]>();
  for (const [i, entry] of branch.entries()) {
    if (entry.type !== "custom") continue;
    if (entry.customType === "amox-pi-freehand.memory-v1") {
      const edits = markerEdits(branch, i);
      if (edits) {
        batchesById.set(entry.id, edits.map(edit => edit.targetId));
        for (const edit of edits) owned.add(edit.id);
      }
    }
    if (entry.customType !== "amox-pi-freehand.rollback-v1") continue;
    const ids = (entry.data as { markerEntryIds?: unknown })?.markerEntryIds;
    if (!Array.isArray(ids)) continue;
    const reverted = new Set<string>();
    for (const id of ids) {
      if (!batchesById.has(id)) continue;
      rolledBack.add(id);
      for (const target of batchesById.get(id)!) reverted.add(target);
    }
    // Inverse drafts immediately precede the rollback marker. They restore
    // earlier accepted edits and therefore do not end their savings window.
    for (let j = i - 1; j >= 0; j--) {
      const inverse = branch[j];
      if (inverse.type !== "context_edit" || !reverted.delete(inverse.targetId)) break;
      owned.add(inverse.id);
    }
  }
  const models = new Map<string, Totals>();
  const windows: Window[] = [];
  let pending: { start: number; targets: Set<string>; batches: number } | undefined;
  // Deltas telescope: if an entry goes 100 -> 20 -> 100, the second
  // change contributes -80 per request, cancelling the first from then on.
  const tracked = new Set<string>();
  let firstWindow = 0;
  let requests = 0;
  let previousRequest = 0;
  let previousModel: string | undefined;
  let invalidMarkers = 0, rollbacks = 0, unusedBatches = 0, failedRequests = 0;
  function reset() {
    unusedBatches += pending?.batches ?? 0;
    for (let j = firstWindow; j < windows.length; j++) windows[j].requests = requests - windows[j].requests;
    firstWindow = windows.length;
    tracked.clear();
    pending = undefined;
    previousRequest = 0;
  }
  for (const [i, entry] of branch.entries()) {
    // A foreign overwrite breaks the counterfactual. Unrelated edits (e.g.
    // hiding a maintenance reply) do not invalidate the measured targets.
    if (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "model_change" ||
        (entry.type === "context_edit" && tracked.has(entry.targetId) && !owned.has(entry.id))) {
      reset();
      previousModel = undefined;
    }
    if (entry.type === "custom" && entry.customType === "amox-pi-freehand.memory-v1") {
      const edits = batchesById.get(entry.id);
      if (!edits) { invalidMarkers++; reset(); continue; }
      if (rolledBack.has(entry.id)) { rollbacks++; continue; }
      pending ??= { start: i - edits.length, targets: new Set<string>(), batches: 0 };
      pending.batches++;
      for (const target of edits) {
        pending.targets.add(target);
        tracked.add(target);
      }
      continue;
    }
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const { provider, model, usage, stopReason } = entry.message;
    if (stopReason === "error" || stopReason === "aborted") { failedRequests++; continue; }
    const key = `${provider}/${model}`;
    if (previousModel && key !== previousModel) reset();
    previousModel = key;
    const totals = models.get(key) ?? modelTotals();
    models.set(key, totals);
    totals.requests++;
    let nonRead: number | null = null;
    if (usage && buckets.every(k => Number.isSafeInteger(usage[k]) && usage[k] >= 0) && usage.input + usage.cacheRead + usage.cacheWrite > 0) {
      nonRead = usage.input + usage.cacheWrite;
      totals.peakInput = Math.max(totals.peakInput, nonRead + usage.cacheRead);
      for (const k of buckets) totals[k] += usage[k];
      if (usage.cost && buckets.every(k => valid(usage.cost[k])) && buckets.some(k => usage.cost[k] > 0)) {
        for (const k of buckets) totals.costs[k] += usage.cost[k];
      } else totals.missingCost = true;
    } else totals.missingUsage++;
    if (pending) {
      const { start, targets, batches } = pending;
      windows.push({ model: key, batches, targets: targets.size, ...measure(branch, start, i, targets, previousRequest),
        nextNonReadTokens: nonRead, requests });
      pending = undefined;
    }
    requests++;
    previousRequest = i;
  }
  reset();
  const edits = windows.map(w => ({ ...w, ...editEconomics(w.savedTokens, w.rewriteTokens, w.requests,
    prices(w.model, models.get(w.model)!, override)) }));
  const usage = Array.from(models, ([model, totals]) => {
    const { costs, missingCost, ...counts } = totals;
    return { model, ...counts, source: override?.model === model ? "override" : "session", costUSD: usageCost(model, totals, override) };
  });
  return { usage, failedRequests, rollbacks, invalidMarkers, unusedBatches, edits,
    estimatedNetUSD: edits.reduce<number | null>((sum, e) => sum === null || e.netUSD === null ? null : sum + e.netUSD, 0) };
}

export function replaySummary(result: ReturnType<typeof replayBranch>) {
  const { edits, estimatedNetUSD } = result;
  const money = (n: number | null) => n === null ? "unknown" : `$${n.toFixed(6)}`;
  return [
    `Freehand replay · ${edits.length} edit windows · ${result.rollbacks} rolled back · ${result.unusedBatches} unused · ${result.invalidMarkers} invalid`,
    `${result.usage.reduce((n, m) => n + m.requests, 0)} completed requests · ${result.failedRequests} failed/aborted`,
    edits.length ? `Estimated net (warm prefix, excludes editing calls): ${money(estimatedNetUSD)}` : "No Freehand edits followed by a completed request.",
    ...edits.slice(-5).map(e => `Δ saved ${e.savedTokens} tok/request · rewrite ~${e.rewriteTokens} tok (premium ${money(e.rewritePremiumUSD)}) · break-even ${e.breakEvenRequests ?? "n/a"} / observed ${e.requests} requests`),
  ].join("\n");
}
