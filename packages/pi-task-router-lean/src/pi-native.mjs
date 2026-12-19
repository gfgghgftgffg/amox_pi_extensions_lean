import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, realpathSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { findPackageJSON } from 'node:module';
import path from 'node:path';
import { PI_RUNTIME, PI_THINKING, ROOT, loadConfig, readPiRuntimeSettings, roleInstructions, sharedInstructions } from './config.mjs';
import { allowedTools, checkTemplate, CONFIGURED_TYPE, findNamedWorkflow, packageSources, readWorkflowFile,
  STRUCTURED_OUTPUT, templatePolicies, TEMPLATE_PREFIX } from './pi-native-templates.mjs';

export const TOOL = 'task_router';
export const SKILL = path.join(ROOT, 'pi-native', 'skills', 'task-routing', 'SKILL.md');
export const CONTEXT = Symbol.for('@gfgghgftgffg/pi-subagents-lean.context.v1');
const PENDING = Symbol.for('task-router.native.pending.v1');
const pending = () => (globalThis[PENDING] ??= new Map());
const FAILURE_ENTRY = 'task-router:guard-failure';
const WORKFLOW_ENTRY = 'task-router:routed-workflow';
const LEAN_RECORD = 'subagents:record';
const GUARD_ENTRIES = new Set([FAILURE_ENTRY, WORKFLOW_ENTRY, LEAN_RECORD]);
const BRIEF = /^Task Router dispatch ([0-9a-f-]{36})\n/;
const WORKFLOW_BRIEF = /^Task Router workflow ([0-9a-f-]{36}) ([^\s]+) ([0-9a-f]{64})(?: (structured))?\n/;
const WORKFLOW_ID = /^wf_[a-z0-9-]{6,}$/;
const WORKFLOW_SCOPE = Symbol.for('task-router.native.workflow-scope.v1');
const workflowScope = () => (globalThis[WORKFLOW_SCOPE] ??= new AsyncLocalStorage());
const EXECUTOR = 'subagent';
const ENGINE_PACKAGE = '@tintinweb/pi-subagents';
const ROUTER_MANIFEST = path.join(ROOT, 'package.json');
const readManifest = filename => JSON.parse(readFileSync(filename, 'utf8'));
const hasVersion = value => typeof value === 'string' && value.trim().length > 0;
const hasChildContext = service => service?.version === 1 && typeof service.isChildSession === 'function';
const loadedRouter = readRouterVersion();
const failedStatuses = new Set(['aborted', 'stopped', 'error']);
const result = (text, details = {}, isError = false) => ({ content: [{ type: 'text', text }], details, ...(isError && { isError }) });

export const definition = {
  name: TOOL,
  label: 'Task Router',
  description: "Discover routed roles, run routed subagents or workflows, or read help.",
  parameters: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: ['choices', 'run', 'workflow', 'help'] },
      role: { type: 'string', description: "choices only: role name to inspect candidates." },
      candidate: { type: 'string', description: "run only: full candidate ID." },
      task: { type: 'string', description: "run only: cold-start task brief." },
      input: { type: 'string', description: "JSON string for run options or workflow payload, or plain help topic." },
    },
    required: ['op'],
    additionalProperties: false,
  },
  reachesTools: ({ op }) => op === 'run' || op === 'workflow' ? [EXECUTOR] : [],
};

export function loadSnapshot(agentDir) {
  const config = path.join(agentDir, 'routing.toml');
  const example = path.join(ROOT, 'routing.toml');
  let filename = config;
  try {
    const raw = (() => {
      try { return loadConfig(config); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        filename = example;
        return loadConfig(example);
      }
    })();
    const roles = new Map(Object.entries(raw.roles).map(([role, value]) => [role, {
      template: value.template ?? role,
      description: value.description?.trim(),
      instructions: value.instructions === undefined
        ? roleInstructions(role)
        : `${sharedInstructions()}\n\n${value.instructions}`,
    }]));
    const candidates = new Map(raw.candidates.map(({ role, id, model, effort, provider, when }) => {
      const candidate = `${role}:${id}`;
      const field = id === 'default' ? `roles.${role}` : `roles.${role}.options (${id})`;
      if (!PI_THINKING.includes(effort)) throw new Error(`${field}.effort: unsupported Pi thinking level '${effort}'`);
      return [candidate, { id: candidate, role, model, thinking: effort, provider: provider ?? null, when: when ?? null }];
    }));
    let prompt = raw.prompt;
    if (prompt === undefined && filename !== example) {
      filename = example;
      prompt = loadConfig(example).prompt;
      filename = config;
    }
    return { filename, prompt, roles, candidates, templates: templatePolicies(raw.templates),
      maxConcurrent: raw.max_concurrent, maxCodingRepairs: raw.max_coding_repairs };
  } catch (error) {
    return { error: `${filename}: ${error.message}` };
  }
}

function supportedEngine(version) {
  const match = typeof version === 'string' && /^0\.(26|27)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) return false;
  const patch = Number(match[2]);
  return Number.isSafeInteger(patch) && (match[1] === '27' || patch >= 3);
}

function readRouterVersion(source) {
  try {
    const manifest = source ? path.join(path.dirname(realpathSync(source)), 'package.json') : ROUTER_MANIFEST;
    const { version } = readManifest(manifest);
    if (!hasVersion(version)) throw new Error('missing package version');
    return { version, manifest: realpathSync(manifest) };
  } catch (error) { return { error: `Could not read ${source ?? ROUTER_MANIFEST}: ${error.message}` }; }
}

const executorTool = pi => pi.getAllTools().find(({ name }) => name === EXECUTOR);

function readExecutor(tool) {
  const disk = { source: tool?.sourceInfo?.path };
  try {
    disk.entry = realpathSync(disk.source);
    const pkg = readManifest(path.join(path.dirname(disk.entry), 'package.json'));
    disk.name = pkg.name;
    disk.leanVersion = pkg.version;
    disk.enginePin = pkg.dependencies?.[ENGINE_PACKAGE];
    if (disk.name === PI_RUNTIME) {
      // Resolve from the active wrapper, not from Router. Read the manifest
      // afresh rather than importing cached package metadata.
      const engine = readManifest(findPackageJSON(ENGINE_PACKAGE, disk.entry));
      disk.engineName = engine.name;
      disk.engineVersion = engine.version;
    }
  } catch (error) { disk.error = error.message; }
  return disk;
}

function executorSnapshot(pi) {
  const tool = executorTool(pi);
  const disk = readExecutor(tool);
  const runtime = tool?.parameters?.[Symbol.for('@gfgghgftgffg/pi-subagents-lean.runtime.v1')];
  return {
    entry: disk.entry,
    enginePin: disk.enginePin,
    // Old wrappers cannot report what they actually loaded. At least catch
    // updates made after startup instead of treating fresh disk data as live.
    leanVersion: runtime === undefined ? disk.leanVersion : runtime?.leanVersion,
    engineVersion: runtime === undefined ? disk.engineVersion : runtime?.engineVersion,
  };
}

function executorProblem(pi, active, loaded) {
  const tool = executorTool(pi);
  if (!tool || !active) {
    return 'Task Router requires the active pi-subagents-lean subagent tool.';
  }
  const disk = readExecutor(tool);
  const router = readRouterVersion(pi.getAllTools().find(({ name }) => name === TOOL)?.sourceInfo?.path);
  const changed = (before, after) => hasVersion(before) && hasVersion(after) && before !== after;
  const entryChanged = changed(loaded?.entry, disk.entry);
  const pinChanged = typeof loaded?.enginePin === 'string' && loaded.enginePin !== disk.enginePin;
  const routerMoved = changed(loadedRouter.manifest, router.manifest);
  const stale = routerMoved || changed(loadedRouter.version, router.version) || entryChanged || pinChanged
    || changed(loaded?.leanVersion, disk.leanVersion) || changed(loaded?.engineVersion, disk.engineVersion);
  const compatible = disk.name === PI_RUNTIME && disk.engineName === ENGINE_PACKAGE
    && supportedEngine(disk.enginePin) && disk.enginePin === disk.engineVersion
    && hasChildContext(globalThis[CONTEXT]) && hasVersion(loaded?.leanVersion)
    && supportedEngine(loaded?.engineVersion) && hasVersion(disk.leanVersion)
    && loadedRouter.version !== undefined && router.version !== undefined;
  if (!stale && compatible) return;

  const version = value => typeof value === 'string' ? JSON.stringify(value) : 'unknown';
  const requirement = `Task Router requires ${PI_RUNTIME} with a v1 child-context service and an exact stable ${ENGINE_PACKAGE} pin (0.26.3 or later in 0.26.x, or 0.27.x) matching the installed engine.`;
  return [
    stale && 'Task Router detected a stale installation.',
    !compatible && requirement,
    `Found subagent from ${disk.source ?? 'unknown source'}${entryChanged ? ` (running from ${loaded.entry}, now resolves to ${disk.entry})` : ''}.`,
    `Running: Router ${version(loadedRouter.version)}, lean ${version(loaded?.leanVersion)}, engine ${version(loaded?.engineVersion)}.`,
    `On disk: Router ${version(router.version)}, lean ${version(disk.leanVersion)}, engine ${version(disk.engineVersion)} (pin ${version(disk.enginePin)}).`,
    routerMoved && `Router moved from ${loadedRouter.manifest} to ${router.manifest}.`,
    pinChanged && `The startup pin was ${version(loaded.enginePin)}.`,
    disk.error, loadedRouter.error, router.error,
    'Ensure compatible packages are installed, then run /reload. Restart Pi if the problem persists after /reload.',
  ].filter(Boolean).join(' ');
}

function effectiveRoute(choice, ctx, getSupportedThinkingLevels) {
  const provider = choice.provider ?? ctx.model?.provider;
  if (!provider) throw new Error(`${choice.id}: no active parent provider to inherit.`);
  const exact = model => model?.provider === provider && model?.id === choice.model;
  const model = ctx.modelRegistry.find(provider, choice.model);
  const label = `${provider}/${choice.model}`;
  if (!exact(model) || !ctx.modelRegistry.getAvailable().some(exact)) {
    throw new Error(`${choice.id}: exact model ${label} is not available in Pi.`);
  }
  if (model.api === 'pi-virtual') throw new Error(`${choice.id}: ${label} is a virtual model; select a physical model.`);
  const levels = getSupportedThinkingLevels(model);
  if (!levels.includes(choice.thinking)) {
    throw new Error(`${choice.id}: ${label} does not support thinking '${choice.thinking}' (available: ${levels.join(', ')}).`);
  }
  return { provider, model: model.id, thinking: choice.thinking };
}

function sameSelection(ctx, route) {
  return ctx.model?.provider === route.provider && ctx.model?.id === route.model
    && ctx.thinkingLevel === route.thinking && ctx.model?.api !== 'pi-virtual';
}

function coldBrief(role, instructions, task = '') {
  return `# Role: ${role}\n\n${instructions}\n\nThe parent manages todo and delegation.\n\n# Assigned task\n\n${task}`;
}

const helpTopics = {
  choices: "op: \"choices\" discovers configured roles and candidates. Accepts `role` only (do not pass `task`, `candidate`, or `input` filters).\n\n- Omit `role` to list available roles and their optional descriptions.\n- Pass `role` to list full candidate IDs, `when` hints, and provider info (`provider: null` inherits the active parent provider at launch).\n- For `reasoning`, the response also includes `parent.model` and `parent.thinking`.\n\nExamples:\n- task_router({ op: \"choices\" })\n- task_router({ op: \"choices\", role: \"search\" })",
  run: "Pass candidate (full ID from choices) and task (self-contained brief with cwd/ref, scope, sources, constraints, acceptance checks and stop condition). Optional input JSON: background (boolean, default true), isolation (off or worktree), name (agent handle), max_turns (positive integer). Wait for completion and use subagent result with the run ID. Continue a live child with subagent run and resume in its input.",
  workflow: "Read `task_router({ op: \"help\", input: \"guide\" })` before authoring a workflow, and `subagent({ op: \"help\", input: \"workflow\" })` for native script syntax.\n\n- Use `op: \"workflow\"` when repeated steps, handoffs, and failure rules are known up front and batching or pipelining helps. Prefer direct `run` for exploration or changing scope. Ordinary `subagent` workflows are separate and require an explicit user request.\n- Pass a JSON string in `input`: `{ script | scriptPath | name, candidates, args?, resumeFromRunId? }`.\n  - `candidates`: full IDs of every candidate the script may call.\n  - `resumeFromRunId`: replay a settled workflow on the current branch before reload (omitted source, candidates, and args carry over). Start a new routed workflow after reload.\n- Script rules: start with `export const meta = { name, description }`; call `routeAgent(candidateId, brief, opts?)` instead of routed `agent()`, composed with native `parallel` and `pipeline`.\n  - `opts`: `label`, `phase`, `isolation`, `gate`, `disallowedTools`, `schema`.\n  - Check `agentError(label)` when `routeAgent` returns `null`. For one-level nested saved workflows, call `workflow(name, args)` or `workflow({ scriptPath }, args)` and `const route = routeAgent.withAgent(agent)` for native phase grouping.\n- Tracking: wait for the workflow completion notification for results (do not call `subagent result` on workflow task IDs). Inspect routes and failed steps in `/agents → Workflows`. Workflow completion is separate from independent verification.",
};

function parseOptions(op, input, keys) {
  let parsed;
  try { parsed = JSON.parse(input ?? ''); }
  catch { throw new Error(`${op} input must be a JSON object.`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${op} input must be a JSON object.`);
  }
  const unknown = Object.keys(parsed).find(key => !keys.includes(key));
  if (unknown !== undefined) throw new Error(`${op} input does not accept ${JSON.stringify(unknown)}.`);
  return parsed;
}

function parseRunOptions(input) {
  if (input === undefined) return {};
  const options = parseOptions('run', input, ['background', 'isolation', 'name', 'max_turns']);
  const { background, isolation, name, max_turns } = options;
  if (background !== undefined && typeof background !== 'boolean') throw new Error('run background must be a boolean.');
  if (isolation !== undefined && !['off', 'worktree'].includes(isolation)) throw new Error('run isolation must be off or worktree.');
  if (name !== undefined && (typeof name !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(name))) throw new Error('run name must contain only letters, digits, underscores or hyphens.');
  if (max_turns !== undefined && (!Number.isInteger(max_turns) || max_turns < 1)) throw new Error('run max_turns must be a positive integer.');
  return options;
}

function parseWorkflow(input) {
  const parsed = parseOptions('workflow', input, ['script', 'scriptPath', 'name', 'candidates', 'args', 'resumeFromRunId']);
  for (const key of ['script', 'scriptPath', 'name']) {
    if (Object.hasOwn(parsed, key) && (typeof parsed[key] !== 'string' || !parsed[key].trim())) {
      throw new Error(`workflow ${key} must be a non-empty string.`);
    }
  }
  if (Object.hasOwn(parsed, 'resumeFromRunId') && (typeof parsed.resumeFromRunId !== 'string' || !WORKFLOW_ID.test(parsed.resumeFromRunId))) {
    throw new Error('workflow resumeFromRunId must be an earlier workflow run ID.');
  }
  if ((!parsed.resumeFromRunId || Object.hasOwn(parsed, 'candidates'))
    && (!Array.isArray(parsed.candidates) || parsed.candidates.length === 0
      || parsed.candidates.some(id => typeof id !== 'string' || !id)
      || new Set(parsed.candidates).size !== parsed.candidates.length)) {
    throw new Error('workflow requires distinct full candidate IDs, or inherits them on replay.');
  }
  return parsed;
}

function workflowSource({ script, scriptPath, name }) {
  // Match lean's source precedence.
  if (scriptPath) return { scriptPath: scriptPath.trim() };
  if (script) return { script };
  if (name) return { name: name.trim() };
}

function routedScript(script, token, routes) {
  // Native workflow() shares the worker's VM with its parent and gives each
  // saved script its own scoped agent function. Share the route helper and
  // label counters in that VM, and let a saved script bind to its agent scope.
  const specs = Object.fromEntries([...routes].map(([id, { type, requested, fingerprint }]) => [id, {
    type, model: `${requested.provider}/${requested.model}`, effort: requested.thinking, fingerprint,
  }]));
  return `Object.defineProperty(globalThis, "routeAgent", { value: taskRouterWorkflowHelper() });
${script}

function taskRouterWorkflowHelper() {
  const routes = ${JSON.stringify(specs)};
  const counts = new Map();
  function withAgent(launch) {
    if (typeof launch !== "function") throw new Error("routeAgent.withAgent expects the scoped agent function.");
    return function routeAgent(candidate, task, opts = {}) {
      if (typeof candidate !== "string" || !Object.hasOwn(routes, candidate)) {
        throw new Error("Undeclared Task Router candidate: " + candidate);
      }
      if (typeof task !== "string" || !task.trim()) throw new Error("routeAgent requires a cold-start brief.");
      if (!opts || typeof opts !== "object" || Array.isArray(opts) ||
          Object.keys(opts).some(key => !["label", "phase", "isolation", "gate", "disallowedTools", "schema"].includes(key))) {
        throw new Error("routeAgent accepts only label, phase, isolation, gate, disallowedTools and schema.");
      }
      const route = routes[candidate];
      let label = opts.label;
      if (label == null) {
        const next = (counts.get(candidate) ?? 0) + 1;
        counts.set(candidate, next);
        label = candidate + "#" + next;
      }
      const mode = opts.schema === undefined ? "" : " structured";
      return launch("Task Router workflow ${token} " + candidate + " " + route.fingerprint + mode + "\\n" + task, {
        ...opts, label, agentType: route.type, model: route.model, effort: route.effort
      });
    };
  }
  return Object.assign(withAgent(globalThis.agent), { withAgent });
}\n`;
}

function installChildGuard(pi, configuredScope) {
  let run;
  let permitted;
  let applyScope;
  pi.on('session_start', () => { applyScope = configuredScope?.(); });
  const reject = reason => {
    run.error ??= reason;
  };
  const permits = name => permitted.has(name) || (run.structured && name === STRUCTURED_OUTPUT
    && pi.getAllTools().some(tool => tool.name === STRUCTURED_OUTPUT
      && tool.sourceInfo?.source === 'sdk' && tool.sourceInfo.path === `<sdk:${STRUCTURED_OUTPUT}>`));
  const check = ctx => {
    if (run.error) return false;
    if (!sameSelection(ctx, run.requested)) {
      reject(`Task Router child route does not match ${routeLabel(run.requested)}.`);
      return false;
    }
    const extra = pi.getActiveTools().filter(name => !permits(name));
    if (extra.length) {
      reject(`Task Router ${run.type} has unapproved active tools: ${extra.join(', ')}.`);
      return false;
    }
    return true;
  };
  const rejectedInput = { action: 'transform', text: 'Task Router rejected this dispatch.' };
  pi.on('input', (event, ctx) => {
    if (run) {
      if (check(ctx)) return;
      return rejectedInput;
    }
    const match = BRIEF.exec(event.text);
    const workflow = WORKFLOW_BRIEF.exec(event.text);
    let launch = match ? pending().get(match[1]) : undefined;
    let brief;
    if (launch) {
      pending().delete(match[1]);
      brief = event.text.slice(match[0].length);
    } else if (workflow) {
      const scope = workflowScope().getStore();
      const route = scope?.token === workflow[1] ? scope.routes.get(workflow[2]) : undefined;
      if (route?.fingerprint === workflow[3]) {
        launch = { ...route.policy, requested: route.requested, structured: workflow[4] === 'structured' };
        brief = route.brief + event.text.slice(workflow[0].length);
      }
    }
    const prompt = ctx.getSystemPrompt();
    const template = /^<active_agent name="(task-router-native-[^"]+)"\/>\n\n/.exec(prompt)?.[1];
    if (launch) {
      run = launch;
      permitted = run.selectors ?? new Set(allowedTools(run.type));
      if (template !== run.type || !prompt.includes(`<!-- ${run.type} -->`)) {
        reject(`Task Router child did not start with template '${run.type}'.`);
      } else if (run.selectors) {
        if (!applyScope) {
          reject('Task Router could not bind the configured tool scope in this child.');
        } else {
          try { applyScope({ tools: run.selectors, allowStructured: run.structured }); }
          catch (error) { reject(`Task Router could not apply the configured tool scope: ${error.message}`); }
        }
      }
      if (check(ctx)) return { action: 'transform', text: brief };
      return rejectedInput;
    }
    // Without a live route, ordinary child prompts pass through and reserved
    // templates fail on both fresh launches and cold reopen attempts.
    if (!template) return;
    run = { type: template };
    reject('Reserved Task Router workflow children require a live task_router workflow route.');
    return rejectedInput;
  });
  // A handled input does not start a turn, so lean records empty success.
  // Abort the sanitized turn before streaming and give lean a failed assistant
  // message to persist and publish through its native completion path.
  pi.on('context', (_event, ctx) => {
    if (run && !check(ctx)) ctx.abort();
  });
  pi.on('before_provider_request', (_event, ctx) => {
    if (run && !check(ctx)) ctx.abort();
  });
  pi.on('tool_call', ({ toolName }, ctx) => {
    if (run && (!check(ctx) || !permits(toolName))) {
      reject(`Task Router ${run.type} attempted unapproved tool '${toolName}'.`);
      ctx.abort();
      return { block: true, reason: run.error };
    }
  });
  pi.on('message_end', ({ message }, ctx) => {
    if (!run || message.role !== 'assistant') return;
    if (!run.error && !['error', 'aborted'].includes(message.stopReason)) {
      if (message.provider === run.requested.provider && message.model === run.requested.model
          && message.thinkingLevel === run.requested.thinking && sameSelection(ctx, run.requested)) {
        run.actual = run.requested;
      } else {
        reject(`Task Router observed a response outside ${routeLabel(run.requested)}.`);
        ctx.abort();
      }
    }
    if (run.error) {
      return { message: { ...message, content: [{ type: 'text', text: run.error }], stopReason: 'error', errorMessage: run.error } };
    }
  });
}

const routeLabel = ({ provider, model, thinking }) => `${provider}/${model} (${thinking})`;
const reserved = type => typeof type === 'string' && type.toLowerCase().startsWith(TEMPLATE_PREFIX);

function leanArgs(input) {
  let advanced;
  try { advanced = JSON.parse(input.input ?? '{}'); }
  catch { return input; } // lean reports malformed input
  return { ...advanced, ...input };
}

// Only retain guard decisions, never full session entries or agent results.
function branchGuards() {
  const failures = new Map();
  const routed = new Set();
  const workflows = new Set();
  let leaf = null;
  function clear() {
    leaf = null;
    failures.clear();
    routed.clear();
    workflows.clear();
  }
  function refresh(manager) {
    const next = manager.getLeafId();
    if (next === leaf) return;
    const changes = [];
    let cursor = next;
    while (cursor && cursor !== leaf) {
      const entry = manager.getEntry(cursor);
      // Like Pi getBranch(), keep the reachable suffix of a recovered session.
      if (!entry) break;
      if (entry.type === 'custom' && GUARD_ENTRIES.has(entry.customType)) {
        changes.push(entry);
      }
      cursor = entry.parentId;
    }
    // The old leaf is not an ancestor after a rewind or branch switch.
    if (cursor !== leaf) clear();
    for (const { customType, data } of changes.reverse()) {
      if (!data?.id) continue;
      if (customType === FAILURE_ENTRY) failures.set(data.id, data.error);
      else if (customType === WORKFLOW_ENTRY) workflows.add(data.id);
      else if (reserved(data.type)) routed.add(data.id);
      else routed.delete(data.id);
    }
    leaf = next;
  }
  return { clear, refresh, failures, routed, workflows };
}

const LOOKUP_TIMEOUT = Symbol('agent lookup timeout');

function liveAgent(pi, agentId) {
  const channel = 'subagents:rpc:get';
  const requestId = randomUUID();
  return new Promise(resolve => {
    const finish = agent => { clearTimeout(timer); unsubscribe(); resolve(agent); };
    const unsubscribe = pi.events.on(`${channel}:reply:${requestId}`, reply => finish(reply.success ? reply.data?.agent : undefined));
    const timer = setTimeout(finish, 500, LOOKUP_TIMEOUT);
    pi.events.emit(channel, { agentId, requestId });
  });
}


export function installRouter(pi, host) {
  let child = false;
  let snapshot;
  let loadedExecutor;
  let runtimeSettings;
  let settingsError;
  let activatedPackages = [];
  const guards = branchGuards();
  const runs = new Map();
  const routedWorkflows = new Map();
  // A workflow may settle on a sibling branch. Its saved terminal record can
  // be replayed there after reload, even though the launch marker is elsewhere.
  // Session-wide ownership can only deny native replay, never authorize it.
  let savedWorkflowIds;
  function ownsWorkflow(manager, id) {
    if (routedWorkflows.has(id)) return true;
    if (!savedWorkflowIds) {
      const ids = new Set();
      for (const entry of manager.getEntries()) {
        if (entry.type === 'custom' && entry.customType === WORKFLOW_ENTRY && entry.data?.id) ids.add(entry.data.id);
      }
      savedWorkflowIds = ids;
    }
    return savedWorkflowIds.has(id);
  }
  const inlineSources = new Map();

  // The child ALS is active during factory activation. On the parent, wait
  // for all factories before rechecking the context during session_start.
  const isChild = () => {
    const service = globalThis[CONTEXT];
    return hasChildContext(service) && service.isChildSession() === true;
  };
  if (isChild()) {
    installChildGuard(pi, host.configuredScope);
    return;
  }

  const packages = ctx => packageSources(host.listPackages(ctx.cwd, host.getAgentDir(), ctx.isProjectTrusted()));
  const check = (type, ctx) => {
    if (type === CONFIGURED_TYPE && !host.configuredScope) {
      throw new Error('This Pi host lacks the tool registry hooks required by Task Router configured templates.');
    }
    return checkTemplate({
      agentDir: host.getAgentDir(), cwd: ctx.cwd, type, parseFrontmatter: host.parseFrontmatter,
      packages: [...activatedPackages, ...packages(ctx)], gate: runtimeSettings?.packageAgents,
    });
  };
  const strictFallback = () => runtimeSettings?.fallbackSubagent === false
    || String(runtimeSettings?.fallbackSubagent).trim().toLowerCase() === 'none';
  const saveFailure = (id, run) => {
    if (run.error && !run.failureSaved) {
      pi.appendEntry(FAILURE_ENTRY, { id, error: run.error });
      run.failureSaved = true;
    }
  };
  const settle = ({ id }) => {
    const run = runs.get(id);
    if (!run) return;
    pending().delete(run.token);
    saveFailure(id, run);
  };
  pi.events.on('subagents:completed', settle);
  pi.events.on('subagents:failed', settle);
  pi.events.on('subagents:settings_changed', ({ settings }) => { runtimeSettings = settings; });
  pi.on('session_shutdown', () => {
    for (const run of runs.values()) pending().delete(run.token);
    guards.clear();
    runs.clear();
    routedWorkflows.clear();
    savedWorkflowIds = undefined;
    inlineSources.clear();
  });
  pi.on('session_start', (_event, ctx) => {
    guards.clear();
    savedWorkflowIds = undefined;
    child = isChild();
    if (child) return;
    loadedExecutor ??= executorSnapshot(pi);
    snapshot = loadSnapshot(host.getAgentDir());
    if (snapshot.error) ctx.ui.notify(snapshot.error, 'error');
    settingsError = undefined;
    try {
      runtimeSettings = readPiRuntimeSettings(host.getAgentDir(), ctx.cwd);
      activatedPackages = packages(ctx);
    } catch (error) { settingsError = error.message; }
    pi.registerTool({ ...definition, promptGuidelines: snapshot.prompt ? [snapshot.prompt] : [], execute });
  });
  pi.on('resources_discover', () => child ? undefined : { skillPaths: [SKILL] });
  pi.on('before_agent_start', ({ systemPromptOptions }) => {
    if (child || !systemPromptOptions.selectedTools?.includes(TOOL)) return;
    const guidelines = systemPromptOptions.toolGuidelines;
    const lean = guidelines?.[EXECUTOR];
    if (lean) {
      guidelines[EXECUTOR] = lean.map(rule => rule.replace(
        'workflow requires an explicit workflow request.',
        'its workflow needs an explicit request.',
      ));
    }
    if (runtimeSettings?.workflowsEnabled === false) {
      (systemPromptOptions.promptGuidelines ??= []).push('Workflow is disabled here. Coordinate bounded phases with direct runs and report the limit if the user explicitly needs a workflow.');
    }
  });

  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName !== EXECUTOR) return;
    if (event.input.op === 'workflow') {
      const resumeFromRunId = leanArgs(event.input).resumeFromRunId;
      const resumeId = typeof resumeFromRunId === 'string' ? resumeFromRunId.trim() : undefined;
      if (!resumeId) return;
      if (ownsWorkflow(ctx.sessionManager, resumeId)
          && !(event.parentToolCallId && workflowScope().getStore()?.resumeFromRunId === resumeId)) {
        return { block: true, reason: 'Replay routed workflows with task_router workflow and resumeFromRunId. After reload, start a new routed workflow.' };
      }
      return;
    }
    if (event.input.op !== 'run') return;
    const args = leanArgs(event.input);
    if (!args.resume) {
      if (!reserved(args.subagent_type)) return;
      const token = BRIEF.exec(args.prompt ?? '')?.[1];
      if (event.parentToolCallId && token && pending().get(token)?.type === args.subagent_type) return;
      return { block: true, reason: 'Start reserved Task Router templates with task_router run.' };
    }
    const id = args.resume;
    const run = runs.get(id);
    guards.refresh(ctx.sessionManager);
    if (!run && !reserved(args.subagent_type) && !guards.routed.has(id)) return;
    const refusal = reason => ({ block: true, reason: `Task Router cannot resume ${id}: ${reason}` });
    if (!run) return refusal('the original routed child is no longer live. Its saved result retains this ID.');
    if (run.error) return refusal(run.error);
    if (!run.actual) return refusal('the original route has not been verified.');
    if (!guards.routed.has(id)) return refusal('the original routed child is not on the current branch.');
    const unavailable = executorProblem(pi, pi.getActiveTools().includes(EXECUTOR), loadedExecutor);
    if (unavailable) return refusal(unavailable);
    if (settingsError || !strictFallback()) return refusal(settingsError ?? 'set fallbackSubagent to none and reload.');
    try {
      check(run.type, ctx);
      effectiveRoute({ id, ...run.requested }, ctx, host.getSupportedThinkingLevels);
    } catch (error) { return refusal(error.message); }
    const agent = await liveAgent(pi, id);
    if (agent === LOOKUP_TIMEOUT) return refusal('live agent lookup timed out; retry the resume.');
    if (agent?.saved === true || agent?.type !== run.type || !['completed', 'steered'].includes(agent.status)) {
      return refusal('the original child is not available for live continuation.');
    }
  });

  const failureFor = (id, ctx) => {
    const error = runs.get(id)?.error;
    if (error) return error;
    guards.refresh(ctx.sessionManager);
    return guards.failures.get(id);
  };

  pi.on('tool_result', (event, ctx) => {
    if (event.toolName !== EXECUTOR || event.isError) return;
    if (event.input.op === 'help' && typeof event.input.input === 'string'
        && event.input.input.trim() === 'workflow' && pi.getActiveTools().includes(TOOL)) {
      const text = 'For task_router workflow, declare every candidate ID in candidates. '
        + 'Use routeAgent(candidateId, task, opts), for example routeAgent("verify:default", "Check the diff", { label: "check" }). '
        + 'Pass schema in opts for a validated object. The help below describes the ordinary workflow operation and its native script primitives.';
      return { content: [{ type: 'text', text }, ...event.content] };
    }
    const args = leanArgs(event.input);
    const id = args.op === 'result' ? args.agent_id : args.op === 'run' ? args.resume : undefined;
    if (!id) return;
    const error = failureFor(id, ctx);
    if (error) return result(`Agent ${id} failed: ${error}`, { ...event.details, agentId: id, status: 'error', error }, true);
  });

  async function execute(_callId, params, signal, onUpdate, ctx) {
    if (params.op === 'help') {
      if (Object.keys(params).some(key => !['op', 'input'].includes(key))) {
        return result('help only accepts an optional topic in input.', {}, true);
      }
      const topic = params.input?.trim();
      const index = 'Help topics: choices, run, workflow, guide. Pass a topic in input.';
      if (!topic) return result(index);
      if (topic === 'guide') return result(readFileSync(SKILL, 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '').trim());
      return Object.hasOwn(helpTopics, topic) ? result(helpTopics[topic]) : result(index, {}, true);
    }
    if (snapshot.error) return result(snapshot.error, {}, true);
    if (params.op === 'choices') {
      if (Object.keys(params).some(key => !['op', 'role'].includes(key))) {
        return result('Use {"op":"choices"} or {"op":"choices","role":"search"}. Supply the task only when launching run.', {}, true);
      }
      const limits = { max_concurrent: snapshot.maxConcurrent, max_coding_repairs: snapshot.maxCodingRepairs };
      const selected = snapshot.roles.get(params.role);
      if (params.role !== undefined && !selected) return result(`Unknown role '${params.role}' in ${snapshot.filename}.`, {}, true);
      const data = selected
        ? { role: params.role, template: selected.template, candidates: [...snapshot.candidates.values()].filter(choice => choice.role === params.role), ...limits }
        : { roles: [...snapshot.roles].map(([role, { template, description }]) => ({
          role, template, ...(description === undefined ? {} : { description }),
        })), ...limits };
      if (params.role === "reasoning") {
        data.parent = { model: ctx.model?.id, thinking: ctx.thinkingLevel };
      }
      return result(JSON.stringify(data, null, 2), data);
    }
    if (params.op === 'workflow') return executeWorkflow(params, signal, onUpdate, ctx);
    if (params.op !== 'run' || Object.keys(params).some(key => !['op', 'candidate', 'task', 'input'].includes(key)) || !params.task?.trim()) {
      return result('Use {"op":"run","candidate":"search:default","task":"Find the value and cite its line."}. Pass optional settings only in input JSON.', {}, true);
    }
    const options = parseRunOptions(params.input);
    const choice = snapshot.candidates.get(params.candidate);
    if (!choice) return result(`Unknown candidate '${params.candidate ?? ''}' in ${snapshot.filename}; use choices for full IDs.`, {}, true);
    const unavailable = executorProblem(pi, ctx.tools.some(({ name }) => name === EXECUTOR), loadedExecutor);
    if (unavailable) return result(unavailable, {}, true);
    if (settingsError) return result(settingsError, {}, true);
    if (!strictFallback()) {
      return result('Set fallbackSubagent to "none" in the effective subagents.json and /reload before using task_router run.', {}, true);
    }
    if (options.isolation === 'worktree' && runtimeSettings?.worktreeIsolation === false) {
      return result('Worktree isolation is disabled in the effective subagents.json.', {}, true);
    }
    signal?.throwIfAborted();
    const role = snapshot.roles.get(choice.role);
    const policy = snapshot.templates.get(role.template);
    const { type } = policy;
    check(type, ctx);
    const requested = effectiveRoute(choice, ctx, host.getSupportedThinkingLevels);
    const token = randomUUID();
    const run = { ...policy, requested, token };
    pending().set(token, run);
    let keepPending = false;
    try {
      const outcome = await ctx.executeTool(EXECUTOR, {
        op: 'run',
        subagent_type: type,
        description: `Task Router ${choice.role}`,
        prompt: `Task Router dispatch ${token}\n${coldBrief(choice.role, role.instructions, params.task)}`,
        run_in_background: options.background ?? true,
        input: JSON.stringify({
          model: `${requested.provider}/${requested.model}`, thinking: requested.thinking, inherit_context: false,
          isolation: options.isolation, name: options.name, max_turns: options.max_turns,
        }),
      }, { signal, onUpdate });
      const { usage: _nestedUsage, ...upstream } = outcome.result;
      const details = upstream.details ?? {};
      const runId = details.agentId;
      const background = details.status === 'background';
      const invalid = !outcome.isError && (!runId || details.subagentType !== type || failedStatuses.has(details.status));
      const missingEvidence = !outcome.isError && !invalid && !background && !run.actual;
      const route = { candidate: choice.id, requested, actual: run.actual ?? null };
      const isError = outcome.isError || upstream.isError === true || invalid || missingEvidence || !!run.error;
      if (runId && details.subagentType === type) {
        runs.set(runId, run);
        saveFailure(runId, run);
      }
      keepPending = !isError && background && pending().has(token);
      const notes = [`Requested ${routeLabel(requested)}.${route.actual ? ` Observed ${routeLabel(route.actual)}.` : ' Actual route unverified.'}`];
      if (run.error) notes.push(run.error);
      if (invalid && !run.error && !failedStatuses.has(details.status)) {
        notes.push('The executor did not confirm the expected template and run ID. Inspect its response before retrying.');
      }
      if (missingEvidence && !run.error) notes.push('The child returned without verified model evidence. Inspect the existing run before taking any further action.');
      return {
        ...upstream,
        content: [...upstream.content, { type: 'text', text: notes.join('\n') }],
        details: { ...details, route, ...(run.error && { status: 'error', error: run.error }) },
        ...(isError && { isError: true }),
      };
    } finally {
      if (!keepPending) pending().delete(token);
    }
  }

  async function executeWorkflow(params, signal, onUpdate, ctx) {
    if (Object.keys(params).some(key => !['op', 'input'].includes(key))) {
      return result('workflow only accepts input JSON.', {}, true);
    }
    const unavailable = executorProblem(pi, ctx.tools.some(({ name }) => name === EXECUTOR), loadedExecutor);
    if (unavailable || settingsError) return result(unavailable ?? settingsError, {}, true);
    if (!strictFallback()) return result('Set fallbackSubagent to "none" and /reload before using routed workflows.', {}, true);
    if (runtimeSettings?.workflowsEnabled === false) return result('Lean workflows are disabled in the effective subagents.json.', {}, true);
    const input = parseWorkflow(params.input);
    const { resumeFromRunId } = input;
    const prior = routedWorkflows.get(resumeFromRunId);
    if (resumeFromRunId) {
      guards.refresh(ctx.sessionManager);
      if (!prior || !guards.workflows.has(resumeFromRunId)) {
        throw new Error(`No routed workflow '${resumeFromRunId}' in this session and branch. After reload, start a new routed workflow.`);
      }
    }
    const source = workflowSource(input) ?? prior?.source;
    if (!source) throw new Error('workflow requires script, scriptPath or a saved name.');
    const candidates = input.candidates ?? prior?.candidates;
    const args = Object.hasOwn(input, 'args') ? input.args : prior?.args;
    const cwd = ctx.cwd;
    const resolved = source.script !== undefined ? source : source.scriptPath
      ? { script: readWorkflowFile(path.resolve(cwd, source.scriptPath)), path: path.resolve(cwd, source.scriptPath) }
      : findNamedWorkflow(source.name, { cwd, agentDir: host.getAgentDir(), packages: packages(ctx), gate: runtimeSettings?.packageWorkflows });
    const routes = new Map();
    const templates = new Map();
    for (const id of candidates) {
      const choice = snapshot.candidates.get(id);
      if (!choice) throw new Error(`Unknown candidate '${id}' in ${snapshot.filename}; use choices for full IDs.`);
      if (choice.thinking === 'off') throw new Error(`${id}: lean workflow effort does not support 'off'; this candidate supports direct run only.`);
      const { template, instructions } = snapshot.roles.get(choice.role);
      const policy = snapshot.templates.get(template);
      const { type } = policy;
      if (!templates.has(type)) templates.set(type, check(type, ctx));
      const requested = effectiveRoute(choice, ctx, host.getSupportedThinkingLevels);
      const brief = coldBrief(choice.role, instructions);
      // The engine hashes prompts for journal replay. Include the parts of a
      // routed call that the worker otherwise cannot see, including its contract.
      const fingerprint = createHash('sha256').update(JSON.stringify([
        brief, requested, templates.get(type), policy.selectors && [...policy.selectors],
      ])).digest('hex');
      routes.set(id, { type, policy, requested, brief, fingerprint });
    }
    signal?.throwIfAborted();
    // Reuse the journal marker within this lineage so unchanged calls match.
    // Only this dispatch's async scope authorizes any child that runs live.
    const token = prior?.token ?? randomUUID();
    const script = routedScript(resolved.script, token, routes);
    const outcome = await workflowScope().run({ token, routes, resumeFromRunId }, () => ctx.executeTool(EXECUTOR, {
      op: 'workflow', input: JSON.stringify({ script, args, resumeFromRunId }),
    }, { signal, onUpdate }));
    const { usage: _nestedUsage, ...upstream } = outcome.result;
    // Lean also reports authoring errors and a missing workflow tool as text
    // without isError. A native task ID is the launch receipt.
    const taskId = upstream.details?.taskId;
    if (outcome.isError || upstream.isError || typeof taskId !== 'string' || !WORKFLOW_ID.test(taskId)) {
      return { ...upstream, isError: true };
    }
    // Share identical inline source without sharing arguments or replay tokens.
    let savedSource = resolved.path ? { scriptPath: resolved.path } : source;
    if (source.script !== undefined) {
      if (!inlineSources.has(source.script)) inlineSources.set(source.script, source);
      savedSource = inlineSources.get(source.script);
    }
    // Record ownership for the replay guard across reloads. Keep replay inputs
    // and authorization in memory, where they are tied to this activation.
    routedWorkflows.set(taskId, { source: savedSource, candidates, args, token });
    pi.appendEntry(WORKFLOW_ENTRY, { id: taskId });
    return {
      ...upstream,
      content: upstream.content.map(block => block.type === 'text' ? {
        ...block,
        text: block.text.replace('To iterate, edit the script file and call SubagentWorkflow again with scriptPath.',
          'Read the workflow result in its completion notification. Use subagent result only for individual direct runs. To iterate, call task_router workflow with resumeFromRunId and optionally provide an edited source.'),
      } : block),
    };
  }
}
