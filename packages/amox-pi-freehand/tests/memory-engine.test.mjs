import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const { FreehandMemory, memoryPrompt, memoryShellProtocol } = await createJiti(import.meta.url).import("../memory.ts");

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
  const instructions = memoryShellProtocol(view);
  const [, open, , close] = instructions.edit.split("\n");
  const command = [open, JSON.stringify(batch), close].join("\n");
  execFileSync("sh", ["-c", command]);
  assert.match(memoryPrompt(view), /base64 -d/);
  assert.equal(readFileSync(view.transcriptPath, "utf8").includes(image.data), false);
  const recallCommand = instructions.recall.split("\n")[0].split("for example: ")[1].replace("ENTRY_ID", first);
  assert.deepEqual(JSON.parse(execFileSync("sh", ["-c", recallCommand], { encoding: "utf8" })), original);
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
