import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const { createJiti } = createRequire(import.meta.url)("jiti");
const jiti = createJiti(import.meta.url);
const {
  createFreehandModelChoice, defaultFreehandConfig, freehandConfigPath, loadFreehandConfig,
  matchesFreehandModel, parseFreehandConfig, resolveFreehandConfig, saveFreehandConfig,
} = await jiti.import("../config.ts");

const { workingLimit, cycleThresholds, ReviewCandidates } = await jiti.import("../working-set.ts");

test("cycle thresholds round up so the reset is strictly below 30%", () => {
  assert.deepEqual(cycleThresholds(100_000), { prepare: 30_000, optional: 40_000, recommended: 60_000, required: 75_000 });
  assert.deepEqual(cycleThresholds(100_001), { prepare: 30_001, optional: 40_001, recommended: 60_001, required: 75_001 });
  for (const size of [undefined, 0, -1, NaN, Infinity]) assert.equal(cycleThresholds(size), undefined);
});

test("preparation counts only matched editable text and invalidates revised or hidden entries", () => {
  const candidates = new ReviewCandidates();
  const result = { role: "toolResult", content: [{ type: "text", text: "a".repeat(8192) }] };
  const matches = new Map([[result, "a"], [{ role: "user", content: "a".repeat(9000) }, "b"]]);
  const rows = [{ id: "a", rev: "first", state: "visible" }, { id: "b", rev: "user", state: "visible" }];
  const size = candidates.prepare(rows, matches);
  assert.ok(size > 1000 && size < 3000);
  assert.equal(candidates.prepare(rows, matches), size);
  rows[0].rev = "edited";
  result.content[0].text = "small";
  assert.ok(candidates.prepare(rows, matches) < 20);
  rows[0].state = "dropped";
  assert.equal(candidates.prepare(rows, matches), 0);
});

test("auto scales with the model window; explicit budgets stay capped and unknown windows fall back", () => {
  assert.equal(workingLimit(undefined, 500_000), 375_000);
  assert.equal(workingLimit(undefined, 1_048_576), 786_432);
  assert.equal(workingLimit(64_000, 500_000), 64_000);
  assert.equal(workingLimit(64_000, 32_000), 22_400);
  for (const window of [undefined, 0, -1, NaN, Infinity]) {
    assert.equal(workingLimit(undefined, window), 64_000);
    assert.equal(workingLimit(80_000, window), 80_000);
  }
});

const model = (id) => ({ provider: "provider", id });
const switches = ({ threshold, perToolRun }) => ({ threshold, perToolRun });
const config = parseFreehandConfig({
  defaultMode: "ask",
  rules: [
    { match: "provider/*", mode: "on", threshold: true, thresholdTokens: 5_000 },
    { match: "provider/m?del", mode: "off" },
    { match: "provider/model", mode: "off", threshold: true, thresholdTokens: 50_000 },
    { match: "provider/model", mode: "on" },
  ],
  exclude: ["provider/private/*"],
});

test("resolution orders exclusions, temporary mode, exact rules, glob rules and defaults", () => {
  const resolve = (key, override) => resolveFreehandConfig(config, key, override);
  assert.equal(resolve("provider/private/model", "on").source, "excluded");
  assert.equal(resolve("provider/private/model", "on").mode, "off");
  assert.equal(resolve("provider/private/model").reason, "Excluded by provider/private/*");
  assert.equal(resolve("provider/model", "ask").source, "temporary");
  assert.equal(resolve("provider/model", "ask").thresholdTokens, 50_000);
  assert.equal(resolve("provider/model").mode, "off");
  assert.equal(resolve("provider/model").source, "exact");
  assert.equal(resolve("provider/madel").mode, "on");
  assert.equal(resolve("provider/madel").thresholdTokens, 5_000);
  assert.deepEqual(switches(resolve("provider/madel")), { threshold: true, perToolRun: false });
  assert.equal(resolve("other/model").mode, "ask");
  assert.equal(resolve(undefined, "on").source, "default");
});

test("a temporary mode survives reselecting the same model and resets when switching or restoring", () => {
  const choice = createFreehandModelChoice();
  choice.select(model("model"));
  choice.setTemporary("on");
  choice.select(model("model"));
  assert.equal(choice.resolve(config).mode, "on");
  choice.restore();
  assert.equal(choice.resolve(config).mode, "off");
  choice.setTemporary("on");
  choice.select(model("other"));
  choice.select(model("model"));
  assert.equal(choice.resolve(config).mode, "off");
});

test("glob matches the full provider and model ID with literal punctuation", () => {
  assert.equal(matchesFreehandModel("p/*/m?del[v1].0", "p/vendor/model[v1].0"), true);
  assert.equal(matchesFreehandModel("p/*/m?del[v1].0", "p/vendor/model[v1]x0"), false);
  assert.equal(matchesFreehandModel("p/m?", "p/m😀"), true);
  assert.equal(matchesFreehandModel("p/*", "xp/model"), false);
  assert.equal(matchesFreehandModel("p/*", "P/model"), false);
  assert.equal(matchesFreehandModel("p/*?", "p/"), false);
});

test("targets inherit only from defaults and remain effective with temporary modes", () => {
  const config = parseFreehandConfig({ threshold: true, perToolRun: true, thresholdTokens: 2000, targetTokens: 1000, rules: [
    { match: "p/*", mode: "on", targetTokens: 700 },
    { match: "p/m", mode: "ask", thresholdTokens: 1500 },
    { match: "q/m", mode: "on", thresholdTokens: 3000, targetTokens: 2500 },
  ] });
  assert.equal(resolveFreehandConfig(defaultFreehandConfig(), "p/m").targetTokens, undefined);
  assert.equal(resolveFreehandConfig(config, "p/m", "on").targetTokens, 1000);
  assert.equal(resolveFreehandConfig(config, "p/other").targetTokens, 700);
  assert.equal(resolveFreehandConfig(config, "q/m").targetTokens, 2500);
  assert.equal(resolveFreehandConfig(config, "other/m").targetTokens, 1000);
  assert.equal(resolveFreehandConfig(parseFreehandConfig({ rules: [
    { match: "p/*", mode: "on", targetTokens: 1000 },
  ] }), "p/m").targetTokens, 1000);
});

test("rejects unsafe targets and reports both settings for incompatible inherited overrides", () => {
  for (const targetTokens of [0, -1, 1.25, null, "100", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseFreehandConfig({ targetTokens }), /targetTokens must be a positive integer within the safe range/);
  }
  assert.throws(() => parseFreehandConfig({ thresholdTokens: 12000, targetTokens: 12000 }),
    /targetTokens \(12000\) must be less than thresholdTokens \(12000\)/);
  assert.throws(() => parseFreehandConfig({ targetTokens: 4000, rules: [
    { match: "p/*", mode: "on", thresholdTokens: 3500 },
  ] }), /rules\[0\]\.targetTokens \(inherited\) \(4000\).*rules\[0\]\.thresholdTokens \(3500\)/);
  assert.throws(() => parseFreehandConfig({ rules: [{ match: "p/m", mode: "on", targetTokens: 650001 }] }),
    /rules\[0\]\.targetTokens \(650001\).*rules\[0\]\.thresholdTokens \(inherited\) \(650000\)/);
});

test("working sets validate at the global and rule level, inherit per model, and stay unset by default", () => {
  for (const workingSetTokens of [0, -1, 4095, 1.5, null, "64000", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseFreehandConfig({ workingSetTokens }), /workingSetTokens must be a positive integer/);
  }
  assert.throws(() => parseFreehandConfig({ rules: [{ match: "p/*", mode: "on", workingSetTokens: 4095 }] }),
    /rules\[0\]\.workingSetTokens must be a positive integer of at least 4096/);

  const defaults = defaultFreehandConfig();
  assert.equal("workingSetTokens" in defaults, false);
  assert.equal("workingSetTokens" in parseFreehandConfig({}), false);
  assert.equal("workingSetTokens" in resolveFreehandConfig(defaults, "p/m"), false);

  const config = parseFreehandConfig({
    workingSetTokens: 12_000,
    rules: [
      { match: "p/*", mode: "on", workingSetTokens: 8_000 },
      { match: "p/m", mode: "on", workingSetTokens: 4_096 },
      { match: "q/*", mode: "on" },
    ],
  });
  assert.equal(resolveFreehandConfig(config, "p/m").workingSetTokens, 4_096);
  assert.equal(resolveFreehandConfig(config, "p/other").workingSetTokens, 8_000);
  assert.equal(resolveFreehandConfig(config, "q/m").workingSetTokens, 12_000);
  assert.equal(resolveFreehandConfig(config, "p/m", "ask").workingSetTokens, 4_096);
  assert.equal(resolveFreehandConfig(config, undefined).workingSetTokens, 12_000);
});

test("legacy cadence and interval input migrate to independent boolean switches", () => {
  const parsed = (value) => switches(parseFreehandConfig(value));
  assert.deepEqual(parsed({}), { threshold: false, perToolRun: false });
  assert.deepEqual(parsed({ cadence: "model" }), { threshold: false, perToolRun: false });
  assert.deepEqual(parsed({ cadence: "threshold" }), { threshold: true, perToolRun: false });
  assert.deepEqual(parsed({ cadence: "perToolTurn" }), { threshold: false, perToolRun: true });
  assert.deepEqual(parsed({ cadence: "either" }), { threshold: true, perToolRun: true });
  assert.deepEqual(parsed({ toolTurnInterval: 2 }), { threshold: false, perToolRun: true });
  assert.deepEqual(parsed({ cadence: "model", toolTurnInterval: 2 }), { threshold: false, perToolRun: false });
  assert.equal("cadence" in parseFreehandConfig({ cadence: "either" }), false);
  assert.equal("cadence" in defaultFreehandConfig(), false);
});

test("new switches override only their legacy switch", () => {
  const parsed = (value) => switches(parseFreehandConfig(value));
  assert.deepEqual(parsed({ cadence: "either", threshold: false }), { threshold: false, perToolRun: true });
  assert.deepEqual(parsed({ cadence: "either", perToolRun: false }), { threshold: true, perToolRun: false });
  assert.deepEqual(parsed({ cadence: "model", threshold: true, perToolRun: true }), { threshold: true, perToolRun: true });
  assert.deepEqual(parsed({ toolTurnInterval: 2, threshold: true }), { threshold: true, perToolRun: false });
});

test("legacy rule cadence, interval inference and inheritance keep their effective behavior", () => {
  const resolve = (value, key) => switches(resolveFreehandConfig(parseFreehandConfig(value), key));
  assert.deepEqual(resolve({ cadence: "either", rules: [{ match: "p/*", mode: "on" }] }, "p/m"),
    { threshold: true, perToolRun: true });
  assert.deepEqual(resolve({ cadence: "either", rules: [{ match: "p/*", mode: "on", cadence: "threshold" }] }, "p/m"),
    { threshold: true, perToolRun: false });
  assert.deepEqual(resolve({ cadence: "either", rules: [{ match: "p/*", mode: "on", cadence: "model" }] }, "p/m"),
    { threshold: false, perToolRun: false });
  assert.deepEqual(resolve({ rules: [{ match: "p/*", mode: "on", toolTurnInterval: 3 }] }, "p/m"),
    { threshold: false, perToolRun: true });
  assert.deepEqual(resolve({ cadence: "threshold", rules: [{ match: "p/*", mode: "on", toolTurnInterval: 3 }] }, "p/m"),
    { threshold: true, perToolRun: false });
});

test("rule switches inherit independently and override the same legacy switch", () => {
  const config = parseFreehandConfig({
    threshold: true,
    perToolRun: true,
    rules: [
      { match: "plain/*", mode: "on" },
      { match: "threshold-off/*", mode: "on", threshold: false },
      { match: "per-run-off/*", mode: "on", perToolRun: false },
      { match: "mixed/*", mode: "on", threshold: false, perToolRun: true },
    ],
  });
  const resolve = (key) => switches(resolveFreehandConfig(config, key));
  assert.deepEqual(resolve("plain/m"), { threshold: true, perToolRun: true });
  assert.deepEqual(resolve("threshold-off/m"), { threshold: false, perToolRun: true });
  assert.deepEqual(resolve("per-run-off/m"), { threshold: true, perToolRun: false });
  assert.deepEqual(resolve("mixed/m"), { threshold: false, perToolRun: true });

  const legacy = parseFreehandConfig({ cadence: "either", rules: [
    { match: "a/*", mode: "on", cadence: "threshold", perToolRun: true },
    { match: "b/*", mode: "on", cadence: "model", threshold: true },
  ] });
  assert.deepEqual(switches(resolveFreehandConfig(legacy, "a/m")), { threshold: true, perToolRun: true });
  assert.deepEqual(switches(resolveFreehandConfig(legacy, "b/m")), { threshold: true, perToolRun: false });
});

test("numeric knobs in new-format configs do not infer perToolRun", () => {
  const explicit = parseFreehandConfig({
    threshold: false,
    perToolRun: false,
    rules: [
      { match: "interval/*", mode: "on", toolTurnInterval: 4 },
      { match: "threshold/*", mode: "on", thresholdTokens: 4000 },
    ],
  });
  assert.equal(explicit.rules[0].perToolRun, undefined);
  assert.equal(explicit.rules[0].threshold, undefined);
  assert.deepEqual(switches(resolveFreehandConfig(explicit, "interval/m")), { threshold: false, perToolRun: false });
  assert.deepEqual(switches(resolveFreehandConfig(explicit, "threshold/m")), { threshold: false, perToolRun: false });

  const inherited = parseFreehandConfig({ threshold: true, rules: [
    { match: "p/*", mode: "on", toolTurnInterval: 2 },
  ] });
  assert.equal(inherited.rules[0].perToolRun, undefined);
  assert.deepEqual(switches(resolveFreehandConfig(inherited, "p/m")), { threshold: true, perToolRun: false });

  const ruleSwitch = parseFreehandConfig({ rules: [
    { match: "a/*", mode: "on", threshold: true, toolTurnInterval: 2 },
    { match: "b/*", mode: "on", toolTurnInterval: 2 },
  ] });
  assert.equal(ruleSwitch.rules[0].perToolRun, undefined);
  assert.equal(ruleSwitch.rules[1].perToolRun, undefined);
  assert.deepEqual(switches(resolveFreehandConfig(ruleSwitch, "a/m")), { threshold: true, perToolRun: false });
  assert.deepEqual(switches(resolveFreehandConfig(ruleSwitch, "b/m")), { threshold: false, perToolRun: false });
});

test("rejects non-boolean switches at their paths", () => {
  for (const threshold of ["true", 1, null, []]) {
    assert.throws(() => parseFreehandConfig({ threshold }), /threshold must be a boolean/);
  }
  for (const perToolRun of ["false", 0, null, {}]) {
    assert.throws(() => parseFreehandConfig({ perToolRun }), /perToolRun must be a boolean/);
  }
  assert.throws(() => parseFreehandConfig({ rules: [{ match: "p/*", mode: "on", threshold: "true" }] }),
    /rules\[0\]\.threshold must be a boolean/);
  assert.throws(() => parseFreehandConfig({ rules: [{ match: "p/*", mode: "on", perToolRun: 1 }] }),
    /rules\[0\]\.perToolRun must be a boolean/);
});

test("config defaults to on with both reminders off, saves booleans and round-trips migrated schedules", (t) => {
  const root = mkdtempSync(join(tmpdir(), "freehand-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = freehandConfigPath(root);
  assert.equal(path, join(root, "freehand.json"));
  const defaults = loadFreehandConfig(path);
  assert.deepEqual(defaults, defaultFreehandConfig());
  assert.deepEqual(parseFreehandConfig({}), defaults);
  assert.equal(defaults.defaultMode, "on");
  assert.equal(defaults.manageCompaction, true);
  assert.throws(() => parseFreehandConfig({ manageCompaction: "false" }), /manageCompaction must be a boolean/);
  assert.equal(resolveFreehandConfig(defaults, "provider/model").mode, "on");
  assert.equal(defaults.threshold, false);
  assert.equal(defaults.thresholdTokens, 650_000);
  assert.equal(defaults.perToolRun, false);
  assert.equal(defaults.toolTurnInterval, 1);
  for (const explicit of ["off", "ask"]) {
    assert.equal(resolveFreehandConfig(parseFreehandConfig({ defaultMode: explicit }), "provider/model").mode, explicit);
  }
  const combined = parseFreehandConfig({ threshold: true, perToolRun: true, toolTurnInterval: 3, rules: [{ match: "provider/*", mode: "on", toolTurnInterval: 5 }] });
  assert.equal(resolveFreehandConfig(combined, "provider/test").toolTurnInterval, 5);
  assert.throws(() => parseFreehandConfig({ toolTurnInterval: 0 }), /positive integer/);
  const saved = { ...config, manageCompaction: false, showPill: false, targetTokens: 2000 };
  saveFreehandConfig(saved, path);
  assert.deepEqual(loadFreehandConfig(path), saved);
  assert.equal("workingSetTokens" in JSON.parse(readFileSync(path, "utf8")), false);
  assert.deepEqual(readdirSync(root), ["freehand.json"]);

  const sized = parseFreehandConfig({ workingSetTokens: 10_000, rules: [
    { match: "provider/*", mode: "on", workingSetTokens: 4_096 },
  ] });
  saveFreehandConfig(sized, path);
  assert.deepEqual(loadFreehandConfig(path), sized);

  const legacy = parseFreehandConfig({
    cadence: "either",
    toolTurnInterval: 3,
    rules: [
      { match: "provider/*", mode: "on", cadence: "threshold", thresholdTokens: 5_000 },
      { match: "provider/model", mode: "off", toolTurnInterval: 2 },
    ],
  });
  saveFreehandConfig(legacy, path);
  const stored = JSON.parse(readFileSync(path, "utf8"));
  assert.equal("cadence" in stored, false);
  assert.deepEqual(switches(stored), { threshold: true, perToolRun: true });
  for (const rule of stored.rules) assert.equal("cadence" in rule, false);
  assert.deepEqual(switches(stored.rules[0]), { threshold: true, perToolRun: false });
  assert.deepEqual(loadFreehandConfig(path), legacy);

  const inferred = parseFreehandConfig({ rules: [
    { match: "provider/*", mode: "on", toolTurnInterval: 2 },
  ] });
  saveFreehandConfig(inferred, path);
  const inferredStored = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(switches(inferredStored.rules[0]), { threshold: undefined, perToolRun: true });
  assert.deepEqual(loadFreehandConfig(path), inferred);
  assert.deepEqual(switches(resolveFreehandConfig(loadFreehandConfig(path), "provider/m")), { threshold: false, perToolRun: true });

  const numeric = parseFreehandConfig({ threshold: true, rules: [
    { match: "provider/*", mode: "on", toolTurnInterval: 4 },
  ] });
  saveFreehandConfig(numeric, path);
  const numericStored = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(numericStored.rules[0].perToolRun, undefined);
  assert.deepEqual(loadFreehandConfig(path), numeric);
  assert.deepEqual(switches(resolveFreehandConfig(loadFreehandConfig(path), "provider/m")), { threshold: true, perToolRun: false });

  writeFileSync(path, '{"rules":[{"match":"*","mode":"ask","thresholdTokens":0}]}');
  assert.throws(() => loadFreehandConfig(path), (error) => error.message.includes(path) && error.message.includes("rules[0].thresholdTokens"));
  assert.throws(() => parseFreehandConfig({ exclude: [""] }), (error) => error.message.includes("exclude[0]"));
});
