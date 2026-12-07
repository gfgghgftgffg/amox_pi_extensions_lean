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
    getContextUsage: () => ({ tokens: 23, contextWindow: 100 }),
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
  for (const detail of ["Context: 23 / 100 tokens", "35 ms", "/path/memory", "/path/freehand.json", "/path/session.jsonl"]) {
    assert.ok(f.notices.at(-1)[0].includes(detail), `Missing detail: ${detail}`);
  }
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
  { id: "a", label: "read", path: "/path/file", originalText: "Original first" },
  { id: "b", label: "read", originalText: "Original second", proposedText: "\x1b[31mShort\x1b[0m" },
  { id: "c", label: "bash", originalText: "Original third" },
];
const keep = items.map(({ id }) => ({ id, action: "keep" }));

test("target settings save, validate, display, and clear through the native menu", async (t) => {
  const f = fixture(t);
  f.host.updateConfig(parseFreehandConfig({ cadence: "threshold", thresholdTokens: 200 }));
  async function set(value) {
    f.choices.push("Defaults and pill visibility", 4);
    f.edits.push(value);
    await f.ui.command("", f.ctx);
  }
  await set("200");
  assert.match(f.notices.at(-1)[0], /must be less than thresholdTokens/);
  assert.equal(f.host.getState().effective.targetTokens, undefined);
  await set("125");
  await f.ui.command("status", f.ctx);
  assert.match(f.notices.at(-1)[0], /Target: below 125 estimated input tokens/);
  await set("");
  assert.equal(f.host.getState().effective.targetTokens, undefined);
});

test("approval applies per-item keep, drop and edited replacement only on submit", async (t) => {
  const f = fixture(t);
  f.choices.push(0, "View original", 0, "Drop from context", 1, "Shorten with editable replacement", "Apply review choices");
  f.edits.push("ignored", "edited short text");
  assert.deepEqual(await reviewFreehandItems(f.ctx, items), [
    { id: "a", action: "drop" }, { id: "b", action: "shorten", replacement: "edited short text" }, { id: "c", action: "keep" },
  ]);
  assert.ok(f.dialogs[1].title.includes("/path/file"));
  assert.equal(f.dialogs[2].prefill, "Original first");
  assert.equal(f.dialogs.at(-2).prefill, "Short");
});

test("dismissed and unavailable reviews leave the proposal pending", async (t) => {
  const f = fixture(t);
  f.choices.push(0, "Drop from context", undefined);
  assert.equal(await reviewFreehandItems(f.ctx, items), undefined);
  const dialogCount = f.dialogs.length;
  for (const mode of ["rpc", "print", "json"]) {
    assert.equal(await reviewFreehandItems({ ...f.ctx, mode, hasUI: mode === "rpc" }, items), undefined);
  }
  assert.equal(await reviewFreehandItems({ ...f.ctx, signal: AbortSignal.abort() }, items), undefined);
  assert.equal(f.dialogs.length, dialogCount);
});
