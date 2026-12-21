import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

const { createJiti } = createRequire(import.meta.url)("jiti");
const jiti = createJiti(import.meta.url);
const { createFreehandModelChoice, parseFreehandConfig } = await jiti.import("../config.ts");
const { createFreehandUI, FREEHAND_STATUS_KEY, reviewFreehandItems } = await jiti.import("../ui.ts");

const starlineKey = Symbol.for("pi-starline.pill-api.v1");

function fixture(t) {
  const previous = globalThis[starlineKey];
  delete globalThis[starlineKey];
  t.after(() => {
    if (previous === undefined) delete globalThis[starlineKey];
    else globalThis[starlineKey] = previous;
  });
  const choices = [], edits = [], dialogs = [], statuses = [], notices = [];
  const ctx = {
    mode: "tui", hasUI: true,
    getContextUsage: () => ({ tokens: 23, contextWindow: 500_000 }),
    sessionManager: { getSessionFile: () => "/path/session.jsonl" },
    ui: {
      select: async (title, options) => {
        dialogs.push({ title, options });
        const selected = choices.shift();
        return typeof selected === "number" ? options[selected] : selected;
      },
      editor: async (title, prefill) => { dialogs.push({ title, prefill }); return edits.shift(); },
      input: async (title, prefill) => { dialogs.push({ title, prefill }); return edits.shift(); },
      notify: (...args) => notices.push(args),
      setStatus: (...args) => statuses.push(args),
    },
  };
  const modelChoice = createFreehandModelChoice();
  modelChoice.select({ provider: "vendor", id: "model" });
  let config = parseFreehandConfig({ rules: [{ match: "vendor/*", mode: "off" }] });
  let reviews = 0;
  const host = {
    getState: () => ({ config, effective: modelChoice.resolve(config), configPath: "/path/freehand.json", pendingCount: 2, lastRun: { timestamp: 1000, durationMs: 35, path: "/path/memory" } }),
    setTemporaryMode: (mode) => modelChoice.setTemporary(mode),
    restoreModelChoice: () => modelChoice.restore(),
    updateConfig: (value) => { config = value; },
    reviewPending: () => { reviews++; },
  };
  return { ctx, host, choices, edits, dialogs, statuses, notices, reviews: () => reviews, modelChoice, ui: createFreehandUI(host) };
}

test("replay reports the current branch without a model call or configuration change", async t => {
  const f = fixture(t);
  f.ctx.sessionManager.getBranch = () => [];
  f.ctx.model = { provider: "vendor", id: "model" };
  await f.ui.command("replay 0.15,0.003,0.15,0.60", f.ctx);
  assert.match(f.notices.at(-1)[0], /No Freehand edits/);
  await f.ui.command("replay 0.15,,0.15,0.60", f.ctx);
  assert.match(f.notices.at(-1)[0], /Expected a provider/);
  assert.equal(f.dialogs.length, 0);
  assert.equal(f.host.getState().effective.mode, "off");
});

test("native fallback exposes model controls, editable lists, review and details", async (t) => {
  const f = fixture(t);
  f.ui.start(f.ctx);
  assert.deepEqual(f.statuses.at(-1), [FREEHAND_STATUS_KEY, "FH: off · 2 pending"]);
  f.choices.push("Switch mode temporarily", "on");
  await f.ui.command("", f.ctx);
  assert.equal(f.host.getState().effective.source, "temporary");
  f.choices.push("Save model rule", "ask");
  await f.ui.command("", f.ctx);
  assert.equal(f.host.getState().effective.source, "exact");
  assert.equal(f.host.getState().effective.mode, "ask");
  await f.ui.command("on", f.ctx);
  f.choices.push("Restore model choice");
  await f.ui.command("", f.ctx);
  assert.equal(f.host.getState().effective.mode, "ask");
  f.choices.push("Manage rules (2)");
  f.edits.push('{"match":"vendor/model","mode":"on"}');
  await f.ui.command("", f.ctx);
  assert.match(f.notices.at(-1)[0], /rules must be an array/);
  f.choices.push("Manage exclusions (0)");
  f.edits.push('["vendor/*"]');
  await f.ui.command("", f.ctx);
  assert.equal(f.host.getState().effective.source, "excluded");
  await f.ui.command("on", f.ctx);
  assert.match(f.notices.at(-1)[0], /Excluded by vendor/);
  f.choices.push("Review pending items (2)");
  await f.ui.command("", f.ctx);
  assert.equal(f.reviews(), 1);
  await f.ui.command("status", f.ctx);
  for (const detail of ["Working set: 375,000 tokens (auto: 75% of window)", "Context: 23 / 500,000 tokens", "35 ms", "/path/memory", "/path/freehand.json", "/path/session.jsonl"]) {
    assert.ok(f.notices.at(-1)[0].includes(detail), `Missing detail: ${detail}`);
  }
  f.choices.push("Defaults and pill visibility", "Manage Pi compaction · on");
  await f.ui.command("", f.ctx);
  assert.equal(f.host.getState().effective.manageCompaction, false);
  f.choices.push("Defaults and pill visibility", "Show FH pill · yes");
  await f.ui.command("", f.ctx);
  assert.deepEqual(f.statuses.at(-1), [FREEHAND_STATUS_KEY, undefined]);
});

test("Starline actions retain the anchor, expose keyboard targets and dispose on stop", async (t) => {
  const f = fixture(t);
  let action, open, refreshes = 0, unregisters = 0;
  globalThis[starlineKey] = {
    version: 1,
    register(key, callback) {
      assert.equal(key, FREEHAND_STATUS_KEY);
      action = callback;
      return () => { unregisters++; };
    },
    showBubble(ctx, source, pill) {
      assert.equal(ctx, f.ctx);
      const handle = { refresh: () => { refreshes++; }, close: () => { open.closed = true; }, isOpen: () => !open.closed };
      open = { source, pill, closed: false };
      return handle;
    },
  };
  f.ui.start(f.ctx);
  const pill = { key: FREEHAND_STATUS_KEY };
  await action({ ctx: f.ctx, pill });
  assert.equal(open.pill, pill);
  assert.match(open.source().body[1], /glob rule/);
  await f.ui.command("", f.ctx);
  assert.equal(open.pill, undefined);
  const target = open.source().body.find((line) => line.text === "Review pending items (2)");
  target.onSelect();
  assert.equal(f.reviews(), 1);
  f.ui.refresh(f.ctx);
  assert.ok(refreshes >= 1);
  f.ui.stop(f.ctx);
  assert.equal(open.closed, true);
  assert.equal(unregisters, 1);
  assert.deepEqual(f.statuses.at(-1), [FREEHAND_STATUS_KEY, undefined]);
});

const items = [
  { id: "a", label: "read", path: "/path/file", currentText: "Current first", originalText: "Original first", proposedText: "Short first", op: "summary" },
  { id: "b", label: "read", currentText: "Current second", originalText: "Original second", proposedText: "\x1b[31mShort\x1b[0m", op: "replace" },
  { id: "c", label: "bash", currentText: "[absent from context]", originalText: "Original third", op: "restore" },
];
const keep = items.map(({ id }) => ({ id, action: "keep" }));

test("target settings save, validate, display, and clear through the native menu", async (t) => {
  const f = fixture(t);
  f.host.updateConfig(parseFreehandConfig({ threshold: true, perToolRun: false, thresholdTokens: 200 }));
  async function set(label, value) {
    f.choices.push("Defaults and pill visibility", label);
    f.edits.push(value);
    await f.ui.command("", f.ctx);
  }
  await set("Target · unset", "200");
  assert.match(f.notices.at(-1)[0], /must be less than thresholdTokens/);
  assert.equal(f.host.getState().effective.targetTokens, undefined);
  await set("Target · unset", "125");
  await f.ui.command("status", f.ctx);
  assert.match(f.notices.at(-1)[0], /Target: below 125 estimated input tokens/);
  await set("Target · 125", "");
  assert.equal(f.host.getState().effective.targetTokens, undefined);
  await f.ui.command("status", f.ctx);
  assert.match(f.notices.at(-1)[0], /Threshold review: on at 200 context tokens/);
  assert.doesNotMatch(f.notices.at(-1)[0], /Target:/);
});

test("working set saves, validates, displays and clears to the default through the native menu", async (t) => {
  const f = fixture(t);
  async function set(label, value) {
    f.choices.push("Defaults and pill visibility", label);
    f.edits.push(value);
    await f.ui.command("", f.ctx);
  }
  await set("Working set · auto (75% of window)", "4096");
  assert.equal(f.host.getState().config.workingSetTokens, 4_096);
  await f.ui.command("status", f.ctx);
  assert.match(f.notices.at(-1)[0], /Working set: 4,096 tokens/);
  assert.doesNotMatch(f.notices.at(-1)[0], /Working set: 4,096 tokens \(default\)/);

  await set("Working set · 4,096 tokens", "4095");
  assert.match(f.notices.at(-1)[0], /workingSetTokens must be a positive integer of at least 4096/);
  assert.equal(f.host.getState().config.workingSetTokens, 4_096);

  await set("Working set · 4,096 tokens", "");
  assert.equal(f.host.getState().config.workingSetTokens, undefined);
  await f.ui.command("status", f.ctx);
  assert.match(f.notices.at(-1)[0], /Working set: 375,000 tokens \(auto: 75% of window\)/);
  assert.match(f.notices.at(-1)[0], /prepare 30% · optional 40% · recommend 60% · require 75% · reset <30%/);
  f.ctx.getContextUsage = () => undefined;
  await f.ui.command("status", f.ctx);
  assert.doesNotMatch(f.notices.at(-1)[0], /Review cycle/);
  assert.match(f.notices.at(-1)[0], /64,000 tokens \(unknown window fallback\)/);
  f.ctx.model = { contextWindow: 100_000 };
  await set("Working set · auto (75% of window)", "99000");
  await f.ui.command("status", f.ctx);
  assert.match(f.notices.at(-1)[0], /Working set: 70,000 tokens \(capped from 99,000\)/);
});

test("threshold and per-tool-run toggles are independent and reveal only relevant numbers", async (t) => {
  const f = fixture(t);
  f.host.updateConfig(parseFreehandConfig({ threshold: false, perToolRun: false }));
  async function openMenu() {
    f.choices.push("Defaults and pill visibility");
    await f.ui.command("", f.ctx);
    return f.dialogs.at(-1).options;
  }
  let options = await openMenu();
  assert.ok(options.includes("Threshold review · off"));
  assert.ok(options.includes("Per-tool-run reminder · off"));
  assert.ok(!options.some((option) => option.startsWith("Threshold · ")));
  assert.ok(!options.some((option) => option.startsWith("Target · ")));
  assert.ok(!options.some((option) => option.startsWith("Tool turn interval · ")));

  f.choices.push("Defaults and pill visibility", "Threshold review · off");
  await f.ui.command("", f.ctx);
  let config = f.host.getState().config;
  assert.equal(config.threshold, true);
  assert.equal(config.perToolRun, false);
  options = await openMenu();
  assert.ok(options.includes("Threshold review · on"));
  assert.ok(options.includes("Per-tool-run reminder · off"));
  assert.ok(options.some((option) => option.startsWith("Threshold · ")));
  assert.ok(options.includes("Target · unset"));
  assert.ok(!options.some((option) => option.startsWith("Tool turn interval · ")));

  f.choices.push("Defaults and pill visibility", "Per-tool-run reminder · off");
  await f.ui.command("", f.ctx);
  config = f.host.getState().config;
  assert.equal(config.threshold, true);
  assert.equal(config.perToolRun, true);
  options = await openMenu();
  assert.ok(options.includes("Threshold review · on"));
  assert.ok(options.includes("Per-tool-run reminder · on"));
  assert.ok(options.some((option) => option.startsWith("Tool turn interval · ")));

  f.choices.push("Defaults and pill visibility", "Threshold review · on");
  await f.ui.command("", f.ctx);
  config = f.host.getState().config;
  assert.equal(config.threshold, false);
  assert.equal(config.perToolRun, true);
  options = await openMenu();
  assert.ok(options.includes("Threshold review · off"));
  assert.ok(!options.some((option) => option.startsWith("Threshold · ")));
  assert.ok(!options.some((option) => option.startsWith("Target · ")));
  assert.ok(options.some((option) => option.startsWith("Tool turn interval · ")));

  await f.ui.command("status", f.ctx);
  assert.match(f.notices.at(-1)[0], /Threshold review: off/);
  assert.match(f.notices.at(-1)[0], /Per-tool-run reminder: every 1 completed tool round/);
});

test("review shows current and proposed text and applies per-item choices only on submit", async (t) => {
  const f = fixture(t);
  f.choices.push(0, "View current", 0, "Drop from context", 1, "Shorten with editable replacement", "Apply review choices");
  f.edits.push("ignored", "edited short text");
  assert.deepEqual(await reviewFreehandItems(f.ctx, items), [
    { id: "a", action: "drop" }, { id: "b", action: "shorten", replacement: "edited short text" }, { id: "c", action: "keep" },
  ]);
  assert.ok(f.dialogs[0].options.slice(0, 3).every((option) => option.includes("[keep]")));
  const menu = f.dialogs[1];
  assert.match(menu.title, /Current: Current first/);
  assert.match(menu.title, /Proposed \(summary\): Short first/);
  assert.ok(menu.title.includes("/path/file"));
  assert.equal(f.dialogs[2].prefill, "Current first");
  assert.equal(f.dialogs.at(-2).prefill, "Short");
});

test("re-entering the old original is a change when the current row already holds a summary", async t => {
  const f = fixture(t);
  f.choices.push(0, "Shorten with editable replacement", "Apply review choices");
  f.edits.push(items[0].originalText);
  assert.deepEqual(await reviewFreehandItems(f.ctx, [items[0]]), [
    { id: "a", action: "shorten", replacement: items[0].originalText },
  ]);
});

test("accept preserves the proposed operation and edited choices stay visible on return", async (t) => {
  const f = fixture(t);
  const edited = "edited\x1b[31m short\x1b[0m\nnext";
  f.choices.push(0, "Shorten with editable replacement", 1, "Accept proposed change", 2, "Restore original", "Apply review choices");
  f.edits.push(edited);
  assert.deepEqual(await reviewFreehandItems(f.ctx, items), [
    { id: "a", action: "shorten", replacement: edited },
    { id: "b", action: "accept" },
    { id: "c", action: "restore" },
  ]);
  assert.match(f.dialogs[3].options[0], /\[shorten: edited short next\]/);
  assert.doesNotMatch(f.dialogs[3].options[0], /\x1b/);
  assert.match(f.dialogs[3].options[1], /\[keep\]/);
  assert.match(f.dialogs[5].options[1], /\[accept replace: Short\]/);
  assert.match(f.dialogs[7].options[2], /\[restore original\]/);
  assert.match(f.dialogs[6].title, /Proposed \(restore\): \[restore original\] Original third/);
  const restore = f.dialogs[6].options;
  assert.ok(restore.includes("Restore original") && restore.includes("Skip restore"));
  assert.ok(!restore.includes("Shorten with editable replacement") && !restore.includes("Accept proposed change"));
});

test("cancelled review leaves altered choices pending and applies defaults only on request", async (t) => {
  const f = fixture(t);
  f.choices.push(0, "Drop from context", "Leave pending");
  assert.equal(await reviewFreehandItems(f.ctx, items), undefined);
  assert.equal(f.dialogs.length, 3);
  f.choices.push(0, "Drop from context", undefined);
  assert.equal(await reviewFreehandItems(f.ctx, items), undefined);
  f.choices.push("Apply review choices");
  assert.deepEqual(await reviewFreehandItems(f.ctx, items), keep);
});

test("review previews are bounded and sanitized while full views keep line breaks", async (t) => {
  const f = fixture(t);
  const long = "x".repeat(500);
  const dirty = {
    id: "dirty", label: "read\x1b[31m red\x00", currentText: "before\x1b[0m\r\nnext\x07",
    originalText: "Original\x1b[31m dirty\x00", proposedText: `${long}\nsecond line\x07`, op: "replace",
    path: "/path/\x1b[31mdirty",
  };
  f.choices.push(0, "View proposed", 0, "Back", "Leave pending");
  f.edits.push("ignored");
  assert.equal(await reviewFreehandItems(f.ctx, [dirty]), undefined);
  assert.doesNotMatch(f.dialogs[0].options[0], /\x1b|\x00/);
  assert.match(f.dialogs[0].options[0], /read red/);
  const menu = f.dialogs[1];
  assert.doesNotMatch([menu.title, ...menu.options].join("\n"), /\x1b|\x00|\x07/);
  assert.match(menu.title, /Current: before next/);
  assert.ok(!menu.title.includes(long));
  assert.match(menu.title, /…/);
  assert.match(menu.title, /\/path\/dirty/);
  assert.equal(f.dialogs[2].prefill, `${long}\nsecond line`);
});

test("unavailable sessions and aborted reviews do not open dialogs", async (t) => {
  const f = fixture(t);
  const dialogCount = f.dialogs.length;
  for (const mode of ["rpc", "print", "json"]) {
    assert.equal(await reviewFreehandItems({ ...f.ctx, mode, hasUI: mode === "rpc" }, items), undefined);
  }
  assert.equal(await reviewFreehandItems({ ...f.ctx, signal: AbortSignal.abort() }, items), undefined);
  assert.equal(f.dialogs.length, dialogCount);
});
