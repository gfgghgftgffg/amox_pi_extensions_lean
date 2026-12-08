import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { createIsolatedEnvironment, resolveHostModulePath } from "../../../scripts/lib/isolated-pi-session.mjs";

const hostPath = resolveHostModulePath({ requireFrom: import.meta.url });
const host = await import(pathToFileURL(hostPath));
const ai = await import(pathToFileURL(resolve(dirname(hostPath), "../../pi-ai/dist/index.js")));
const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
const primary = "gpt-4o";
const alternate = "gpt-4.1";
const retained = "source evidence from the first turn";
const compacted = "short evidence";

function withSession(title, fn, options = {}) {
  test(title, async () => {
    assert.match(host.VERSION, /^1\.8\./);
    const isolated = createIsolatedEnvironment({ prefix: options.prefix ?? "amox-freehand-host-" });
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = isolated.agentDir;
    const childEnv = process.env.PI_SUBAGENT_CHILD;
    if (options.child) process.env.PI_SUBAGENT_CHILD = "1";
    const config = { defaultMode: "on", ...options.config };
    const requests = [];
    const notices = [];
    let pi;
    let session;
    let respond = () => ({ text: "Done" });
    let reviewChoice = () => undefined;
    try {
      writeFileSync(join(isolated.agentDir, "freehand.json"), JSON.stringify(config));
      writeFileSync(join(isolated.cwd, "AGENTS.md"), "Local project guide marker");
      const skillDir = join(isolated.cwd, "test-skill");
      mkdirSync(skillDir);
      writeFileSync(join(skillDir, "SKILL.md"), "---\nname: test-skill\ndescription: Skill catalog marker.\n---\nSkill content marker.\n");
      if (options.autoresearch) {
        mkdirSync(join(isolated.cwd, ".auto"));
        writeFileSync(join(isolated.cwd, ".auto", "prompt.md"), "Test playbook\n");
      }
      const settingsManager = host.SettingsManager.inMemory({
        compaction: { enabled: true, keepRecentTokens: 32, reserveTokens: options.reserveTokens ?? 16_384 },
      });
      const modelRuntime = await host.ModelRuntime.create({
        modelsPath: join(isolated.agentDir, "models.json"), refreshOnCreate: false, allowModelNetwork: false,
      });
      await modelRuntime.setRuntimeApiKey("openai", "isolated-test-key");
      const faux = options.faux ? ai.fauxProvider({ provider: "freehand-faux", models: [{ id: primary }], tokensPerSecond: 0 }) : undefined;
      if (faux) modelRuntime.registerNativeProvider(faux.provider);
      const model = faux?.getModel() ?? modelRuntime.getModel("openai", options.model ?? primary);
      assert.ok(model);
      const resourceLoader = new host.DefaultResourceLoader({
        cwd: isolated.cwd, agentDir: isolated.agentDir, settingsManager, noExtensions: true,
        systemPrompt: options.stockPrompt ? undefined : "Custom prefix marker", additionalSkillPaths: [skillDir],
        additionalExtensionPaths: [extension, ...(options.autoresearch ? [options.autoresearch] : [])],
        extensionFactories: [(api) => {
          pi = api;
          api.on("before_agent_start", event => {
            event.systemPromptOptions.sections.other = "Extension section marker";
            event.systemPromptOptions.promptGuidelines.push("Extension rule marker");
            if (options.forcePrompt) return { systemPrompt: "Exact prompt from another extension" };
          });
          api.on("context", event => ({ messages: event.messages.filter(message => message.customType !== "goal-child-sentinel") }));
          if (options.lateSystemText) api.on("context_with_system", event => {
            const [head, ...rest] = event.messages;
            if (head?.role !== "system" || !head.sections?.["amox-freehand"] || head.sections["amox-freehand-target"]) return;
            if (!event.messages.some(message => message.role === "toolResult" && message.content[0]?.text === "Retained evidence")) return;
            return { messages: [{ ...head, sections: { ...head.sections, goal: options.lateSystemText } }, ...rest] };
          });
          api.on("turn_end", event => event.toolResults.length && ({ entries: [...event.entries, {
            type: "custom", customType: "other-extension", data: { ids: event.toolResultEntryIds },
          }] }));
        }],
      });
      const streamFunction = (model, context) => {
        const request = { model, messages: structuredClone(context.messages) };
        requests.push(request);
        const result = respond(request, requests.length);
        const input = options.halfFull ? Math.ceil(model.contextWindow / 2) : 200;
        const message = {
          role: "assistant", api: model.api, provider: model.provider, model: model.id,
          content: result.calls ?? (result.text ? [{ type: "text", text: result.text }] : []),
          stopReason: result.error ? "error" : result.calls ? "toolUse" : "stop",
          errorMessage: result.error, timestamp: Date.now(), usage: {
            input, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: input + 10,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
        const stream = ai.createAssistantMessageEventStream();
        stream.push({ type: "start", partial: message });
        stream.push(result.error ? { type: "error", reason: "error", error: message }
          : { type: "done", reason: message.stopReason, message });
        stream.end(message);
        return stream;
      };
      const uiContext = {
        notify: text => notices.push(text),
        select: async (title, items) => reviewChoice(title, items),
        editor: async (_title, text) => text,
        setStatus: () => {},
      };
      async function openSession(sessionManager, reason = "startup") {
        await resourceLoader.reload();
        assert.deepEqual(resourceLoader.getExtensions().errors, []);
        ({ session } = await host.createAgentSession({
          cwd: isolated.cwd, agentDir: isolated.agentDir, model, modelRuntime, settingsManager,
          resourceLoader, sessionManager, sessionStartEvent: { type: "session_start", reason },
        }));
        if (!faux) session.agent.streamFunction = streamFunction;
        await session.bindExtensions({ mode: options.mode ?? "print", uiContext, onError: error => notices.push(error.error) });
        return session;
      }
      if (faux) {
        faux.setResponses(Array.from({ length: 12 }, () => (context, _options, _state, model) => {
          const request = { model, messages: structuredClone(context.messages) };
          requests.push(request);
          const result = respond(request, requests.length);
          return ai.fauxAssistantMessage(result.calls ?? result.text ?? "", result.error ? { stopReason: "error", errorMessage: result.error } : undefined);
        }));
      } else modelRuntime.streamSimple = streamFunction;
      await openSession(options.persistent ? host.SessionManager.create(isolated.cwd, isolated.sessionDir) : host.SessionManager.inMemory(isolated.cwd));
      await fn({ session, modelRuntime, requests, notices, isolated, pi,
        script(fn) { respond = fn; }, review(fn) { reviewChoice = fn; },
        async resume() {
          const path = session.sessionManager.getSessionFile();
          assert.ok(path);
          session.dispose();
          return openSession(host.SessionManager.open(path, isolated.sessionDir), "resume");
        },
      });
    } finally {
      session?.dispose();
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      if (childEnv === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = childEnv;
      isolated.cleanup();
    }
  });
}

function transcriptPath(request) {
  const encoded = ai.getCurrentSystemPrompt(request.messages).match(/^Transcript file: (.+)$/m)?.[1];
  return encoded && JSON.parse(encoded);
}
function bash(id, command) { return { type: "toolCall", id, name: "bash", arguments: { command } }; }
function writeProposal(snapshot, text = compacted, id = "shorten-evidence") {
  const path = transcriptPath(snapshot);
  assert.ok(path, ai.getCurrentSystemPrompt(snapshot.messages));
  const [header, ...rows] = readFileSync(path, "utf8").trimEnd().split("\n").map(JSON.parse);
  const entry = rows.find(row => row.preview === retained);
  assert.ok(entry);
  const line = JSON.stringify({ type: "proposal", id, scope: header.scope,
    edits: [{ id: entry.id, rev: entry.rev, op: "replace", text }] });
  return bash("write-proposal", `printf '%s\\n' '${line}' >> '${path}'`);
}

withSession("preserves prompt, tools and context filters and applies a native edit after parallel results", async ({ session, script, requests }) => {
  script((_req, n) => n === 1 ? { text: retained } : { text: "Done" });
  await session.prompt("Initial request");
  session.sessionManager.appendCustomMessageEntry("goal-child-sentinel", "hidden goal audit", false);
  script((request, n) => {
    if (n !== 2) return { text: "Done" };
    const path = transcriptPath(request);
    const [header, ...rows] = readFileSync(path, "utf8").trimEnd().split("\n").map(JSON.parse);
    const entry = rows.find(row => row.preview === retained);
    assert.ok(entry);
    const line = JSON.stringify({ view: header.view, replaces: [entry.n, entry.n], content: compacted });
    return { calls: [bash("write-range", `printf '%s\\n' '${line}' >> '${path}'`), bash("parallel", "printf 'parallel evidence'")] };
  });
  await session.prompt("Use the evidence");
  assert.equal(requests.length, 3);
  const prompt = ai.getCurrentSystemPrompt(requests[1].messages);
  assert.match(prompt, /Custom prefix marker/);
  assert.match(prompt, /Local project guide marker/);
  assert.match(prompt, /Skill catalog marker/);
  assert.match(prompt, /Extension section marker/);
  assert.match(prompt, /<freehand>/);
  assert.doesNotMatch(prompt, /<freehand-state>|elapsed=/);
  assert.ok(ai.getCurrentTools(requests[1].messages).some(tool => tool.name === "bash"));
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /hidden goal audit/);
  assert.match(JSON.stringify(requests[2].messages), /short evidence/);
  assert.match(JSON.stringify(requests[2].messages), /parallel evidence/);
  assert.match(requests[2].messages.at(-1).content, /ctx=.*elapsed=/);
  assert.match(requests[2].messages.at(-1).content, /Freehand edit applied/);
  assert.doesNotMatch(requests[2].messages.at(-1).content, /what changed over the last tool round/);
  const branch = session.sessionManager.getBranch();
  const original = branch.find(entry => entry.type === "message" && entry.message.content?.[0]?.text === retained);
  assert.ok(original);
  assert.ok(branch.some(entry => entry.type === "context_edit" && entry.targetId === original.id));
  const metadata = branch.find(entry => entry.customType === "other-extension");
  assert.equal(metadata.data.ids.length, 2);
});

withSession("the default prompt is minimal and preserves tools, project, skills and contributed guidance", async ({ session, requests }) => {
  await session.prompt("Normal task");
  const messages = requests[0].messages;
  const prompt = ai.getCurrentSystemPrompt(messages);
  assert.match(prompt, /^You are a coding assistant in Pi\./);
  assert.doesNotMatch(prompt, /Pi documentation \(read only|Additional tools may be available/);
  for (const text of ["Local project guide marker", "Skill catalog marker", "Extension section marker", "Extension rule marker", "Editable history: the transcript file below", "refreshed each request", "may keep everything", '"type":"proposal"']) {
    assert.ok(prompt.includes(text), text);
  }
  const tools = ai.getCurrentTools(messages).map(tool => tool.name);
  assert.ok(tools.includes("bash"));
  assert.ok(!tools.includes("freehand_edit"));
  assert.doesNotMatch(prompt, /freehand_edit/);
}, { stockPrompt: true });

const freehandCall = (id, args) => ({ type: "toolCall", name: "freehand_edit", id, arguments: args });

for (const scenario of ["apply", "foreign scope", "stale revision", "protected row"]) {
  withSession(`structured tool inspects branch rows and handles ${scenario} through the Pi boundary`, async ({ session, pi, requests, script }) => {
    const tools = scenario === "apply" ? ["bash", "freehand_edit"] : ["freehand_edit"];
    pi.setActiveTools(tools);
    script(() => ({ text: retained }));
    await session.prompt("Gather evidence");
    if (scenario === "protected row") session.sessionManager.appendCustomMessageEntry("protected-fixture", "protected evidence", false);
    let targetId;
    script((request, n) => {
      if (n === 2) return { calls: [freehandCall("inspect", { action: "inspect", start: 2, limit: 4 })] };
      if (n !== 3) return { text: "Done" };
      const result = request.messages.find(message => message.toolCallId === "inspect");
      const page = JSON.parse(result.content[0].text);
      assert.ok(page.rows.length > 0 && page.rows.length <= 4);
      assert.equal(page.rows[0].n, 2);
      assert.ok(page.rows.every(row => !Object.hasOwn(row, "original")));
      const row = page.rows.find(row => row.preview === (scenario === "protected row" ? "protected evidence" : retained));
      assert.ok(row, JSON.stringify(page));
      const { id, rev } = row;
      targetId = id;
      const call = freehandCall("submit", { action: "submit", scope: scenario === "foreign scope" ? "another-branch" : page.scope,
        edits: [{ id, rev: scenario === "stale revision" ? "stale" : rev, op: "summary", text: compacted }] });
      return { calls: scenario === "apply" ? [call, bash("peer", "printf 'peer result'")] : [call] };
    });
    await session.prompt("Use the evidence");
    assert.equal(requests.length, 4);
    assert.deepEqual(ai.getCurrentTools(requests[1].messages).map(tool => tool.name).sort(), tools);
    assert.match(ai.getCurrentSystemPrompt(requests[1].messages), /use freehand_edit/);
    assert.equal(transcriptPath(requests[1]), undefined);
    const messages = requests.at(-1).messages;
    const result = messages.find(message => message.toolCallId === "submit");
    const edits = session.sessionManager.getBranch().filter(entry => entry.type === "context_edit");
    if (scenario === "apply") {
      assert.equal(result.isError, false);
      assert.match(result.content[0].text, /pending turn-boundary/);
      assert.match(messages.at(-1).content, /Freehand edit applied/);
      assert.equal(edits.length, 1);
      assert.equal(edits[0].targetId, targetId);
      assert.equal(edits[0].replacement.content[0].text, compacted);
      assert.equal(session.sessionManager.getEntry(targetId).message.content[0].text, retained);
    } else {
      assert.equal(result.isError, true);
      assert.match(messages.at(-1).content, /Freehand edit rejected/);
      assert.match(result.content[0].text, scenario === "foreign scope" ? /scope does not match/ : scenario === "stale revision" ? /Stale revision/ : /is protected/);
      assert.deepEqual(edits, []);
    }
  });
}

const callResult = (request, id) => request.messages.find(message => message.toolCallId === id);

withSession("recall pages quoted original evidence after summary and returns only public message text", async ({ session, pi, script, requests }) => {
  pi.setActiveTools(["bash", "freehand_edit"]);
  const userText = 'Find the "reason"';
  const prefix = "x".repeat(300);
  const quote = '「鍵」 "missing"';
  let row;
  let scope;
  script((request, n) => {
    if (n === 1) return { calls: [
      { type: "thinking", thinking: "private reasoning", thinkingSignature: "opaque signature" },
      { type: "text", text: 'Read the "log"', textSignature: "opaque text signature" },
      bash("source", `printf '%s' '${prefix}🧪${quote}'`),
    ] };
    if (n === 2) return { calls: [freehandCall("inspect", { action: "inspect" })] };
    if (n === 3) {
      const page = JSON.parse(callResult(request, "inspect").content[0].text);
      scope = page.scope;
      row = page.rows.find(r => r.role === "toolResult");
      assert.equal(row.preview, prefix.slice(0, 280));
      const recallRole = role => freehandCall(role, { action: "recall", scope, id: page.rows.find(r => r.role === role).id });
      return { calls: [recallRole("user"), recallRole("assistant"), freehandCall("shorten", { action: "submit", scope,
        edits: [{ id: row.id, rev: row.rev, op: "summary", text: compacted }] })] };
    }
    if (n === 4) {
      assert.equal(callResult(request, "source").content[0].text, compacted);
      return { calls: [freehandCall("first-page", { action: "recall", scope, id: row.id, offset: prefix.length, limit: 1 })] };
    }
    if (n === 5) {
      const { nextOffset } = JSON.parse(callResult(request, "first-page").content[0].text);
      assert.equal(nextOffset, prefix.length + 1);
      return { calls: [freehandCall("last-page", { action: "recall", scope, id: row.id, offset: nextOffset })] };
    }
    return { text: "Done" };
  });
  await session.prompt(userText);
  const last = requests.at(-1);
  for (const [id, offset, nextOffset, text] of [
    ["user", 0, null, userText], ["assistant", 0, null, 'Read the "log"'],
    ["first-page", prefix.length, prefix.length + 1, "🧪"], ["last-page", prefix.length + 1, null, quote],
  ]) {
    const result = callResult(last, id);
    assert.equal(result.isError, false);
    assert.deepEqual(result.content.map(block => block.text), [JSON.stringify({ offset, nextOffset }), text]);
  }
  assert.equal(callResult(last, "source").content[0].text, compacted);
  const edits = session.sessionManager.getBranch().filter(entry => entry.type === "context_edit");
  assert.deepEqual(edits.map(entry => entry.targetId), [row.id]);
});

withSession("recall rejects foreign scopes, sibling IDs, invalid IDs and private rows", async ({ session, pi, script, requests }) => {
  pi.setActiveTools(["freehand_edit"]);
  script((_request, n) => n === 1 ? { calls: [freehandCall("initial", { action: "inspect" })] } : { text: "Sibling evidence" });
  await session.prompt("Shared request");
  const initial = JSON.parse(callResult(requests.at(-1), "initial").content[0].text);
  const sharedId = initial.rows.find(row => row.role === "user").id;
  const siblingId = session.sessionManager.getLeafId();
  await session.navigateTree(sharedId);
  session.sessionManager.appendCustomMessageEntry("private-fixture", "private extension data", false);
  script((request, n) => {
    if (n === 3) return { calls: [freehandCall("current", { action: "inspect" })] };
    if (n !== 4) return { text: "Done" };
    const { scope, rows } = JSON.parse(callResult(request, "current").content[0].text);
    assert.notEqual(scope, initial.scope);
    const recall = (callId, id, overrides = {}) => freehandCall(callId, { action: "recall", scope, id, ...overrides });
    return { calls: [recall("foreign", sharedId, { scope: initial.scope }), recall("sibling", siblingId),
      recall("invalid", "../../state.json"), recall("private", rows.find(row => row.role === "custom_message").id),
      recall("oversize", sharedId, { limit: 4097 })] };
  });
  await session.prompt("Recall evidence");
  for (const [id, reason] of [["foreign", /scope does not match/], ["sibling", /active branch/], ["invalid", /active branch/],
    ["private", /active branch/], ["oversize", /4096/]]) {
    const result = callResult(requests.at(-1), id);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, reason);
  }
  assert.ok(!session.sessionManager.getBranch().some(entry => entry.type === "context_edit"));
});

withSession("selected structured tool declines when Freehand is off", async ({ session, pi, requests, script, isolated }) => {
  pi.setActiveTools(["freehand_edit"]);
  script((_req, n) => n === 1 ? { calls: [freehandCall("off", { action: "inspect" })] } : { text: "Done" });
  await session.prompt("Inspect");
  const messages = requests.at(-1).messages;
  assert.doesNotMatch(ai.getCurrentSystemPrompt(messages), /<freehand>/);
  const result = messages.find(message => message.toolCallId === "off");
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /unavailable/);
  assert.ok(!existsSync(join(isolated.agentDir, "freehand-memory")));
}, { config: { defaultMode: "off" } });

withSession("native Pi read and edit can manage history with bash deselected", async ({ session, pi, requests, script }) => {
  pi.setActiveTools(["read", "edit"]);
  script(() => ({ text: retained }));
  await session.prompt("Keep this evidence");
  script((request, n) => {
    const path = transcriptPath(request);
    assert.ok(path);
    if (n === 2) return { calls: [{ type: "toolCall", id: "read-file", name: "read", arguments: { path } }] };
    if (n === 3) {
      const lines = readFileSync(path, "utf8").trimEnd().split("\n");
      const { scope } = JSON.parse(lines[0]);
      const target = lines.map(JSON.parse).find(row => row.preview === retained);
      const proposal = JSON.stringify({ type: "proposal", id: "native-edit", scope, edits: [{ id: target.id, rev: target.rev, op: "replace", text: compacted }] });
      const last = lines.at(-1);
      return { calls: [{ type: "toolCall", id: "append-proposal", name: "edit", arguments: { path, edits: [{ oldText: last, newText: last + "\n" + proposal }] } }] };
    }
    return { text: "Done" };
  });
  await session.prompt("Use the native tools");
  assert.deepEqual(ai.getCurrentTools(requests.at(-1).messages).map(t => t.name).sort(), ["edit", "read"]);
  assert.ok(session.sessionManager.getBranch().some(e => e.type === "context_edit" && JSON.stringify(e.replacement).includes(compacted)));
});

withSession("every two tool rounds prompts once, counting parallel tools together", async ({ session, script, requests }) => {
  script((_request, n) => n <= 3 ? { calls: [bash(`a${n}`, "true"), bash(`b${n}`, "true")] } : { text: "Done" });
  await session.prompt("Use the tools");
  assert.deepEqual(requests.map(r => String(r.messages.at(-1)?.content).includes("what changed over the last 2 tool rounds")), [false, false, true, false]);
  const firstPrompt = ai.getCurrentSystemPrompt(requests[0].messages);
  for (let i = 1; i < requests.length; i++) {
    const previous = requests[i - 1].messages;
    const current = requests[i].messages;
    assert.equal(ai.getCurrentSystemPrompt(current), firstPrompt);
    assert.deepEqual(current.slice(0, previous.length), previous);
    assert.match(current.at(-1).content, /<freehand-state>/);
  }
}, { config: { toolTurnInterval: 2 } });

function shortcutCommand(note) {
  const command = note.match(/Use bash: ([\s\S]*?)\n<\/freehand-state>$/)?.[1];
  assert.ok(command, note);
  return command;
}

const shortcutLog = "yes 'obsolete log line' | head -80";

withSession("the latest tool result can be shortened directly from the frozen state note", async ({ session, requests, script }) => {
  script((request, n) => {
    if (n === 1) return { calls: [bash("read-log", shortcutLog)] };
    if (n === 2) {
      const note = request.messages.at(-1).content;
      assert.match(note, /without rereading the transcript/);
      const command = shortcutCommand(note).replace("SUMMARY", "retained result");
      return { calls: [bash("shorten-log", `${command}\n${shortcutLog}`)] };
    }
    if (n === 3) return { calls: [bash("continue-task", "true")] };
    return { text: "Done" };
  });
  await session.prompt("Complete the task");
  assert.equal(requests.length, 4);
  const results = requests[2].messages.filter(message => message.role === "toolResult");
  assert.equal(results.find(message => message.toolCallId === "read-log").content[0].text, "retained result");
  assert.match(requests[2].messages.at(-1).content, /Freehand edit applied\./);
  assert.doesNotMatch(requests[2].messages.at(-1).content, /Use bash:|what changed over the last tool round/);
  assert.doesNotMatch(ai.getCurrentSystemPrompt(requests[2].messages), /Freehand edit applied/);
  assert.doesNotMatch(requests[3].messages.at(-1).content, /Freehand edit applied|Use bash:/);
  assert.deepEqual(requests[3].messages.slice(0, requests[2].messages.length), requests[2].messages);
  assert.ok(session.sessionManager.getBranch().some(entry => entry.type === "context_edit"));
}, { config: { cadence: "perToolTurn" } });

const bulkyLog = "yes 'obsolete log line for the model cadence hint' | head -200";

withSession("model cadence under context pressure summarizes only the latest bulky result in a tool group", async ({ session, requests, script }) => {
  const summary = "It's safe to retain $(printf literal) and $HOME.";
  script((request, n) => {
    if (n === 1) return { calls: [bash("larger-log", bulkyLog.replace("-200", "-300")), bash("latest-log", bulkyLog)] };
    if (n === 2) {
      const note = request.messages.at(-1).content;
      assert.match(note, /future requests/);
      assert.match(note, /without rereading the transcript/);
      assert.match(note, /Skip the edit if the task is complete/);
      assert.doesNotMatch(note, /omit content|drop|Previous tool result/i);
      assert.ok(transcriptPath(request).includes("'"));
      const command = shortcutCommand(note).replace('"SUMMARY"', () => JSON.stringify(summary));
      return { calls: [bash("shorten-log", command)] };
    }
    return { text: "Done" };
  });
  await session.prompt("Complete the task");
  assert.equal(requests.length, 3);
  const results = requests[2].messages.filter(message => message.role === "toolResult");
  assert.deepEqual(results.find(m => m.toolCallId === "larger-log"), requests[1].messages.find(m => m.toolCallId === "larger-log"));
  assert.equal(results.find(m => m.toolCallId === "latest-log").content[0].text, summary);
  assert.match(requests[2].messages.at(-1).content, /Freehand edit applied\./);
  assert.doesNotMatch(requests[2].messages.at(-1).content, /Use bash:/);
  const branch = session.sessionManager.getBranch();
  const latest = branch.find(e => e.message?.toolCallId === "latest-log");
  assert.deepEqual(branch.filter(e => e.type === "context_edit").map(e => e.targetId), [latest.id]);
}, { prefix: "amox-freehand-user's dir-", halfFull: true });

withSession("deselecting the structured tool retires its frozen shortcut", async ({ session, pi, requests, script }) => {
  pi.setActiveTools(["bash", "freehand_edit"]);
  script((_request, n) => n === 1 ? { calls: [bash("latest-log", bulkyLog)] } : { text: "Done" });
  await session.prompt("Read the log");
  assert.match(requests[1].messages.at(-1).content, /call freehand_edit/);
  pi.setActiveTools(["bash"]);
  await session.prompt("Continue the task");
  assert.ok(transcriptPath(requests[2]));
  assert.ok(!requests[2].messages.some(m => m.role === "user" && String(m.content).includes("call freehand_edit")));
}, { halfFull: true });

withSession("model cadence keeps a bulky result silent at low context usage", async ({ session, requests, script }) => {
  script((_request, n) => n === 1 ? { calls: [bash("latest-log", bulkyLog)] } : { text: "Done" });
  await session.prompt("Read the log");
  assert.equal(requests.length, 2);
  assert.ok(transcriptPath(requests[1]));
  assert.equal(requests[1].messages.at(-1).toolCallId, "latest-log");
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /<freehand-state>|Use bash:/);
});

withSession("model cadence keeps a small latest tool result silent even after a bulky sibling", async ({ session, requests, script }) => {
  script((_request, n) => n === 1 ? { calls: [bash("larger-log", bulkyLog), bash("small-result", "printf 'tiny output'")] } : { text: "Done" });
  await session.prompt("Small task");
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /<freehand-state>|Use bash:/);
}, { halfFull: true });

withSession("switching branches hides shortcuts targeting the previous transcript", async ({ session, requests, script }) => {
  script((_request, n) => n === 1 || n === 3
    ? { calls: [bash(`read-log-${n}`, shortcutLog)] }
    : { text: "Done" });
  await session.prompt("Read the log on the first branch");
  const mainPath = transcriptPath(requests[1]);
  assert.ok(requests[1].messages.at(-1).content.includes(mainPath));
  const sharedResult = session.sessionManager.getBranch().find(entry => entry.message?.toolCallId === "read-log-1");
  assert.ok(sharedResult);
  await session.navigateTree(sharedResult.id);
  await session.prompt("Read another log on the alternate branch");
  const branchPath = transcriptPath(requests[3]);
  assert.ok(branchPath);
  assert.notEqual(branchPath, mainPath);
  assert.ok(requests[3].messages.at(-1).content.includes(branchPath));
  for (const request of requests.slice(2)) {
    assert.equal(JSON.stringify(request.messages).includes(mainPath), false);
  }
}, { config: { cadence: "perToolTurn" } });

withSession("reports a rejected range once with its reason", async ({ session, requests, script }) => {
  script((request, n) => {
    if (n === 1) return { calls: [bash("read-log", shortcutLog)] };
    if (n === 2) {
      const command = shortcutCommand(request.messages.at(-1).content);
      return { calls: [bash("stale-proposal", command.replace(/"view":"[a-f0-9-]+"/, '"view":"stale"'))] };
    }
    if (n === 3) return { calls: [bash("continue-task", "true")] };
    return { text: "Done" };
  });
  await session.prompt("Complete the task");
  assert.equal(requests.length, 4);
  assert.match(requests[2].messages.at(-1).content, /Freehand edit rejected\. Stale Freehand view/);
  assert.doesNotMatch(requests[2].messages.at(-1).content, /Use bash:|what changed over the last tool round/);
  assert.doesNotMatch(requests[3].messages.at(-1).content, /Freehand edit rejected/);
  assert.ok(!session.sessionManager.getBranch().some(entry => entry.type === "context_edit"));
}, { config: { cadence: "perToolTurn" } });

withSession("default cadence exposes editing without a note even above the review threshold", async ({ session, requests, script }) => {
  script((_request, n) => n === 1 ? { calls: [bash("read-log", shortcutLog)] } : { text: "Done" });
  await session.prompt("Read the log");
  assert.equal(requests.length, 2);
  assert.ok(transcriptPath(requests[1]));
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /<freehand-state>|<freehand-target-review>/);
}, { config: { thresholdTokens: 10, targetTokens: 5 } });

withSession("reports a receipt created on the first request after resume", async ({ session, requests, resume }) => {
  await session.prompt("First request");
  const path = transcriptPath(requests[0]);
  appendFileSync(path, '{"view":"stale","replaces":[1,1]}\n');
  const reopened = await resume();
  await reopened.prompt("Second request");
  assert.match(requests[1].messages.at(-1).content, /Freehand edit rejected\. Stale Freehand view/);
  await reopened.prompt("Third request");
  assert.doesNotMatch(JSON.stringify(requests[2].messages.at(-1).content), /Freehand edit rejected/);
}, { persistent: true });

withSession("threshold asks once above the fixed limit, without a call of its own", async ({ session, requests }) => {
  await session.prompt("First");
  await session.prompt("Second");
  await session.prompt("Third");
  await session.prompt("Fourth");
  assert.equal(requests.length, 4);
  const prompted = requests.filter(request => String(request.messages.at(-1)?.content).includes("Review the full transcript for room to continue"));
  assert.equal(prompted.length, 1);
}, { config: { cadence: "threshold", thresholdTokens: 10 } });

withSession("when both reviews are due the full review wins and resets the tool interval", async ({ session, requests, script }) => {
  script((_request, n) => n <= 3 ? { calls: [bash(`r${n}`, "true")] } : { text: "Done" });
  await session.prompt("Use the tools");
  const prompts = requests.map(r => String(r.messages.at(-1)?.content));
  const full = prompts.findIndex(prompt => prompt.includes("Review the full transcript for room to continue"));
  assert.ok(full >= 0 && full < prompts.length - 1);
  assert.doesNotMatch(prompts[full], /what changed over the last tool round/);
  assert.match(prompts[full + 1], /what changed over the last tool round/);
}, { config: { cadence: "either", thresholdTokens: 10, toolTurnInterval: 1 } });

const targetPrompt = request => ai.getCurrentSystemPrompt(request.messages);
const targetConfig = { cadence: "either", thresholdTokens: 5000, targetTokens: 3300, toolTurnInterval: 1 };
const largeEvidence = "obsolete log output ".repeat(1050);
const bigToolRound = () => ({ calls: [bash("research", "yes 'obsolete log output' | head -1050")] });

function targetedProposal(request, op, text) {
  const prompt = targetPrompt(request);
  assert.match(prompt, /<freehand-target-review>/);
  const scope = prompt.match(/^Scope: (.+)$/m)?.[1];
  const rows = JSON.parse(prompt.match(/^Editable entries: (.+)$/m)[1]);
  const row = rows.find(row => row.role === "toolResult" && row.preview?.includes("obsolete log output"));
  assert.ok(row, JSON.stringify(rows));
  return JSON.stringify({ type: "proposal", id: "target-summary", scope,
    edits: [{ id: row.id, rev: row.rev, op, text }] });
}

withSession("Pi 1.8 faux provider sees one dedicated review when both cadences are due, then resumes below target", async ({ session, requests, script, notices }) => {
  script((request, n) => {
    if (n === 1) return bigToolRound();
    if (n === 2) return { text: targetedProposal(request, "summary", "Decision: keep sample ID 31 and finish the analysis.") };
    return { text: "Task complete" };
  });
  await session.prompt("Analyze sample ID 31 and finish the task");
  assert.equal(requests.length, 3, notices.join("\n"));
  const [, review, resumed] = requests;
  assert.equal(review.model.provider, "freehand-faux");
  assert.equal(review.model.id, primary);
  assert.match(targetPrompt(review), /5000-token threshold.*strictly below 3300 estimated tokens/);
  assert.match(targetPrompt(review), /write a compact overview yourself/);
  assert.doesNotMatch(targetPrompt(review), /what changed over the last tool round/);
  assert.doesNotMatch(targetPrompt(resumed), /freehand-target-review|what changed over the last tool round/);
  assert.match(JSON.stringify(resumed.messages), /Analyze sample ID 31 and finish the task/);
  assert.match(JSON.stringify(resumed.messages), /Decision: keep sample ID 31 and finish the analysis/);
  assert.doesNotMatch(JSON.stringify(resumed.messages), /target-summary/);
  assert.ok(resumed.messages.reduce((sum, message) => sum + host.estimateTokens(message), 0) < targetConfig.targetTokens);
  assert.ok(ai.getCurrentTools(resumed.messages).some(tool => tool.name === "bash"));
  assert.match(targetPrompt(resumed), /Extension section marker/);
  const branch = session.sessionManager.getBranch();
  assert.ok(branch.some(entry => entry.type === "context_edit" && entry.replacement?.content?.[0]?.text?.startsWith("Decision:")));
  assert.ok(branch.some(entry => entry.message?.role === "toolResult" && entry.message.content[0].text.includes("obsolete log output")));
  assert.ok(branch.some(entry => entry.customType === "other-extension"));
  assert.ok(!branch.some(entry => entry.type === "compaction"));
}, { faux: true, config: targetConfig });

for (const scenario of [
  { name: "no progress", notice: /No effective reduction/, text: () => "KEEP" },
  { name: "insufficient reduction", notice: /target is still unmet/, text: r => targetedProposal(r, "replace", largeEvidence.slice(0, 16000)), edited: true },
  { name: "fixed input", notice: /Fixed input alone/, text: () => "KEEP", targetTokens: 100 },
  { name: "declined approval", notice: /proposal was not approved/, text: r => targetedProposal(r, "replace", "short evidence"), ask: true },
]) {
  withSession("Pi faux provider stops after one targeted review for " + scenario.name, async ({ session, requests, notices, script }) => {
    script((request, n) => n === 1 ? bigToolRound() : { text: scenario.text(request) });
    await session.prompt("Finish the task after using the logs");
    assert.equal(requests.length, 2, notices.join("\n"));
    assert.match(targetPrompt(requests[1]), /freehand-target-review/);
    assert.match(notices.join("\n"), scenario.notice);
    assert.doesNotMatch(notices.join("\n"), /target met/i);
    const branch = session.sessionManager.getBranch();
    assert.equal(branch.some(entry => entry.type === "context_edit" && entry.replacement !== null), !!scenario.edited);
    assert.ok(!branch.some(entry => entry.type === "compaction"));
    if (scenario.ask) {
      const header = JSON.parse(readFileSync(transcriptPath(requests[1]), "utf8").split("\n")[0]);
      assert.equal(header.pending, "target-summary");
    }
  }, { faux: true, mode: scenario.ask ? "tui" : "print", config: { ...targetConfig,
    ...(scenario.ask ? { defaultMode: "ask" } : {}), ...(scenario.targetTokens ? { targetTokens: scenario.targetTokens } : {}),
  } });
}

const lateSystemText = "Additional goal instructions. ".repeat(700);
withSession("target notice scopes the estimate when a later system hook expands the resumed request", async ({ session, requests, script, notices }) => {
  script((request, n) => n === 1 ? bigToolRound() : n === 2
    ? { text: targetedProposal(request, "replace", "Retained evidence") }
    : { text: "Done" });
  await session.prompt("Finish the task");
  assert.equal(requests.length, 3);
  assert.doesNotMatch(targetPrompt(requests[1]), /Additional goal instructions/);
  const resumed = requests[2].messages;
  const [head, ...rest] = resumed;
  assert.equal(head.sections.goal, lateSystemText);
  const { goal, ...originalSections } = head.sections;
  const estimatedTokens = messages => messages.reduce((sum, message) => sum + host.estimateTokens(message), 0);
  assert.ok(estimatedTokens([{ ...head, sections: originalSections }, ...rest]) < targetConfig.targetTokens);
  assert.ok(estimatedTokens(resumed) > targetConfig.targetTokens);
  const status = notices.find(notice => notice.startsWith("Freehand estimates "));
  assert.match(status, /from the context visible to its hook/);
  assert.match(status, /Later extensions can change the request/);
  assert.doesNotMatch(notices.join("\n"), /target met/i);
}, { faux: true, lateSystemText, config: targetConfig });

withSession("Pi faux provider resumes only after ask approval and uses the approved text", async ({ session, requests, script, review }) => {
  const choices = [0, "Shorten with editable replacement", "Apply review choices"];
  review((_title, options) => {
    const choice = choices.shift();
    return typeof choice === "number" ? options[choice] : choice;
  });
  script((request, n) => n === 1 ? bigToolRound() : n === 2
    ? { text: targetedProposal(request, "replace", "Approved evidence") }
    : { text: "Done" });
  await session.prompt("Finish the task with the retained evidence");
  assert.equal(choices.length, 0);
  assert.equal(requests.length, 3);
  assert.match(JSON.stringify(requests[2].messages), /Approved evidence/);
}, { faux: true, mode: "tui", config: { ...targetConfig, defaultMode: "ask" } });

withSession("targeted maintenance blocks task tools and does not request another response", async ({ session, isolated, requests, script, notices }) => {
  const marker = join(isolated.cwd, "unexpected-tool-execution");
  script((_request, n) => n === 1 ? bigToolRound() : { calls: [bash("unexpected", "touch unexpected-tool-execution")] });
  await session.prompt("Finish the task");
  assert.equal(requests.length, 2, notices.join("\n"));
  assert.equal(existsSync(marker), false);
  assert.match(notices.join("\n"), /did not finish a text-only Freehand proposal/);
}, { faux: true, config: targetConfig });

withSession("a forced system prompt takes precedence over targeted review", async ({ session, requests, script }) => {
  script((_request, n) => n === 1 ? bigToolRound() : { text: "Task complete" });
  await session.prompt("Finish the task");
  assert.equal(requests.length, 2);
  assert.equal(targetPrompt(requests[1]), "Exact prompt from another extension");
}, { faux: true, forcePrompt: true, config: targetConfig });

withSession("selects from ctx.model and leaves accepted history in Pi", async ({ session, script, requests, modelRuntime }) => {
  script((_req, n) => ({ text: n === 1 ? retained : "Done" }));
  await session.prompt("First");
  script((request, n) => n === 2 ? { calls: [writeProposal(request)] } : { text: "Done" });
  await session.prompt("Shorten older evidence");
  await session.setModel(modelRuntime.getModel("openai", alternate));
  await session.prompt("Model with Freehand off");
  assert.equal(requests.at(-1).model.id, alternate);
  assert.equal(transcriptPath(requests.at(-1)), undefined);
  assert.match(JSON.stringify(requests.at(-1).messages), /short evidence/);
  await session.setModel(modelRuntime.getModel("openai", primary));
  await session.prompt("Model with Freehand on");
  assert.ok(transcriptPath(requests.at(-1)));
}, { config: { defaultMode: "off", rules: [{ match: `openai/${primary}`, mode: "on" }] } });

withSession("ask proposals survive model changes, disabled mode and session resume until explicit approval", async ({ session, requests, script, review, modelRuntime, resume }) => {
  script((_request, n) => ({ text: n === 1 ? retained : "Done" }));
  await session.prompt("First");
  let reviewed = 0;
  review(async () => {
    reviewed++;
    await session.setModel(modelRuntime.getModel("openai", alternate));
    return undefined;
  });
  script((request, n) => n === 2 ? { calls: [writeProposal(request)] } : { text: "Done" });
  await session.prompt("Propose an edit while in ask mode");
  assert.equal(reviewed, 1);
  assert.equal(requests.at(-1).model.id, alternate);
  assert.ok(!session.sessionManager.getBranch().some(entry => entry.type === "context_edit"));
  const onRequest = requests.at(-1);
  assert.match(JSON.stringify(onRequest.messages), /source evidence from the first turn/);
  const path = transcriptPath(onRequest);
  const assertPending = () => assert.equal(JSON.parse(readFileSync(path, "utf8").split("\n")[0]).pending, "shorten-evidence");
  assertPending();
  review(() => undefined);
  const requestsBeforeRecovery = requests.length;
  await session.prompt("/freehand-recover");
  assert.equal(requests.length, requestsBeforeRecovery);
  assertPending();
  assert.equal(JSON.parse(readFileSync(path, "utf8").split("\n")[0]).recovering, undefined);
  await session.prompt("/freehand off");
  await session.prompt("Off model follow-up");
  assert.equal(transcriptPath(requests.at(-1)), undefined);
  assertPending();
  session = await resume();
  await session.prompt("Resumed model follow-up");
  assertPending();
  assert.ok(!session.sessionManager.getBranch().some(entry => entry.type === "context_edit"));
  const choices = [0, "Shorten with editable replacement", "Apply review choices"];
  review((_title, options) => { const choice = choices.shift(); return typeof choice === "number" ? options[choice] : choice; });
  await session.prompt("/freehand review");
  assert.equal(choices.length, 0);
  await session.prompt("Use explicitly approved edit");
  assert.ok(session.sessionManager.getBranch().some(entry => entry.type === "context_edit" && entry.replacement?.content?.[0]?.text === compacted));
}, { mode: "tui", persistent: true, config: { defaultMode: "on", rules: [{ match: `openai/${primary}`, mode: "ask" }] } });

withSession("ask review restores an omitted user message with its original image", async ({ session, requests, script, review, notices }) => {
  const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR2kAAAAASUVORK5CYII=" };
  const originalId = session.sessionManager.appendMessage({ role: "user", timestamp: Date.now(),
    content: [{ type: "text", text: "Original image" }, image] });
  await session.prompt("Establish current context");
  const original = session.sessionManager.getEntry(originalId);
  const persistedImage = original.message.content.find(block => block.type === "image");
  assert.deepEqual(persistedImage, image);
  const propose = (request, op) => {
    const path = transcriptPath(request);
    const [header, ...rows] = readFileSync(path, "utf8").trimEnd().split("\n").map(JSON.parse);
    const row = rows.find(row => row.id === original.id);
    assert.equal(row.state, op === "restore" ? "dropped" : "visible");
    const line = JSON.stringify({ type: "proposal", id: `${op}-image`, scope: header.scope,
      edits: [{ id: row.id, rev: row.rev, op }] });
    return bash(`${op}-image`, `printf '%s\\n' '${line}' >> '${path}'`);
  };
  function choose(action) {
    let selections = 0;
    review((_title, choices) => {
      selections++;
      if (selections === 1) return choices[0];
      if (selections === 3) return "Apply review choices";
      assert.ok(choices.includes(action));
      if (action === "Restore original") {
        assert.ok(choices.includes("Skip restore"));
        assert.ok(!choices.includes("Shorten with editable replacement"));
      }
      return action;
    });
  }
  choose("Drop from context");
  script((request, n) => n === 2 ? { calls: [propose(request, "drop")] } : { text: "Done" });
  await session.prompt("Omit earlier image");
  assert.equal(requests.length, 3);
  assert.ok(session.sessionManager.getBranch().some(entry => entry.type === "context_edit" && entry.targetId === originalId && entry.replacement === null), notices.join("\n"));
  assert.ok(!requests.at(-1).messages.some(message => Array.isArray(message.content) && message.content.some(block => block.type === "image")));
  choose("Restore original");
  script((request, n) => n === 4 ? { calls: [propose(request, "restore")] } : { text: "Done" });
  await session.prompt("Recall earlier image");
  assert.equal(requests.length, 5);
  const restored = requests.at(-1).messages.flatMap(message => Array.isArray(message.content) ? message.content : []).find(block => block.type === "image");
  assert.deepEqual(restored, persistedImage);
  const edits = session.sessionManager.getBranch().filter(entry => entry.type === "context_edit" && entry.targetId === original.id);
  assert.equal(edits.length, 2);
  assert.equal(edits[0].replacement, null);
  assert.deepEqual(edits[1].replacement.content, original.message.content);
}, { mode: "tui", config: { defaultMode: "ask" } });

for (const [name, options] of [["disabled", { config: { defaultMode: "off" } }], ["ask without TUI", { config: { defaultMode: "ask" } }], ["delegated child", { child: true }]]) {
  withSession(`${name} does not add model guidance or write memory`, async ({ session, requests, isolated }) => {
    await session.prompt("One call");
    assert.equal(requests.length, 1);
    assert.equal(transcriptPath(requests[0]), undefined);
    assert.ok(!existsSync(join(isolated.agentDir, "freehand-memory")));
  }, options);
}

withSession("active Freehand cancels Pi threshold compaction between tool turns", async ({ session, requests, script }) => {
  const reasons = [];
  session.subscribe(event => { if (event.type === "compaction_start") reasons.push(event.reason); });
  script((_request, n) => n === 2 ? { calls: [bash("threshold-result", "printf 'context evidence'")] } : { text: "Done" });
  await session.prompt("First span " + "context ".repeat(90));
  await session.prompt("Second span " + "context ".repeat(90));
  assert.equal(requests.length, 3);
  assert.ok(reasons.includes("threshold"));
  assert.ok(!session.sessionManager.getBranch().some(entry => entry.type === "compaction"));
  assert.match(JSON.stringify(requests.at(-1).messages), /context evidence/);
}, { reserveTokens: 128_000 });

withSession("local recovery applies a shell edit before the next provider request without compaction", async ({ session, script, requests, notices }) => {
  script((_request, n) => n === 1 ? { text: retained } : { error: "maximum context length exceeded" });
  await session.prompt("First");
  await session.prompt("An overflowing request");
  assert.equal(requests.length, 2);
  const branch = session.sessionManager.getBranch();
  const failed = branch.find(entry => entry.message?.stopReason === "error");
  assert.ok(failed);
  assert.ok(branch.some(entry => entry.type === "context_edit" && entry.targetId === failed.id && entry.replacement === null));
  assert.ok(!branch.some(entry => entry.type === "compaction"));
  await session.prompt("/freehand-tidy");
  await session.waitForIdle();
  assert.equal(requests.length, 2);
  const path = transcriptPath(requests[1]);
  assert.ok(notices.some(notice => notice?.includes(path) && notice.includes("/freehand-recover")));
  const [header, ...rows] = readFileSync(path, "utf8").trimEnd().split("\n").map(JSON.parse);
  const entry = rows.find(row => row.preview === retained);
  const proposal = { type: "proposal", id: "human-recovery", scope: header.scope,
    edits: [{ id: entry.id, rev: entry.rev, op: "replace", text: compacted }] };
  writeFileSync(path, `${JSON.stringify(proposal)}\n`, { flag: "a" });
  await session.prompt("/freehand-recover");
  assert.equal(requests.length, 2);
  assert.ok(notices.some(notice => notice?.includes("recovery is ready")), notices.join("\n"));
  await session.prompt("Still too large on the first retry");
  assert.equal(requests.length, 3);
  const retriedRows = readFileSync(path, "utf8").trimEnd().split("\n").map(JSON.parse);
  assert.ok(retriedRows.some(row => row.status === "rejected" && row.reason?.includes("still exceeded")));
  const shorter = { ...proposal, id: "second-human-recovery" };
  writeFileSync(path, `${JSON.stringify(shorter)}\n`, { flag: "a" });
  await session.prompt("/freehand-recover");
  assert.equal(requests.length, 3);
  script(request => {
    const context = JSON.stringify(request.messages);
    return context.includes(retained) || !context.includes(compacted)
      ? { error: "maximum context length exceeded" } : { text: "Recovered" };
  });
  await session.prompt("Retry original request");
  assert.equal(requests.length, 4);
  assert.equal(session.messages.at(-1).stopReason, "stop", notices.join("\n"));
  const recoveredBranch = session.sessionManager.getBranch();
  assert.ok(recoveredBranch.some(entry => entry.type === "context_edit" && entry.targetId === proposal.edits[0].id));
  assert.ok(!recoveredBranch.some(entry => entry.type === "compaction"));
});

withSession("explicit tidy and a prepared manual compaction use the selected task model", async ({ session, script, requests }) => {
  script((_request, n) => ({ text: "Long preexisting content ".repeat(n === 3 ? 1 : 100) }));
  await session.prompt("/freehand-tidy selected focus");
  await session.waitForIdle();
  assert.match(JSON.stringify(requests.at(-1).messages), /selected focus/);
  await session.prompt("Add another span before compacting " + "context ".repeat(80));
  await assert.rejects(session.compact("retain sample ID"), /Compaction cancelled/);
  await session.waitForIdle();
  assert.equal(requests.length, 3);
  assert.match(JSON.stringify(requests.at(-1).messages), /retain sample ID/);
  assert.equal(requests.at(-1).model.id, primary);
});

if (process.env.PI_FREEHAND_AUTORESEARCH) {
  withSession("installed Autoresearch owns active compaction and Freehand resumes on pause", async ({ session, requests }) => {
    await session.prompt("Seed one interactive experiment task " + "context ".repeat(100));
    assert.ok(requests.length >= 1);
    assert.equal(transcriptPath(requests[0]), undefined);
    assert.match(ai.getCurrentSystemPrompt(requests[0].messages), /Autoresearch Mode \(ACTIVE\)/);
    await session.prompt("Another span " + "context ".repeat(100));
    const count = requests.length;
    const compacted = await session.compact("Autoresearch owns compaction");
    assert.match(compacted.summary, /autoresearch/i);
    assert.equal(requests.length, count);
    await session.prompt("A task while Autoresearch is paused");
    assert.ok(transcriptPath(requests.at(-1)), JSON.stringify({ tools: session.getActiveToolNames(), entries: session.sessionManager.getEntries().filter(entry => entry.type === "custom") }, null, 2) + "\n" + ai.getCurrentSystemPrompt(requests.at(-1).messages));
  }, { autoresearch: process.env.PI_FREEHAND_AUTORESEARCH });
}
