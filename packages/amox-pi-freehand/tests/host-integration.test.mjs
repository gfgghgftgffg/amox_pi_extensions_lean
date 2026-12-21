import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";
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
        compaction: { enabled: options.autoCompact ?? true, keepRecentTokens: 32, reserveTokens: options.reserveTokens ?? 16_384 },
        ...(options.retry ? { retry: options.retry } : {}),
      });
      const modelRuntime = await host.ModelRuntime.create({
        modelsPath: join(isolated.agentDir, "models.json"), refreshOnCreate: false, allowModelNetwork: false,
      });
      await modelRuntime.setRuntimeApiKey("openai", "isolated-test-key");
      const faux = options.faux ? ai.fauxProvider({ provider: "freehand-faux", models: [{ id: primary }], tokensPerSecond: 0 }) : undefined;
      if (faux) modelRuntime.registerNativeProvider(faux.provider);
      const model = faux?.getModel() ?? modelRuntime.getModel("openai", options.model ?? primary);
      assert.ok(model);
      const lastFactory = options.freehandLast ? (await createJiti(import.meta.url).import(extension)).default : undefined;
      const resourceLoader = new host.DefaultResourceLoader({
        cwd: isolated.cwd, agentDir: isolated.agentDir, settingsManager, noExtensions: true,
        systemPrompt: options.stockPrompt ? undefined : "Custom prefix marker", additionalSkillPaths: [skillDir],
        additionalExtensionPaths: [...(lastFactory ? [] : [extension]), ...(options.autoresearch ? [options.autoresearch] : [])],
        extensionFactories: [(api) => {
          pi = api;
          if (options.compactor) api.on("session_before_compact", options.compactor);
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
        }, ...(lastFactory ? [lastFactory] : [])],
      });
      const streamFunction = (model, context) => {
        const request = { model, messages: structuredClone(context.messages) };
        requests.push(request);
        const result = respond(request, requests.length);
        const input = result.usagePercent !== undefined ? Math.ceil(model.contextWindow * result.usagePercent / 100)
          : options.halfFull ? Math.ceil(model.contextWindow / 2) : 200;
        const message = {
          role: "assistant", api: model.api, provider: model.provider, model: result.physicalModel ?? model.id,
          content: result.calls ?? (result.text ? [{ type: "text", text: result.text }] : []),
          stopReason: result.stopReason ?? (result.error ? "error" : result.calls ? "toolUse" : "stop"),
          errorMessage: result.error, timestamp: Date.now(), usage: {
            input, output: result.output ?? 10, cacheRead: 0, cacheWrite: 0, totalTokens: input + (result.output ?? 10),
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
        setWidget: () => {},
      };
      async function openSession(sessionManager, reason = "startup") {
        await resourceLoader.reload();
        assert.deepEqual(resourceLoader.getExtensions().errors, []);
        ({ session } = await host.createAgentSession({
          cwd: isolated.cwd, agentDir: isolated.agentDir, modelRuntime, settingsManager,
          model: options.contextWindow ? { ...model, contextWindow: options.contextWindow } : model,
          resourceLoader, sessionManager, sessionStartEvent: { type: "session_start", reason },
        }));
        if (!faux) session.agent.streamFunction = streamFunction;
        await session.bindExtensions({ mode: options.mode ?? "print", uiContext, onError: error => notices.push(error.error) });
        return session;
      }
      if (faux) {
        faux.setResponses(Array.from({ length: 12 }, () => async (context, options, _state, model) => {
          // A local provider transport using Pi's actual before_provider_request chain.
          const payload = { messages: structuredClone(context.messages) };
          const outbound = await options.onPayload?.(payload, model) ?? payload;
          const request = { model, messages: outbound.messages };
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
  const index = readFileSync(transcriptPath(requests[1]), "utf8");
  assert.doesNotMatch(index, /hidden goal audit/);
  const hidden = index.trim().split("\n").map(JSON.parse).find(row => row.role === "custom_message");
  assert.equal(hidden.original, undefined);
  assert.equal(hidden.state, "protected");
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

withSession("Freehand extends the stock Pi prompt with its editing protocol", async ({ session, requests }) => {
  await session.prompt("Normal task");
  const messages = requests[0].messages;
  const prompt = ai.getCurrentSystemPrompt(messages);
  assert.match(prompt, /^You are a coding assistant running inside pi/);
  assert.match(prompt, /<tools>[\s\S]*?- bash:/);
  assert.match(prompt, /<rules>[\s\S]*?Extension rule marker/);
  assert.match(prompt, /<docs>\nPi documentation/);
  assert.equal(prompt.split("Extension rule marker").length - 1, 1);
  for (const text of ["Local project guide marker", "Skill catalog marker", "Extension section marker", "Prioritize correct, prompt task completion", "Do not inspect the transcript or edit history unless the user or a Freehand review explicitly asks", "Prefer one batch over repeated edits", "context usage and elapsed time", 'copy "view" from line 1', '"replaces"', 'toolResult row number twice']) {
    assert.ok(prompt.includes(text), text);
  }
  const tools = ai.getCurrentTools(messages).map(tool => tool.name);
  assert.ok(tools.includes("bash"));
  assert.ok(!tools.includes("freehand_edit"));
  assert.doesNotMatch(prompt, /freehand_edit|ENTRY_REV/);
  const header = JSON.parse(readFileSync(transcriptPath(requests[0]), "utf8").split("\n")[0]);
  assert.match(header.editHelp, /ENTRY_REV/);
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
      const row = page.rows.find(row => row.role === (scenario === "protected row" ? "custom_message" : "assistant"));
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
    assert.match(ai.getCurrentSystemPrompt(requests[1].messages), /use freehand_edit/i);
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

for (const hook of ["context", "context_with_system", "before_provider_request"]) {
  withSession(`structured inspect and recall cannot expose a user row redacted by ${hook}`, async ({ session, pi, requests, script }) => {
    pi.setActiveTools(["freehand_edit"]);
    const secret = "canonical user evidence withheld from the provider";
    const redact = messages => messages.filter(message => message.role !== "user" || !JSON.stringify(message.content).includes(secret));
    if (hook === "before_provider_request") {
      pi.on(hook, ({ payload }) => ({ ...payload, messages: redact(payload.messages) }));
    } else {
      pi.on(hook, ({ messages }) => ({ messages: redact(messages) }));
    }
    script((request, n) => {
      if (n === 1) return { calls: [freehandCall("page", { action: "inspect" })] };
      if (n === 2) {
        const { rows, scope } = JSON.parse(request.messages.find(m => m.toolCallId === "page").content[0].text);
        return { calls: [freehandCall("original", { action: "recall", scope, id: rows.find(row => row.role === "user").id })] };
      }
      return { text: "Done" };
    });
    await session.prompt(secret);
    assert.equal(requests.length, 3);
    const canonical = session.sessionManager.getBranch().find(e => e.message?.role === "user");
    assert.ok(JSON.stringify(canonical.message.content).includes(secret));
    const inspect = requests[1].messages.find(m => m.toolCallId === "page");
    assert.equal(inspect.isError, false);
    const row = JSON.parse(inspect.content[0].text).rows.find(row => row.id === canonical.id);
    assert.deepEqual(Object.keys(row).sort(), ["id", "n", "rev", "role", "state"]);
    assert.equal(requests[2].messages.find(m => m.toolCallId === "original").isError, true);
    assert.ok(requests.every(request => !JSON.stringify(request.messages).includes(secret)));
  }, { faux: true });
}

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
  assert.ok(!requests[2].messages.some(m => m.role === "user" && String(m.content).includes("Use bash:")));
  assert.doesNotMatch(requests[2].messages.at(-1).content, /Use bash:|what changed over the last tool round/);
  assert.doesNotMatch(ai.getCurrentSystemPrompt(requests[2].messages), /Freehand edit applied/);
  assert.doesNotMatch(requests[3].messages.at(-1).content, /Freehand edit applied|Use bash:/);
  assert.deepEqual(requests[3].messages.slice(0, requests[2].messages.length), requests[2].messages);
  assert.ok(session.sessionManager.getBranch().some(entry => entry.type === "context_edit"));
}, { config: { cadence: "perToolTurn" } });

const bulkyLog = "yes 'obsolete log line for the model cadence hint' | head -200";

withSession("model cadence under context pressure reports the meter without shortcut coaching", async ({ session, requests, script }) => {
  script((_request, n) => n === 1
    ? { calls: [bash("larger-log", bulkyLog.replace("-200", "-300")), bash("latest-log", bulkyLog)], usagePercent: 50 }
    : { text: "Done" });
  await session.prompt("Complete the task");
  assert.equal(requests.length, 2);
  const messages = JSON.stringify(requests[1].messages);
  assert.match(messages, /\[meter\] turn 1 · ctx=\d+\/\d+ tokens/);
  assert.match(requests[1].messages.at(-1).content, /reached 40%.*Optional review.*continue the task/);
  assert.doesNotMatch(messages, /Use bash:|future requests|without rereading the transcript|Skip the edit|Trim obsolete history/);
});

withSession("a delivered tool reminder stays in the cached prefix, not the active tail", async ({ session, requests, script }) => {
  script((_req, n) => n <= 3 ? { calls: [bash("tool-" + n, "printf result")], usagePercent: n === 1 ? 45 : 65 } : { text: "Done" });
  await session.prompt("Keep going");
  assert.equal(requests.length, 4);
  for (const [index, level] of [[1, 40], [2, 60]]) {
    const prefix = requests[index].messages;
    assert.match(prefix.at(-1).content, new RegExp("reached " + level + "%.*only when last"));
    assert.deepEqual(requests[index + 1].messages.slice(0, prefix.length), prefix);
  }
  assert.doesNotMatch(requests[3].messages.at(-1).content, /Freehand review/);
  assert.equal(JSON.stringify(requests[3].messages).match(/Freehand review:/g)?.length, 2);
}, { contextWindow: 100_000 });

withSession("deselecting the structured tool retires its frozen shortcut", async ({ session, pi, requests, script }) => {
  pi.setActiveTools(["bash", "freehand_edit"]);
  script((_request, n) => n === 1 ? { calls: [bash("latest-log", bulkyLog)] } : { text: "Done" });
  await session.prompt("Read the log");
  assert.match(requests[1].messages.at(-1).content, /call freehand_edit/);
  pi.setActiveTools(["bash"]);
  await session.prompt("Continue the task");
  assert.ok(transcriptPath(requests[2]));
  assert.ok(!requests[2].messages.some(m => m.role === "user" && String(m.content).includes("call freehand_edit")));
}, { config: { cadence: "perToolTurn" } });

withSession("model cadence meters each tool round without splitting parallel results or rewriting the frozen prefix", async ({ session, requests, script }) => {
  script((_request, n) => n === 1
    ? { calls: [bash("first-log", "printf 'first result'"), bash("second-log", "printf 'second result'")] }
    : n === 2 ? { calls: [bash("third-log", "printf 'third result'")] } : { text: "Done" });
  await session.prompt("Use the tools");
  assert.equal(requests.length, 3);
  const first = requests[1].messages;
  assert.deepEqual(first.slice(-4).map(message => message.role), ["assistant", "toolResult", "toolResult", "user"]);
  assert.equal(first.at(-2).toolCallId, "second-log");
  assert.match(first.at(-1).content, /<freehand-state>\n\[meter\] turn 1 · ctx=\d+\/\d+ tokens · elapsed=\d+s\n<\/freehand-state>/);
  const second = requests[2].messages;
  assert.deepEqual(second.slice(0, first.length), first);
  assert.match(second.at(-1).content, /\[meter\] turn 2 · ctx=\d+\/\d+ tokens · elapsed=\d+s/);
  assert.equal(JSON.stringify(second).match(/\[meter\]/g)?.length, 2);
  assert.doesNotMatch(JSON.stringify(second), /Use bash:|reached (40|60)%/);
});

withSession("each reminder fires once despite oscillation; only a measured drop below 30% rearms both", async ({ session, requests, script }) => {
  const levels = [30, 40, 35, 40, 60, 45, 60, 30, 40, 60, 29, 40, 20, 65, 45, 60];
  script((_request, n) => ({ text: "Done", usagePercent: levels[n - 1], output: 0 }));
  for (let i = 0; i <= levels.length; i++) await session.prompt("Task " + i);
  assert.equal(requests.length, levels.length + 1);
  const reminders = requests.slice(1).map(req => {
    const matches = [...JSON.stringify(req.messages).matchAll(/reached (40|60)%/g)];
    assert.ok(matches.length <= 1);
    return Number(matches[0]?.[1] ?? 0);
  });
  assert.deepEqual(reminders, [0, 40, 0, 0, 60, 0, 0, 0, 0, 0, 0, 40, 0, 60, 0, 0]);
  assert.match(requests[5].messages.at(-1).content, /batch review is recommended.*below 30%/);
  assert.match(requests[5].messages.at(-1).content, /partial edits.*cached suffix.*extra rounds.*dedicated review can handle this at 75%/);
  assert.doesNotMatch(JSON.stringify(requests), /freehand-target-review/);
}, { contextWindow: 100_000 });

withSession("missing usage cannot rearm an already delivered reminder", async ({ session, requests, script }) => {
  script((_req, n) => ({ text: "Done", usagePercent: [40, 0, 40, 40][n - 1], output: 0 }));
  for (let i = 0; i < 4; i++) await session.prompt("Task " + i);
  assert.equal(JSON.stringify(requests).match(/reached 40%/g)?.length, 1);
});

for (const stopReason of ["stop", "length"]) withSession("virtual model usage below 30%: " + stopReason, async ({ session, requests, script }) => {
  script((_req, n) => ({ text: "Done", usagePercent: n === 2 ? 29 : 41,
    stopReason: n === 2 ? stopReason : "stop", physicalModel: "backend-model" }));
  for (let i = 0; i < 4; i++) await session.prompt("Task " + i);
  assert.equal(JSON.stringify(requests).match(/reached 40%/g)?.length, stopReason === "stop" ? 2 : 1);
}, { autoCompact: false });

withSession("a retried 429 keeps the 40 and 60 pressure reminders until a response succeeds", async ({ session, requests, script }) => {
  script((_request, n) => n === 1 ? { text: retained, usagePercent: 40 }
    : n === 2 || n === 5 ? { error: "429 Too Many Requests" }
      : n === 4 ? { text: "Higher usage", usagePercent: 60 }
        : { text: "Done", usagePercent: n === 6 ? 60 : 40 });
  await session.prompt("First request");
  await session.prompt("Second request");
  await session.prompt("Third request");
  await session.prompt("Fourth request");
  assert.equal(requests.length, 6);
  const [first, retry40, third, fourth, retry60] = requests.slice(1, 6);
  assert.equal(JSON.stringify(first.messages).match(/reached 40%/g)?.length, 1);
  assert.equal(JSON.stringify(retry40.messages).match(/reached 40%/g)?.length, 1);
  assert.doesNotMatch(JSON.stringify(retry40.messages), /reached 60%/);
  assert.doesNotMatch(JSON.stringify(third.messages), /reached (40|60)%/);
  assert.equal(JSON.stringify(fourth.messages).match(/reached 60%/g)?.length, 1);
  assert.doesNotMatch(JSON.stringify(fourth.messages), /reached 40%/);
  assert.equal(JSON.stringify(retry60.messages).match(/reached 60%/g)?.length, 1);
  assert.doesNotMatch(JSON.stringify(retry60.messages), /reached 40%/);
  await session.prompt("Final request");
  assert.equal(requests.length, 7);
  assert.doesNotMatch(JSON.stringify(requests[6].messages), /reached (40|60)%/);
}, { retry: { baseDelayMs: 1, maxRetries: 1 } });

withSession("switching branches hides shortcuts targeting the previous transcript", async ({ session, requests, script }) => {
  script((_request, n) => n === 1 || n === 3
    ? { calls: [bash(`read-log-${n}`, shortcutLog)] }
    : { text: "Done" });
  await session.prompt("Read the log on the first branch");
  const mainPath = transcriptPath(requests[1]);
  const mainInbox = join(dirname(mainPath), "proposals.jsonl");
  assert.ok(requests[1].messages.at(-1).content.includes(mainInbox));
  const sharedResult = session.sessionManager.getBranch().find(entry => entry.message?.toolCallId === "read-log-1");
  assert.ok(sharedResult);
  await session.navigateTree(sharedResult.id);
  await session.prompt("Read another log on the alternate branch");
  const branchPath = transcriptPath(requests[3]);
  assert.ok(branchPath);
  assert.notEqual(branchPath, mainPath);
  assert.ok(requests[3].messages.at(-1).content.includes(join(dirname(branchPath), "proposals.jsonl")));
  for (const request of requests.slice(2)) {
    assert.equal(JSON.stringify(request.messages).includes(mainPath), false);
    assert.equal(JSON.stringify(request.messages).includes(mainInbox), false);
  }
}, { config: { cadence: "perToolTurn" } });

withSession("model cadence does not leak its meter across branches", async ({ session, requests, script }) => {
  script((_request, n) => n === 1 || n === 3
    ? { calls: [bash(`read-log-${n}`, "printf 'branch evidence'")] }
    : { text: "Done" });
  await session.prompt("Read the log on the first branch");
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages.at(-1).content, /\[meter\] turn 1/);
  const sharedResult = session.sessionManager.getBranch().find(entry => entry.message?.toolCallId === "read-log-1");
  assert.ok(sharedResult);
  await session.navigateTree(sharedResult.id);
  await session.prompt("Start the alternate branch");
  assert.equal(requests.length, 4);
  assert.doesNotMatch(JSON.stringify(requests[2].messages), /\[meter\] turn 1/);
  assert.match(requests[3].messages.at(-1).content, /\[meter\] turn 1/);
  assert.equal(JSON.stringify(requests[3].messages).match(/\[meter\]/g)?.length, 1);
});

withSession("a receipt and a pressure crossing share one request", async ({ session, requests, script }) => {
  script((_request, n) => n === 1 ? { text: retained, usagePercent: 50 } : { text: "Done" });
  await session.prompt("First request");
  appendFileSync(transcriptPath(requests[0]), '{"view":"stale","replaces":[1,1]}\n');
  await session.prompt("Second request");
  assert.equal(requests.length, 2);
  const note = requests[1].messages.at(-1).content;
  assert.match(note, /Freehand edit rejected\. .*Stale Freehand view/);
  assert.match(note, /reached 40%/);
  assert.equal(JSON.stringify(requests[1].messages).match(/Freehand edit rejected/g)?.length, 1);
});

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
  assert.match(requests[2].messages.at(-1).content, /Freehand edit rejected\. .*Stale Freehand view/);
  assert.doesNotMatch(requests[2].messages.at(-1).content, /Use bash:|what changed over the last tool round/);
  assert.doesNotMatch(requests[3].messages.at(-1).content, /Freehand edit rejected/);
  assert.ok(!session.sessionManager.getBranch().some(entry => entry.type === "context_edit"));
}, { config: { cadence: "perToolTurn" } });

withSession("model cadence ignores the threshold target and reports the runtime meter", async ({ session, requests, script }) => {
  script((_request, n) => n === 1 ? { calls: [bash("read-log", shortcutLog)] } : { text: "Done" });
  await session.prompt("Read the log");
  assert.equal(requests.length, 2);
  assert.ok(transcriptPath(requests[1]));
  assert.match(requests[1].messages.at(-1).content, /\[meter\] turn 1 · ctx=\d+\/\d+ tokens · elapsed=\d+s/);
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /<freehand-target-review>|Use bash:/);
}, { config: { thresholdTokens: 10, targetTokens: 5 } });

withSession("reports a receipt created on the first request after resume", async ({ session, requests, resume }) => {
  await session.prompt("First request");
  const path = transcriptPath(requests[0]);
  appendFileSync(path, '{"view":"stale","replaces":[1,1]}\n');
  const reopened = await resume();
  await reopened.prompt("Second request");
  assert.match(requests[1].messages.at(-1).content, /Freehand edit rejected\. .*Stale Freehand view/);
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
}, { config: { threshold: true, thresholdTokens: 10 } });

withSession("when both reviews are due the full review wins and resets the tool interval", async ({ session, requests, script }) => {
  script((_request, n) => n <= 3 ? { calls: [bash(`r${n}`, "true")] } : { text: "Done" });
  await session.prompt("Use the tools");
  const prompts = requests.map(r => String(r.messages.at(-1)?.content));
  const full = prompts.findIndex(prompt => prompt.includes("Review the full transcript for room to continue"));
  assert.ok(full >= 0 && full < prompts.length - 1);
  assert.doesNotMatch(prompts[full], /what changed over the last tool round/);
  assert.match(prompts[full + 1], /what changed over the last tool round/);
}, { config: { threshold: true, perToolRun: true, thresholdTokens: 10, toolTurnInterval: 1 } });

function targetPrompt(request) {
  const tail = request.messages.at(-1);
  return tail?.role === "user" && typeof tail.content === "string" && tail.content.startsWith("<freehand-target-review>")
    ? tail.content : ai.getCurrentSystemPrompt(request.messages);
}
const targetConfig = { threshold: true, perToolRun: true, thresholdTokens: 5000, targetTokens: 3300, toolTurnInterval: 1 };
const largeEvidence = "obsolete log output ".repeat(1050);
const bigToolRound = () => ({ calls: [bash("research", "yes 'obsolete log output' | head -1050")] });

function targetedProposal(request, op, text) {
  const prompt = targetPrompt(request);
  assert.match(prompt, /<freehand-target-review>/);
  const scope = prompt.match(/^Scope: (.+)$/m)?.[1];
  const rows = JSON.parse(prompt.match(/^Editable entries: (.+)$/m)[1]);
  assert.ok(rows.every(row => !Object.hasOwn(row, "preview")));
  const row = rows.find(row => row.role === "toolResult");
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

withSession("Pi compacts an overflowing target review and checks the target before resuming", async ({ session, requests, notices, script }) => {
  script((request, n) => {
    if (n === 1) return { text: "Prior context ".repeat(100) };
    if (n === 2) return { ...bigToolRound(), usagePercent: 5 };
    if (n === 3) return { error: "maximum context length exceeded" };
    if (targetPrompt(request).includes("freehand-target-review")) return { text: "KEEP" };
    if (targetPrompt(request).includes("summarization assistant")) return { text: "Oversized compaction summary. ".repeat(700) };
    return { text: "Task resumed" };
  });
  await session.prompt("Gather prior context");
  await session.prompt("Finish the task using the logs");
  await session.waitForIdle();
  assert.match(targetPrompt(requests[2]), /freehand-target-review/);
  assert.ok(session.sessionManager.getBranch().some(entry => entry.type === "compaction"));
  assert.match(targetPrompt(requests.at(-1)), /freehand-target-review/);
  assert.equal(requests.slice(3).filter(r => !targetPrompt(r).includes("summarization assistant")).length, 1);
  assert.match(notices.join("\n"), /Freehand stopped before resuming the task.*strictly below 3300 estimated input tokens/);
}, { config: { ...targetConfig, manageCompaction: false } });

withSession("a completed review above the window allows Pi compaction and rechecks on the next task request", async ({ session, requests, notices, script }) => {
  script((request, n) => {
    if (n === 1) return { text: "Prior context ".repeat(100) };
    if (n === 2) return { ...bigToolRound(), usagePercent: 5 };
    if (n === 3) return { text: "KEEP", usagePercent: 101 };
    if (targetPrompt(request).includes("summarization assistant")) return { text: "Retained evidence ".repeat(1000) };
    return { text: "KEEP" };
  });
  await session.prompt("Gather prior context");
  await session.prompt("Finish the task using the logs");
  await session.waitForIdle();
  assert.match(targetPrompt(requests[2]), /freehand-target-review/);
  assert.ok(session.sessionManager.getBranch().some(entry => entry.type === "compaction"));
  assert.ok(notices.some(notice => notice.includes("Retry the unfinished task")));
  await session.prompt("Retry the unfinished task");
  assert.match(targetPrompt(requests.at(-1)), /freehand-target-review/);
}, { config: { ...targetConfig, manageCompaction: false } });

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

withSession("ask reviews the projected text before accepting the model's exact replacement", async ({ session, requests, script, review }) => {
  const original = "first untrimmed entry";
  const draft = "a second revision";
  script(() => ({ text: original }));
  await session.prompt("Establish the original");
  const id = session.sessionManager.getBranch().find(entry => entry.message?.role === "assistant").id;
  session.sessionManager.appendContextEdit(id, { content: [{ type: "text", text: retained }] });
  const dialogs = [];
  const choices = [0, "Accept proposed change", "Apply review choices"];
  review((title, options) => {
    dialogs.push([title, ...options].join("\n"));
    const choice = choices.shift();
    return typeof choice === "number" ? options[choice] : choice;
  });
  script((request, n) => n === 2 ? { calls: [writeProposal(request, draft)] } : { text: "Done" });
  await session.prompt("Review the current wording");
  assert.equal(choices.length, 0);
  assert.ok(dialogs[1].includes(retained) && dialogs[1].includes(draft), dialogs[1]);
  assert.equal(session.sessionManager.buildSessionProjection().entries.find(row => row.sourceEntry.id === id).messages[0].content[0].text, draft);
  assert.match(JSON.stringify(requests.at(-1).messages), /a second revision/);
}, { mode: "tui", config: { defaultMode: "ask" } });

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
      assert.ok(!choices.includes("Shorten with editable replacement"));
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

withSession("invalid initial config disables Freehand until a corrected reload", async ({ session, requests, notices, isolated }) => {
  const path = join(isolated.agentDir, "freehand.json");
  assert.ok(notices.some(message => message.includes(path) && message.includes("manageCompaction must be a boolean") && message.includes("Freehand is disabled")));
  await session.prompt("/freehand on");
  await session.prompt("One call");
  assert.doesNotMatch(ai.getCurrentSystemPrompt(requests.at(-1).messages), /<freehand>/);
  assert.ok(!existsSync(join(isolated.agentDir, "freehand-memory")));

  writeFileSync(path, JSON.stringify({ defaultMode: "on" }));
  await session.reload();
  await session.prompt("After repair");
  assert.ok(transcriptPath(requests.at(-1)));
}, { mode: "tui", config: { defaultMode: "off", manageCompaction: "false" } });

withSession("invalid reloads preserve the last valid model rule and compaction setting", async ({ session, requests, notices, isolated }) => {
  const path = join(isolated.agentDir, "freehand.json");
  writeFileSync(path, "{");
  for (let i = 0; i < 2; i++) {
    await session.reload();
    assert.ok(notices.at(-1).includes(path) && notices.at(-1).includes("Using the last valid configuration"));
    await session.prompt("/freehand status");
    assert.match(notices.at(-1), /Matched exact rule[^\n]+\nManage Pi compaction: off/);
    await session.prompt("Continue");
    assert.ok(transcriptPath(requests.at(-1)));
  }
  assert.equal(readFileSync(path, "utf8"), "{");
}, { mode: "tui", config: { defaultMode: "off", manageCompaction: false, rules: [{ match: `openai/${primary}`, mode: "on" }] } });

const externalCompactor = ({ reason, preparation: { firstKeptEntryId, tokensBefore } }) => ({
  compaction: { summary: `External summary (${reason})`, firstKeptEntryId, tokensBefore },
});

withSession("delegated manual compaction uses the other summarizer and leaves model edits enabled", async ({ session, requests, script }) => {
  script((_request, n) => ({ text: n === 1 ? "Earlier evidence ".repeat(80) : "Done" }));
  await session.prompt("First span " + "context ".repeat(80));
  await session.prompt("Next span " + "context ".repeat(80));
  const before = requests.length;
  const result = await session.compact("Keep current decisions");
  await session.waitForIdle();
  assert.equal(result.summary, "External summary (manual)");
  assert.equal(requests.length, before);
  script(() => ({ text: retained }));
  await session.prompt("Record fresh evidence");
  script((request, n) => n === before + 2 ? { calls: [writeProposal(request)] } : { text: "Done" });
  await session.prompt("Continue the task");
  assert.match(JSON.stringify(requests.at(-1).messages), /Freehand edit applied/);
}, { config: { manageCompaction: false }, compactor: externalCompactor });

withSession("delegated threshold compaction uses the other summarizer below a full window", async ({ session, script }) => {
  script((_request, n) => n === 2 ? { calls: [bash("threshold-result", "printf evidence")] } : { text: "Done" });
  await session.prompt("First span " + "context ".repeat(90));
  await session.prompt("Second span " + "context ".repeat(90));
  await session.waitForIdle();
  assert.ok(session.sessionManager.getBranch().some(e => e.type === "compaction" && e.summary === "External summary (threshold)"));
}, { config: { manageCompaction: false }, compactor: externalCompactor, reserveTokens: 128_000 });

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

withSession("Pi can compact at full usage after a successful response", async ({ session, script }) => {
  const events = [];
  session.subscribe(event => { if (event.type === "compaction_end") events.push(event); });
  script((_request, n) => n === 2 ? { text: "Finished", usagePercent: 100 } : { text: "Earlier evidence ".repeat(80) });
  await session.prompt("First task");
  await session.prompt("Finish the task");
  await session.waitForIdle();
  assert.ok(events.some(event => event.reason === "threshold" && event.result && !event.willRetry));
  assert.ok(session.sessionManager.getBranch().some(entry => entry.type === "compaction"));
}, { config: { manageCompaction: false } });

withSession("Pi can compact a full projection before usage is known again", async ({ session, script }) => {
  const starts = [], ends = [];
  session.subscribe(event => {
    if (event.type === "compaction_start") starts.push(session.getContextUsage()?.percent);
    if (event.type === "compaction_end") ends.push(event);
  });
  script((_request, n) => {
    if (n === 1) return { text: "Earlier evidence ".repeat(30) };
    if (n === 2) return { text: "Finished", usagePercent: 100 };
    if (n === 4) return { calls: [{ type: "text", text: "Earlier tool notes ".repeat(1300) }, bash("tiny", "printf ok")], usagePercent: 0, output: 0 };
    return { text: "Retained evidence" };
  });
  await session.prompt("Seed history");
  await session.prompt("Fill the window");
  await session.prompt("Run a tool after compaction");
  await session.waitForIdle();
  assert.equal(starts[1], null, JSON.stringify({ starts, ends }));
  assert.equal(ends[1]?.reason, "threshold");
  assert.ok(ends[1].result?.tokensBefore >= 4096);
}, { contextWindow: 4096, reserveTokens: 768, config: { manageCompaction: false } });

withSession("Pi compacts overflowing history and retries the interrupted task", async ({ session, requests, notices, script }) => {
  const events = [];
  session.subscribe(event => { if (event.type === "compaction_end") events.push(event); });
  script((_request, n) => n === 2 ? { error: "maximum context length exceeded" }
    : { text: n === 1 ? "Prior context ".repeat(100) : n === 3 ? "Retained task evidence" : "Task resumed" });
  await session.prompt("First task");
  await session.prompt("Continue the task");
  await session.waitForIdle();
  assert.ok(events.some(event => event.reason === "overflow" && event.result && event.willRetry));
  assert.ok(session.sessionManager.getBranch().some(entry => entry.type === "compaction" && entry.summary.includes("Retained task evidence")));
  assert.match(JSON.stringify(requests.at(-1).messages), /Retained task evidence/);
  assert.equal(session.messages.at(-1).content[0].text, "Task resumed");
  assert.ok(!notices.some(notice => notice.includes("/freehand-recover")));
}, { config: { manageCompaction: false } });

for (const output of [0, 1]) withSession(`full-window length with ${output} output tokens skips retries that cost more than they save`, async ({ session, notices, requests, script }) => {
  script((_request, n) => n === 2 || n === 3 ? { stopReason: "length", output, usagePercent: 100 }
    : { text: "Prior context ".repeat(100) });
  await session.prompt("Seed task");
  await session.prompt("Overflow twice");
  await session.waitForIdle();
  const recoveryNotices = () => notices.filter(notice => notice.includes("/freehand-recover")).length;
  assert.equal(requests.length, 2);
  assert.ok(!session.sessionManager.getBranch().some(e => e.type === "compaction"));
  assert.equal(recoveryNotices(), 1);
  script(() => ({ error: "invalid API key" }));
  await session.prompt("Another request");
  await session.waitForIdle();
  assert.equal(recoveryNotices(), 1);
});

withSession("model-authored prose cannot acquire the user role, even on an older turn", async ({ session, script, requests }) => {
  await session.prompt("Keep production unchanged");
  script((req, n) => {
    if (n !== 2) return { text: "Done" };
    const path = transcriptPath(req);
    const [header, ...rows] = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse);
    const target = rows.find(row => row.role === "user");
    assert.ok(!target.original && !target.preview);
    const proposal = JSON.stringify({ view: header.view, replaces: [target.n], content: "model-authored rewrite" });
    return { calls: [bash("edit-instruction", `printf '%s\\n' '${proposal}' >> '${join(dirname(path), "proposals.jsonl")}'`)] };
  });
  await session.prompt("Continue");
  assert.match(requests.at(-1).messages.at(-1).content, /Freehand edit rejected/);
  assert.ok(!session.sessionManager.getBranch().some(e => e.type === "context_edit"));
  assert.ok(requests.at(-1).messages.some(m => m.role === "user" && JSON.stringify(m).includes("Keep production unchanged")));
});

for (const hook of ["context", "context_with_system", "before_provider_request"]) withSession(`${hook} revokes an earlier assistant preview and original`, async ({ session, pi, requests, script }) => {
  script(() => ({ text: retained }));
  await session.prompt("Create evidence");
  script(() => ({ text: "Done" }));
  await session.prompt("Use evidence");
  const path = transcriptPath(requests[1]);
  const prior = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse).find(row => row.preview === retained);
  assert.ok(existsSync(join(dirname(path), prior.original)));
  const redact = messages => messages.filter(m => m.content?.[0]?.text !== retained);
  if (hook === "before_provider_request") pi.on(hook, ({ payload }) => ({ ...payload, messages: redact(payload.messages) }));
  else pi.on(hook, ({ messages }) => ({ messages: redact(messages) }));
  await session.prompt("After filtering");
  assert.ok(!JSON.stringify(requests[2].messages).includes(retained));
  assert.ok(!readFileSync(path, "utf8").includes(retained));
  assert.ok(!existsSync(join(dirname(path), prior.original)));
}, { faux: true, freehandLast: hook === "before_provider_request" });

withSession("auto on a large window does not interrupt a task just for crossing 64k", async ({ session, requests, script }) => {
  script((_req, n) => n === 1 ? { text: largeEvidence.repeat(13), usagePercent: 20 } : { text: "Done" });
  await session.prompt("Collect logs");
  await session.prompt("Finish the report");
  assert.equal(requests.length, 2);
  assert.ok(requests[1].messages.some(m => m.role === "assistant" && m.content[0].text.length > 256000));
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /freehand-target-review|Trim obsolete history/);
}, { contextWindow: 500_000 });

withSession("75% forces one batch below 30%, resumes the task, then rearms on a fresh sample", async ({ session, requests, script, notices }) => {
  script((req, n) => n === 1 ? bigToolRound() : n === 2 ? { text: targetedProposal(req, "summary", "Retained evidence") }
    : { text: "Done", usagePercent: n === 3 ? 20 : 40 });
  await session.prompt("Keep investigating");
  assert.equal(requests.length, 3, notices.join("\n"));
  assert.match(targetPrompt(requests[1]), /Required review at 75%.*strictly below 2100 estimated tokens/);
  assert.match(targetPrompt(requests[1]), /large tool results in place.*complete exceptional records verbatim.*all identifiers and values/);
  assert.doesNotMatch(targetPrompt(requests[1]), /"rev":/);
  assert.match(targetPrompt(requests[1]), /"tokens":\d+/);
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /reached (40|60)%/);
  assert.equal(requests[2].messages.find(m => m.toolCallId === "research").content[0].text, "Retained evidence");
  assert.doesNotMatch(JSON.stringify(requests[2].messages), /freehand-target-review/);
  await session.prompt("New work");
  await session.prompt("More work");
  assert.match(requests[4].messages.at(-1).content, /reached 40%/);
}, { contextWindow: 7000, autoCompact: false });

withSession("auto ignores fixed input when nothing substantial is editable", async ({ session, requests, script }) => {
  script(() => ({ text: "Tiny reply", usagePercent: 75 }));
  await session.prompt("Keep this input: " + largeEvidence.repeat(2));
  await session.prompt("Continue");
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /freehand-target-review/);
}, { contextWindow: 12_000, autoCompact: false });

for (const [action, notice] of [["KEEP", /No effective reduction/], ["partial", /target is still unmet/]]) {
  withSession("forced review stops safely without a loop on " + action, async ({ session, requests, script, notices }) => {
    script((req, n) => n === 1 ? bigToolRound() : { text: action === "KEEP" ? "KEEP" : targetedProposal(req, "summary", largeEvidence.slice(0, 16000)) });
    await session.prompt("Review and finish");
    assert.equal(requests.length, 2, notices.join("\n"));
    assert.match(targetPrompt(requests[1]), /Required review at 75%/);
    assert.match(notices.join("\n"), notice);
    assert.ok(!session.messages.some(message => message.content?.[0]?.text === "KEEP"));
    if (action === "KEEP") {
      await session.prompt("Retry the task");
      assert.equal(requests.length, 3);
      assert.match(targetPrompt(requests[2]), /Required review at 75%/);
    }
  }, { contextWindow: 7000, autoCompact: false });
}

for (const invalid of [false, true]) withSession("a source reference retains only authored facts and a branch lookup ID: empty=" + invalid, async ({ session, requests, script, notices }) => {
  let id;
  script((req, n) => {
    if (n === 1) return bigToolRound();
    if (n !== 2) return { text: "Done" };
    const prompt = targetPrompt(req);
    const rows = JSON.parse(prompt.match(/^Editable entries: (.+)$/m)[1]);
    assert.match(prompt, /Use summary when the evidence fits a short excerpt.*ref:true.*op:"reference"/);
    assert.match(prompt, /provenance, not a request to reread/);
    assert.deepEqual(rows.filter(r => r.ref).map(r => r.role), ["toolResult"]);
    id = rows.find(r => r.ref).id;
    return { text: targetedProposal(req, "reference", invalid ? "  " : "selected facts") };
  });
  await session.prompt("Consult the records");
  const result = session.messages.find(m => m.toolCallId === "research").content[0].text;
  if (invalid) {
    assert.equal(requests.length, 2);
    assert.ok(result.length > 20000);
  } else {
    assert.equal(requests.length, 3, notices.join("\n"));
    assert.equal(result, `selected facts\n[Freehand source ID: ${id}]`);
    const path = transcriptPath(requests[2]);
    const row = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse).find(r => r.type === "entry" && r.id === id);
    assert.ok(!row.textPath);
    assert.ok(readFileSync(join(dirname(path), row.original), "utf8").includes("obsolete log output"));
  }
}, { contextWindow: 8000, autoCompact: false });

withSession("a second cycle can cite a new source without relabeling a previous summary", async ({ session, requests, script, notices }) => {
  const ids = [];
  script((req, n) => {
    if (n === 1 || n === 4) return { calls: [bash("source-" + n,
      "yes 'routine diagnostic output' | head -850; echo version-" + n)] };
    if (n !== 2 && n !== 5) return { text: "Done", usagePercent: 20 };
    const prompt = targetPrompt(req);
    const rows = JSON.parse(prompt.match(/^Editable entries: (.+)$/m)[1]);
    const sources = rows.filter(row => row.role === "toolResult");
    assert.equal(sources.length, ids.length + 1);
    assert.deepEqual(sources.filter(row => row.ref), [sources.at(-1)]);
    const id = sources.at(-1).id;
    ids.push(id);
    return { text: JSON.stringify({ type: "proposal", id: "cite-" + n, scope: prompt.match(/^Scope: (.+)$/m)[1],
      edits: [{ id, op: "reference", text: "release " + (n - 1) }] }) };
  });
  await session.prompt("Review this release");
  await session.prompt("Compare a later release");
  assert.equal(requests.length, 6, notices.join("\n"));
  assert.equal(new Set(ids).size, 2);
  const path = transcriptPath(requests[5]);
  const rows = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse);
  for (const [i, n] of [1, 4].entries()) {
    const result = requests[5].messages.find(m => m.toolCallId === "source-" + n).content[0].text;
    assert.equal(result, `release ${n}\n[Freehand source ID: ${ids[i]}]`);
    const row = rows.find(r => r.id === ids[i]);
    const original = JSON.parse(readFileSync(join(dirname(path), row.original), "utf8"));
    assert.equal(original.id, ids[i]);
    assert.ok(original.message.content[0].text.trimEnd().endsWith("version-" + n));
  }
}, { contextWindow: 8000, autoCompact: false });

withSession("after two reviews and a restart, a tool can resolve the first citation without rereading a reused filename", async ({ session, requests, script, notices, isolated, resume }) => {
  const path = join(isolated.cwd, "revision.txt");
  const values = ["7.0210", "7.0120"];
  script((req, n) => {
    if (n === 1 || n === 4) return { calls: [bash("inspect-" + n, "cat revision.txt")] };
    if (n === 2 || n === 5) {
      const prompt = targetPrompt(req);
      const sources = JSON.parse(prompt.match(/^Editable entries: (.+)$/m)[1]).filter(r => r.ref);
      assert.equal(sources.length, 1);
      return { text: JSON.stringify({ type: "proposal", id: "ref-" + n, scope: prompt.match(/^Scope: (.+)$/m)[1],
        edits: [{ id: sources[0].id, op: "reference", text: "Measurement for the west station" }] }) };
    }
    if (n === 7) {
      const reports = req.messages.filter(m => m.role === "toolResult");
      assert.equal(reports.length, 2);
      for (const value of values) assert.ok(!JSON.stringify(req.messages).includes(value));
      const id = reports[0].content[0].text.match(/Freehand source ID: ([\w-]+)\]/)[1];
      // The tool sees only the current transcript path and the retained citation.
      const lookup = [
        'const fs = require("node:fs"), path = require("node:path");',
        'const [file, id] = process.argv.slice(1);',
        'const rows = fs.readFileSync(file, "utf8").trim().split("\\n").map(JSON.parse);',
        'const row = rows.find(r => r.type === "entry" && r.id === id);',
        'const source = JSON.parse(fs.readFileSync(path.resolve(path.dirname(file), row.original), "utf8"));',
        'if (source.id !== id) process.exit(1);',
        'console.log(source.message.content[0].text.split("\\n").find(line => line.startsWith("west=")));',
      ].join(" ");
      return { calls: [bash("lookup", `node -e '${lookup}' '${transcriptPath(req)}' '${id}'`)] };
    }
    return { text: "Done", usagePercent: 20 };
  });
  for (const [i, value] of values.entries()) {
    writeFileSync(path, "routine diagnostic output\n".repeat(850) + "west=" + value + "\n");
    await session.prompt("Inspect the current station report");
    renameSync(path, join(isolated.agentDir, "withdrawn-" + i));
  }
  assert.equal(requests.length, 6, notices.join("\n"));
  assert.ok(!existsSync(path));
  const resumed = await resume();
  await resumed.prompt("What was the exact west reading in the first report?");
  assert.equal(requests.length, 8, notices.join("\n"));
  const result = requests[7].messages.find(m => m.toolCallId === "lookup");
  assert.equal(result.content[0].text.trim(), "west=" + values[0]);
  assert.doesNotMatch(JSON.stringify(requests[7].messages), /routine diagnostic output/);
}, { persistent: true, contextWindow: 8000, autoCompact: false });

for (const kind of ["structured", "mixed content"]) {
  withSession("a file reference is unavailable for " + kind, async ({ session, pi, script, requests, notices }) => {
    if (kind === "structured") pi.setActiveTools(["bash", "freehand_edit"]);
    else pi.on("tool_result", event => ({ content: [...event.content, {
      type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR2kAAAAASUVORK5CYII=",
    }] }));
    script((req, n) => n === 1 ? { ...bigToolRound(), usagePercent: 40 } : n === 2
      ? { text: targetedProposal(req, "reference", "not a supported citation") } : { text: "Done" });
    await session.prompt("Check the evidence");
    assert.equal(requests.length, 2, notices.join("\n"));
    const prompt = targetPrompt(requests[1]);
    assert.match(prompt, /Required review at 75%/);
    assert.doesNotMatch(prompt, /op:"reference"|"ref":true/);
    assert.match(notices.join("\n"), /Each edit needs/);
    const result = session.messages.find(m => m.toolCallId === "research");
    assert.ok(result.content[0].text.length > 20000);
    if (kind === "mixed content") assert.equal(result.content[1].type, "image");
  }, { contextWindow: 12000, autoCompact: false });
}

for (const problem of ["stale", "unmarked", "extra field", "declined"]) {
  withSession("a reference cannot bypass ordinary review checks: " + problem, async ({ session, requests, script, notices, review }) => {
    let asked = false;
    review(() => { asked = true; });
    script((req, n) => {
      if (n === 1) return { calls: [...bigToolRound().calls, bash("short", "printf small")] };
      if (n !== 2) return { text: "Done" };
      const proposal = JSON.parse(targetedProposal(req, "reference", "chosen evidence"));
      const edit = proposal.edits[0];
      if (problem === "stale") edit.rev = "stale";
      if (problem === "extra field") edit.path = "not-a-source";
      if (problem === "unmarked") {
        const rows = JSON.parse(targetPrompt(req).match(/^Editable entries: (.+)$/m)[1]);
        proposal.edits.push({ ...edit, id: rows.find(r => r.role === "toolResult" && !r.ref).id });
      }
      return { text: JSON.stringify(proposal) };
    });
    await session.prompt("Check both results");
    assert.equal(requests.length, 2, notices.join("\n"));
    assert.equal(asked, problem === "declined");
    assert.match(notices.join("\n"), problem === "declined" ? /not approved/ : problem === "stale" ? /Stale revision/ : /Each edit needs/);
    assert.ok(session.messages.find(m => m.toolCallId === "research").content[0].text.length > 20000);
    assert.equal(session.messages.find(m => m.toolCallId === "short").content[0].text, "small");
  }, { contextWindow: 8000, autoCompact: false, mode: "tui", config: { defaultMode: "ask" } });
}

withSession("revoking a result after building the review invalidates its source reference", async ({ session, pi, requests, script, notices }) => {
  pi.on("before_provider_request", ({ payload }) => ({ ...payload, messages: payload.messages.map(message =>
    message.toolCallId === "research" ? { ...message, content: [{ type: "text", text: "[redacted]" }] } : message) }));
  script((req, n) => n === 1 ? { calls: [bash("research", "yes 'private sample' | head -320"),
    bash("public", "yes 'routine diagnostic output' | head -800")] }
    : n === 2 ? { text: targetedProposal(req, "reference", "untrusted") } : { text: "Done" });
  await session.prompt("Review the data");
  assert.equal(requests.length, 2, notices.join("\n"));
  const rows = JSON.parse(targetPrompt(requests[1]).match(/^Editable entries: (.+)$/m)[1]);
  assert.equal(rows.filter(r => r.ref).length, 2);
  const sent = requests[1].messages.find(m => m.toolCallId === "research");
  assert.deepEqual(sent.content, [{ type: "text", text: "[redacted]" }]);
  assert.match(notices.join("\n"), /only shorten or drop the editable entries/);
  const path = transcriptPath(requests[1]);
  const row = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse).find(r => r.role === "toolResult");
  assert.equal(row.state, "protected");
  assert.ok(!row.original && !row.textPath && !row.preview);
  assert.ok(session.messages.find(m => m.toolCallId === "research").content[0].text.startsWith("private sample\n"));
}, { contextWindow: 9000, autoCompact: false, faux: true, freehandLast: true });

withSession("cycle revision binding never repairs an explicitly stale revision", async ({ session, requests, script, notices }) => {
  script((req, n) => {
    if (n === 1) return bigToolRound();
    const proposal = JSON.parse(targetedProposal(req, "summary", "not accepted"));
    proposal.edits[0].rev = "stale";
    return { text: JSON.stringify(proposal) };
  });
  await session.prompt("Review the data");
  assert.equal(requests.length, 2);
  assert.match(notices.join("\n"), /Stale revision/);
  assert.ok(session.messages.some(m => m.toolCallId === "research" && m.content[0].text.length > 20000));
}, { contextWindow: 7000, autoCompact: false });

withSession("omit optional citations before discarding tool groups or size estimates", async ({ session, requests, script, notices }) => {
  // The measured context plus this result leaves room for the ordinary index only.
  script((req, n) => {
    if (n === 1) return { ...bigToolRound(), usagePercent: 71.7, output: 0 };
    if (n !== 2) return { text: "Done" };
    return { text: targetedProposal(req, "summary", "kept the evidence") };
  });
  await session.prompt("Check this output");
  const prompt = targetPrompt(requests[1]);
  assert.match(prompt, /Required review at 75%/);
  assert.doesNotMatch(prompt, /Compact index|op:"reference"|"ref":true/);
  const rows = JSON.parse(prompt.match(/^Editable entries: (.+)$/m)[1]);
  const tool = rows.find(row => row.role === "toolResult");
  assert.ok(tool.tokens > 5000);
  assert.equal(tool.toolGroup, rows.find(row => row.role === "assistant").id);
  assert.equal(requests.length, 3, notices.join("\n"));
  assert.equal(requests[2].messages.find(m => m.toolCallId === "research").content[0].text, "kept the evidence");
}, { contextWindow: 20000, autoCompact: false });

withSession("required review uses a compact revision-bound index before sending an oversized request", async ({ session, requests, script, notices }) => {
  script((req, n) => {
    if (n === 1) return { calls: [...bigToolRound().calls, ...Array.from({ length: 12 }, (_, i) => bash("small" + i, "printf ok"))] };
    if (n !== 2) return { text: "Done" };
    const prompt = targetPrompt(req);
    const scope = prompt.match(/^Scope: (.+)$/m)?.[1];
    const rows = JSON.parse(prompt.match(/^Editable entries: (.+)$/m)[1]);
    const id = rows.find(row => typeof row === "string" && row.startsWith("T:"))?.slice(2);
    return { text: JSON.stringify({ type: "proposal", id: "compact-edit", scope,
      edits: [{ id, op: "summary", text: "Retained sample" }] }) };
  });
  await session.prompt("Process all results");
  assert.match(targetPrompt(requests[1]), /Compact index/);
  assert.doesNotMatch(targetPrompt(requests[1]), /op:"reference"/);
  assert.ok(requestSize(requests[1]) < 7200);
  assert.equal(requests.length, 3, notices.join("\n"));
  assert.equal(requests[2].messages.find(m => m.toolCallId === "research").content[0].text, "Retained sample");
}, { contextWindow: 7200, autoCompact: false });

withSession("an oversized required review pages text first and still validates the full input", async ({ session, requests, script, notices }) => {
  script((_req, n) => n === 1 ? bigToolRound() : { text: "KEEP" });
  await session.prompt("Analyze and finish");
  assert.equal(requests.length, 2);
  assert.match(targetPrompt(requests[1]), /Required review at 75%/);
  assert.match(requests[1].messages.find(m => m.toolCallId === "research").content[0].text, /Freehand data/);
  assert.ok(requestSize(requests[1]) < 6300);
  assert.match(notices.join("\n"), /No effective reduction/);
  assert.ok(session.messages.some(m => m.toolCallId === "research" && m.content[0].text.length > 20000));
}, { contextWindow: 6300, autoCompact: false });

withSession("75% measured by Pi takes precedence over both reminders even when local estimates are lower", async ({ session, requests, script, notices }) => {
  script((_req, n) => n === 1 ? { text: largeEvidence, usagePercent: 75, output: 0 } : { text: "KEEP" });
  await session.prompt("Collect logs");
  await session.prompt("Continue");
  assert.equal(requests.length, 2);
  assert.match(targetPrompt(requests[1]), /Required review at 75%.*strictly below 30000 estimated tokens/);
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /reached (40|60)%/);
  assert.match(notices.join("\n"), /No effective reduction/);
}, { contextWindow: 100_000 });

for (const [name, config, note] of [
  ["threshold", { threshold: true, thresholdTokens: 4000 }, /Review the full transcript/],
  ["tool interval", { perToolRun: true, toolTurnInterval: 1 }, /what changed over the last tool round/],
]) withSession(`explicit ${name} reminder is not consumed by a simultaneous soft review`, async ({ session, requests, script }) => {
  script((_req, n) => n === 1 ? bigToolRound() : { text: "Done" });
  await session.prompt("Review the data");
  await session.prompt("Continue");
  assert.equal(requests.length, 3);
  assert.match(requests[1].messages.at(-1).content, note);
  assert.doesNotMatch(JSON.stringify(requests), /freehand-target-review/);
}, { config: { ...config, workingSetTokens: 4900 }, contextWindow: 7000, autoCompact: false });

withSession("an explicit reminder does not disable a required review on the next high-pressure task", async ({ session, requests, script }) => {
  script((_req, n) => n === 1 ? bigToolRound() : { text: n === 2 ? "Done" : "KEEP" });
  await session.prompt("Review the data");
  assert.match(requests[1].messages.at(-1).content, /Review the full transcript/);
  await session.prompt("Continue");
  assert.match(targetPrompt(requests[2]), /Required review at 75%/);
}, { contextWindow: 7000, config: { threshold: true, thresholdTokens: 4000 }, autoCompact: false });

withSession("a manual tidy can read a large result without triggering a second working-set review", async ({ session, requests, script }) => {
  script((_req, n) => n === 1 ? bigToolRound() : { text: "Done" });
  await session.prompt("/freehand-tidy keep decisions");
  await session.waitForIdle();
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /freehand-target-review/);
  await session.prompt("New task");
  assert.match(targetPrompt(requests[2]), /Required review at 75%/);
}, { contextWindow: 7000, autoCompact: false });

withSession("a late edit does not evict a plain meter in the unchanged prefix", async ({ session, requests, script }) => {
  script((req, n) => n === 1 ? { calls: [bash("earlier", "echo ok")] } : n === 2 ? { text: retained }
    : n === 3 ? { calls: [writeProposal(req)] } : { text: "Done" });
  await session.prompt("Collect evidence");
  await session.prompt("Shorten the evidence");
  const prefix = requests[1].messages.slice(1);
  assert.match(prefix.at(-1).content, /\[meter\]/);
  assert.deepEqual(requests[3].messages.slice(1, prefix.length + 1), prefix);
  assert.equal(requests[3].messages[prefix.length + 1].content[0].text, compacted);
});

withSession("the 17th tool round does not evict the first status and invalidate a warm prefix", async ({ session, requests, script }) => {
  script((_req, n) => n <= 18 ? { calls: [bash(`round-${n}`, "echo ok")] } : { text: "Done" });
  await session.prompt("Run the checks");
  assert.equal(requests.length, 19);
  const prior = requests[16].messages.slice(1);
  assert.match(JSON.stringify(prior), /<freehand-state>/);
  assert.deepEqual(requests.at(-1).messages.slice(1, prior.length + 1), prior);
});

for (const [name, attempt] of [
  ["blocked tool", () => ({ calls: [bash("forbidden", "touch unexpected")] })],
  ["plain task answer", () => ({ text: "Task already completed" })],
  ["stale edit", req => ({ text: targetedProposal(req, "summary", "short").replace(/"rev":"[^"]+"/, '"rev":"stale"') })],
  ["expansion", req => ({ text: targetedProposal(req, "summary", largeEvidence.repeat(2)) })],
]) withSession(`soft review resumes once without accepting a ${name}`, async ({ session, requests, script, isolated, notices }) => {
  script((req, n) => n === 1 ? bigToolRound() : n === 2 ? attempt(req) : { text: "Done" });
  await session.prompt("Finish the task");
  assert.equal(requests.length, 3, notices.join("\n"));
  assert.equal(existsSync(join(isolated.cwd, "unexpected")), false);
  assert.match(notices.join("\n"), /kept the working set/);
  const [original, review, resumed] = requests;
  assert.equal(ai.getCurrentSystemPrompt(original.messages), ai.getCurrentSystemPrompt(review.messages));
  assert.match(review.messages.at(-1).content, /^<freehand-target-review>/);
  assert.deepEqual(resumed.messages.slice(1), review.messages.slice(1, -1));
  assert.doesNotMatch(JSON.stringify(resumed.messages), /forbidden|Task already completed|freehand-target-review/);
  const branch = session.sessionManager.getBranch();
  assert.ok(!branch.some(e => e.customType === "amox-pi-freehand.memory-v1" || e.type === "compaction"));
  assert.equal(branch.filter(e => e.message?.toolCallId === "research").length, 1);
  assert.ok(!JSON.stringify(branch).includes("<freehand-target-review>"));
}, { faux: true, config: { workingSetTokens: 4096 } });

withSession("a failed provider request in a soft review still stops the task", async ({ session, requests, script }) => {
  script((_req, n) => n === 1 ? bigToolRound() : { error: "400 Bad Request" });
  await session.prompt("Finish the task");
  assert.equal(requests.length, 2);
  assert.match(targetPrompt(requests[1]), /Working set above 4096/);
}, { config: { workingSetTokens: 4096 } });

withSession("working set asks the model first; KEEP retains full results and still allows ranged reads", async ({ session, requests, script }) => {
  script((req, n) => {
    if (n === 1) return { calls: [bash("research", "seq 1 1050 | awk '{print \"obsolete log output line\", $1}'")] };
    if (n === 2) return { text: "KEEP" };
    if (n !== 3) return { text: "Done" };
    const file = transcriptPath(req);
    const row = readFileSync(file, "utf8").trim().split("\n").map(JSON.parse).find(row => row.role === "toolResult");
    const path = join(dirname(file), row.textPath);
    return { calls: [{ type: "toolCall", name: "read", id: "page", arguments: { path, offset: 520, limit: 1 } }] };
  });
  await session.prompt("Review the evidence");
  const tool = requests[1].messages.find(m => m.toolCallId === "research");
  assert.match(targetPrompt(requests[1]), /Working set above 4096/);
  assert.ok(tool.content[0].text.includes("line 520"));
  const page = requests[3].messages.find(m => m.toolCallId === "page");
  assert.match(page.content[0].text, /line 520/);
  assert.doesNotMatch(page.content[0].text, /line 521/);
  assert.ok(!session.sessionManager.getBranch().some(e => (e.type === "context_edit" && e.replacement) || e.type === "compaction"));
  await session.prompt("Continue");
  assert.equal(requests.filter(req => targetPrompt(req).includes("freehand-target-review")).length, 1);
  assert.deepEqual(requests.at(-1).messages.find(m => m.toolCallId === "research"), tool);
}, { config: { workingSetTokens: 4096 } });

withSession("soft review can replace an unabridged log with the model's own summary", async ({ session, requests, script }) => {
  script((req, n) => n === 1 ? bigToolRound() : n === 2 ? { text: targetedProposal(req, "summary", "model chose this evidence") } : { text: "Done" });
  await session.prompt("Review data");
  const review = requests[1];
  assert.ok(review.messages.find(m => m.toolCallId === "research").content[0].text.length > 20000);
  assert.equal(requests[2].messages.find(m => m.toolCallId === "research").content[0].text, "model chose this evidence");
  const manifest = JSON.parse(targetPrompt(review).match(/^Editable entries: (.+)$/m)[1]);
  assert.ok(manifest.some(row => row.role === "toolResult" && row.tokens > 4096));
  assert.ok(manifest.every(row => !Object.hasOwn(row, "preview")));
}, { faux: true, config: { workingSetTokens: 4096 } });

withSession("paging a revised result reads the revision rather than the original", async ({ session, requests, script }) => {
  script((req, n) => {
    if (n === 1) return bigToolRound();
    if (n === 3) return { error: "maximum context length exceeded" };
    if (n !== 2) return { text: "KEEP" };
    const path = transcriptPath(req);
    const [header, ...rows] = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse);
    const target = rows.find(row => row.role === "toolResult");
    const proposal = { view: header.view, replaces: [target.n], content: "updated evidence\n".repeat(1000) };
    appendFileSync(join(dirname(path), "proposals.jsonl"), JSON.stringify(proposal) + "\n");
    return { calls: [bash("finish", "true")] };
  });
  await session.prompt("Handle evidence");
  const excerpt = requests[3].messages.find(m => m.toolCallId === "research").content[0].text;
  assert.match(excerpt, /updated evidence/);
  const page = JSON.parse(excerpt.match(/read a range from (".*") for exact/)[1]);
  assert.equal(readFileSync(page, "utf8"), "updated evidence\n".repeat(1000));
});

withSession("extension control stays intact while explicitly marked data can be paged", async ({ session, requests, script }) => {
  const payload = "data line\n".repeat(2000);
  const control = "always apply this policy\n".repeat(500);
  session.sessionManager.appendCustomMessageEntry("controls", control, false);
  session.sessionManager.appendCustomMessageEntry("long-data", payload, false, { freehand: "data" });
  script((_req, n) => n === 1 ? { error: "maximum context length exceeded" } : { text: "KEEP" });
  await session.prompt("Review supplied data");
  assert.ok(requests[0].messages.some(m => m.content?.[0]?.text === payload));
  const texts = requests[1].messages.map(m => m.content?.[0]?.text).filter(Boolean);
  assert.ok(texts.includes(control));
  const excerpt = texts.find(t => t.includes("Freehand data"));
  assert.ok(excerpt && excerpt.length < 1200);
  assert.equal(readFileSync(JSON.parse(excerpt.match(/read a range from (".*") for exact/)[1]), "utf8"), payload);
});

const overflowError = { error: "maximum context length exceeded" };
const historyError = { error: "400 An assistant message with 'tool_calls' must be followed by tool messages" };
const requestSize = request => request.messages.reduce((sum, message) => sum + host.estimateTokens(message), 0);

for (const repeat of [false, true]) withSession(`overflow uses at most two strictly smaller emergency views (repeat=${repeat})`, async ({ session, requests, notices, script }) => {
  script((req, n) => n === 1 ? bigToolRound() : n === 2 || repeat ? overflowError
    : n === 3 ? { text: targetedProposal(req, "summary", "Retained evidence") } : { text: "Recovered" });
  await session.prompt("Review the full log");
  assert.equal(requests.length, 4, notices.join("\n"));
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /Freehand data/);
  assert.match(JSON.stringify(requests[2].messages), /Freehand data/);
  assert.ok(requestSize(requests[2]) < requestSize(requests[1]));
  if (repeat) {
    assert.ok(requestSize(requests[3]) < requestSize(requests[2]));
    assert.match(JSON.stringify(requests[3].messages), /Freehand data/);
    assert.doesNotMatch(requests[3].messages.find(m => m.toolCallId === "research").content[0].text, /obsolete log output/);
  } else {
    assert.equal(requests[3].messages.find(m => m.toolCallId === "research").content[0].text, "Retained evidence");
    assert.doesNotMatch(targetPrompt(requests[3]), /freehand-target-review/);
  }
  assert.equal(notices.some(n => n.includes("/freehand-recover")), repeat);
  assert.ok(!session.sessionManager.getBranch().some(e => e.type === "compaction"));
});

for (const replay of [false, true]) withSession(`rollback followed by overflow has its own recovery budget (replay=${replay})`, async ({ session, requests, script, notices }) => {
  script((req, n) => {
    if (n === 1) return bigToolRound();
    if (n === 2) {
      const path = transcriptPath(req);
      const [header, ...rows] = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse);
      const row = rows.find(row => row.role === "toolResult");
      appendFileSync(join(dirname(path), "proposals.jsonl"), JSON.stringify({ view: header.view, replaces: [row.n], content: "rejected summary" }) + "\n");
      return { calls: [bash("edit-once", "true")] };
    }
    if (n === 3) return historyError;
    if (n === 4) return overflowError;
    if (n === 5) return { text: targetedProposal(req, "summary", replay ? "rejected summary" : "new retained evidence") };
    return { text: "Done" };
  });
  await session.prompt("Analyze the log and continue");
  assert.equal(requests.length, replay ? 5 : 6, notices.join("\n"));
  const result = index => requests[index].messages.find(m => m.toolCallId === "research").content[0].text;
  assert.equal(result(2), "rejected summary");
  assert.ok(result(3).length > 20000);
  assert.match(result(4), /Freehand data/);
  assert.ok(requestSize(requests[4]) < requestSize(requests[3]));
  assert.match(targetPrompt(requests[4]), /Overflow recovery/);
  const branch = session.sessionManager.getBranch();
  for (const call of ["research", "edit-once"]) assert.equal(branch.filter(e => e.message?.toolCallId === call).length, 1);
  assert.equal(branch.filter(e => e.customType === "amox-pi-freehand.rollback-v1").length, 1);
  assert.ok(!branch.some(e => e.type === "compaction"));
  assert.equal(notices.some(n => n.includes("/freehand-recover")), replay);
  if (replay) assert.match(notices.join("\n"), /already rejected this history change/);
  else {
    assert.equal(result(5), "new retained evidence");
    assert.doesNotMatch(targetPrompt(requests[5]), /freehand-target-review/);
    assert.equal(session.messages.at(-1).content[0].text, "Done");
  }
});

for (const finish of [true, false]) withSession(`overflowing strict review measures full history and allows two reductions (finish=${finish})`, async ({ session, requests, script, notices }) => {
  script((req, n) => {
    if (n === 1) return bigToolRound();
    if (n === 2) return overflowError;
    if (n === 3) return { text: targetedProposal(req, "summary", largeEvidence.slice(0, 16000)) };
    if (n === 4) return { text: targetedProposal(req, "summary", finish ? "final evidence" : largeEvidence.slice(0, 14000)).replace("target-summary", "second-summary") };
    return { text: "Done" };
  });
  await session.prompt("Review the log");
  assert.equal(requests.length, finish ? 5 : 4, notices.join("\n"));
  for (const req of requests.slice(2, 4)) assert.match(targetPrompt(req), /Overflow recovery.*strictly below 3300/);
  if (finish) assert.equal(requests[4].messages.find(m => m.toolCallId === "research").content[0].text, "final evidence");
  assert.equal(notices.some(n => n.includes("/freehand-recover")), !finish);
  assert.ok(!session.sessionManager.getBranch().some(e => e.type === "compaction"));
}, { config: targetConfig });

for (const action of ["KEEP", "expand", "tool"]) withSession(`emergency review stops on ${action} without task side effects`, async ({ session, requests, script, notices, isolated }) => {
  script((req, n) => n === 1 ? bigToolRound() : n === 2 ? overflowError
    : action === "tool" ? { calls: [bash("forbidden", "touch unexpected")] }
    : { text: action === "KEEP" ? "KEEP" : targetedProposal(req, "summary", largeEvidence.repeat(2)) });
  await session.prompt("Review the log");
  assert.equal(requests.length, 3, notices.join("\n"));
  assert.ok(!existsSync(join(isolated.cwd, "unexpected")));
  assert.ok(!session.sessionManager.getBranch().some(e => e.type === "compaction" || e.customType === "amox-pi-freehand.memory-v1"));
  assert.ok(notices.some(n => n.includes("/freehand-recover")), notices.join("\n"));
  if (action === "expand") assert.match(notices.join("\n"), /No effective reduction/);
});

for (const error of [
  "400 An assistant message with 'tool_calls' must be followed by tool messages",
  "No tool output found for tool call call_00_test. (request_id: test)",
]) withSession(`history rejection rolls back and retries without repeating the tool: ${error}`, async ({ session, requests, script, notices }) => {
  script((req, n) => n === 1 ? { text: retained } : n === 2 ? { calls: [writeProposal(req)] }
    : n === 3 ? { error } : { text: "Recovered" });
  await session.prompt("Initial");
  await session.prompt("Use the evidence");
  assert.equal(requests.length, 4, notices.join("\n"));
  const evidence = req => req.messages.find(m => m.role === "assistant").content[0].text;
  assert.equal(evidence(requests[2]), compacted);
  assert.equal(evidence(requests[3]), retained);
  assert.ok(notices.some(n => n.includes("restored the previous context")));
  const receipts = readFileSync(transcriptPath(requests[3]), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(receipts.find(row => row.id === "shorten-evidence").status, "rolled_back");
  assert.equal(session.sessionManager.getBranch().filter(e => e.message?.toolCallId === "write-proposal").length, 1);
});

withSession("rollback of an emergency edit never resends the known oversized history", async ({ session, script, requests, notices }) => {
  script((req, n) => {
    if (n === 1) return bigToolRound();
    if (n === 2) return overflowError;
    if (n === 3) return { text: targetedProposal(req, "summary", "first attempt") };
    if (n === 4) return historyError;
    if (n === 5) return { text: targetedProposal(req, "summary", "second attempt").replace("target-summary", "different-summary") };
    return { text: "Done" };
  });
  await session.prompt("Review large log");
  assert.equal(requests.length, 6, notices.join("\n"));
  assert.ok(requests.slice(2).every(req => requestSize(req) < requestSize(requests[1])));
  assert.match(targetPrompt(requests[4]), /Overflow recovery/);
  assert.equal(requests[5].messages.find(m => m.toolCallId === "research").content[0].text, "second attempt");
  assert.ok(!notices.some(n => n.includes("/freehand-recover")));
});

withSession("silent overflow in a completed review advances to the second emergency view", async ({ session, script, requests, notices }) => {
  script((req, n) => n === 1 ? bigToolRound() : n === 2 ? overflowError
    : n === 3 ? { text: "KEEP", usagePercent: 101 }
    : n === 4 ? { text: targetedProposal(req, "summary", "retained sample") } : { text: "Done" });
  await session.prompt("Analyze the sample");
  assert.equal(requests.length, 5, notices.join("\n"));
  assert.ok(requestSize(requests[3]) < requestSize(requests[2]));
  assert.equal(requests[4].messages.find(m => m.toolCallId === "research").content[0].text, "retained sample");
  assert.ok(!session.sessionManager.getBranch().some(e => e.type === "compaction"));
});

for (const op of ["replace", "drop"]) withSession(`manual recovery ${op} survives provider visibility checks`, async ({ session, script, requests, notices }) => {
  script((_req, n) => n === 1 ? { text: retained } : n === 2 ? overflowError : { text: "Recovered" });
  await session.prompt("First");
  await session.prompt("Continue");
  const path = transcriptPath(requests[1]);
  const [header, ...rows] = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse);
  const entry = rows.find(row => row.preview === retained);
  const proposal = { type: "proposal", id: "manual-recovery", scope: header.scope,
    edits: [{ id: entry.id, rev: entry.rev, op, ...(op === "replace" ? { text: compacted } : {}) }] };
  appendFileSync(join(dirname(path), "proposals.jsonl"), JSON.stringify(proposal) + "\n");
  await session.prompt("/freehand-recover");
  await session.prompt("Retry");
  assert.ok(!JSON.stringify(requests[2].messages).includes(retained));
  const edit = session.sessionManager.getBranch().find(e => e.type === "context_edit" && e.targetId === entry.id);
  assert.ok(edit, notices.join("\n"));
  if (op === "drop") assert.equal(edit.replacement, null);
  else assert.equal(edit.replacement.content[0].text, compacted);
}, { faux: true });

withSession("local recovery applies a shell edit when Pi auto-compaction is disabled", async ({ session, script, requests, notices }) => {
  script((_request, n) => n === 1 ? { text: retained } : { error: "maximum context length exceeded" });
  await session.prompt("First");
  await session.prompt("An overflowing request");
  assert.equal(requests.length, 2);
  const branch = session.sessionManager.getBranch();
  const failed = branch.find(entry => entry.message?.stopReason === "error");
  assert.ok(failed);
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
}, { autoCompact: false });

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

test("Autoresearch ownership recognizes 2.3+ tools while distinguishing active from paused", async () => {
  const { createJiti } = await import("jiti");
  const { autoresearchOwnsLoop } = await createJiti(import.meta.url).import("../host-autoresearch.ts");
  const cwd = "/tmp/autoresearch-ownership";
  const activation = data => ({ type: "custom", customType: "pi-autoresearch.activation", data: { workDir: cwd, ...data } });
  const owns = (tools, entries, lastPromptWasActive) => autoresearchOwnsLoop(
    { getActiveTools: () => tools },
    { cwd, sessionManager: { getBranch: () => entries } },
    lastPromptWasActive,
  );
  const modern = ["read", "experiment_set", "experiment"];
  assert.equal(owns(modern, [activation({ active: true, paused: false })]), true);
  assert.equal(owns(modern, [activation({ active: true, paused: false }), activation({ active: false, paused: true })]), false);
  const legacy = ["read", "experiment_init", "experiment_run"];
  assert.equal(owns(legacy, [activation({ active: true, paused: false })]), true);
  assert.equal(owns(legacy, [activation({ active: false, paused: true })]), false);
  assert.equal(owns(legacy, [activation({ active: false })]), true, "2.2 entries without paused keep their prior on behavior");
});

if (process.env.PI_FREEHAND_AUTORESEARCH) {
  withSession("installed Autoresearch owns active compaction and Freehand resumes on pause", async ({ session, requests }) => {
    const lastActivation = () => session.sessionManager.getBranch().findLast(entry => entry.type === "custom" && entry.customType === "pi-autoresearch.activation")?.data;
    // A legacy playbook may start active without a recorded activation.
    await session.prompt("/autoresearch pause");
    await session.prompt("/autoresearch on");
    await session.waitForIdle();
    assert.equal(lastActivation()?.active, true);
    await session.prompt("Seed one interactive experiment task " + "context ".repeat(100));
    const active = requests.at(-1);
    assert.equal(transcriptPath(active), undefined);
    assert.match(ai.getCurrentSystemPrompt(active.messages), /Autoresearch Mode \(ACTIVE\)/);
    await session.prompt("Another span " + "context ".repeat(100));
    assert.equal(transcriptPath(requests.at(-1)), undefined);
    const count = requests.length;
    const compacted = await session.compact("Autoresearch owns compaction");
    assert.match(compacted.summary, /autoresearch/i);
    assert.equal(requests.length, count);
    await session.prompt("Record a new span " + "context ".repeat(100));
    await session.prompt("/autoresearch pause");
    assert.equal(lastActivation()?.paused, true);
    await assert.rejects(session.compact("Keep post-pause evidence"), /Compaction cancelled/);
    await session.waitForIdle();
    await session.prompt("A task while Autoresearch is paused");
    const resumed = requests.at(-1);
    assert.ok(transcriptPath(resumed), JSON.stringify({ tools: session.getActiveToolNames(), entries: session.sessionManager.getEntries().filter(entry => entry.type === "custom") }, null, 2) + "\n" + ai.getCurrentSystemPrompt(resumed.messages));
    assert.match(ai.getCurrentSystemPrompt(resumed.messages), /<freehand>/);
    assert.doesNotMatch(ai.getCurrentSystemPrompt(resumed.messages), /Autoresearch Mode \(ACTIVE\)/);
  }, { autoresearch: process.env.PI_FREEHAND_AUTORESEARCH });
}
