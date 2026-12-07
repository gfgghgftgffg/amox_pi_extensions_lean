import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
    const isolated = createIsolatedEnvironment({ prefix: "amox-freehand-host-" });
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
      const model = modelRuntime.getModel("openai", options.model ?? primary);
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
          });
          api.on("context", event => ({ messages: event.messages.filter(message => message.customType !== "goal-child-sentinel") }));
          api.on("turn_end", event => event.toolResults.length && ({ entries: [...event.entries, {
            type: "custom", customType: "other-extension", data: { ids: event.toolResultEntryIds },
          }] }));
        }],
      });
      const streamFunction = (model, context) => {
        const request = { model, messages: structuredClone(context.messages) };
        requests.push(request);
        const result = respond(request, requests.length);
        const message = {
          role: "assistant", api: model.api, provider: model.provider, model: model.id,
          content: result.calls ?? (result.text ? [{ type: "text", text: result.text }] : []),
          stopReason: result.error ? "error" : result.calls ? "toolUse" : "stop",
          errorMessage: result.error, timestamp: Date.now(), usage: {
            input: 200, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 210,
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
        session.agent.streamFunction = streamFunction;
        await session.bindExtensions({ mode: options.mode ?? "print", uiContext, onError: error => notices.push(error.error) });
        return session;
      }
      modelRuntime.streamSimple = streamFunction;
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
  script((request, n) => n === 2 ? { calls: [writeProposal(request), bash("parallel", "printf 'parallel evidence'")] } : { text: "Done" });
  await session.prompt("Use the evidence");
  assert.equal(requests.length, 3);
  const prompt = ai.getCurrentSystemPrompt(requests[1].messages);
  assert.match(prompt, /Custom prefix marker/);
  assert.match(prompt, /Local project guide marker/);
  assert.match(prompt, /Skill catalog marker/);
  assert.match(prompt, /Extension section marker/);
  assert.match(prompt, /<freehand>/);
  assert.match(prompt, /ctx=.*elapsed=/);
  assert.ok(ai.getCurrentTools(requests[1].messages).some(tool => tool.name === "bash"));
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /hidden goal audit/);
  assert.match(JSON.stringify(requests[2].messages), /short evidence/);
  assert.match(JSON.stringify(requests[2].messages), /parallel evidence/);
  assert.match(ai.getCurrentSystemPrompt(requests[2].messages), /what changed over the last tool round/);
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
  for (const text of ["Local project guide marker", "Skill catalog marker", "Extension section marker", "Extension rule marker", "editable history is in the transcript.jsonl", "reduce context overhead and stay focused", "may keep all of it", '"type":"proposal"']) {
    assert.ok(prompt.includes(text), text);
  }
  assert.ok(ai.getCurrentTools(messages).some(tool => tool.name === "bash"));
}, { stockPrompt: true });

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
  assert.deepEqual(requests.map(r => ai.getCurrentSystemPrompt(r.messages).includes("what changed over the last 2 tool rounds")), [false, false, true, false]);
}, { config: { toolTurnInterval: 2 } });

withSession("threshold asks once above the fixed limit, without a call of its own", async ({ session, requests }) => {
  await session.prompt("First");
  await session.prompt("Second");
  await session.prompt("Third");
  await session.prompt("Fourth");
  assert.equal(requests.length, 4);
  const prompted = requests.filter(request => ai.getCurrentSystemPrompt(request.messages).includes("Review the full transcript for room to continue"));
  assert.equal(prompted.length, 1);
}, { config: { cadence: "threshold", thresholdTokens: 10 } });

withSession("when both reviews are due the full review wins and resets the tool interval", async ({ session, requests, script }) => {
  script((_request, n) => n <= 3 ? { calls: [bash(`r${n}`, "true")] } : { text: "Done" });
  await session.prompt("Use the tools");
  const prompts = requests.map(r => ai.getCurrentSystemPrompt(r.messages));
  const full = prompts.findIndex(prompt => prompt.includes("Review the full transcript for room to continue"));
  assert.ok(full >= 0 && full < prompts.length - 1);
  assert.doesNotMatch(prompts[full], /what changed over the last tool round/);
  assert.match(prompts[full + 1], /what changed over the last tool round/);
}, { config: { cadence: "either", thresholdTokens: 10, toolTurnInterval: 1 } });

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
