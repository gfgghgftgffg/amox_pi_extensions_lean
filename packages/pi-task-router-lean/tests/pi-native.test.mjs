import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { CONTEXT, installRouter, loadSnapshot } from '../src/pi-native.mjs';
import { configuredToolScope } from '../src/pi-native-tool-scope.mjs';
import { ROOT } from '../src/config.mjs';

const original = readFileSync(path.join(ROOT, 'tests', 'fixtures', 'routing.toml'), 'utf8');
const configured = `[roles.audit]
template = "verify"
instructions = "Audit with independent evidence."
model = "same-model"
effort = "low"
when = "Default hint"
options = [
  { id = "more", model = "same-model", effort = "high", when = "Same model, different thinking | exact" },
  { id = "other-provider", model = "same-model", effort = "low", provider = "other", when = "Another subscription" }
]
`;
const run = { op: 'run', candidate: 'audit:default', task: 'Original bounded brief.\n  Indent and punctuation stay intact.\n' };
const workflow = { op: 'workflow', input: JSON.stringify({
  script: `export const meta = { name: 'test', description: 'Verify the executor' };`, candidates: ['audit:default'],
}) };
const enginePackage = '@tintinweb/pi-subagents';
const pin = version => ({ [enginePackage]: version });
const childContext = { version: 1, isChildSession: () => false };

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'router-native-unit-'));
  const filename = path.join(dir, 'routing.toml');
  const writeConfig = text => writeFileSync(filename, text);
  const toolDir = path.join(dir, 'lean');
  mkdirSync(toolDir);
  const toolPath = path.join(toolDir, 'index.ts');
  writeFileSync(toolPath, '');
  const manifest = { name: '@gfgghgftgffg/pi-subagents-lean', version: '0.1.26', dependencies: pin('0.26.3') };
  const writeManifest = overrides => writeFileSync(path.join(toolDir, 'package.json'), JSON.stringify({ ...manifest, ...overrides }));
  const engineDir = path.join(toolDir, 'node_modules', enginePackage);
  mkdirSync(engineDir, { recursive: true });
  const writeEngine = (version = '0.26.3', name = enginePackage) => {
    writeFileSync(path.join(engineDir, 'package.json'), JSON.stringify({ name, version }));
  };
  writeManifest();
  writeEngine();
  writeFileSync(path.join(dir, 'subagents.json'), '{"fallbackSubagent":"none"}');
  t.after(() => { delete globalThis[CONTEXT]; rmSync(dir, { recursive: true, force: true }); });
  return { dir, filename, writeConfig, toolPath, writeManifest, writeEngine };
}

test('configured scope ignores quoted parent markers and requires actual built-in tool provenance', async () => {
  const marker = '<active_agent name="task-router-native-configured"/>\n\n';
  const tool = (path, source) => ({ definition: { name: 'codemode' }, sourceInfo: { path, source } });
  class FakeSession {
    constructor(systemPrompt) {
      this.systemPrompt = systemPrompt;
      this.extensionRunner = { getAllRegisteredTools: () => [
        tool('/home/test/extensions/builtin:codemode.js', 'local'),
        tool('builtin:codemode', 'builtin'),
      ] };
      this.agent = { prepareRequest: () => 'prepared' };
    }
    bindExtensions(handler) { handler(); }
    _refreshToolRegistry() {}
  }
  assert.equal(configuredToolScope(class { bindExtensions() {} }), undefined);
  const configure = configuredToolScope(FakeSession);
  const parent = new FakeSession(`System instructions.\n${marker}`);
  await parent.bindExtensions(() => assert.equal(configure(), undefined));
  assert.equal(parent.agent.prepareRequest(), 'prepared');
  assert.equal(parent.extensionRunner.getAllRegisteredTools().length, 2);
  const incompleteChild = new FakeSession(marker);
  incompleteChild.extensionRunner = {};
  await incompleteChild.bindExtensions(() => assert.equal(configure(), undefined));
  const child = new FakeSession(marker);
  await child.bindExtensions(() => {
    const apply = configure();
    assert.throws(() => child.agent.prepareRequest(), /require a live configured template route/);
    apply({ tools: new Map([['codemode', 'builtin:codemode']]) });
  });
  assert.deepEqual(child.extensionRunner.getAllRegisteredTools(), [tool('builtin:codemode', 'builtin')]);
  assert.equal(child.agent.prepareRequest(), 'prepared');
});

function simulatedHost({ dir, toolPath, runtime }, install = installRouter) {
  const handlers = new Map();
  const fakeModel = { provider: 'parent', id: 'same-model', api: 'openai-completions' };
  let tool;
  const registerTool = value => { tool = value; };
  const pi = {
    registerTool,
    on: (name, handler) => handlers.set(name, handler),
    events: { on() {} },
    getAllTools: () => [{ name: 'subagent', sourceInfo: { path: toolPath },
      parameters: { [Symbol.for('@gfgghgftgffg/pi-subagents-lean.runtime.v1')]: runtime } }],
    getActiveTools: () => ['subagent'],
  };
  const parseFrontmatter = text => ({ frontmatter: Object.fromEntries(text.split('---')[1].trim().split('\n').map(line => {
    const colon = line.indexOf(':');
    const value = line.slice(colon + 1).trim();
    return [line.slice(0, colon), value === 'true' ? true : value === 'false' ? false : value];
  })) });
  install(pi, { getAgentDir: () => dir, getSupportedThinkingLevels: () => ['off', 'low'], parseFrontmatter, listPackages: () => [] });
  const ctx = {
    cwd: dir,
    ui: { notify() {} },
    isProjectTrusted: () => false,
    model: fakeModel,
    modelRegistry: {
      find: (provider, id) => provider === fakeModel.provider && id === fakeModel.id ? fakeModel : undefined,
      getAvailable: () => [fakeModel],
    },
    tools: [{ name: 'subagent' }],
    sessionManager: { getLeafId: () => null, getEntry: () => undefined },
    executeTool() { assert.fail('Unexpected delegated call'); },
  };
  const start = () => handlers.get('session_start')?.({}, ctx);
  const execute = (params, signal, onUpdate) => tool.execute('test-call', params, signal, onUpdate, ctx);
  return { ctx, start, execute, handlers, pi };
}

test('routing leaves subagent guidance and workflow help untouched', t => {
  const { pi, ctx, start, handlers } = simulatedHost(fixture(t));
  pi.getActiveTools = () => ['subagent', 'task_router'];
  start();
  const toolGuidelines = Object.freeze({ subagent: ['Custom delegation guidance.'] });
  handlers.get('before_agent_start')?.({ systemPromptOptions: { selectedTools: pi.getActiveTools(), toolGuidelines } }, ctx);
  const help = { toolName: 'subagent', input: { op: 'help', input: 'workflow' }, content: [] };
  assert.equal(handlers.get('tool_result')(help, ctx), undefined);
  assert.deepEqual(help.content, []);
});

test('1,000 result lookups reuse branch guards and discard stale decisions on rewind', async t => {
  const { ctx, start, handlers } = simulatedHost(fixture(t));
  start();
  const entries = new Map();
  let leaf = null, reads = 0;
  const append = (customType, data) => {
    const id = String(entries.size);
    entries.set(id, { id, parentId: leaf, type: 'custom', customType, data });
    leaf = id;
  };
  ctx.sessionManager = {
    getLeafId: () => leaf,
    getEntry(id) { reads++; return entries.get(id); },
  };
  const lookup = id => handlers.get('tool_result')({ toolName: 'subagent', input: { op: 'result', agent_id: id } }, ctx);
  const resume = () => handlers.get('tool_call')({ toolName: 'subagent', input: { op: 'run', input: '{"resume":"a"}' } }, ctx);
  for (let i = 0; i < 20000; i++) append('other');
  const fork = leaf;
  for (let i = 0; i < 1000; i++) {
    append('subagents:record', { id: String(i), type: 'general' });
    assert.equal(lookup(String(i)), undefined);
  }
  assert.equal(reads, 21000);
  append('subagents:record', { id: 'a', type: 'task-router-native-verify' });
  append('task-router:guard-failure', { id: 'a', error: 'first' });
  append('task-router:guard-failure', { id: 'a', error: 'latest' });
  assert.match(lookup('a').content[0].text, /latest/);
  assert.equal((await resume()).block, true);
  assert.equal(reads, 21003);
  const guarded = leaf;
  leaf = fork;
  append('other');
  assert.equal(lookup('a'), undefined);
  assert.equal(await resume(), undefined);
  leaf = guarded;
  assert.equal((await resume()).block, true);
  assert.match(lookup('a').content[0].text, /latest/);
  leaf = 'missing-parent';
  append('task-router:guard-failure', { id: 'b', error: 'recovered failure' });
  assert.match(lookup('b').content[0].text, /recovered failure/);
  assert.equal(lookup('a'), undefined);
  leaf = null;
  assert.equal(lookup('b'), undefined);
});

test('loads bundled defaults and accepts custom roles in the personal file', t => {
  const local = fixture(t);
  const bundled = loadSnapshot(local.dir);
  assert.equal(bundled.filename, path.join(ROOT, 'routing.toml'));
  assert.match(bundled.prompt, /^Use task_router when parallel execution/);
  assert.equal(bundled.roles.size, 5);
  assert.equal(bundled.candidates.size, 11);
  for (const id of ['coding:default', 'coding:mechanical', 'search:default', 'verify:default', 'general:default']) {
    const { provider, model, thinking } = bundled.candidates.get(id);
    assert.deepEqual([provider, model, thinking], ['sub2api-gpt-only', 'gpt-6.3-astra', 'low'], id);
  }
  for (const [name, role] of bundled.roles) {
    assert.equal(role.template, name);
    assert(role.description);
    const tools = bundled.templates.get(name).selectors;
    assert(tools.has('read'));
    for (const tool of ['ls', 'grep', 'find']) {
      assert.equal(tools.has(tool), ['search', 'reasoning'].includes(name), `${name}: ${tool}`);
    }
    assert(role.instructions.length > 0);
  }
  local.writeConfig(original + '\n' + configured);
  const custom = loadSnapshot(local.dir);
  assert.equal(custom.filename, local.filename);
  assert.equal(custom.prompt, bundled.prompt);
  assert.equal(custom.roles.get('audit').template, 'verify');
  assert.match(custom.roles.get('audit').instructions, /Audit with independent evidence\./);
  assert.equal(custom.candidates.get('audit:more').when, 'Same model, different thinking | exact');
});

test('help describes the interface without reintroducing routing policy', async t => {
  const local = fixture(t);
  local.writeConfig('prompt = ""\n' + original);
  const { start, execute } = simulatedHost(local);
  start();
  for (const input of ['choices', 'guide']) {
    const response = await execute({ op: 'help', input });
    assert.match(response.content[0].text, /choices/);
    assert.doesNotMatch(response.content[0].text, /task requirements, complexity, and risk|when independent validation adds value/i);
  }
});

test('reasoning choices report the live parent and both configured tiers', async t => {
  const { ctx, start, execute } = simulatedHost(fixture(t));
  start();
  for (const [id, thinking] of [['gpt-6.2-sol', 'high'], ['gpt-6.3-astra', 'medium']]) {
    ctx.model = { ...ctx.model, id };
    ctx.thinkingLevel = thinking;
    const { details } = await execute({ op: 'choices', role: 'reasoning' });
    assert.deepEqual(details.parent, { model: id, thinking });
    assert.deepEqual(details.candidates.map(c => [c.id, c.provider, c.model, c.thinking]), [
      ['reasoning:default', 'sub2api-gpt-only', 'gpt-6.3-astra', 'medium'],
      ['reasoning:deep', 'sub2api-gpt-only', 'gpt-6.3-astra', 'xhigh'],
    ]);
  }
  assert.equal((await execute({ op: 'choices', role: 'search' })).details.parent, undefined);
});

test('reports source filename and field for malformed or invalid personal config without falling back', t => {
  const local = fixture(t);
  const cases = [
    ['prompt = false\n' + original, /prompt: expected a string/],
    [original + '\n[broken', /Invalid TOML document: incomplete key-value/],
    [original + '\n' + configured.replace('[roles.audit]', '[roles.audit]\ndescription = "First\\nSecond"'), /roles\.audit\.description/],
    [original + '\n' + configured.replace('template = "verify"', 'template = "unreviewed"'), /roles\.audit\.template/],
    [original + '\n' + configured.replace('instructions = "Audit with independent evidence."\n', ''), /roles\.audit\.instructions/],
    [original + '\n' + configured.replace('effort = "low"', 'effort = "ultra"'), /roles\.audit\.effort/],
    [original + '\n' + configured.replace('model = "same-model"\neffort', 'effort'), /roles\.audit\.model/],
  ];
  for (const [text, format] of cases) {
    local.writeConfig(text);
    const snapshot = loadSnapshot(local.dir);
    assert(snapshot.error?.startsWith(local.filename));
    assert.match(snapshot.error, format);
    assert.equal(snapshot.candidates, undefined);
  }
});

test('validates Pi-only template allowlists and resolves replacements and custom roles', t => {
  const local = fixture(t);
  const customRole = configured.replace('template = "verify"', 'template = "doc_editor"');
  const templates = '\n[templates.doc_editor]\ntools = ["read", "grep", "edit", "ext:builtin:codemode/codemode", "ext:local-helper/lookup"]\n'
    + '\n[templates.verify]\ntools = ["read"]\n';
  local.writeConfig(original + customRole + templates);
  const snapshot = loadSnapshot(local.dir);
  assert.equal(snapshot.error, undefined);
  assert.equal(snapshot.roles.get('audit').template, 'doc_editor');
  assert.equal(snapshot.templates.size, 6);
  assert.deepEqual([...snapshot.templates.get('doc_editor').selectors], [
    ['read', null], ['grep', null], ['edit', null], ['codemode', 'builtin:codemode'], ['lookup', 'local-helper'],
  ]);
  assert.deepEqual([...snapshot.templates.get('verify').selectors], [['read', null]]);
  local.writeConfig(original + templates);

  const cases = [
    ['[templates.Doc_editor]\ntools = ["read"]', /lowercase template identifier/],
    ['[templates.doc_editor]\ntools = "read"', /tools: expected an array/],
    ['[templates.doc_editor]\ntools = ["read"]\nextensions = false', /unknown setting 'extensions'/],
    ['[templates.doc_editor]\ntools = ["read", "read"]', /duplicate or ambiguous tool 'read'/],
    ['[templates.doc_editor]\ntools = ["ext:one/tool", "ext:two/tool"]', /duplicate or ambiguous tool 'tool'/],
    ['[templates.doc_editor]\ntools = ["ext:one/read"]', /reserved for a Pi built-in/],
    ...['*', 'none', 'Read', 'ext:one', 'ext:one/*', 'ext:@scope/one/tool'].map(tool => [
      `[templates.doc_editor]\ntools = [${JSON.stringify(tool)}]`, /expected a Pi tool name or exact ext:extension\/tool/,
    ]),
    ...['ext:one/Agent', 'ext:one/task_router', 'ext:one/tool_search', 'ext:one/StructuredOutput', 'subagent'].map(tool => [
      `[templates.doc_editor]\ntools = [${JSON.stringify(tool)}]`, /control tool .* is blocked/,
    ]),
  ];
  for (const [source, error] of cases) {
    local.writeConfig(original + '\n' + source);
    assert.match(loadSnapshot(local.dir).error, error);
  }
  local.writeConfig(original + customRole);
  assert.match(loadSnapshot(local.dir).error, /roles\.audit\.template: unknown or missing permission template 'doc_editor'/);
});

test('choices preserves candidate identities and hints and uses one snapshot until activation', async t => {
  const local = fixture(t);
  local.writeConfig(original + '\n' + configured.replace('[roles.audit]', '[roles.audit]\ndescription = "  Review changes independently.  "'));
  const parent = simulatedHost(local);
  parent.start();
  const listing = await parent.execute({ op: 'choices' });
  assert.deepEqual(listing.details.roles.find(role => role.role === 'audit'), {
    role: 'audit', template: 'verify', description: 'Review changes independently.',
  });
  assert.deepEqual(listing.details.roles.find(role => role.role === 'coding'), { role: 'coding', template: 'coding' });
  assert.doesNotMatch(listing.content[0].text, /Audit with independent evidence/);
  const { details } = await parent.execute({ op: 'choices', role: 'audit' });
  assert.equal(Object.hasOwn(details, 'description'), false);
  assert(details.candidates.every(candidate => !Object.hasOwn(candidate, 'description')));
  assert.deepEqual(details.candidates.map(({ id, model, thinking, provider, when }) => [id, model, thinking, provider, when]), [
    ['audit:default', 'same-model', 'low', null, 'Default hint'],
    ['audit:more', 'same-model', 'high', null, 'Same model, different thinking | exact'],
    ['audit:other-provider', 'same-model', 'low', 'other', 'Another subscription'],
  ]);
  local.writeConfig('malformed = [');
  assert.deepEqual((await parent.execute({ op: 'choices', role: 'audit' })).details, details);
  parent.start();
  for (const params of [{ op: 'choices' }, run]) {
    const failed = await parent.execute(params);
    assert.equal(failed.isError, true);
    assert(failed.content[0].text.startsWith(local.filename));
  }
});

test('preflight rejects unknown candidates, missing executors, unavailable exact models and unsupported thinking', async t => {
  const local = fixture(t);
  local.writeConfig(original + '\n' + configured);
  globalThis[CONTEXT] = { version: 1, isChildSession: () => false };
  const { ctx, execute, start } = simulatedHost(local);
  start();
  ctx.tools = [];
  assert.match((await execute({ ...run, candidate: 'audit:bogus' })).content[0].text, /Unknown candidate/);
  assert.match((await execute(run)).content[0].text, /requires the active pi-subagents-lean/);
  ctx.tools = [{ name: 'subagent' }];
  await assert.rejects(execute({ ...run, candidate: 'audit:other-provider' }), /exact model other\/same-model is not available/);
  await assert.rejects(execute({ ...run, candidate: 'audit:more' }), /does not support thinking 'high'/);
  ctx.modelRegistry.find = (provider, id) => ({ provider, id, api: 'pi-virtual' });
  await assert.rejects(execute(run), /is a virtual model/);
});

test('executor provenance accepts independently versioned lean wrappers with supported exact engine pins', async t => {
  const local = fixture(t);
  local.writeConfig(original + '\n' + configured);
  globalThis[CONTEXT] = childContext;
  const diagnostic = /requires @gfgghgftgffg\/pi-subagents-lean.*v1 child-context service.*exact stable.*0\.26\.3 or later in 0\.26\.x, or 0\.27\.x/;
  let dispatches = 0;
  const activate = () => {
    const host = simulatedHost(local);
    host.ctx.executeTool = async (_name, { op }) => {
      dispatches++;
      const details = op === 'run' ? { status: 'background', agentId: 'a', subagentType: 'task-router-native-verify' }
        : { taskId: 'wf_test11' };
      return { result: { content: [{ type: 'text', text: 'delegated' }], details } };
    };
    host.pi.appendEntry = () => {};
    host.start();
    return host;
  };
  const rejects = async (execute, reason = diagnostic) => {
    for (const params of [run, workflow]) {
      const denied = await execute(params);
      assert.equal(denied.isError, true);
      assert.match(denied.content[0].text, reason);
    }
  };
  const accepted = [['0.1.26', '0.26.3'], ['0.2.1', '0.26.4'], ['0.1.26', '0.27.0'], ['1.2.3', '0.27.12']];
  for (const [version, engine] of accepted) {
    local.writeManifest({ version, dependencies: pin(engine) });
    local.writeEngine(engine);
    const { execute } = activate();
    for (const params of [run, workflow]) {
      const dispatched = await execute(params);
      assert.equal(dispatched.isError, undefined);
      assert.equal(dispatched.content[0].text, 'delegated');
    }
  }
  const rejected = [undefined, '0.25.99', '0.26.2', '0.28.0', '1.27.1', '^0.27.0', '~0.26.3', '0.26.3 - 0.27.1',
    '0.27.0-rc.1', '0.27.0+build', '0.27.01', '0.027.1', '0.27', '0.27.1\n'];
  for (const engine of rejected) {
    local.writeManifest({ dependencies: pin(engine) });
    local.writeEngine(engine);
    await rejects(activate().execute);
  }
  local.writeManifest({ dependencies: pin('0.27.0') });
  local.writeEngine('0.27.1');
  await rejects(activate().execute, /On disk: .*engine "0\.27\.1" \(pin "0\.27\.0"\)/);
  local.writeEngine('0.27.0', 'not-the-engine');
  await rejects(activate().execute);
  local.writeEngine('0.27.0');
  local.writeManifest({ name: enginePackage, dependencies: pin('0.27.0') });
  await rejects(activate().execute);
  local.writeManifest({ dependencies: pin('0.27.0') });
  for (const incompatible of [undefined, { ...childContext, version: 2 }, { version: 1 }]) {
    globalThis[CONTEXT] = incompatible;
    await rejects(activate().execute);
  }
  globalThis[CONTEXT] = childContext;
  const { pi, execute } = activate();
  const source = path.join(local.dir, 'unrelated-extension.js');
  writeFileSync(source, '');
  pi.getAllTools = () => [{ name: 'subagent', sourceInfo: { path: source } }];
  await rejects(execute);
  assert.equal(dispatches, accepted.length * 2);
});

test('legacy wrappers use the startup disk baseline for run and workflow', async t => {
  const local = fixture(t);
  local.writeConfig(original + '\n' + configured);
  globalThis[CONTEXT] = childContext;
  const { execute, start } = simulatedHost(local);
  start();
  local.writeManifest({ dependencies: pin('0.26.4') });
  const pinOnly = await execute(run);
  assert.equal(pinOnly.isError, true);
  assert.match(pinOnly.content[0].text, /stale installation/);
  assert.match(pinOnly.content[0].text, /On disk: .*engine "0\.26\.3" \(pin "0\.26\.4"\)\. The startup pin was "0\.26\.3"/);
  local.writeManifest({ version: '0.1.30', dependencies: pin('0.27.1') });
  local.writeEngine('0.27.1');
  // A new session on the same activation does not mean fresh wrapper code.
  start();
  for (const params of [run, workflow]) {
    const denied = await execute(params);
    assert.equal(denied.isError, true);
    const message = denied.content[0].text;
    assert.match(message, /stale installation/);
    assert.match(message, /Running: .*lean "0\.1\.26", engine "0\.26\.3"/);
    assert.match(message, /On disk: .*lean "0\.1\.30", engine "0\.27\.1"/);
    assert.match(message, /\/reload.*Restart Pi/);
  }
  assert.equal((await execute({ op: 'choices' })).isError, undefined);
  const fresh = simulatedHost(local);
  fresh.start();
  fresh.ctx.executeTool = async () => ({ result: { content: [{ type: 'text', text: 'delegated after reload' }],
    details: { agentId: 'a', subagentType: 'task-router-native-verify', status: 'background' } } });
  assert.equal((await fresh.execute(run)).content[0].text, 'delegated after reload');
});

test('runtime metadata detects stale lean or engine even when Router starts after the disk update', async t => {
  const local = fixture(t);
  local.writeConfig(original + '\n' + configured);
  local.writeManifest({ version: '0.1.30', dependencies: pin('0.27.1') });
  local.writeEngine('0.27.1');
  for (const [leanVersion, engineVersion] of [['0.1.29', '0.27.1'], ['0.1.30', '0.27.0']]) {
    globalThis[CONTEXT] = childContext;
    local.runtime = { leanVersion, engineVersion };
    const { execute, start } = simulatedHost(local);
    start();
    for (const params of [run, workflow]) {
      const denied = await execute(params);
      assert.equal(denied.isError, true);
      assert.match(denied.content[0].text, /stale installation/);
      assert(denied.content[0].text.includes(`lean "${leanVersion}", engine "${engineVersion}"`));
      assert.match(denied.content[0].text, /On disk: .*lean "0\.1\.30", engine "0\.27\.1"/);
      assert.match(denied.content[0].text, /\/reload.*Restart Pi/);
    }
  }
  // A separate global install must not supply the active project tool's version.
  globalThis[CONTEXT] = { ...childContext, runtime: { leanVersion: '0.1.99', engineVersion: '0.26.3' } };
  local.runtime = { leanVersion: '0.1.30', engineVersion: '0.27.1' };
  const { ctx, execute, start } = simulatedHost(local);
  start();
  ctx.executeTool = async () => ({ result: { content: [{ type: 'text', text: 'delegated' }],
    details: { agentId: 'a', subagentType: 'task-router-native-verify', status: 'background' } } });
  assert.equal((await execute(run)).content[0].text, 'delegated');
});

test('Router notices retargeted installation paths even with the same version', async t => {
  const local = fixture(t);
  local.writeConfig(original + '\n' + configured);
  globalThis[CONTEXT] = childContext;
  const { pi, execute, start } = simulatedHost(local);
  const link = path.join(local.dir, 'active-router');
  fs.symlinkSync(ROOT, link, 'junction');
  const getAllTools = pi.getAllTools;
  pi.getAllTools = () => [...getAllTools(), { name: 'task_router', sourceInfo: { path: path.join(link, 'index.ts') } }];
  start();
  const other = path.join(local.dir, 'next');
  mkdirSync(other);
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(other, 'package.json'));
  writeFileSync(path.join(other, 'index.ts'), '');
  fs.unlinkSync(link);
  fs.symlinkSync(other, link, 'junction');
  assert.match((await execute(run)).content[0].text, /stale installation.*Router moved.*reload/);
});

test('Router checks its loaded package version against disk even across a new session', async t => {
  const local = fixture(t);
  local.writeConfig(original + '\n' + configured);
  globalThis[CONTEXT] = childContext;
  const sourceManifest = path.join(ROOT, 'package.json');
  const manifest = JSON.parse(readFileSync(sourceManifest, 'utf8'));
  const read = readFileSync;
  let version = '0.9.1';
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => file === sourceManifest
    ? JSON.stringify({ ...manifest, version }) : read(file, ...args));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const { installRouter: loaded } = await import('../src/pi-native.mjs?router-version-test');
  version = '0.9.2';
  const { execute, start } = simulatedHost(local, loaded);
  start();
  for (const params of [run, workflow]) {
    const denied = await execute(params);
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /stale installation/);
    assert.match(denied.content[0].text, /Running: Router "0\.9\.1"/);
    assert.match(denied.content[0].text, /On disk: Router "0\.9\.2"/);
    assert.match(denied.content[0].text, /\/reload.*Restart Pi/);
  }
});

test('workflow preflight rejects invalid candidates and requires a native launch receipt', async t => {
  const local = fixture(t);
  local.writeConfig(original + '\n' + configured.replace('effort = "low"\nwhen', 'effort = "off"\nwhen'));
  globalThis[CONTEXT] = { version: 1, isChildSession: () => false };
  const { ctx, execute, start } = simulatedHost(local);
  start();
  const script = `export const meta = { name: 'test', description: 'Use a chosen route' };
return routeAgent('audit:undeclared', 'Inspect the diff');`;
  const workflow = (candidates, extra = {}) => execute({
    op: 'workflow', input: JSON.stringify({ script, candidates, ...extra }),
  });
  await assert.rejects(workflow(['audit:bogus']), /Unknown candidate/);
  await assert.rejects(workflow(['audit:default']), /workflow effort does not support 'off'/);
  await assert.rejects(workflow(['audit:other-provider']), /exact model other\/same-model is not available/);
  await assert.rejects(workflow(['audit:more', 'audit:more']), /distinct full candidate IDs/);
  await assert.rejects(workflow(['audit:more'], { resumeFromRunId: 'wf_previous' }), /No routed workflow 'wf_previous' in this session/);

  local.writeConfig(original + '\n' + configured);
  start();
  ctx.executeTool = async (_name, params) => {
    const { script } = JSON.parse(params.input);
    assert.throws(() => runInNewContext(`(function () { ${script.replace('export const meta', 'const meta')} })()`, { agent: () => assert.fail('Unexpected child') }),
      /Undeclared Task Router candidate: audit:undeclared/);
    return { isError: false, result: { content: [{ type: 'text', text: 'Unavailable' }], details: {} } };
  };
  const notLaunched = await workflow(['audit:default']);
  assert.equal(notLaunched.isError, true);
  assert.equal(notLaunched.content[0].text, 'Unavailable');
});

test('routed workflow markers guard native replay across reload and respect branch changes', async t => {
  const local = fixture(t);
  local.writeConfig(original + '\n' + configured);
  globalThis[CONTEXT] = { version: 1, isChildSession: () => false };
  const { ctx, execute, handlers, pi, start } = simulatedHost(local);
  const entries = new Map();
  let leaf = null;
  pi.appendEntry = (customType, data) => {
    const id = String(entries.size);
    entries.set(id, { parentId: leaf, type: 'custom', customType, data });
    leaf = id;
  };
  let fullReads = 0;
  ctx.sessionManager = { getLeafId: () => leaf, getEntry: id => entries.get(id),
    getEntries() { fullReads++; return [...entries.values()]; } };
  const rawReplay = (id, nested = {}) => handlers.get('tool_call')({
    toolName: 'subagent', input: { op: 'workflow', input: JSON.stringify({ resumeFromRunId: id }) }, ...nested,
  }, ctx);
  const workflow = input => execute({ op: 'workflow', input: JSON.stringify(input) });
  const script = `export const meta = { name: 'test', description: 'Verify branch ownership' };`;
  const id = 'wf_routed1';
  const resume = { resumeFromRunId: id };
  const nativeId = 'wf_native1';
  start();
  pi.appendEntry('subagents:workflow-run', { runId: nativeId });
  const beforeRun = leaf;
  let dispatches = 0;
  ctx.executeTool = async (_name, params) => {
    const { resumeFromRunId, args } = JSON.parse(params.input);
    assert.deepEqual(args, { item: 'fixture' });
    const taskId = dispatches++ === 0 ? id : 'wf_routed2';
    if (resumeFromRunId) {
      assert.equal(resumeFromRunId, id);
      assert.equal(await rawReplay(id, { parentToolCallId: 'router-call' }), undefined);
      assert.equal((await rawReplay(id)).block, true);
    }
    pi.appendEntry('subagents:workflow-run', { runId: taskId });
    return { result: { content: [], details: { taskId } } };
  };
  await workflow({ script, candidates: ['audit:default'], args: { item: 'fixture' } });
  assert.deepEqual(entries.get(leaf).data, { id });
  assert.equal(entries.get(leaf).customType, 'task-router:routed-workflow');
  assert.equal((await rawReplay(` ${id} `)).block, true);
  assert.equal((await rawReplay(id, { parentToolCallId: 'unrelated-call' })).block, true);
  assert.equal(await rawReplay(nativeId), undefined);
  await workflow(resume);
  local.writeManifest({ version: '0.1.30' });
  const stale = await workflow(resume);
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /stale installation/);
  local.writeManifest();
  const routedLeaf = leaf;
  leaf = beforeRun;
  assert.equal((await rawReplay(id)).block, true, 'live native replay can find an abandoned branch run');
  await assert.rejects(workflow(resume), /in this session and branch/);
  // A run launched on A settled on B. Only its terminal record is on B.
  pi.appendEntry('subagents:workflow-run', { runId: id, name: 'test', status: 'completed', startTime: 1 });
  handlers.get('session_shutdown')();
  start();
  const beforeLookup = fullReads;
  assert.equal((await rawReplay(id)).block, true, 'native replay must still respect ownership on A');
  assert.equal(await rawReplay(nativeId), undefined);
  assert.equal(fullReads, beforeLookup + 1, 'scan saved ownership once per activation');
  await assert.rejects(workflow(resume), /in this session and branch/);
  leaf = routedLeaf;
  assert.match((await rawReplay(id)).reason, /After reload, start a new routed workflow/);
  assert.equal((await rawReplay('wf_routed2')).block, true);
  assert.equal(await rawReplay(nativeId), undefined);
  await assert.rejects(workflow(resume), /After reload, start a new routed workflow/);
  assert.equal(dispatches, 2);
});

test('live resume distinguishes saved, missing, and live agents and removes reply listeners', async t => {
  const local = fixture(t);
  local.writeConfig(original + '\n' + configured);
  globalThis[CONTEXT] = { version: 1, isChildSession: () => false };
  const { ctx, execute, start, handlers, pi } = simulatedHost(local);
  let leaf = 'routed-agent';
  ctx.sessionManager = { getLeafId: () => leaf, getEntry: () => ({
    parentId: null, type: 'custom', customType: 'subagents:record', data: { id: 'a', type: 'task-router-native-verify' },
  }) };
  start();
  ctx.executeTool = async (_name, args) => {
    globalThis[CONTEXT].isChildSession = () => true;
    const child = simulatedHost(local);
    globalThis[CONTEXT].isChildSession = () => false;
    child.pi.getActiveTools = () => [];
    child.ctx.getSystemPrompt = () => '<active_agent name="task-router-native-verify"/>\n\n<!-- task-router-native-verify -->';
    child.ctx.thinkingLevel = 'low';
    child.handlers.get('input')({ text: args.prompt }, child.ctx);
    child.handlers.get('message_end')({ message: { role: 'assistant', provider: 'parent', model: 'same-model', thinkingLevel: 'low' } }, child.ctx);
    return { result: { content: [], details: { agentId: 'a', subagentType: args.subagent_type, status: 'completed' } } };
  };
  const { details } = await execute(run);
  assert.deepEqual(details.route.actual, { provider: 'parent', model: 'same-model', thinking: 'low' });
  let reply;
  pi.events.on = (_, handler) => { reply = handler; return () => { reply = undefined; }; };
  pi.events.emit = () => {};
  const resume = () => handlers.get('tool_call')({ toolName: 'subagent', input: { op: 'run', input: '{"resume":"a"}' } }, ctx);
  assert.match((await resume()).reason, /timed out/);
  assert.equal(reply, undefined);
  pi.events.emit = () => reply({ success: true, data: {} });
  assert.match((await resume()).reason, /not available/);
  assert.equal(reply, undefined);
  const agent = { type: 'task-router-native-verify', status: 'completed' };
  pi.events.emit = () => reply({ success: true, data: { agent: { ...agent, saved: true } } });
  assert.match((await resume()).reason, /not available/);
  assert.equal(reply, undefined);
  pi.events.emit = () => reply({ success: true, data: { agent } });
  assert.equal(await resume(), undefined);
  assert.equal(reply, undefined);
  local.writeEngine('0.26.4');
  pi.events.emit = () => assert.fail('Stale installations must be rejected before live agent lookup');
  const stale = await resume();
  assert.equal(stale.block, true);
  assert.match(stale.reason, /cannot resume a: Task Router detected a stale installation/);
  assert.match(stale.reason, /Running: .*engine "0\.26\.3"/);
  assert.match(stale.reason, /On disk: .*engine "0\.26\.4"/);
  assert.match(stale.reason, /\/reload.*Restart Pi/);
  local.writeEngine();
  leaf = null;
  assert.match((await resume()).reason, /not on the current branch/);
  assert.equal(reply, undefined);
});

test('passes exactly one nested run, preserving failures, cancellation and updates', async t => {
  const local = fixture(t);
  local.writeConfig(original + '\n' + configured);
  globalThis[CONTEXT] = { version: 1, isChildSession: () => false };
  const { ctx, execute, start } = simulatedHost(local);
  start();
  const controller = new AbortController();
  const update = { content: [{ type: 'text', text: 'pending' }], details: {} };
  const fakeError = { content: [{ type: 'text', text: 'executor denied' }], details: { reason: 'blocked' }, terminate: true, usage: { totalTokens: 8 } };
  const updates = [];
  let count = 0;
  ctx.executeTool = async (name, args, { signal, onUpdate }) => {
    count++;
    assert.equal(name, 'subagent');
    assert.equal(args.subagent_type, 'task-router-native-verify');
    assert.equal(args.run_in_background, true);
    assert.deepEqual(JSON.parse(args.input), {
      model: 'parent/same-model', thinking: 'low', inherit_context: false, isolation: 'worktree', name: 'unit-audit', max_turns: 3,
    });
    assert.match(args.prompt, /Audit with independent evidence\./);
    assert(args.prompt.endsWith(run.task));
    onUpdate(update);
    controller.abort();
    assert.equal(signal.aborted, true);
    return { isError: true, result: fakeError };
  };
  for (const [input, error] of [
    ['{', /JSON object/], ['null', /JSON object/], ['{"model":"different"}', /does not accept "model"/],
    ['{"background":0}', /background must be a boolean/], ['{"isolation":"anything"}', /isolation must be off or worktree/],
    ['{"name":"bad handle"}', /name must contain only/], ['{"max_turns":0}', /max_turns must be a positive integer/],
  ]) {
    await assert.rejects(execute({ ...run, input }), error);
  }
  const input = JSON.stringify({ isolation: 'worktree', name: 'unit-audit', max_turns: 3 });
  const failed = await execute({ ...run, input }, controller.signal, value => updates.push(value));
  assert.equal(count, 1);
  assert.deepEqual(updates, [update]);
  assert.equal(failed.isError, true);
  assert.equal(failed.terminate, true);
  assert.equal(failed.details.reason, 'blocked');
  assert.equal(failed.details.route.actual, null);
  assert.deepEqual(failed.content[0], fakeError.content[0]);
  assert.equal(failed.usage, undefined);
});
