import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveHostModulePath } from "../../../../scripts/lib/isolated-pi-session.mjs";

export const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
export const facadePath = join(repoRoot, "packages/pi-goal-x-lean/index.ts");
export const upstreamPath = join(repoRoot, "node_modules/pi-goal-x/extensions/goal.ts");
export const goalNames = ["get_goal", "create_goal", "update_goal", "set_goal_tasks", "update_goal_task",
  "goal_questionnaire", "propose_goal_draft"];
// 0.34.2 uses a fixed, task-setting-dependent profile rather than goal phases.
export const initialProfile = goalNames;

export async function loadHost(sdk = resolveHostModulePath({ requireFrom: import.meta.url })) {
  const { devDependencies } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const expected = devDependencies["@earendil-works/pi-coding-agent"];
  assert.ok(expected, "root package.json must pin the Pi SDK");
  const host = await import(pathToFileURL(sdk).href);
  assert.equal(host.VERSION, expected, "Pi runtime must match the root SDK pin");
  return host;
}

// These are actual SDK resources, extension loading, runtime binding and contexts.
// No alternate Type shim or fake ExtensionAPI is involved in integration checks.
export async function openHost(paths, { sessionManager, sessionOptions = {}, mode = "print" } = {}) {
  const host = await loadHost();
  const cwd = process.cwd(), agentDir = process.env.PI_CODING_AGENT_DIR;
  const settingsManager = host.SettingsManager.create(cwd, agentDir);
  const loader = new host.DefaultResourceLoader({
    cwd, agentDir, settingsManager, additionalExtensionPaths: paths,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, [], "real Pi loader diagnostics");
  const { session, extensionsResult } = await host.createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader: loader, ...sessionOptions,
    sessionManager: sessionManager ?? host.SessionManager.inMemory(), noTools: "builtin",
  });
  const errors = [];
  let removeErrorListener = session._extensionRunner.onError(error => errors.push(error));
  await session.bindExtensions({ mode });
  assert.deepEqual(errors, [], "real Pi binding diagnostics");
  let runner = session._extensionRunner;
  return {
    session, get runner() { return runner; }, eventBus: loader.eventBus, extensions: extensionsResult.extensions, errors,
    async reload() {
      await session.reload({ beforeSessionStart: () => {
        removeErrorListener();
        runner = session._extensionRunner;
        removeErrorListener = runner.onError(error => errors.push(error));
      } });
      this.extensions = loader.getExtensions().extensions;
      assert.deepEqual(loader.getExtensions().errors, []);
      assert.deepEqual(errors, []);
    },
    tool(name) {
      const registrations = this.extensions.flatMap(extension => [...extension.tools.values()]);
      const registration = registrations.find(tool => tool.definition.name === name);
      assert.ok(registration, `registered tool ${name}`);
      return registration.definition;
    },
    async execute(name, params = {}) {
      await runner.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
      const result = await this.tool(name).execute(`test-${name}`, params, new AbortController().signal, () => {}, runner.createContext());
      // Synthetic turn boundaries exercise the installed persistence hooks without invoking a model.
      await runner.emit({ type: "turn_end", turnIndex: 0, toolResults: [], message: {
        role: "assistant", content: [], stopReason: "stop", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      } });
      assert.deepEqual(errors, [], `${name}: lifecycle diagnostics`);
      return result;
    },
    async command(name, args = "") {
      const command = runner.getCommand(name);
      assert.ok(command, `registered command ${name}`);
      return command.handler(args, runner.createCommandContext());
    },
    profile(expected, ordinary) {
      const active = session.getActiveToolNames();
      assert.deepEqual(active.filter(name => goalNames.includes(name)).sort(), [...expected].sort());
      if (ordinary) assert.deepEqual(active.filter(name => !goalNames.includes(name)).sort(), [...ordinary].sort());
      assert.ok(!session.getAllTools().some(tool => /goal2/i.test(tool.name)), "no goal2 tools");
    },
    async close() {
      try {
        await runner.emit({ type: "session_shutdown" });
        assert.deepEqual(errors, [], "no swallowed extension runtime errors");
      } finally {
        removeErrorListener();
        session.dispose();
      }
    },
  };
}

export const textOf = result => result.content.filter(item => item.type === "text").map(item => item.text).join("\n");
export function assertGoalSummary(goal) {
  assert.ok(goal.id && goal.objective && goal.status && goal.usage);
  for (const key of ["activePath", "taskList", "pauseReason"]) {
    assert.equal(Object.hasOwn(goal, key), false, "unexpected summary field: " + key);
  }
}

export function savedGoal(id) {
  const file = join(process.env.PI_GOAL_ROOT, ".metadata", ".goals-pool-snapshot.json");
  const { goals } = JSON.parse(readFileSync(file, "utf8"));
  const saved = goals.find(goal => goal.id === id);
  assert.ok(saved, "goal exists in the persisted pool: " + id);
  return saved;
}

export function goalFile(goal) {
  assert.ok(goal.activePath?.startsWith(".pi/goals/"));
  return resolve(process.env.PI_GOAL_ROOT, goal.activePath.slice(".pi/goals/".length));
}
