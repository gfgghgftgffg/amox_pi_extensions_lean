import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const PI_RUNTIME = '@gfgghgftgffg/pi-subagents-lean';
export const PI_THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const executorSelector = 'ext:pi-subagents-lean/subagent';
const codemodeSelector = 'ext:builtin:codemode/codemode';
export const PI_DENIED_TOOLS = ['subagent', 'Agent', 'SubagentWorkflow', 'workflow', 'workflow_control', 'get_subagent_result', 'steer_subagent'];
export const PI_ROLE_TOOLS = {
  coding: ['read', 'grep', 'find', 'ls', 'bash', 'edit', 'write', executorSelector, codemodeSelector],
  search: ['read', 'grep', 'find', 'ls', executorSelector, codemodeSelector, 'ext:pi-web-access-lean/web_access'],
  verify: ['read', 'grep', 'find', 'ls', 'bash', executorSelector, codemodeSelector],
  reasoning: ['read', 'grep', 'find', 'ls', executorSelector, codemodeSelector],
  general: ['read', 'grep', 'find', 'ls', 'bash', 'edit', 'write', executorSelector, codemodeSelector],
};

export function sharedInstructions() {
  const filename = path.join(ROOT, 'AGENTS.md').replaceAll('\\', '/');
  return 'Before starting work, read and follow \x60' + filename + '\x60. These shared rules do not expand your role\'s tools, scope, or delegation authority.';
}

export function roleInstructions(role) {
  return sharedInstructions() + '\n\n' + readFileSync(path.join(ROOT, 'roles', role + '.md'), 'utf8');
}

const hash = value => createHash('sha256').update(value).digest('hex');
const assert = (condition, message) => { if (!condition) throw new Error(message); };
function fields(value, allowed, label) {
  assert(value && typeof value === 'object' && !Array.isArray(value), label + ': expected a table');
  if (allowed) for (const key of Object.keys(value)) {
    assert(allowed.includes(key), label + ": unknown setting '" + key + "'");
  }
}

const OPTION_ID = /^[a-z][a-z0-9_-]{0,31}$/;
const AUTO_ID_PROVIDER = '<inherited>';

function modelFields(value, label) {
  for (const key of ['model', 'effort']) {
    assert(typeof value[key] === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]*$/.test(value[key]), `${label}.${key}: expected a non-empty model/effort identifier`);
  }
  if (value.provider !== undefined) assert(typeof value.provider === 'string' && /^[a-zA-Z0-9_-]+$/.test(value.provider), `${label}.provider: invalid provider ID`);
}

function whenField(value, label) {
  if (value.when === undefined) return;
  assert(typeof value.when === 'string' && value.when.trim() !== '' && !/[\r\n]/.test(value.when), `${label}.when: expected a non-empty single-line selection hint`);
}

function resolveRoleCandidates(value, label) {
  fields(value, ['model', 'effort', 'provider', 'when', 'options', 'template', 'instructions', 'description'], label);
  modelFields(value, label);
  whenField(value, label);
  const candidates = [{ id: 'default', model: value.model, effort: value.effort, provider: value.provider, when: value.when }];
  if (value.options === undefined) return candidates;
  assert(Array.isArray(value.options), `${label}.options: expected an array of tables`);
  const seen = new Map();
  const tuples = new Map();
  value.options.forEach((option, index) => {
    const optionLabel = `${label}.options[${index}]`;
    fields(option, ['id', 'model', 'effort', 'provider', 'when'], optionLabel);
    modelFields(option, optionLabel);
    whenField(option, optionLabel);
    if (option.id !== undefined) {
      assert(typeof option.id === 'string' && OPTION_ID.test(option.id), `${optionLabel}.id: expected a lowercase identifier starting with a letter`);
      assert(option.id !== 'default', `${optionLabel}.id: 'default' is reserved for the role's base candidate`);
    }
    const tuple = JSON.stringify([option.model, option.effort, option.provider ?? AUTO_ID_PROVIDER]);
    if (option.id === undefined && tuples.has(tuple)) {
      throw new Error(`${optionLabel}.id: duplicate option model/effort/provider tuple from ${tuples.get(tuple)}; give one candidate an explicit id`);
    }
    const id = option.id ?? `auto_${hash(tuple).slice(0, 16)}`;
    if (seen.has(id)) {
      const previous = seen.get(id);
      if (option.id !== undefined && previous.explicit) throw new Error(`${optionLabel}.id: duplicate option id '${id}'`);
      throw new Error(`${optionLabel}.id: collides with ${previous.explicit ? 'explicit' : 'automatic'} candidate id '${id}' from ${previous.label}`);
    }
    if (option.id === undefined) tuples.set(tuple, optionLabel);
    seen.set(id, { label: optionLabel, explicit: option.id !== undefined });
    candidates.push({ id, model: option.model, effort: option.effort, provider: option.provider, when: option.when });
  });
  return candidates;
}

export function loadConfig(filename) {
  const config = parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
  fields(config, ['max_concurrent', 'max_coding_repairs', 'prompt', 'templates', 'roles'], 'routing');
  const { max_concurrent = 30, max_coding_repairs = 5, prompt, templates = {}, roles } = config;
  assert(prompt === undefined || typeof prompt === 'string', 'prompt: expected a string');
  assert(Number.isInteger(max_concurrent) && max_concurrent >= 1 && max_concurrent <= 32, 'max_concurrent must be 1..32');
  assert(Number.isInteger(max_coding_repairs) && max_coding_repairs >= 0 && max_coding_repairs <= 5, 'max_coding_repairs must be 0..5');
  fields(templates, null, 'templates');
  for (const [name, value] of Object.entries(templates)) {
    const label = 'templates.' + name;
    assert(OPTION_ID.test(name), label + ': expected a lowercase template identifier starting with a letter');
    fields(value, ['tools'], label);
    assert(Array.isArray(value.tools), label + '.tools: expected an array');
  }
  fields(roles, null, 'roles');
  assert(Object.keys(roles).length > 0, 'roles: at least one role is required');
  const candidates = [];
  for (const [role, value] of Object.entries(roles)) {
    const label = 'roles.' + role;
    assert(OPTION_ID.test(role), label + ': expected a lowercase role identifier starting with a letter');
    for (const candidate of resolveRoleCandidates(value, label)) candidates.push({ role, ...candidate });
    if (value.description !== undefined) {
      assert(typeof value.description === 'string' && value.description.trim() && !/[\r\n]/.test(value.description),
        label + '.description: expected a non-empty single-line description');
    }
    const builtIn = Object.hasOwn(PI_ROLE_TOOLS, role);
    const template = value.template ?? (builtIn ? role : undefined);
    assert(typeof template === 'string' && (Object.hasOwn(PI_ROLE_TOOLS, template) || Object.hasOwn(templates, template)),
      label + ".template: unknown or missing permission template '" + (template ?? '') + "'");
    assert((value.instructions === undefined && builtIn) || typeof value.instructions === 'string' && value.instructions.trim(),
      label + '.instructions: expected a non-empty string');
  }
  return { max_concurrent, max_coding_repairs, prompt: prompt?.trim(), roles, templates, candidates };
}

export function readPiRuntimeSettings(home, cwd) {
  let settings = {};
  for (const filename of new Set([path.join(home, 'subagents.json'), path.join(cwd, '.pi', 'subagents.json')])) {
    let source;
    try { source = readFileSync(filename, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    let value;
    try { value = JSON.parse(source.replace(/^\uFEFF/, '')); }
    catch { throw new Error('Cannot parse Pi subagents settings: ' + filename); }
    assert(value && typeof value === 'object' && !Array.isArray(value), 'Pi subagents settings must be an object: ' + filename);
    settings = { ...settings, ...value };
  }
  return settings;
}
