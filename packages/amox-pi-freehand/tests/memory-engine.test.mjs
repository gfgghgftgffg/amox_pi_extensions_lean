import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
const write = (view, batch) => appendFileSync(view.proposalPath, `${JSON.stringify(batch)}\n`);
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

test("an inbox append during publication survives for the next collection", t => {
  const { memory, session } = fixture(t);
  const id = session.appendMessage(assistant(text("original")));
  const view = memory.sync(session);
  write(view, proposal(view, "first", edit(view, id, "drop")));
  const publish = memory.originals.publish.bind(memory.originals);
  memory.originals.publish = (...args) => {
    write(view, proposal(view, "late", edit(view, id, "summary", "short")));
    memory.originals.publish = publish;
    return publish(...args);
  };
  assert.equal(memory.sync(session).pending.id, "first");
  memory.reject(session, "first");
  assert.equal(memory.sync(session).pending.id, "late");
});

test("shell proposal, persisted per-entry review, native application, media recall and restore", (t) => {
  const { dir, memory } = fixture(t);
  let session = SessionManager.create(dir, dir);
  const first = session.appendMessage(user([text("original"), image]));
  const second = session.appendMessage(assistant(text("also original")));
  const view = memory.sync(session);
  const original = session.getEntry(first);
  const batch = proposal(view, "review-1", edit(view, second, "summary", "draft summary"), edit(view, first, "drop"));
  write(view, batch);
  assert.equal(memoryPrompt(view).split("\n")[0], `Transcript file: ${JSON.stringify(view.transcriptPath)}`);
  assert.ok(memoryPrompt(view).includes(JSON.stringify(view.proposalPath)));
  assert.doesNotMatch(memoryPrompt(view), /base64|\bjq\b|cat >>|HEADER_VIEW/);
  assert.equal(readFileSync(view.transcriptPath, "utf8").includes(image.data), false);
  assert.equal(row(view, first).original, undefined);
  const originalPath = join(dirname(view.transcriptPath), row(view, second).original);
  assert.deepEqual(JSON.parse(readFileSync(originalPath, "utf8")), {
    id: second, message: { role: "assistant", content: [text("also original")] },
  });
  assert.deepEqual(memory.sync(session).pending, batch);
  const resumed = new FreehandMemory(dir);
  assert.deepEqual(resumed.sync(session).pending, batch);
  resumed.review(session, batch.id, [{ id: second, op: "replace", text: "edited after review" }, { id: first, op: "keep" }]);
  resumed.approve(session, batch.id);
  assert.equal(new FreehandMemory(dir).sync(session).approved?.id, batch.id);
  const drafts = resumed.stage(session, batch.id);
  assert.equal(projected(session, second).content[0].text, "also original");
  assert.equal(drafts.length, 2);
  commit(session, drafts);
  session = SessionManager.open(session.getSessionFile());
  assert.deepEqual(projected(session, first).content, [text("original"), image]);
  assert.equal(projected(session, second).content[0].text, "edited after review");
  assert.deepEqual(resumed.recall(session, first), original);
  const changed = resumed.sync(session);
  assert.equal(changed.receipts[0].status, "applied");
  write(changed, proposal(changed, "restore-1", edit(changed, second, "restore")));
  apply(resumed, session, "restore-1");
  assert.deepEqual(projected(session, second).content, [text("also original")]);
  assert.deepEqual(session.getEntry(first), original);
});

test("a newly applied receipt stays visible after twelve rejected proposals", (t) => {
  const { memory, session } = fixture(t);
  const id = session.appendMessage(assistant(text("long original")));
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
  const first = session.appendMessage(assistant(text("original question")));
  const last = session.appendMessage(assistant(text("original answer")));
  const visible = memory.sync(session);
  const [header, ...rows] = readFileSync(visible.transcriptPath, "utf8").trimEnd().split("\n").map(JSON.parse);
  const numbers = [first, last].map(id => rows.find(entry => entry.id === id).n);
  session.appendMessage(user("new turn"));
  write(visible, { view: header.view, replaces: numbers, content: "retained findings" });
  const pending = memory.sync(session).pending;
  assert.deepEqual(pending.edits.map(({ id, op }) => [id, op]), [[first, "summary"], [last, "drop"]]);
  apply(memory, session, pending.id);
  assert.deepEqual(projected(session, first).content, [text("retained findings")]);
  assert.equal(projected(session, last), undefined);
});

test("a range view survives append-only history but rejects changed rows", (t) => {
  const { memory, session } = fixture(t);
  const id = session.appendMessage(assistant(text("original")));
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
  assert.deepEqual(projected(session, id).content, [text("updated")]);
});

test("rejects altered numbered rows and allows retrying the same range after refresh", (t) => {
  const { memory, session } = fixture(t);
  const id = session.appendMessage(assistant(text("original")));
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
  assert.deepEqual(projected(session, id).content, [text("summary")]);
});

test("a range mistaking a textless tool call for its output cannot insert a message between them", t => {
  const { memory, session } = fixture(t);
  const call = { type: "toolCall", id: "a", name: "read", arguments: {} };
  const thinking = { type: "thinking", thinking: "reason", thinkingSignature: "signed" };
  const id = session.appendMessage(assistant(thinking, call));
  const result = session.appendMessage(tool("a", text("the actual evidence")));
  const view = memory.sync(session);
  write(view, { view: view.rangeView, replaces: [1, 1], content: "mistargeted" });
  const refreshed = memory.sync(session);
  assert.match(refreshed.receipts.at(-1).reason, /Select the tool result/);
  assert.equal(refreshed.pending, undefined);
  assert.deepEqual(projected(session, id).content, [thinking, call]);
  assert.deepEqual(projected(session, result).content, [text("the actual evidence")]);
});

test("assistant replacements stay before parallel tool calls while retaining opaque blocks", t => {
  const { memory, session } = fixture(t);
  const calls = ["a", "b"].map(id => ({ type: "toolCall", name: "read", id, arguments: {} }));
  const thinking = { type: "thinking", thinking: "reason", thinkingSignature: "signed" };
  const id = session.appendMessage(assistant(thinking, ...calls, text("old explanation")));
  for (const call of calls) session.appendMessage(tool(call.id, text("evidence")));
  const view = memory.sync(session);
  write(view, proposal(view, "replace-text", edit(view, id, "replace", "short")));
  apply(memory, session, "replace-text");
  assert.deepEqual(projected(session, id).content, [thinking, text("short"), ...calls]);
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
  assert.equal(row(updated, a).textPath, undefined);
  assert.equal(existsSync(join(dirname(updated.transcriptPath), row(visible, a).textPath)), false);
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
  appendFileSync(mainView.transcriptPath, `${JSON.stringify(mainProposal)}\n`);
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
  unlinkSync(join(dirname(after.transcriptPath), row(after, b).original));
  const rebuilt = resumed.sync(session);
  assert.deepEqual(JSON.parse(readFileSync(join(dirname(rebuilt.transcriptPath), row(rebuilt, b).original), "utf8")).message.content, [text("b")]);
});

test("quarantines bad lines once, reports their location, and collects usable lines from both input files", (t) => {
  const { dir, memory, session } = fixture(t);
  const id = session.appendMessage(assistant(text("long answer")));
  const first = memory.sync(session);
  const rawInbox = '  {"proposal": spelled wrong}\r\n';
  const rawTranscript = '[]\n';
  appendFileSync(first.proposalPath, rawInbox);
  appendFileSync(first.transcriptPath, rawTranscript);
  write(first, proposal(first, "usable", edit(first, id, "summary", "shorter")));
  write(first, proposal(first, "extra", edit(first, id, "drop")));
  const collected = memory.sync(session);
  assert.equal(collected.pending?.id, "usable");
  assert.equal(collected.notices.length, 3);
  const [invalid, extra, nonObject] = collected.receipts;
  assert.deepEqual(collected.newReceiptIds, [invalid.id, extra.id, nonObject.id]);
  assert.ok(collected.receipts.every(receipt => receipt.status === "rejected"));
  assert.match(invalid.reason, /proposals\.jsonl line 1: Invalid JSON/);
  assert.match(extra.reason, /Resolve proposal usable.+fresh id/);
  assert.match(nonObject.reason, /transcript\.jsonl line 3: Expected a proposal JSON object/);
  const rejected = join(dirname(first.transcriptPath), "rejected");
  const saved = readdirSync(rejected).map(name => readFileSync(join(rejected, name), "utf8"));
  assert.ok(saved.includes(rawInbox));
  assert.ok(saved.includes(rawTranscript));
  assert.equal(readFileSync(first.proposalPath, "utf8"), "");
  assert.doesNotMatch(readFileSync(first.transcriptPath, "utf8"), /spelled wrong/);
  const resumed = new FreehandMemory(dir);
  appendFileSync(first.proposalPath, rawInbox);
  assert.deepEqual(resumed.sync(session).newReceiptIds, []);
  assert.deepEqual(resumed.sync(session).notices, []);
  apply(resumed, session, "usable");
  const refreshed = resumed.sync(session);
  appendFileSync(first.transcriptPath, "broken\n");
  appendFileSync(first.transcriptPath, `${JSON.stringify(proposal(refreshed, "legacy", edit(refreshed, id, "drop")))}\n`);
  assert.equal(resumed.sync(session).pending?.id, "legacy");
});

test("a complete tool-group range puts its summary in a result and preserves every pair", (t) => {
  const { memory, session } = fixture(t);
  const call = session.appendMessage(assistant({ type: "toolCall", id: "a", name: "read", arguments: {} },
    { type: "toolCall", id: "b", name: "read", arguments: {} }));
  const a = session.appendMessage(tool("a", text("long result")));
  const b = session.appendMessage(tool("b", text("second result")));
  const view = memory.sync(session);
  write(view, { view: view.rangeView, replaces: [1, 2], content: "partial" });
  assert.match(memory.sync(session).receipts.at(-1).reason, /whole current call\/result group/);
  write(view, { view: view.rangeView, replaces: [1, 3], content: "summary" });
  const summary = memory.sync(session).pending;
  assert.deepEqual(summary.edits, [edit(view, a, "summary", "summary")]);
  apply(memory, session, summary.id);
  assert.deepEqual(projected(session, call), session.getEntry(call).message);
  assert.deepEqual(projected(session, a), tool("a", text("summary")));
  assert.deepEqual(projected(session, b), tool("b", text("second result")));
  const summarized = memory.sync(session);
  write(summarized, { view: summarized.rangeView, replaces: [1, 3] });
  const drop = memory.sync(session).pending;
  assert.deepEqual(drop.edits, [call, a, b].map(id => edit(summarized, id, "drop")));
  apply(memory, session, drop.id);
});

test("user drops and approved restores require review even in on mode", (t) => {
  const { dir, memory, session } = fixture(t);
  const older = session.appendMessage(user([text("original"), image]));
  const latest = session.appendMessage(user("latest input"));
  const options = { visibleIds: new Set(), protectedIds: [latest], requireReview: false };
  const view = memory.sync(session, options);
  assert.equal(row(view, older).state, "protected");
  assert.equal(row(view, older).preview, undefined);
  write(view, proposal(view, "rewrite-user", edit(view, older, "summary", "fabricated")));
  assert.match(memory.sync(session, options).receipts.at(-1).reason, /can only be dropped or restored/);
  write(view, proposal(view, "drop-current", edit(view, latest, "drop")));
  assert.match(memory.sync(session, options).receipts.at(-1).reason, /protected/);
  write(view, proposal(view, "drop-older", edit(view, older, "drop")));
  assert.equal(memory.sync(session, options).pendingRequiresReview, true);
  assert.throws(() => memory.approve(session, "drop-older", { ...options, unattended: true }), /requires review/);
  assert.throws(() => memory.review(session, "drop-older", [{ id: older, op: "replace", text: "fabricated" }], options), /can only be dropped or restored/);
  memory.approve(session, "drop-older", options);
  commit(session, memory.stage(session, "drop-older", options));
  assert.equal(projected(session, older), undefined);
  const resumed = new FreehandMemory(dir);
  const dropped = resumed.sync(session, options);
  write(dropped, proposal(dropped, "restore-older", edit(dropped, older, "restore")));
  assert.equal(resumed.sync(session, options).pendingRequiresReview, true);
  assert.throws(() => resumed.approve(session, "restore-older", { ...options, unattended: true }), /requires review/);
  resumed.approve(session, "restore-older", options);
  commit(session, resumed.stage(session, "restore-older", options));
  assert.deepEqual(projected(session, older).content, [text("original"), image]);
  session.appendContextEdit(older, null);
  const unrelatedDrop = resumed.sync(session, options);
  write(unrelatedDrop, proposal(unrelatedDrop, "restore-unrelated", edit(unrelatedDrop, older, "restore")));
  assert.match(resumed.sync(session, options).receipts.at(-1).reason, /protected/);
});

test("allowlisted originals are readable, shared across branches, and withdrawn with their rows", (t) => {
  const { memory, session } = fixture(t);
  const sys = session.appendMessage({ role: "system", content: "secret system", timestamp: 1 });
  const input = session.appendMessage(user("secret user"));
  const custom = session.appendCustomMessageEntry("control", "secret custom", false);
  const call = session.appendMessage(assistant({ type: "thinking", thinking: "secret reasoning", thinkingSignature: "secret signature" },
    text("calling tool"), { type: "toolCall", id: "a", name: "read", arguments: {} }));
  const output = session.appendMessage({ ...tool("a", text("first line\nsecond line"), image), details: { debug: "secret details" } });
  const filtered = session.appendMessage(assistant(text("secret filtered")));
  const protectedId = session.appendMessage(assistant(text("secret protected")));
  const options = { visibleIds: new Set([sys, input, custom, call, output, protectedId]), protectedIds: [protectedId] };
  const view = memory.sync(session, options);
  const dir = dirname(view.transcriptPath);
  assert.doesNotMatch(readFileSync(view.transcriptPath, "utf8"), /secret|YWJj/);
  for (const id of [sys, input, custom, filtered, protectedId]) {
    assert.equal(row(view, id).preview, undefined);
    assert.equal(row(view, id).original, undefined);
    assert.equal(row(view, id).textPath, undefined);
  }
  const callPath = join(dir, row(view, call).original);
  const outputPath = join(dir, row(view, output).original);
  const textPath = join(dir, row(view, output).textPath);
  assert.match(row(view, call).preview, /calling tool/);
  assert.match(row(view, output).preview, /first line\nsecond line/);
  assert.equal(readFileSync(textPath, "utf8"), "first line\nsecond line\n");
  assert.doesNotMatch(readFileSync(callPath, "utf8"), /secret/);
  assert.doesNotMatch(readFileSync(outputPath, "utf8"), /secret|YWJj/);
  const original = statSync(outputPath);
  assert.equal(original.mode & 0o777, process.platform === "win32" ? 0o444 : 0o400);
  assert.equal(memory.sync(session, options).rangeView, view.rangeView);
  assert.equal(statSync(outputPath).ino, original.ino, "a refresh must reuse the read-only original");
  write(view, proposal(view, "edit-filtered", edit(view, filtered, "drop")));
  assert.match(memory.sync(session, options).receipts.at(-1).reason, /protected/);
  session.branch(output);
  session.appendMessage(assistant(text("alternate branch")));
  const branch = memory.sync(session, options);
  const branchOutput = join(dirname(branch.transcriptPath), row(branch, output).original);
  assert.notEqual(branchOutput, outputPath);
  assert.equal(statSync(branchOutput).ino, statSync(outputPath).ino);
  session.branch(protectedId);
  const knownLegacy = join(dir, "originals", `${input}.json`);
  const unknown = join(dir, "originals", "notes.json");
  const unknownDir = join(dir, "originals", "work");
  writeFileSync(knownLegacy, "unsanitized old copy");
  writeFileSync(unknown, "human notes");
  mkdirSync(unknownDir);
  const changed = memory.sync(session, { ...options, visibleIds: new Set([call]) });
  assert.equal(row(changed, output).state, "protected");
  assert.equal(row(changed, output).preview, undefined);
  assert.equal(row(changed, output).original, undefined);
  assert.equal(existsSync(outputPath), false);
  assert.equal(existsSync(textPath), false);
  assert.equal(existsSync(branchOutput), false);
  assert.equal(existsSync(knownLegacy), false);
  assert.equal(readFileSync(unknown, "utf8"), "human notes");
  assert.ok(statSync(unknownDir).isDirectory());
});

test("visible externally edited assistant entries expose only their projected text", (t) => {
  const { memory, session } = fixture(t);
  const id = session.appendMessage(assistant(text("filtered original")));
  const options = { visibleIds: new Set([id]), requireReview: false };
  const first = memory.sync(session, options);
  const oldOriginal = join(dirname(first.transcriptPath), row(first, id).original);
  session.appendContextEdit(id, { content: [text("visible external edit")] });
  const view = memory.sync(session, options);
  assert.equal(row(view, id).state, "visible");
  assert.equal(row(view, id).preview, "visible external edit");
  assert.equal(row(view, id).original, undefined);
  assert.equal(existsSync(oldOriginal), false);
  write(view, proposal(view, "restore-filtered", edit(view, id, "restore")));
  assert.match(memory.sync(session, options).receipts.at(-1).reason, /no eligible original/);
  write(view, proposal(view, "shorten-filtered", edit(view, id, "summary", "shorter")));
  assert.equal(memory.sync(session, options).pendingRequiresReview, false);
  memory.approve(session, "shorten-filtered", { ...options, unattended: true });
  commit(session, memory.stage(session, "shorten-filtered", options));
  const shorter = memory.sync(session, options);
  assert.equal(row(shorter, id).preview, "shorter");
  assert.equal(row(shorter, id).original, undefined);
});
