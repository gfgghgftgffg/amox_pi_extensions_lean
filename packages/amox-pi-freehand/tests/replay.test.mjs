import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";

const { editEconomics, replayBranch, replaySummary } = await createJiti(import.meta.url).import("../replay.ts");
const rate = { model: "mock/flash", input: 10, cacheRead: 1, cacheWrite: 12, output: 20 };
const text = text => ({ type: "text", text });
const usage = { input: 100, cacheRead: 400, cacheWrite: 0, output: 10, totalTokens: 510,
  cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 } };

function fixture() {
  const branch = [];
  function append(entry) {
    const id = String(branch.length + 1);
    branch.push({ id, parentId: branch.at(-1)?.id ?? null, timestamp: new Date(0).toISOString(), ...entry });
    return id;
  }
  const user = content => append({ type: "message", message: { role: "user", content, timestamp: 1 } });
  const request = (overrides = {}) => append({ type: "message", message: {
    role: "assistant", provider: "mock", model: "flash", timestamp: 2, content: [text("done")], stopReason: "stop", usage, ...overrides,
  } });
  function edit(targetId, content) {
    const draft = { type: "context_edit", targetId, replacement: content === null ? null : { content } };
    append(draft);
    return append({ type: "custom", customType: "amox-pi-freehand.memory-v1", data: { count: 1, id: "private proposal",
      hash: createHash("sha256").update(JSON.stringify([draft])).digest("hex") } });
  }
  return { branch, append, user, request, edit };
}

test("rewrite premium accounts for the saved read; no free relay assumption", () => {
  assert.deepEqual(editEconomics(100, 21, 3, rate), {
    readSavingsUSD: 0.0003, rewriteCostUSD: 0.000252, rewritePremiumUSD: 0.000231, netUSD: 0.000069, breakEvenRequests: 3,
  });
  assert.equal(editEconomics(100, 21, 3, { ...rate, cacheWrite: 0 }).breakEvenRequests, 2);
  assert.equal(editEconomics(100, 0, 1, rate).breakEvenRequests, 1);
  assert.equal(editEconomics(0, 100, 1, rate).breakEvenRequests, null);
  assert.equal(editEconomics(100, 100, 1, { ...rate, cacheRead: 0 }).breakEvenRequests, null);
  assert.equal(editEconomics(100, 21, 3).netUSD, null);
  const tie = editEconomics(1, 1, 2, { input: 0.4, cacheRead: 0.15, cacheWrite: 0.45 });
  assert.equal(tie.breakEvenRequests, 2);
  assert.equal(tie.netUSD, 0);
  assert.throws(() => replayBranch([], { ...rate, input: -1 }));
});

test("two edits before a request share a single cached suffix; omitted output and unsent messages are not rewrites", () => {
  const f = fixture();
  const big = f.user("a".repeat(400));
  f.user("b".repeat(80));
  const other = f.user("c".repeat(200));
  f.request();
  f.edit(big, "tiny");
  f.edit(other, null);
  f.user("new data not yet sent");
  f.request(); f.request();
  const snapshot = structuredClone(f.branch);
  const result = replayBranch(f.branch, rate);
  assert.deepEqual(f.branch, snapshot);
  assert.deepEqual(result.edits, [{ model: rate.model, targets: 2, batches: 2, savedTokens: 149, rewriteTokens: 21,
    nextNonReadTokens: 100, requests: 2, ...editEconomics(149, 21, 2, rate) }]);
  assert.equal(result.usage[0].costUSD, 0.0048);
  assert.equal(result.usage[0].peakInput, 500);
  assert.equal(replayBranch(f.branch).estimatedNetUSD, null);
  assert.equal(replayBranch(f.branch, { ...rate, model: "other/flash" }).usage[0].costUSD, null);
  assert.doesNotMatch(JSON.stringify(result), /private proposal|new data/);
  assert.match(replaySummary(result), /break-even 2/);
});

test("realized request counts, local rates, repeated edits and restore cancel; compaction and provider changes end attribution", () => {
  const f = fixture();
  const full = "x".repeat(400);
  const id = f.user(full);
  const priced = () => f.request({ usage: { ...usage, cost: { input: 0.001, cacheRead: 0.0004, cacheWrite: 0, output: 0.0002, total: 0.0016 } } });
  priced(); f.edit(id, "tiny"); priced(); priced(); f.edit(id, full); priced();
  const keep = f.user("keep");
  f.append({ type: "compaction", firstKeptEntryId: keep, summary: "summary", tokensBefore: 400 });
  priced(); f.edit(keep, null); priced(); f.request({ provider: "new" });
  const r = replayBranch(f.branch);
  assert.deepEqual(r.edits.map(e => [e.requests, e.savedTokens]), [[3, 99], [1, -99], [1, 1]]);
  assert.ok(Math.abs(r.edits.reduce((n,e) => n + e.readSavingsUSD, 0) - 0.000199) < 1e-12);
  assert.equal(r.edits[0].rewritePremiumUSD, 9 / 1e6);
  assert.equal(r.edits[1].breakEvenRequests, null);
  assert.equal(r.usage.length, 2);
  assert.equal(r.usage[1].costUSD, null);
});

test("failed, rolled back, invalid and never sent batches don't earn savings", () => {
  const f = fixture();
  const id = f.user("secret"); f.request();
  const marker = f.edit(id, null);
  f.request({ stopReason: "error" });
  f.append({ type: "context_edit", targetId: id, replacement: { content: "secret" } });
  f.append({ type: "custom", customType: "amox-pi-freehand.rollback-v1", data: { markerEntryIds: [marker] } });
  f.request(); f.edit(id, "x"); f.branch.at(-1).data.hash = "wrong";
  f.request({ usage: undefined }); f.edit(id, null); f.request({ stopReason: "aborted" });
  const result = replayBranch(f.branch, rate);
  assert.equal(result.rollbacks, 1);
  assert.equal(result.failedRequests, 2);
  assert.equal(result.invalidMarkers, 1);
  assert.equal(result.unusedBatches, 1);
  assert.equal(result.usage[0].missingUsage, 1);
  assert.equal(result.usage[0].costUSD, null);
  assert.deepEqual(result.edits, []);
});

test("no rewrite for a drop undone before sending, even if that pair precedes a real edit", () => {
  const f = fixture();
  const original = "a".repeat(400);
  const first = f.user(original);
  const second = f.user("b".repeat(400));
  f.request(); f.edit(first, null); f.edit(first, original); f.request();
  f.edit(first, null); f.edit(first, original); f.edit(second, "tiny"); f.request();
  const result = replayBranch(f.branch, rate);
  assert.deepEqual(result.edits.map(e => [e.savedTokens, e.rewriteTokens]), [[0, 0], [99, 2]]);
});

test("rejection and rollback restore an earlier accepted edit without ending its credit", () => {
  const f = fixture();
  const id = f.user("a".repeat(400));
  f.request(); f.edit(id, "tiny"); f.request();
  const rejected = f.edit(id, null);
  f.request({ stopReason: "error" });
  f.append({ type: "context_edit", targetId: id, replacement: { content: "tiny" } });
  f.append({ type: "custom", customType: "amox-pi-freehand.rollback-v1", data: { markerEntryIds: [rejected] } });
  f.request(); f.request();
  const report = replayBranch(f.branch, rate);
  assert.equal(report.rollbacks, 1);
  assert.deepEqual(report.edits.map(e => [e.requests, e.savedTokens]), [[3, 99]]);
});

test("foreign edits cannot earn credit or leave savings active after overwriting a target", () => {
  const f = fixture();
  const id = f.user("x".repeat(100)); f.request(); f.edit(id, "tiny"); f.request();
  f.append({ type: "context_edit", targetId: id, replacement: { content: "other" } });
  f.request();
  assert.deepEqual(replayBranch(f.branch).edits.map(e => e.requests), [1]);
});

test("offline CLI selects parent chains, deduplicates paths, never repairs a file or discloses malformed lines", t => {
  const directory = mkdtempSync(join(tmpdir(), "fh-replay-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "demo.jsonl");
  const f = fixture();
  const id = f.user("private sentinel"); const root = f.request(); f.edit(id, null);
  const leaf = f.request(); f.request(); f.branch.at(-1).parentId = root;
  const raw = [{ type: "session", version: 3 }, ...f.branch].map(e => JSON.stringify(e)).join("\n");
  writeFileSync(path, raw);
  const cli = fileURLToPath(new URL("../../../scripts/freehand-replay.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const current = run(directory, path);
  assert.equal(current.status, 0, current.stderr);
  assert.equal(JSON.parse(current.stdout).sessions, 1);
  assert.equal(JSON.parse(current.stdout).windows, 0);
  const selected = run("--leaf", leaf, "--model", rate.model, "--rates", "10,1,12,20", path);
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(JSON.parse(selected.stdout).windows, 1);
  assert.doesNotMatch(selected.stdout, /private sentinel/);
  const broken = raw + "\nprivate sentinel";
  writeFileSync(path, broken);
  const invalid = run(path);
  assert.equal(invalid.status, 1);
  assert.doesNotMatch(invalid.stderr + invalid.stdout, /private sentinel/);
  assert.equal(readFileSync(path, "utf8"), broken);
});
