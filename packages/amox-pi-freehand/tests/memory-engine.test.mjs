import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const { FreehandMemory, memoryPrompt } = await createJiti(import.meta.url).import("../memory.ts");

const zeroUsage = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const image = { type: "image", mimeType: "image/png", data: "YWJj" };
const text = (value) => ({ type: "text", text: value });
const user = (content) => ({ role: "user", content, timestamp: 1 });
const assistant = (...content) => ({
  role: "assistant", content, timestamp: 2, api: "anthropic-messages", provider: "anthropic",
  model: "test", usage: zeroUsage, stopReason: content.some(({ type }) => type === "toolCall") ? "toolUse" : "stop",
});
const tool = (id, ...content) => ({ role: "toolResult", toolCallId: id, toolName: "read", content, timestamp: 3, isError: false });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "freehand's memory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, memory: new FreehandMemory(dir), session: SessionManager.inMemory(dir) };
}

const row = (view, id) => view.rows.find((entry) => entry.id === id);
const edit = (view, id, op, content) => ({ id, rev: row(view, id).rev, op, ...(content === undefined ? {} : { text: content }) });
const proposal = (view, id, ...edits) => ({ type: "proposal", id, scope: view.scope, edits });
const write = (view, batch) => appendFileSync(view.transcriptPath, `${JSON.stringify(batch)}\n`);
const projected = (session, id) => session.buildSessionProjection().entries.find(({ sourceEntry }) => sourceEntry.id === id)?.messages[0];

function commit(session, drafts) {
  for (const draft of drafts) {
    if (draft.type === "context_edit") session.appendContextEdit(draft.targetId, draft.replacement);
    else if (draft.type === "custom") session.appendCustomEntry(draft.customType, draft.data);
    else throw new Error(`Unexpected draft ${draft.type}`);
  }
}

function apply(memory, session, id) {
  assert.equal(memory.sync(session).pending?.id, id);
  memory.approve(session, id);
  commit(session, memory.stage(session, id));
  assert.deepEqual(memory.sync(session).receipts.find((receipt) => receipt.id === id), { id, status: "applied" });
}

test("shell proposal, persisted per-entry review, native application, media recall and restore", (t) => {
  const { dir, memory } = fixture(t);
  let session = SessionManager.create(dir, dir);
  const first = session.appendMessage(user([text("original"), image]));
  const second = session.appendMessage(assistant(text("also original")));
  const view = memory.sync(session);
  const original = session.getEntry(first);
  const batch = proposal(view, "review-1", edit(view, first, "summary", "draft summary"), edit(view, second, "drop"));
  write(view, batch);
  assert.ok(memoryPrompt(view).includes(JSON.stringify(view.transcriptPath)));
  assert.doesNotMatch(memoryPrompt(view), /base64|\bjq\b|cat >>/);
  assert.equal(readFileSync(view.transcriptPath, "utf8").includes(image.data), false);
  const originalPath = join(dirname(view.transcriptPath), row(view, first).original);
  assert.deepEqual(JSON.parse(readFileSync(originalPath, "utf8")), original);
  assert.deepEqual(memory.sync(session).pending, batch);
  const resumed = new FreehandMemory(dir);
  assert.deepEqual(resumed.sync(session).pending, batch);
  resumed.review(session, batch.id, [{ id: first, op: "replace", text: "edited after review" }, { id: second, op: "keep" }]);
  resumed.approve(session, batch.id);
  assert.equal(new FreehandMemory(dir).sync(session).approved?.id, batch.id);
  const drafts = resumed.stage(session, batch.id);
  assert.equal(projected(session, first).content[0].text, "original");
  assert.equal(drafts.length, 2);
  commit(session, drafts);
  session = SessionManager.open(session.getSessionFile());
  assert.equal(projected(session, first).content, "edited after review");
  assert.equal(projected(session, second).content[0].text, "also original");
  assert.deepEqual(resumed.recall(session, first), original);
  const changed = resumed.sync(session);
  assert.equal(changed.receipts[0].status, "applied");
  write(changed, proposal(changed, "restore-1", edit(changed, first, "restore")));
  apply(resumed, session, "restore-1");
  assert.deepEqual(projected(session, first).content, [text("original"), image]);
  assert.deepEqual(session.getEntry(first), original);
});

test("a newly applied receipt stays visible after twelve rejected proposals", (t) => {
  const { memory, session } = fixture(t);
  const id = session.appendMessage(user("long original"));
  const view = memory.sync(session);
  const summary = edit(view, id, "summary", "short");
  for (let i = 0; i < 12; i++) {
    write(view, proposal(view, "stale-" + i, { ...summary, rev: "stale" }));
    assert.equal(memory.sync(session).receipts.at(-1).status, "rejected");
  }
  write(view, proposal(view, "valid", summary));
  apply(memory, session, "valid");
  const receipts = memory.sync(session).receipts;
  assert.equal(receipts.length, 12);
  assert.deepEqual(receipts.at(-1), { id: "valid", status: "applied" });
});

test("rejects duplicate targets, protected entries and stale revisions without applying any edit", (t) => {
  const { memory, session } = fixture(t);
  const sys = session.appendMessage({ role: "system", content: "rules", timestamp: 1 });
  const a = session.appendMessage(user("a"));
  const b = session.appendMessage(assistant(text("b")));
  const custom = session.appendCustomMessageEntry("freehand-control", "control", false);
  const before = memory.sync(session, { protectedIds: [b] });
  assert.equal(row(before, sys).state, "protected");
  assert.equal(row(before, sys).preview, undefined);
  assert.equal(row(before, custom).state, "protected");
  const conflicts = proposal(before, "dup", edit(before, a, "drop"), edit(before, a, "replace", "redundant"));
  write(before, conflicts);
  assert.match(memory.sync(session).receipts.at(-1).reason, /Conflicting/);
  write(before, proposal(before, "protected", edit(before, a, "drop"), edit(before, b, "drop")));
  assert.match(memory.sync(session, { protectedIds: [b] }).receipts.at(-1).reason, /protected/);
  session.appendContextEdit(a, { content: "changed" });
  session.appendContextEdit(a, { content: "a" });
  write(before, proposal(before, "stale", edit(before, a, "drop")));
  assert.match(memory.sync(session).receipts.at(-1).reason, /Stale revision/);
  assert.equal(projected(session, a).content, "a");
  assert.equal(projected(session, b).content[0].text, "b");
});

test("a numbered range consolidates adjacent entries using the view published before the tool turn", (t) => {
  const { memory, session } = fixture(t);
  const first = session.appendMessage(user("original question"));
  const last = session.appendMessage(assistant(text("original answer")));
  const visible = memory.sync(session);
  const [header, ...rows] = readFileSync(visible.transcriptPath, "utf8").trimEnd().split("\n").map(JSON.parse);
  const numbers = [first, last].map(id => rows.find(entry => entry.id === id).n);
  session.appendMessage(user("new turn"));
  write(visible, { view: header.view, replaces: numbers, content: "retained findings" });
  const pending = memory.sync(session).pending;
  assert.deepEqual(pending.edits.map(({ id, op }) => [id, op]), [[first, "summary"], [last, "drop"]]);
  apply(memory, session, pending.id);
  assert.equal(projected(session, first).content, "retained findings");
  assert.equal(projected(session, last), undefined);
});

test("a range view survives append-only history but rejects changed rows", (t) => {
  const { memory, session } = fixture(t);
  const id = session.appendMessage(user("original"));
  const visible = memory.sync(session);
  const readNumber = () => {
    const [header, ...rows] = readFileSync(visible.transcriptPath, "utf8").trimEnd().split("\n").map(JSON.parse);
    const { n } = rows.find(entry => entry.id === id);
    return { view: header.view, replaces: [n, n] };
  };
  const oldRange = readNumber();
  session.appendMessage(assistant(text("new entry")));
  memory.sync(session);
  write(visible, { ...oldRange, replaces: [1, 2] });
  assert.match(memory.sync(session).receipts.at(-1).reason, /inclusive range/);
  write(visible, { ...oldRange, replaces: [oldRange.replaces[0]], content: "short" });
  const appendOnly = memory.sync(session);
  apply(memory, session, appendOnly.pending.id);
  write(visible, oldRange);
  assert.match(memory.sync(session).receipts.at(-1).reason, /Stale Freehand view/);
  const newerRange = readNumber();
  session.appendContextEdit(id, { content: "updated" });
  write(visible, newerRange);
  assert.match(memory.sync(session).receipts.at(-1).reason, /Stale revision/);
  assert.equal(projected(session, id).content, "updated");
});

test("rejects altered numbered rows and allows retrying the same range after refresh", (t) => {
  const { memory, session } = fixture(t);
  const id = session.appendMessage(user("original"));
  const visible = memory.sync(session);
  const [header, ...rows] = readFileSync(visible.transcriptPath, "utf8").trimEnd().split("\n").map(JSON.parse);
  const entry = rows.find(item => item.id === id);
  const range = { view: header.view, replaces: [entry.n, entry.n], content: "summary" };
  entry.preview = "altered";
  writeFileSync(visible.transcriptPath, [header, ...rows, range].map(item => JSON.stringify(item)).join("\n") + "\n");
  const rejected = memory.sync(session);
  assert.equal(rejected.pending, undefined);
  assert.match(rejected.receipts.at(-1).reason, /Stale Freehand view/);
  write(visible, range);
  const pending = memory.sync(session).pending;
  assert.ok(pending);
  apply(memory, session, pending.id);
  assert.equal(projected(session, id).content, "summary");
});

test("preserves tool pairing through result edits and requires coherent group drop and restore", (t) => {
  const { memory, session } = fixture(t);
  session.appendMessage(user("inspect"));
  const call = session.appendMessage(assistant(text("calling"), { type: "toolCall", id: "a", name: "read", arguments: {} },
    { type: "toolCall", id: "b", name: "read", arguments: {} }));
  const a = session.appendMessage(tool("a", text("a"), image));
  const b = session.appendMessage(tool("b", text("b")));
  const visible = memory.sync(session);
  assert.equal(row(visible, a).toolGroup, call);
  write(visible, proposal(visible, "bad", edit(visible, call, "drop"), edit(visible, a, "drop")));
  assert.match(memory.sync(session).receipts.at(-1).reason, /mismatch/);
  write(visible, proposal(visible, "summary", edit(visible, a, "summary", "kept the important result")));
  apply(memory, session, "summary");
  assert.deepEqual(projected(session, a).content, [text("kept the important result")]);
  assert.equal(projected(session, a).toolCallId, "a");
  const updated = memory.sync(session);
  write(updated, proposal(updated, "drop", ...[call, a, b].map((id) => edit(updated, id, "drop"))));
  apply(memory, session, "drop");
  const dropped = memory.sync(session);
  assert.ok([call, a, b].every((id) => !projected(session, id) && row(dropped, id).state === "dropped"));
  write(dropped, proposal(dropped, "bad-restore", edit(dropped, call, "restore")));
  assert.match(memory.sync(session).receipts.at(-1).reason, /mismatch/);
  write(dropped, proposal(dropped, "restore", ...[call, a, b].map((id) => edit(dropped, id, "restore"))));
  apply(memory, session, "restore");
  assert.deepEqual(projected(session, a).content, [text("a"), image]);
  assert.equal(projected(session, call).content[2].id, "b");
});

test("rebuilds across branch navigation, fork, and compaction without accepting another scope", (t) => {
  const { memory, dir, session } = fixture(t);
  const shared = session.appendMessage(user([image]));
  const main = session.appendMessage(assistant(text("main")));
  const mainView = memory.sync(session);
  const mainProposal = proposal(mainView, "main-edit", edit(mainView, shared, "drop"));
  write(mainView, mainProposal);
  session.branch(shared);
  assert.notEqual(memory.sync(session).scope, mainView.scope);
  const alternative = session.appendMessage(assistant(text("alternative")));
  const alternativeView = memory.sync(session);
  assert.notEqual(alternativeView.scope, mainView.scope);
  assert.equal(memory.recall(session, main), undefined);
  write(alternativeView, mainProposal);
  assert.match(memory.sync(session).receipts.at(-1).reason, /scope/);
  session.branch(main);
  assert.deepEqual(memory.sync(session).pending, mainProposal);
  memory.approve(session, mainProposal.id);
  commit(session, memory.stage(session, mainProposal.id));
  const mainCommitted = memory.sync(session);
  // A file fork gets a new session identity while inheriting the committed Pi path.
  const fork = SessionManager.inMemory(dir, undefined, [SessionManager.inMemory(dir).getHeader(), ...session.getBranch()]);
  const forkView = memory.sync(fork);
  assert.notEqual(forkView.scope, mainView.scope);
  assert.equal(forkView.receipts[0].status, "applied");
  assert.equal(row(forkView, shared).state, "dropped");
  assert.deepEqual(memory.recall(fork, shared).message.content, [image]);
  write(mainCommitted, mainProposal);
  assert.match(memory.sync(session).notices[0], /already been collected/);
  session.branch(alternative);
  session.appendCompaction("retained none", null, 20);
  const compacted = memory.sync(session);
  assert.equal(row(compacted, shared).state, "archived");
  assert.ok(memory.recall(session, shared));
  write(compacted, proposal(compacted, "after-compact", edit(compacted, shared, "restore")));
  assert.match(memory.sync(session).receipts.at(-1).reason, /retained context/);
});

test("detects interrupted Pi persistence and avoids reapplying the proposal", (t) => {
  const { memory, dir, session } = fixture(t);
  const a = session.appendMessage(user("a"));
  const b = session.appendMessage(assistant(text("b")));
  const before = memory.sync(session);
  const batch = proposal(before, "partial", edit(before, a, "drop"), edit(before, b, "replace", "shorter"));
  write(before, batch);
  memory.sync(session);
  memory.approve(session, batch.id);
  assert.throws(() => memory.stage(session, batch.id, { priorDrafts: [{ type: "context_edit", targetId: b, replacement: null }] }), /next boundary/);
  const drafts = memory.stage(session, batch.id);
  commit(session, drafts.slice(0, 1));
  const resumed = new FreehandMemory(dir);
  const after = resumed.sync(session);
  assert.equal(after.receipts[0].status, "interrupted");
  assert.equal(row(after, a).state, "dropped");
  assert.equal(projected(session, b).content[0].text, "b");
  assert.throws(() => resumed.stage(session, batch.id), /not approved/);
  write(after, batch);
  assert.match(resumed.sync(session).notices[0], /already been collected/);
  unlinkSync(after.transcriptPath);
  unlinkSync(join(dirname(after.transcriptPath), row(after, a).original));
  const rebuilt = resumed.sync(session);
  assert.equal(JSON.parse(readFileSync(join(dirname(rebuilt.transcriptPath), row(rebuilt, a).original), "utf8")).message.content, "a");
});
