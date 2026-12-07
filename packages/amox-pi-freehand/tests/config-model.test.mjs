import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

const model = (id) => ({ provider: "provider", id });
const config = parseFreehandConfig({
  defaultMode: "ask",
  rules: [
    { match: "provider/*", mode: "on", cadence: "threshold", thresholdTokens: 5_000 },
    { match: "provider/m?del", mode: "off" },
    { match: "provider/model", mode: "off", cadence: "threshold", thresholdTokens: 50_000 },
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

test("config defaults to off, round-trips visibility, and reports invalid data at its path", (t) => {
  const root = mkdtempSync(join(tmpdir(), "freehand-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = freehandConfigPath(root);
  assert.equal(path, join(root, "freehand.json"));
  assert.deepEqual(loadFreehandConfig(path), defaultFreehandConfig());
  assert.equal(loadFreehandConfig(path).defaultMode, "off");
  assert.equal(loadFreehandConfig(path).toolTurnInterval, 1);
  const combined = parseFreehandConfig({ cadence: "either", toolTurnInterval: 3, rules: [{ match: "provider/*", mode: "on", toolTurnInterval: 5 }] });
  assert.equal(resolveFreehandConfig(combined, "provider/test").toolTurnInterval, 5);
  assert.throws(() => parseFreehandConfig({ toolTurnInterval: 0 }), /positive integer/);
  const saved = { ...config, showPill: false };
  saveFreehandConfig(saved, path);
  assert.deepEqual(loadFreehandConfig(path), saved);
  assert.deepEqual(readdirSync(root), ["freehand.json"]);
  writeFileSync(path, '{"rules":[{"match":"*","mode":"ask","thresholdTokens":0}]}');
  assert.throws(() => loadFreehandConfig(path), (error) => error.message.includes(path) && error.message.includes("rules[0].thresholdTokens"));
  assert.throws(() => parseFreehandConfig({ exclude: [""] }), (error) => error.message.includes("exclude[0]"));
});
