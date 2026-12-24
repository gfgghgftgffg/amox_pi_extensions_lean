import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import root from "../../../package.json" with { type: "json" };
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { createIsolatedEnvironment, resolveHostModulePath } from "../../../scripts/lib/isolated-pi-session.mjs";

const hostPath = resolveHostModulePath({ requireFrom: import.meta.url });
const host = await import(pathToFileURL(hostPath));
const ai = await import(pathToFileURL(resolve(dirname(hostPath), "../../pi-ai/dist/index.js")));
const jiti = createJiti(import.meta.url);
const { providerDecision, markerEdits } = await jiti.import("../rollback.ts");
const { hostSnapshot } = await jiti.import("../host-adapter.ts");

const rejection = "400 messages.1: unexpected tool_use_id found in tool_result blocks";
const marker = "amox-pi-freehand.memory-v1";
const text = (text) => ({ type: "text", text });
const image = { type: "image", mimeType: "image/png", data: "YWJj" };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (content) => ({ role: "user", content, timestamp: 1 });
const assistant = (content, stopReason = "stop", errorMessage) => ({
  role: "assistant", api: "anthropic-messages", provider: "anthropic", model: "test", timestamp: 2,
  content, usage, stopReason, ...(errorMessage && { errorMessage }),
});
const tool = (toolCallId, content) => ({ role: "toolResult", toolCallId, toolName: "read", timestamp: 3, content, isError: false,
  details: { path: "source.txt" } });
const edit = (targetId, content) => ({ type: "context_edit", targetId, replacement: content === null ? null : { content } });
const hash = (drafts) => createHash("sha256").update(JSON.stringify(drafts)).digest("hex");

function commit(session, drafts) {
  for (const draft of drafts) {
    if (draft.type === "context_edit") session.appendContextEdit(draft.targetId, draft.replacement);
    else if (draft.type === "custom") session.appendCustomEntry(draft.customType, draft.data);
    else assert.fail(`Unexpected draft ${draft.type}`);
  }
}

function batch(session, id, ...drafts) {
  commit(session, drafts);
  return session.appendCustomEntry(marker, { id, count: drafts.length, hash: hash(drafts) });
}

function decide(session, event) {
  return providerDecision(hostSnapshot({ sessionManager: session }, event.context, event.entries), event);
}

function endTurn(session, message = assistant([], "error", rejection), entries = []) {
  const messageEntryId = session.appendMessage(message);
  const { messages, entries: contextEntries } = session.buildSessionProjection();
  const outcome = message.stopReason === "error" ? "error" : message.stopReason === "aborted" ? "aborted" : "completed";
  return { type: "turn_end", outcome, turnIndex: 0, message, messageEntryId, toolResults: [], toolResultEntryIds: [], entries,
    continue: false, context: { contextEntries, contextMessages: messages, llmMessages: messages, pendingMessages: [], canContinue: false } };
}

function projected(session, targetId) {
  return session.buildSessionProjection().entries.find(({ sourceEntry }) => sourceEntry.id === targetId)?.messages;
}

test("restores the last accepted projection exactly across two Freehand batches and session reopen", (t) => {
  assert.equal(host.VERSION, root.devDependencies["@earendil-works/pi-coding-agent"]);
  const env = createIsolatedEnvironment({ prefix: "freehand-rollback-" });
  t.after(() => env.cleanup());
  let session = host.SessionManager.create(env.cwd, env.sessionDir);
  const replaced = session.appendMessage(user("original before the accepted edit"));
  const omitted = session.appendMessage(user([text("already omitted when accepted"), image]));
  batch(session, "accepted", edit(replaced, "accepted summary"), edit(omitted, null));
  const richUser = session.appendMessage(user([text("original with image"), image]));
  const richAssistant = session.appendMessage(assistant([
    { type: "thinking", thinking: "some reasoning", thinkingSignature: "opaque-thinking" },
    text("original with reasoning"), { type: "toolCall", id: "call_1", name: "read", arguments: { path: "source.txt" } },
  ], "toolUse"));
  const richTool = session.appendMessage(tool("call_1", [text("original tool evidence"), image]));
  const review = session.appendMessage(assistant([text("review response")]));
  const targets = [replaced, omitted, richUser, richAssistant, richTool];
  const before = targets.map(id => projected(session, id));
  const first = batch(session, "new-1", edit(replaced, "shorter"), edit(richUser, "image omitted"),
    edit(richAssistant, null), edit(richTool, null));
  session.appendContextEdit(review, null);
  const second = batch(session, "new-2", edit(replaced, null), edit(omitted, [text("already omitted when accepted"), image]));
  const newestUser = session.appendMessage(user("keep my newer work"));
  session = host.SessionManager.open(session.getSessionFile());

  const priorDraft = { type: "custom", customType: "other-extension", data: 42 };
  const event = endTurn(session, undefined, [priorDraft]);
  const leaf = session.getLeafId();
  const decision = decide(session, event);
  assert.equal(decision?.rolledBack, true);
  assert.equal(session.getLeafId(), leaf, "decision is pure");
  assert.deepEqual(event.entries, [priorDraft]);
  assert.deepEqual(new Set(decision.entries.filter(draft => draft.type === "context_edit").map(draft => draft.targetId)), new Set(targets));
  assert.equal(decision.entries.length, targets.length + 1);
  assert.deepEqual(decision.entries.at(-1).data, { markerEntryIds: [first, second], failedEntryId: event.messageEntryId });
  commit(session, [...event.entries, ...decision.entries]);
  session = host.SessionManager.open(session.getSessionFile());
  assert.deepEqual(targets.map(id => projected(session, id)), before);
  assert.deepEqual(projected(session, review), []);
  assert.deepEqual(projected(session, newestUser), [user("keep my newer work")]);
  assert.deepEqual(projected(session, event.messageEntryId), [event.message]);
  assert.equal(decide(session, event), undefined);
  assert.equal(decide(session, endTurn(session)), undefined, "handled batch stays handled after reopen and another rejection");
});

test("uses only the active path and a failure at its current turn", () => {
  const session = host.SessionManager.inMemory();
  const target = session.appendMessage(user("old work"));
  const root = session.appendMessage(assistant([text("accepted")]));
  const markerId = batch(session, "edited-side", edit(target, "short"));
  const failure = endTurn(session);

  session.branch(root);
  const sibling = endTurn(session);
  assert.equal(decide(session, sibling), undefined);
  assert.equal(decide(session, failure), undefined);
  assert.deepEqual(projected(session, target), [user("old work")]);

  session.branch(markerId);
  const inheritedFailure = endTurn(session);
  const decision = decide(session, inheritedFailure);
  assert.ok(decision?.rolledBack);
  commit(session, decision.entries);
  assert.deepEqual(projected(session, target), [user("old work")]);
  session.branch(failure.messageEntryId);
  assert.deepEqual(projected(session, target), [user("short")]);
  assert.ok(decide(session, failure)?.rolledBack, "handling on the sibling did not handle this branch");
  assert.equal(decide(session, { ...failure, context: sibling.context }), undefined);
  session.appendMessage(user("newer work"));
  assert.equal(decide(session, failure), undefined);
});

test("ignores transient, authentication, generic client and overflow errors without handling the edit", () => {
  const session = host.SessionManager.inMemory();
  const target = session.appendMessage(user("long original"));
  batch(session, "shorten", edit(target, "short"));
  for (const error of [
    "503 Service unavailable", "fetch failed: connection reset", "429 Too many requests",
    "400 Bad Request", "400 Invalid request: unknown model", "401 Incorrect API key provided",
    "400 {\"type\":\"authentication_error\",\"message\":\"unauthorized\"}",
    "400 context_length_exceeded", "Anthropic API error (413): Request exceeds the maximum size",
    `HTTP 403: ${rejection}`, `400 Prompt is too long. ${rejection}`, `429 Rate limit exceeded. ${rejection}`,
  ]) assert.equal(decide(session, endTurn(session, assistant([], "error", error))), undefined, error);
  assert.equal(decide(session, endTurn(session, assistant([], "aborted", rejection))), undefined);
  assert.ok(decide(session, endTurn(session, assistant([], "error", "400 No tool output found for function call call_1")))?.rolledBack);
});

test("a completed response settles earlier edits without adding a draft", () => {
  for (const stopReason of ["stop", "toolUse", "length", "deferred"]) {
    const session = host.SessionManager.inMemory();
    const target = session.appendMessage(user("long original"));
    batch(session, "proven", edit(target, "accepted summary"));
    const success = endTurn(session, assistant([text("accepted")], stopReason));
    assert.equal(decide(session, success), undefined);
    assert.equal(decide(session, endTurn(session)), undefined);
    assert.deepEqual(projected(session, target), [user("accepted summary")]);
  }
});

test("skips if compaction or another context edit invalidates the rollback", () => {
  for (const interfere of [
    (session, target) => session.appendCompaction("another summary", target, 100),
    (session, target) => session.appendContextEdit(target, { content: "foreign replacement" }),
    (session, target) => {
      session.appendContextEdit(target, { content: "foreign replacement" });
      batch(session, "after-foreign", edit(target, "still shorter"));
    },
    (_session, target) => [edit(target, "earlier boundary handler")],
  ]) {
    const session = host.SessionManager.inMemory();
    const target = session.appendMessage(user("old work"));
    batch(session, "shorten", edit(target, "short"));
    const drafts = interfere(session, target);
    assert.equal(decide(session, endTurn(session, undefined, Array.isArray(drafts) ? drafts : [])), undefined);
  }
});

test("requires a complete, contiguous marker with the exact count and hash", () => {
  for (const kind of ["unmarked", "wrong-count", "wrong-hash", "interleaved"]) {
    const session = host.SessionManager.inMemory();
    const target = session.appendMessage(user("old work"));
    const drafts = [edit(target, "short")];
    commit(session, drafts);
    if (kind === "interleaved") session.appendCustomEntry("other-extension", {});
    if (kind !== "unmarked") {
      session.appendCustomEntry(marker, { id: kind, count: kind === "wrong-count" ? 2 : 1,
        hash: hash(kind === "wrong-hash" ? [edit(target, null)] : kind === "interleaved" ? [null] : drafts) });
      const branch = session.getBranch();
      assert.equal(markerEdits(branch, branch.length - 1), undefined, kind);
    }
    assert.equal(decide(session, endTurn(session)), undefined, kind);
  }
  const session = host.SessionManager.inMemory();
  const target = session.appendMessage(user("old work"));
  batch(session, "valid", edit(target, "short"));
  const branch = session.getBranch();
  assert.deepEqual(markerEdits(branch, branch.length - 1), [branch.at(-2)]);
});

test("commits additional drafts through Pi's real turn_end boundary", async (t) => {
  assert.equal(host.VERSION, root.devDependencies["@earendil-works/pi-coding-agent"]);
  const env = createIsolatedEnvironment({ prefix: "freehand-rollback-boundary-" });
  t.after(() => env.cleanup());
  const settingsManager = host.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const modelRuntime = await host.ModelRuntime.create({
    modelsPath: join(env.agentDir, "models.json"), refreshOnCreate: false, allowModelNetwork: false,
  });
  const faux = ai.fauxProvider({ provider: "rollback-test", models: [{ id: "test" }], tokensPerSecond: 0 });
  modelRuntime.registerNativeProvider(faux.provider);
  const requests = [];
  faux.setResponses([
    async (context) => {
      requests.push(context.messages);
      return ai.fauxAssistantMessage("", { stopReason: "error", errorMessage: rejection });
    },
  ]);
  const sessionManager = host.SessionManager.inMemory(env.cwd);
  const target = sessionManager.appendMessage(user("original content"));
  sessionManager.appendMessage(assistant([text("last good response")]));
  batch(sessionManager, "first", edit(target, "shortened"));
  const external = { type: "custom", customType: "other-extension", data: "already contributed" };
  let boundaryDecision;
  const resourceLoader = new host.DefaultResourceLoader({
    cwd: env.cwd, agentDir: env.agentDir, settingsManager, noExtensions: true,
    extensionFactories: [pi => {
      pi.on("turn_end", event => ({ entries: [...event.entries, external] }));
      pi.on("turn_end", (event, ctx) => {
        boundaryDecision = providerDecision(hostSnapshot(ctx, event.context, event.entries), event);
        if (boundaryDecision) return { entries: [...event.entries, ...boundaryDecision.entries] };
      });
    }],
  });
  await resourceLoader.reload();
  const { session } = await host.createAgentSession({
    cwd: env.cwd, agentDir: env.agentDir, modelRuntime, settingsManager, model: faux.getModel(), resourceLoader, sessionManager,
  });
  t.after(() => session.dispose());
  const errors = [];
  await session.bindExtensions({ mode: "print", onError: error => errors.push(error.error) });
  await session.prompt("new user task");
  assert.deepEqual(errors, []);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].some(message => message.role === "user" && message.content === "shortened"));
  assert.equal(boundaryDecision?.rolledBack, true);
  assert.deepEqual(projected(sessionManager, target), [user("original content")]);
  assert.equal(sessionManager.getBranch().filter(entry => entry.customType === external.customType).length, 1);
  assert.ok(sessionManager.getBranch().some(entry => entry.type === "message" && entry.message.errorMessage === rejection));
});
