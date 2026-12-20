import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const lean = process.argv[2];
assert(lean, 'Usage: npm run test:pi-native -- <installed lean package directory> [pi executable]');
const engine = JSON.parse(readFileSync(path.join(lean, 'package.json'), 'utf8')).dependencies['@tintinweb/pi-subagents'];
const journalReplay = /^0\.27\.(0|[1-9]\d*)$/.test(engine);
// npm exposes pi.cmd on Windows. Launch the workspace CLI with Node without a shell.
const pi = process.argv[3] || process.execPath;
const piArgs = [];
if (!process.argv[3]) {
  const manifest = findPackageJSON('@earendil-works/pi-coding-agent', import.meta.url);
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8'));
  piArgs.push(path.resolve(path.dirname(manifest), bin.pi));
}
const root = fileURLToPath(new URL('../', import.meta.url));
const tmp = mkdtempSync(path.join(tmpdir(), 'task-router-pi-native-'));
const agentDir = path.join(tmp, 'agent');
const cwd = path.join(tmp, 'work');
const env = {
  PATH: process.env.PATH,
  ...(process.platform === 'win32' && {
    SystemRoot: process.env.SystemRoot, TEMP: tmp, TMP: tmp, USERPROFILE: path.join(tmp, 'home'),
  }),
  HOME: path.join(tmp, 'home'),
  PI_CODING_AGENT_DIR: agentDir,
  XDG_CONFIG_HOME: path.join(tmp, 'config'),
  XDG_DATA_HOME: path.join(tmp, 'data'),
  XDG_CACHE_HOME: path.join(tmp, 'cache'),
};
mkdirSync(path.join(agentDir, 'extensions'), { recursive: true });
mkdirSync(cwd);
const fixtureRead = path.join(cwd, 'workflow-readable.txt');
const fixtureWrite = path.join(cwd, 'workflow-forbidden.txt');
const fixtureDoc = path.join(cwd, 'doc-edit.txt');
writeFileSync(fixtureRead, 'Read permission works.');
writeFileSync(fixtureDoc, 'Original fixture text.');
const write = (name, text) => writeFileSync(path.join(agentDir, name), text);
const json = (name, value) => write(name, JSON.stringify(value));
const template = readFileSync(path.join(root, 'tests/fixtures/routing.toml'), 'utf8');
const initial = template.replace('[roles.coding]\n', '[roles.coding]\ninstructions = "CODER CONTRACT ORIGINAL"\n')
  .replace('model = "glm-5.3"\neffort = "max"', 'model = "worker"\neffort = "high"');
write('routing.toml', initial);
json('subagents.json', { fallbackSubagent: 'none', rememberAgents: true });
write('extensions/reload.js', `export default pi => pi.registerCommand('test-reload', { description: 'Reload fixture', handler: async (_, ctx) => { await ctx.reload(); } });`);
write('extensions/fixture-tools.js', `export default pi => {
  pi.on('session_start', () => {
    for (const [name, exposure] of [['fixture_echo', 'direct'], ['fixture_deferred', 'deferred']]) {
      pi.registerTool({ name, label: name, description: name, exposure, defaultActive: false,
        parameters: { type: 'object', properties: {} }, async execute() {
          return { content: [{ type: 'text', text: 'Fixture extension executed ' + name }], details: {} };
        } });
    }
  });
};`);
const workflowLog = path.join(tmp, 'workflows.jsonl');
write('extensions/workflow-observer.js', `import { appendFileSync } from 'node:fs';
export default pi => pi.events.on('subagents:workflow_settled', ({ id }) => {
  const requestId = 'workflow-probe-' + id;
  const off = pi.events.on('subagents:rpc:workflow_get:reply:' + requestId, reply => {
    off();
    appendFileSync(${JSON.stringify(workflowLog)}, JSON.stringify(reply) + '\\n');
  });
  pi.events.emit('subagents:rpc:workflow_get', { requestId, workflowId: id });
});`);
const fault = path.join(agentDir, 'change-audit-thinking');
write('extensions/child-fault.js', `import { existsSync, readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
export default pi => pi.on('session_start', async (_, ctx) => {
  const fault = ${JSON.stringify(fault)};
  if (!existsSync(fault) || !ctx.getSystemPrompt().includes('<!-- task-router-native-verify -->')) return;
  if (readFileSync(fault, 'utf8') === 'delayed') await setTimeout(600);
  pi.setThinkingLevel('off');
});`);

function cli(...args) {
  const result = spawnSync(pi, [...piArgs, ...args], { cwd, env, encoding: 'utf8', timeout: 30000 });
  appendFileSync(path.join(tmp, 'cli.log'), (result.stdout ?? '') + (result.stderr ?? ''));
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${args.join(' ')} failed (logs in ${tmp})`);
  return result.stdout;
}

const requests = [];
let action;
let stageStart = 0;
const server = createServer(async (req, res) => {
  const body = JSON.parse(await new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => resolve(text));
    req.on('error', reject);
  }));
  const messages = JSON.stringify(body.messages);
  const child = messages.includes('<active_agent name=\\\"task-router-native-') || messages.includes('<workflow_child>')
    || messages.includes('<active_agent name=\\\"Explore\\\"/>');
  const first = !requests.slice(stageStart).some(entry => !entry.child);
  requests.push({ path: req.url, body, child });
  appendFileSync(path.join(tmp, 'requests.jsonl'), `${JSON.stringify(requests.at(-1))}\n`);
  const noToolOutput = !body.messages.some(message => message.role === 'tool');
  const structured = child && noToolOutput && messages.includes('NESTED STRUCTURED AUDIT')
    && body.tools.find(tool => tool.function.name === 'StructuredOutput');
  const editArgs = { path: fixtureDoc, edits: [{ oldText: 'Original fixture text.', newText: 'Edited fixture text.' }] };
  const tools = structured ? [{ name: structured.function.name, args: { verdict: 'PASS' } }]
    : child && noToolOutput && messages.includes('CUSTOM TEMPLATE EDIT')
    ? [{ name: 'edit', args: editArgs }]
    : child && noToolOutput && messages.includes('CUSTOM TEMPLATE REMOVED DIRECT')
    ? [{ name: 'edit', args: { ...editArgs, edits: [{ oldText: 'Edited fixture text.', newText: 'Unexpected direct edit.' }] } }]
    : child && noToolOutput && messages.includes('CUSTOM TEMPLATE REMOVED NESTED')
    ? [{ name: 'codemode', args: { code: `text(await tools.fixture_echo({}));
text(ALL_TOOLS);
try { await tools.fixture_deferred({}); } catch (error) { text(String(error)); }
try { await tools.edit(${JSON.stringify({ ...editArgs, edits: [{ oldText: 'Edited fixture text.', newText: 'Unexpected nested edit.' }] })}); }
catch (error) { text(String(error)); }` } }]
    : child && messages.includes('WORKFLOW AUDIT Bounded child response.') && noToolOutput
    ? [{ name: 'codemode', args: { code: `text(await tools.read({ path: ${JSON.stringify(fixtureRead)} }));
try { await tools.write({ path: ${JSON.stringify(fixtureWrite)}, content: 'unexpected write' }); }
catch (error) { text(String(error)); }` } }]
    : !child && first && action;
  const delta = tools ? { role: 'assistant', tool_calls: tools.map((tool, index) => ({
    index, id: `call_${requests.length}_${index}`, type: 'function',
    function: { name: tool.name, arguments: JSON.stringify(tool.args) },
  })) } : { role: 'assistant', content: child ? 'Bounded child response.' : 'Parent done.' };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify({ id: 'completion-test', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: tools ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } })}\n\ndata: [DONE]\n\n`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const model = id => ({ id, reasoning: true, thinkingLevelMap: { xhigh: 'xhigh' } });
const provider = name => ({ baseUrl: `http://127.0.0.1:${port}/${name}/v1`, api: 'openai-completions', apiKey: 'local-fixture', models: [model('parent'), model('worker'), model('updated')] });
json('models.json', { providers: { 'test-a': provider('a'), 'test-b': provider('b') } });

let proc;
const events = [];
try {
  const piVersion = cli('--version').trim();
  cli('install', root);
  cli('install', path.resolve(lean));
  proc = spawn(pi, [...piArgs, '--mode', 'rpc', '--offline', '--no-mcp', '--no-session', '--model', 'test-a/parent'], { cwd, env });
  proc.stderr.on('data', chunk => appendFileSync(path.join(tmp, 'cli.log'), chunk));
  const lines = createInterface({ input: proc.stdout });
  const listeners = new Set();
  lines.on('line', line => {
    appendFileSync(path.join(tmp, 'events.jsonl'), `${line}\n`);
    let event;
    try { event = JSON.parse(line); } catch { return; }
    events.push(event);
    for (const listener of listeners) listener(event);
  });
  const wait = predicate => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      listeners.delete(listener);
      const last = events.at(-1)?.type ?? "no RPC events (cold start)";
      reject(new Error(`Timed out waiting for Pi after ${last}; exit=${proc.exitCode}. Logs in ${tmp}`));
    }, events.length ? 20000 : 60000);
    function listener(event) {
      if (!predicate(event)) return;
      clearTimeout(timer);
      listeners.delete(listener);
      resolve(event);
    }
    listeners.add(listener);
  });
  let id = 0;
  async function rpc(type, args = {}) {
    const callId = String(++id);
    const response = wait(event => event.type === 'response' && event.id === callId);
    proc.stdin.write(`${JSON.stringify({ type, id: callId, ...args })}\n`);
    const event = await response;
    assert(event.success, JSON.stringify(event));
    return event.data;
  }
  async function runPrompt(message, calls) {
    stageStart = requests.length;
    action = calls;
    const start = events.length;
    const settled = wait(event => event.type === 'agent_settled');
    await rpc('prompt', { message });
    await settled;
    return events.slice(start);
  }
  async function prompt(message, args, name = 'task_router') {
    const received = await runPrompt(message, args && [{ name, args }]);
    return received.find(event => event.type === 'tool_execution_end' && event.toolName === name && !event.parentToolCallId);
  }

  const settleWorkflow = async (message, name, args) => {
    const start = events.length;
    const launch = await prompt(message, args, name);
    assert.equal(launch?.isError, false, JSON.stringify(launch));
    const id = launch.result.details.taskId;
    assert.match(id, /^wf_/);
    const noticeForId = event => event.type === 'message_end' && event.message?.customType === 'subagent-notification'
      && event.message.details.id === id;
    const notice = events.slice(start).find(noticeForId) ?? await wait(noticeForId);
    if (!events.slice(events.indexOf(notice) + 1).some(event => event.type === 'agent_settled')) {
      await wait(event => event.type === 'agent_settled');
    }
    const reply = readFileSync(workflowLog, 'utf8').trim().split('\n').map(JSON.parse)
      .find(entry => entry.data?.workflow?.id === id);
    assert(reply?.success, `native workflow ${id} must be available in workflow_get`);
    return { workflow: reply.data.workflow, notice: notice.message };
  };

  await prompt('Just a simple question.');
  const first = requests[0].body;
  const declaration = first.tools.find(tool => tool.function.name === 'task_router');
  assert(declaration, 'Router should be declared in the first ordinary request');
  const systemText = body => JSON.stringify(body.messages.filter(message => ['system', 'developer'].includes(message.role)));
  const system = systemText(first);
  assert.deepEqual(Object.keys(declaration.function.parameters.properties).sort(), ['candidate', 'input', 'op', 'role', 'task']);
  assert.match(system, /Use task_router when parallel execution, context isolation/);
  assert.match(system, /Delegate self-contained tasks with clear outcomes and constraints/);
  assert.match(system, /Use reasoning for difficult problems and consequential decisions/);
  assert.match(system, /Use verify when independent validation adds value/);
  assert.match(system, /Query choices by role/);
  assert.match(declaration.function.description, /subagent directly/);
  assert.doesNotMatch(JSON.stringify(first), /task-routing\/SKILL\.md|CODER CONTRACT ORIGINAL|Default implementation with clear boundaries|## Brief and ownership/);
  const commands = await rpc('get_commands');
  assert(commands.commands.some(command => command.name === 'skill:task-routing'));
  const help = await prompt('Show workflow help.', { op: 'help', input: 'workflow' });
  assert.equal(help.isError, false);
  assert.match(help.result.content[0].text, /input: "guide"/);
  assert.match(help.result.content[0].text, /routeAgent\(candidateId, brief, opts\?\)/);
  const guide = await prompt('Show the routing guide.', { op: 'help', input: 'guide' });
  assert.equal(guide.isError, false);
  assert.match(guide.result.content[0].text, /## Acceptance and repair/);

  for (const args of [['init', '-q'], ['add', path.basename(fixtureRead)],
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture baseline']]) {
    const git = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(git.status, 0, git.stderr);
  }
  const isolated = await prompt('Run a named coder in a worktree with a turn limit.', {
    op: 'run', candidate: 'coding:default', task: 'WORKTREE CODER',
    input: JSON.stringify({ background: false, isolation: 'worktree', name: 'fixture-coder', max_turns: 2 }),
  });
  assert.equal(isolated.isError, false, JSON.stringify(isolated));
  assert(isolated.result.details.tags.some(tag => /worktree/.test(tag)), JSON.stringify(isolated));
  assert(isolated.result.details.tags.some(tag => /max turns: 2/.test(tag)), JSON.stringify(isolated));
  const isolatedId = isolated.result.details.agentId;
  assert.deepEqual(isolated.result.details.route.actual, { provider: 'test-a', model: 'worker', thinking: 'high' });
  const isolatedRequest = requests.slice(stageStart).find(request => request.child);
  assert.match(isolatedRequest.path, /^\/a\//);
  assert.equal(isolatedRequest.body.reasoning_effort, 'high');
  assert.match(JSON.stringify(isolatedRequest.body.messages), /CODER CONTRACT ORIGINAL.*WORKTREE CODER/);
  assert.doesNotMatch(JSON.stringify(isolatedRequest.body), /task_router|task-routing\/SKILL.md|Just a simple question|Task Router dispatch [0-9a-f-]{36}/);
  assert(isolatedRequest.body.tools.some(tool => tool.function.name === 'edit'));
  assert.match(JSON.stringify(isolatedRequest.body.messages[0]), new RegExp(`pi-agent-${isolatedId}-`));
  assert(events.some(event => event.type === 'entry_appended' && event.entry?.data?.id === isolatedId
    && event.entry.data.alias === 'fixture-coder'), 'lean must retain the requested handle');

  write('routing.toml', initial.replace('CODER CONTRACT ORIGINAL', 'CODER CONTRACT UPDATED')
    .replace('model = "worker"\neffort = "high"', 'model = "updated"\neffort = "low"\nprovider = "test-b"')
    .replace('Default implementation with clear boundaries; use a stronger candidate for complex judgment or cross-module coordination', 'updated choice text')
    + '\n[roles.audit]\ntemplate = "verify"\ninstructions = "AUDIT UPDATED CONTRACT"\nmodel = "updated"\neffort = "medium"\nprovider = "test-b"\n'
    + 'options = [{id = "local", model = "worker", effort = "high"}]\n');
  assert.equal((await rpc('prompt', { message: '/test-reload' })).disposition, 'handled');
  const updated = await prompt('Show updated choices.', { op: 'choices', role: 'coding' });
  assert.deepEqual(updated.result.details.candidates[0], { id: 'coding:default', role: 'coding', model: 'updated', thinking: 'low', provider: 'test-b', when: 'updated choice text' });
  const current = requests.slice(stageStart).find(request => !request.child).body;
  assert.deepEqual(current.tools.find(tool => tool.function.name === 'task_router'), declaration);
  assert.doesNotMatch(JSON.stringify(current.tools), /updated choice text|roles\.audit/);
  const reroute = await prompt('Dispatch updated.', { op: 'run', candidate: 'coding:default', task: 'COLD START UPDATED', input: JSON.stringify({ background: false }) });
  assert.equal(reroute.isError, false, JSON.stringify(reroute));
  assert.deepEqual(reroute.result.details.route.actual, { provider: 'test-b', model: 'updated', thinking: 'low' });
  const changedChild = requests.slice(stageStart).find(request => request.child);
  assert.match(changedChild.path, /^\/b\//);
  assert.equal(changedChild.body.reasoning_effort, 'low');
  assert.match(JSON.stringify(changedChild.body.messages), /CODER CONTRACT UPDATED.*COLD START UPDATED/);

  const background = await prompt('Run in background.', { op: 'run', candidate: 'audit:default', task: 'BACKGROUND AUDIT' });
  assert.equal(background.isError, false, JSON.stringify(background));
  assert.equal(background.result.details.status, 'background');
  assert.equal(background.result.details.route.actual, null);
  const agentId = background.result.details.agentId;
  const returned = await prompt('Read the existing run.', { op: 'result', agent_id: agentId, input: '{"wait":true}' }, 'subagent');
  assert.equal(returned.isError, false, JSON.stringify(returned));
  assert.match(JSON.stringify(returned.result.content), /Bounded child response/);
  assert.equal(requests.filter(request => request.child && JSON.stringify(request.body.messages).includes('BACKGROUND AUDIT')).length, 1);

  const resumeArgs = { op: 'run', subagent_type: 'task-router-native-verify', description: 'Continue same audit', prompt: 'LIVE AUDIT CONTINUATION', run_in_background: false, input: JSON.stringify({ resume: agentId }) };
  const resumed = await prompt('Continue the live run.', resumeArgs, 'subagent');
  assert.equal(resumed.isError, false, JSON.stringify(resumed));
  assert.equal(resumed.result.details.agentId, agentId);
  const continuation = requests.slice(stageStart).filter(request => request.child);
  assert.equal(continuation.length, 1);
  assert.match(continuation[0].path, /^\/b\//);
  assert.equal(continuation[0].body.model, 'updated');
  assert.equal(continuation[0].body.reasoning_effort, 'medium');

  const routedWorkflow = (script, candidates, args) => ({ op: 'workflow', input: JSON.stringify({ script, candidates, args }) });
  const workflowSource = `export const meta = { name: 'routed-check', description: 'Implement and independently audit a settled item' };
return pipeline(args.items,
  item => routeAgent('coding:default', 'WORKFLOW CODER ' + item, { label: 'coder' }),
  implemented => parallel([
    () => routeAgent('audit:local', 'WORKFLOW AUDIT ' + implemented, { label: 'auditor' }),
    () => routeAgent('audit:default', 'WORKFLOW AUDIT PEER ' + implemented, { label: 'peer' }),
  ]),
  async results => [...results, await agent('WORKFLOW LIVE AUDIT FOLLOW-UP', { resume: 'auditor', label: 'follow-up' })]);`;
  const { workflow, notice } = await settleWorkflow('Run the routed pipeline.', 'task_router',
    routedWorkflow(workflowSource, ['coding:default', 'audit:local', 'audit:default'], { items: ['fixture-item'] }));
  assert.equal(workflow.status, 'completed');
  assert.deepEqual(workflow.result, [['Bounded child response.', 'Bounded child response.', 'Bounded child response.']]);
  assert.deepEqual(workflow.agents.map(child => [child.label, child.agentType, child.thinking]), [
    ['coder', 'task-router-native-coding', 'low'],
    ['auditor', 'task-router-native-verify', 'high'],
    ['peer', 'task-router-native-verify', 'medium'],
    ['follow-up', 'task-router-native-verify', 'high'],
  ]);
  assert.equal(workflow.agents[3].recordId, workflow.agents[1].recordId);
  assert.match(notice.content, /Workflow "routed-check" completed.*4\/4 agents/);
  const workflowCalls = requests.slice(stageStart).filter(request => request.child);
  assert.equal(workflowCalls.length, 5, 'three child starts, one codemode follow-up and one native resume');
  const permissionCheck = workflowCalls.flatMap(request => request.body.messages).find(message => message.role === 'tool');
  assert.match(JSON.stringify(permissionCheck), /Read permission works\./);
  assert.match(JSON.stringify(permissionCheck), /tools\.write does not exist/);
  assert(!existsSync(fixtureWrite));
  for (const [task, provider, model, effort, tools, contract] of [
    ['WORKFLOW CODER fixture-item', 'b', 'updated', 'low', ['edit', 'write'], 'CODER CONTRACT UPDATED'],
    ['WORKFLOW AUDIT Bounded child response.', 'a', 'worker', 'high', [], 'AUDIT UPDATED CONTRACT'],
    ['WORKFLOW AUDIT PEER Bounded child response.', 'b', 'updated', 'medium', [], 'AUDIT UPDATED CONTRACT'],
    ['WORKFLOW LIVE AUDIT FOLLOW-UP', 'a', 'worker', 'high', [], 'AUDIT UPDATED CONTRACT'],
  ]) {
    const request = workflowCalls.find(request => JSON.stringify(request.body.messages).includes(task));
    assert(request, task);
    assert.match(request.path, new RegExp(`^/${provider}/`));
    assert.equal(request.body.model, model);
    assert.equal(request.body.reasoning_effort, effort);
    const names = request.body.tools.map(tool => tool.function.name).sort();
    assert.deepEqual(names, ['bash', 'codemode', 'find', 'grep', 'ls', 'read', ...tools].sort());
    assert.match(JSON.stringify(request.body.messages), new RegExp(`${contract}.*${task}`));
    assert.doesNotMatch(JSON.stringify(request.body.messages), /Task Router workflow [0-9a-f-]{36}|task-routing\/SKILL.md|Just a simple question/);
  }
  const ordinaryBrief = 'Task Router dispatch 3dd1261e-9a05-4ec4-8662-fe1de430768c\nInspect the fixture and report your observations.';
  const assertOrdinaryBrief = () => {
    const calls = requests.slice(stageStart).filter(request => request.child);
    assert.equal(calls.length, 1, 'ordinary Explore must call the provider');
    const userInput = calls[0].body.messages.find(message => message.role === 'user')?.content;
    const userText = typeof userInput === 'string' ? userInput : userInput?.map(part => part.text).join('');
    assert.equal(userText, ordinaryBrief, 'ordinary Explore must forward the full brief');
  };
  const ordinary = await prompt('Run an ordinary Explore child.', {
    op: 'run', subagent_type: 'Explore', description: 'Inspect the fixture', prompt: ordinaryBrief, run_in_background: false,
  }, 'subagent');
  assert.equal(ordinary.isError, false, JSON.stringify(ordinary));
  assert.match(JSON.stringify(ordinary.result.content), /Bounded child response/);
  assertOrdinaryBrief();

  const nativeScript = `export const meta = { name: 'native-check', description: 'Unrouted workflow' };
return agent(args?.brief ?? 'UNROUTED WORKFLOW', { agentType: 'Explore', label: 'native' });`;
  const native = await settleWorkflow('Run an ordinary lean workflow.', 'subagent',
    { op: 'workflow', input: JSON.stringify({ script: nativeScript, args: { brief: ordinaryBrief } }) });
  assert.equal(native.workflow.status, 'completed');
  assert.equal(native.workflow.result, 'Bounded child response.');
  assert.match(native.notice.content, /Workflow "native-check" completed/);
  assertOrdinaryBrief();
  const replay = await prompt('Try native journal replay on the routed workflow.', {
    op: 'workflow', input: JSON.stringify({ resumeFromRunId: workflow.id }),
  }, 'subagent');
  assert.equal(replay.isError, true);
  assert.match(JSON.stringify(replay.result.content), /Replay routed workflows with task_router workflow/);
  assert(!requests.slice(stageStart).some(request => request.child));

  mkdirSync(path.join(cwd, '.pi', 'workflows'), { recursive: true });
  writeFileSync(path.join(cwd, '.pi', 'workflows', 'routed-child.js'), `export const meta = { name: 'routed-child', description: 'Run a nested audit' };
const route = routeAgent.withAgent(agent);
const schema = { type: 'object', properties: { verdict: { type: 'string', enum: ['PASS', 'FAIL'] } }, required: ['verdict'], additionalProperties: false };
return [await route('audit:default', 'NESTED STRUCTURED AUDIT ' + args.item, { label: 'nested-audit', schema }),
  await routeAgent('audit:local', 'NESTED TEXT AUDIT ' + args.item)];`);
  const nested = await settleWorkflow('Run a saved nested workflow with a structured child.', 'task_router', routedWorkflow(`export const meta = { name: 'routed-parent', description: 'Reuse a routed workflow' };
return workflow('routed-child', { item: 'fixture' });`, ['audit:default', 'audit:local']));
  assert.deepEqual(nested.workflow.result, [{ verdict: 'PASS' }, 'Bounded child response.']);
  assert.deepEqual(nested.workflow.agents.map(agent => agent.label), ['nested-audit', 'audit:local#1']);
  const nestedRequests = requests.slice(stageStart).filter(request => request.child);
  const routedStructured = nestedRequests.find(({ body }) => body.tools.some(tool => tool.function.name === 'StructuredOutput'));
  assert.match(routedStructured.path, /^\/b\//);
  assert.equal(routedStructured.body.reasoning_effort, 'medium');
  assert.match(JSON.stringify(routedStructured.body.messages), /AUDIT UPDATED CONTRACT.*NESTED STRUCTURED AUDIT fixture/);
  assert(!routedStructured.body.tools.some(tool => ['edit', 'write', 'subagent', 'task_router'].includes(tool.function.name)));
  const textOnly = nestedRequests.find(({ body }) => JSON.stringify(body.messages).includes('NESTED TEXT AUDIT fixture'));
  assert(!textOnly.body.tools.some(tool => tool.function.name === 'StructuredOutput'));

  const workflowFile = path.join(cwd, '.pi', 'workflows', 'routed-replay.js');
  const replaySource = `export const meta = { name: 'routed-replay', description: 'Verify a replay prefix and a live suffix' };
const first = await routeAgent('audit:default', 'REPLAY PREFIX ' + args.item, { label: 'first' });
const second = await routeAgent('audit:local', 'REPLAY OLD SUFFIX ' + first, { label: 'second' });
return [first, second];`;
  writeFileSync(workflowFile, replaySource);
  const fromName = await settleWorkflow('Run a routed workflow by its saved name.', 'task_router', {
    op: 'workflow', input: JSON.stringify({ name: 'routed-replay', candidates: ['audit:default', 'audit:local'], args: { item: 'fixture' } }),
  });
  assert.deepEqual(fromName.workflow.result, ['Bounded child response.', 'Bounded child response.']);
  assert.equal(requests.slice(stageStart).filter(request => request.child).length, 2);
  const fromJournal = await settleWorkflow('Replay the unchanged workflow using just the run ID.', 'task_router', {
    op: 'workflow', input: JSON.stringify({ resumeFromRunId: fromName.workflow.id }),
  });
  assert.deepEqual(fromJournal.workflow.result, fromName.workflow.result);
  assert(!requests.slice(stageStart).some(request => request.child), 'an unchanged workflow must make zero child requests');
  writeFileSync(workflowFile, replaySource.replace('REPLAY OLD SUFFIX', 'REPLAY EDITED SUFFIX'));
  const edited = await settleWorkflow('Replay with a relative script path and an edited suffix.', 'task_router', {
    op: 'workflow', input: JSON.stringify({ scriptPath: '.pi/workflows/routed-replay.js', resumeFromRunId: fromJournal.workflow.id }),
  });
  assert.deepEqual(edited.workflow.result, fromName.workflow.result);
  const liveSuffix = requests.slice(stageStart).filter(request => request.child);
  assert.equal(liveSuffix.length, 1, 'the unchanged prefix must be replayed');
  assert.match(JSON.stringify(liveSuffix[0].body.messages), /REPLAY EDITED SUFFIX/);
  assert.match(liveSuffix[0].path, /^\/a\//);

  for (const type of ['task-router-native-verify', 'task-router-native-configured']) {
    const unwrapped = await settleWorkflow('Reject unwrapped use of a reserved workflow template.', 'subagent', {
      op: 'workflow', input: JSON.stringify({ script: nativeScript.replace("'Explore'", JSON.stringify(type)), args: { brief: ordinaryBrief } }),
    });
    assert.equal(unwrapped.workflow.result, null);
    assert.match(unwrapped.workflow.agents[0].error, /require a live task_router workflow route/);
    assert(!requests.slice(stageStart).some(request => request.child));
  }

  const automatic = await settleWorkflow('Reuse a candidate in parallel.', 'task_router',
    routedWorkflow(`export const meta = { name: 'distinct-labels', description: 'Retain each lane result and error' };
const outputs = await parallel([
  () => routeAgent('audit:default', 'FIRST UNLABELED AUDIT', { gate: 'exit 1' }),
  () => routeAgent('audit:default', 'SECOND UNLABELED AUDIT'),
]);
return { outputs, firstError: agentError('audit:default#1') ?? null, secondError: agentError('audit:default#2') ?? null };`, ['audit:default']));
  assert.deepEqual(automatic.workflow.agents.map(agent => agent.label), ['audit:default#1', 'audit:default#2']);
  const { outputs, firstError, secondError } = automatic.workflow.result;
  assert.deepEqual(outputs, [null, 'Bounded child response.']);
  assert.match(firstError, /gate/i);
  assert.equal(secondError, null);
  assert.match(automatic.notice.content, /<failures>\[audit:default#1\] failed:/);

  writeFileSync(fault, '');
  const rejected = await settleWorkflow('Reject a child whose effective route changed.', 'task_router',
    routedWorkflow(`export const meta = { name: 'routed-rejection', description: 'Test a mismatched route' };
return pipeline(['target'],
  () => routeAgent('audit:default', 'REJECTED WORKFLOW CHILD', { label: 'reject' }),
  () => routeAgent('coding:default', 'MUST NOT START', { label: 'dependent' }));`, ['audit:default', 'coding:default']));
  assert.deepEqual(rejected.workflow.result, [null]);
  assert.match(rejected.workflow.agents[0].error, /child route does not match test-b\/updated \(medium\)/);
  assert.match(rejected.notice.content, /<failures>.*child route does not match/s);
  assert(!requests.slice(stageStart).some(request => request.child));

  json('subagents.json', { fallbackSubagent: 'none', rememberAgents: true, defaultJoinMode: 'group' });
  assert.equal((await rpc('prompt', { message: '/test-reload' })).disposition, 'handled');
  writeFileSync(fault, '');
  const mixedStart = events.length;
  const mixed = await runPrompt('Launch two background tasks and wait for their automatic notification.', [
    { name: 'task_router', args: { op: 'run', candidate: 'audit:default', task: 'AUDIT WITH CHANGED THINKING' } },
    { name: 'task_router', args: { op: 'run', candidate: 'coding:default', task: 'SUCCESSFUL BACKGROUND SIBLING' } },
  ]);
  const routeRuns = mixed.filter(event => event.type === 'tool_execution_end' && event.toolName === 'task_router');
  const failedId = routeRuns.find(event => event.result.details.route?.candidate === 'audit:default').result.details.agentId;
  const successId = routeRuns.find(event => event.result.details.route?.candidate === 'coding:default').result.details.agentId;
  assert(failedId && successId && failedId !== successId);

  const guardError = 'Task Router child route does not match test-b/updated (medium).';
  const noticeFor = (event, type) => event.type === type && event.message?.customType === 'subagent-notification'
    && [event.message.details, ...(event.message.details.others ?? [])].some(detail => detail.id === failedId);
  const recordedNotice = type => events.slice(mixedStart).find(event => noticeFor(event, type));
  const finalized = recordedNotice('message_end') ?? await wait(event => noticeFor(event, 'message_end'));
  const initialNotice = recordedNotice('message_start');
  const settledAfterNotice = () => events.slice(events.indexOf(finalized) + 1).some(event => event.type === 'agent_settled');
  if (!settledAfterNotice()) await wait(event => event.type === 'agent_settled');
  const childRequests = requests.slice(stageStart).filter(request => request.child);
  assert.equal(childRequests.length, 1);
  assert.match(JSON.stringify(childRequests[0].body.messages), /SUCCESSFUL BACKGROUND SIBLING/);

  const memberBlock = (content, memberId) => content.split('<task-notification>\n').find(block => block.startsWith(`<task-id>${memberId}</task-id>\n`))?.split('</task-notification>')[0];
  const deliveredNotice = memberId => requests.slice(stageStart).filter(request => !request.child)
    .flatMap(request => request.body.messages).map(({ content }) => Array.isArray(content)
      ? content.filter(part => part.type === 'text').map(part => part.text).join('\n') : content)
    .find(content => typeof content === 'string' && memberBlock(content, memberId));
  function checkNoticeContent(content) {
    const rejected = memberBlock(content, failedId);
    assert(rejected, 'notification should identify the rejected run');
    assert(rejected.includes(`<status>Error: ${guardError}</status>`), rejected);
    assert.doesNotMatch(rejected, /completed|No output/);
    const successful = memberBlock(content, successId);
    assert.match(successful, /<status>Done<\/status>.*completed.*Bounded child response\./s);
  }
  for (const event of [initialNotice, finalized]) {
    assert(event, 'expected notification before the result query');
    const members = [event.message.details, ...(event.message.details.others ?? [])];
    assert.equal(members.length, 2);
    const failedMember = members.find(member => member.id === failedId);
    assert.equal(failedMember.status, 'error');
    assert.equal(failedMember.error, guardError);
    assert.equal(failedMember.resultPreview, guardError);
    const successMember = members.find(member => member.id === successId);
    assert.equal(successMember.status, 'completed');
    assert.equal(successMember.resultPreview, 'Bounded child response.');
    checkNoticeContent(event.message.content);
  }
  const modelNotice = deliveredNotice(failedId);
  assert(modelNotice, 'expected the mixed notification on the parent provider request');
  checkNoticeContent(modelNotice);

  const failedResult = await prompt('Read the guard failure.', { op: 'result', agent_id: failedId, input: '{"wait":true}' }, 'subagent');
  assert.equal(failedResult.isError, true, JSON.stringify(failedResult));
  assert.equal(failedResult.result.details.agentId, failedId);
  assert.equal(failedResult.result.details.status, 'error');
  assert.match(failedResult.result.details.error, /child route does not match test-b\/updated \(medium\)/);
  assert(!requests.slice(stageStart).some(request => request.child));
  assert.equal((await rpc('prompt', { message: '/test-reload' })).disposition, 'handled');
  const savedFailure = await prompt('Read the same guard failure after reload.', { op: 'result', agent_id: failedId }, 'subagent');
  assert.equal(savedFailure.isError, true, JSON.stringify(savedFailure));
  const expectedSaved = { ...failedResult.result.details };
  if (journalReplay) {
    assert.equal(expectedSaved.cost, 0);
    delete expectedSaved.cost; // Upstream's saved result omits live usage fields.
  }
  assert.deepEqual(savedFailure.result.details, expectedSaved);

  const replayInput = id => ({ op: 'workflow', input: JSON.stringify({ resumeFromRunId: id }) });
  const guardedReplay = await prompt('Try native replay on a saved routed workflow.', replayInput(edited.workflow.id), 'subagent');
  assert.equal(guardedReplay.isError, true);
  assert.match(JSON.stringify(guardedReplay.result.content), /Replay routed workflows with task_router workflow/);
  assert(!requests.slice(stageStart).some(request => request.child));
  const coldRoutedReplay = await prompt('Try routed replay after reload.', replayInput(edited.workflow.id));
  assert.equal(coldRoutedReplay.isError, true);
  assert.match(JSON.stringify(coldRoutedReplay.result.content), /After reload, start a new routed workflow/);
  assert(!requests.slice(stageStart).some(request => request.child));
  if (journalReplay) {
    const savedNative = await settleWorkflow('Replay a saved ordinary workflow with its original args.', 'subagent', {
      op: 'workflow', input: JSON.stringify({ resumeFromRunId: native.workflow.id, args: { brief: ordinaryBrief } }),
    });
    assert.equal(savedNative.workflow.status, 'completed');
    assert.equal(savedNative.workflow.result, native.workflow.result);
    assert(!requests.slice(stageStart).some(request => request.child), 'the native journal should replay after reload');
  }

  // Let the parent settle first so lean uses the JSON pre-settlement entry path.
  writeFileSync(fault, 'delayed');
  const settings = JSON.parse(readFileSync(path.join(agentDir, 'settings.json'), 'utf8'));
  try {
    for (const [order, packages] of [
      ['router-first', settings.packages], ['lean-first', [...settings.packages].reverse()],
    ]) {
      json('settings.json', { ...settings, packages });
      stageStart = requests.length;
      action = [{ name: 'task_router', args: { op: 'run', candidate: 'audit:default', task: 'HEADLESS AUDIT WITH CHANGED THINKING' } }];
      const headlessRun = promisify(execFile)(pi, [...piArgs, '--mode', 'json', '--offline', '--no-mcp', '--no-session', '--model', 'test-a/parent', 'Wait for the automatic background result.'], { cwd, env, timeout: 45000 });
      headlessRun.child.stdin.end();
      const headless = await headlessRun;
      writeFileSync(path.join(tmp, `headless-${order}.jsonl`), headless.stdout);
      assert.match(headless.stderr, /Waiting for background work to finish/);
      const headlessEvents = headless.stdout.trim().split('\n').map(line => JSON.parse(line));
      const headlessId = headlessEvents.find(event => event.type === 'tool_execution_end' && event.toolName === 'task_router').result.details.agentId;
      assert(headlessId);
      assert(!requests.slice(stageStart).some(request => request.child));
      const headlessNotice = memberBlock(deliveredNotice(headlessId) ?? '', headlessId);
      assert(headlessNotice?.includes(`<status>Error: ${guardError}</status>`));
      assert.doesNotMatch(headlessNotice, /completed|No output/);
      const entry = headlessEvents.find(event => event.type === 'entry_appended'
        && event.entry?.customType === 'subagent-notification' && event.entry.details?.id === headlessId)?.entry;
      assert.equal(entry?.details.status, 'error', JSON.stringify(entry));
      assert.equal(entry.details.error, guardError);
      assert(memberBlock(entry.content, headlessId)?.includes(`<status>Error: ${guardError}</status>`));
    }
  } finally {
    json('settings.json', settings);
  }

  // Add a template, replace its tools, then remove it using routing.toml and reload alone.
  const beforeCustom = readFileSync(path.join(agentDir, 'routing.toml'), 'utf8');
  const baselineSettings = readFileSync(path.join(agentDir, 'settings.json'), 'utf8');
  const customRole = '\n[roles.docs_maintenance]\ntemplate = "doc_editor"\ninstructions = "CUSTOM DOC CONTRACT"\nmodel = "updated"\neffort = "medium"\nprovider = "test-b"\n';
  const editTemplate = '\n[templates.doc_editor]\ntools = ["read", "grep", "edit"]\n';
  const narrowerTemplate = '\n[templates.doc_editor]\ntools = ["read", "ext:fixture-tools/fixture_echo", "ext:builtin:codemode/codemode"]\n';
  const customCandidate = 'docs_maintenance:default';
  const reload = async () => assert.equal((await rpc('prompt', { message: '/test-reload' })).disposition, 'handled');
  const customChildRequests = () => requests.slice(stageStart).filter(request => request.child);
  const toolNames = ({ body }) => (body.tools ?? []).map(tool => tool.function.name).sort();
  const compareParentTools = () => assert.deepEqual(
    requests.slice(stageStart).find(request => !request.child).body.tools, first.tools,
  );
  const customRun = task => prompt('Run a custom docs child.', { op: 'run', candidate: customCandidate, task, input: '{"background":false}' });

  // Observe the actual parent prompt after reload without changing the tool declaration.
  for (const [config, expected] of [
    ["prompt = '''\nCUSTOM ROUTER RULE\nSecond line.\n'''\n", 'custom'],
    ['prompt = ""\n', 'disabled'],
    ['', 'default'],
  ]) {
    write('routing.toml', config + beforeCustom);
    await reload();
    const choices = await prompt('Check routing guidance.', { op: 'choices' });
    assert.equal(choices.isError, false);
    compareParentTools();
    const current = systemText(requests[stageStart].body);
    assert.equal(current.includes('CUSTOM ROUTER RULE\\nSecond line.'), expected === 'custom');
    assert.equal(current.includes('Use task_router when parallel execution'), expected === 'default');
  }

  write('routing.toml', beforeCustom + customRole + editTemplate);
  await reload();
  const customChoices = await prompt('Discover the custom docs role.', { op: 'choices', role: 'docs_maintenance' });
  assert.equal(customChoices.result.details.template, 'doc_editor');
  assert.equal(customChoices.result.details.candidates[0].id, customCandidate);
  compareParentTools();
  const editedDoc = await customRun('CUSTOM TEMPLATE EDIT');
  assert.equal(editedDoc.isError, false, JSON.stringify(editedDoc));
  assert.deepEqual(editedDoc.result.details.route.actual, { provider: 'test-b', model: 'updated', thinking: 'medium' });
  assert.equal(customChildRequests().length, 2);
  for (const request of customChildRequests()) assert.deepEqual(toolNames(request), ['edit', 'grep', 'read']);
  assert.match(JSON.stringify(customChildRequests()[0].body.messages), /CUSTOM DOC CONTRACT.*CUSTOM TEMPLATE EDIT/);
  assert.equal(readFileSync(fixtureDoc, 'utf8'), 'Edited fixture text.');

  write('routing.toml', beforeCustom + customRole + narrowerTemplate + '\n[templates.coding]\ntools = ["read"]\n');
  await reload();
  const removedDirect = await customRun('CUSTOM TEMPLATE REMOVED DIRECT');
  assert.equal(removedDirect.isError, false, JSON.stringify(removedDirect));
  compareParentTools();
  assert.deepEqual(toolNames(customChildRequests()[0]), ['codemode', 'fixture_echo', 'read']);
  assert.match(JSON.stringify(customChildRequests().at(-1).body.messages), /Tool edit not found/);
  assert.equal(readFileSync(fixtureDoc, 'utf8'), 'Edited fixture text.');
  const customScript = `export const meta = { name: 'custom-docs', description: 'Verify the reloaded docs allowlist' };
return routeAgent('${customCandidate}', 'CUSTOM TEMPLATE REMOVED NESTED');`;
  const customWorkflow = await settleWorkflow('Run the custom docs workflow.', 'task_router', routedWorkflow(customScript, [customCandidate]));
  assert.equal(customWorkflow.workflow.status, 'completed');
  assert.equal(customWorkflow.workflow.result, 'Bounded child response.');
  assert.equal(customChildRequests().length, 2);
  for (const request of customChildRequests()) {
    assert.deepEqual(toolNames(request), ['codemode', 'fixture_echo', 'read']);
    assert.doesNotMatch(JSON.stringify(request.body.tools), /fixture_deferred|### `edit`/);
    assert.match(request.path, /^\/b\//);
    assert.equal(request.body.model, 'updated');
    assert.equal(request.body.reasoning_effort, 'medium');
  }
  const nestedOutput = JSON.stringify(customChildRequests().at(-1).body.messages.find(message => message.role === 'tool'));
  assert.match(nestedOutput, /Fixture extension executed fixture_echo/);
  assert.match(nestedOutput, /tools\.fixture_deferred does not exist/);
  assert.match(nestedOutput, /tools\.edit does not exist/);
  assert.equal(readFileSync(fixtureDoc, 'utf8'), 'Edited fixture text.');
  const replacedBuiltin = await prompt('Run an overridden coding template.', { op: 'run', candidate: 'coding:default', task: 'CODING OVERRIDE', input: '{"background":false}' });
  assert.equal(replacedBuiltin.isError, false, JSON.stringify(replacedBuiltin));
  assert.deepEqual(toolNames(customChildRequests()[0]), ['read']);

  write('routing.toml', beforeCustom + customRole);
  await reload();
  const dangling = await customRun('UNDEFINED DOC EDITOR');
  assert.equal(dangling.isError, true);
  assert.match(JSON.stringify(dangling.result.content), /roles\.docs_maintenance\.template.*unknown or missing permission template 'doc_editor'/);
  assert.equal(customChildRequests().length, 0);
  write('routing.toml', beforeCustom);
  await reload();
  const removed = await customRun('REMOVED DOCS ROLE');
  assert.equal(removed.isError, true);
  assert.match(JSON.stringify(removed.result.content), /Unknown candidate 'docs_maintenance:default'/);
  assert.equal(customChildRequests().length, 0);
  compareParentTools();
  const restoredBuiltin = await prompt('Run the restored coding template.', { op: 'run', candidate: 'coding:default', task: 'CODING RESTORED', input: '{"background":false}' });
  assert.equal(restoredBuiltin.isError, false, JSON.stringify(restoredBuiltin));
  assert.deepEqual(toolNames(customChildRequests()[0]), ['bash', 'codemode', 'edit', 'find', 'grep', 'ls', 'read', 'write']);
  assert.equal(readFileSync(path.join(agentDir, 'settings.json'), 'utf8'), baselineSettings);
  assert(!existsSync(path.join(agentDir, 'agents')), 'no user agent registration is needed');

  // An unrelated package can duplicate a reviewed name accidentally. Even byte-identical permissions are ambiguous.
  const duplicate = path.join(tmp, 'duplicate-package');
  mkdirSync(path.join(duplicate, 'agents'), { recursive: true });
  writeFileSync(path.join(duplicate, 'package.json'), JSON.stringify({ name: 'duplicate-package', version: '1.0.0', pi: { extensions: [], skills: [] }, 'pi-subagents': ['./agents'] }));
  copyFileSync(path.join(root, 'pi-native/agents/task-router-native-verify.md'), path.join(duplicate, 'agents/verify.md'));
  cli('install', duplicate);
  assert.equal((await rpc('prompt', { message: '/test-reload' })).disposition, 'handled');
  const conflict = await prompt('Check duplicate verify template.', { op: 'run', candidate: 'audit:default', task: 'AMBIGUOUS TEMPLATE' });
  assert.equal(conflict.isError, true);
  assert.match(conflict.result.content[0].text.replaceAll('\\', '/'), /duplicate-package\/agents\/verify\.md.*conflicts with reserved Task Router template/);
  assert(!events.some(event => event.type === 'tool_execution_start' && event.parentToolCallId === conflict.toolCallId));
  assert.equal(requests.slice(stageStart).length, 2);

  json('subagents.json', { fallbackSubagent: 'none', packageAgents: false });
  assert.equal((await rpc('prompt', { message: '/test-reload' })).disposition, 'handled');
  const disabled = await prompt('Try a disabled template.', { op: 'run', candidate: 'audit:default', task: 'DISABLED TEMPLATE', input: JSON.stringify({ background: false }) });
  assert.equal(disabled.isError, true);
  assert.match(JSON.stringify(disabled.result.content), /Unknown or disabled agent type/);
  assert.equal(requests.slice(stageStart).length, 2, 'only the two parent requests may reach the endpoint');

  json('subagents.json', { fallbackSubagent: 'none', packageAgents: ['@gfgghgftgffg/pi-task-router-lean'], rememberAgents: true });
  json('models.json', { providers: { 'test-a': provider('a') } });
  assert.equal((await rpc('prompt', { message: '/test-reload' })).disposition, 'handled');
  const coldResume = await prompt('Try to continue the saved audit using its ID.', { ...resumeArgs, subagent_type: 'Explore' }, 'subagent');
  assert.equal(coldResume.isError, true, JSON.stringify(coldResume));
  assert.match(JSON.stringify(coldResume.result.content), new RegExp(`cannot resume ${agentId}: the original routed child is no longer live`));
  assert.equal(requests.slice(stageStart).length, 2, 'cold resume must send only the two parent requests');
  const saved = await prompt('Retrieve the original saved result.', { op: 'result', agent_id: agentId }, 'subagent');
  assert.equal(saved.isError, false);
  assert.match(JSON.stringify(saved.result.content), new RegExp(agentId));

  console.log(`Pi ${piVersion} package discovery, nested lean calls, native workflows, child scope, exact routes, reload, and automatic notifications passed. Mock provider requests and host logs: ${tmp}`);
} catch (error) {
  console.error(`Pi fixture logs: ${tmp}`);
  throw error;
} finally {
  proc?.kill();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
