import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { PI_DENIED_TOOLS, PI_ROLE_TOOLS, ROOT } from './config.mjs';

export const TEMPLATE_PREFIX = 'task-router-native-';
export const CONFIGURED_TYPE = `${TEMPLATE_PREFIX}configured`;
export const STRUCTURED_OUTPUT = 'StructuredOutput';
const CONTROL_TOOLS = [...PI_DENIED_TOOLS, 'task_router', 'tool_search'];
const BLOCKED_TOOLS = new Set([...CONTROL_TOOLS, STRUCTURED_OUTPUT].map(name => name.toLowerCase()));
const PI_TOOLS = new Set(['read', 'grep', 'find', 'ls', 'bash', 'edit', 'write']);
const EXT_TOOL = /^ext:((?:builtin:)?[a-z0-9][a-z0-9._-]*)\/([a-zA-Z0-9_][a-zA-Z0-9_-]*)$/;

export function templatePolicies(configured = {}) {
  const policies = new Map(Object.keys(PI_ROLE_TOOLS).map(name => [name, { type: `${TEMPLATE_PREFIX}${name}` }]));
  for (const [name, { tools }] of Object.entries(configured)) {
    const selectors = new Map();
    for (const [index, entry] of tools.entries()) {
      const label = `templates.${name}.tools[${index}]`;
      const extension = typeof entry === 'string' ? EXT_TOOL.exec(entry) : null;
      const tool = extension?.[2] ?? entry;
      if (typeof tool === 'string' && BLOCKED_TOOLS.has(tool.toLowerCase())) {
        throw new Error(`${label}: control tool '${tool}' is blocked`);
      }
      if (!extension && !PI_TOOLS.has(entry)) {
        throw new Error(`${label}: expected a Pi tool name or exact ext:extension/tool selector`);
      }
      if (extension && PI_TOOLS.has(tool)) throw new Error(`${label}: '${tool}' is reserved for a Pi built-in tool`);
      if (selectors.has(tool)) throw new Error(`${label}: duplicate or ambiguous tool '${tool}'`);
      selectors.set(tool, extension?.[1] ?? null);
    }
    policies.set(name, { type: CONFIGURED_TYPE, selectors });
  }
  return policies;
}
const templatePath = type => path.join(ROOT, 'pi-native', 'agents', `${type}.md`);
const readFrontmatter = (filename, parse) => parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/, '')).frontmatter;
const csv = value => typeof value === 'string' ? value.split(',').map(name => name.trim()) : [];
const sameList = (a, b) => a.length === b.length && a.every(name => b.includes(name)) && new Set(a).size === b.length;

export function allowedTools(type) {
  return PI_ROLE_TOOLS[type.slice(TEMPLATE_PREFIX.length)]
    .map(name => name.startsWith('ext:') ? name.slice(name.lastIndexOf('/') + 1) : name)
    .filter(name => !PI_DENIED_TOOLS.includes(name));
}

// Engine 0.26.3 does not expose a read-only lookup for effective agent definitions.
// Check its flat local dirs and declared package agent resources for competing names.
function directoryAgents(dir) {
  try { return readdirSync(dir).filter(name => name.endsWith('.md')).map(name => path.join(dir, name)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function inside(root, filename) {
  const relative = path.relative(root, filename);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function subagentDeclaration(value) {
  const strings = items => Array.isArray(items) && items.every(item => typeof item === 'string');
  if (strings(value)) return { agents: value };
  const agents = strings(value?.agents) ? value.agents : undefined;
  const workflows = strings(value?.workflows) ? value.workflows : undefined;
  return agents || workflows ? { agents, workflows } : undefined;
}

export function packageSources(packages) {
  return packages.flatMap(({ installedPath, source }) => {
    if (!installedPath) return [];
    let root, manifest;
    try {
      root = realpathSync(installedPath);
      manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error instanceof SyntaxError) return [];
      throw error;
    }
    const name = typeof manifest?.name === 'string' ? manifest.name : undefined;
    const ids = [source, name, name?.split('/').at(-1)]
      .filter(value => typeof value === 'string').map(id => id.toLowerCase());
    const declared = subagentDeclaration(manifest?.pi?.subagents) ?? subagentDeclaration(manifest?.['pi-subagents']);
    return declared ? [{ root, ids, ...declared }] : [];
  });
}

function packagePaths(pkg, kind, extension, gate) {
  const { root, ids, [kind]: entries } = pkg;
  const dirs = [], files = [], excluded = new Set();
  if (!entries || gate === false || (Array.isArray(gate) && !gate.some(name => typeof name === 'string'
      && ids.includes(name.trim().toLowerCase())))) return { root, dirs, files, excluded };
  for (const entry of entries) {
    if (typeof entry !== 'string' || !entry) continue;
    const exclusion = entry.startsWith('!');
    const target = path.resolve(root, exclusion ? entry.slice(1) : entry);
    let canonical, info;
    try { canonical = realpathSync(target); info = statSync(canonical); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue; throw error; }
    if (!inside(root, canonical)) continue;
    if (exclusion) excluded.add(canonical);
    else if (info.isDirectory()) dirs.push(target);
    else if (info.isFile() && target.endsWith(extension)) files.push(target);
  }
  const included = filename => {
    try { return !excluded.has(realpathSync(filename)); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
  return { root, dirs: dirs.filter(included), files: files.filter(included), excluded };
}

function packageAgents(pkg, gate) {
  const { dirs, files, excluded } = packagePaths(pkg, 'agents', '.md', gate);
  return [...dirs.flatMap(directoryAgents), ...files].filter(filename => {
    try { return !excluded.has(realpathSync(filename)); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  });
}

const MAX_WORKFLOW_BYTES = 512 * 1024;

export function readWorkflowFile(filename, { named = false, root, excluded } = {}) {
  const stat = named ? lstatSync(filename) : statSync(filename);
  if (named && stat.isSymbolicLink()) return;
  if (root) {
    const canonical = realpathSync(filename);
    if (!inside(root, canonical) || excluded.has(canonical)) return;
  }
  if (!stat.isFile()) throw new Error(`${filename}: expected a regular workflow file.`);
  if (stat.size > MAX_WORKFLOW_BYTES) throw new Error(`${filename}: workflow exceeds ${MAX_WORKFLOW_BYTES} bytes.`);
  return readFileSync(filename, 'utf8');
}

export function findNamedWorkflow(name, { cwd, agentDir, packages, gate }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name)) {
    throw new Error(`Invalid saved workflow name '${name}'; use scriptPath for paths.`);
  }
  const filename = `${name}.js`;
  const local = [path.join(cwd, '.pi', 'workflows'), path.join(cwd, '.agents', 'workflows'), path.join(agentDir, 'workflows')];
  const declared = packages.map(pkg => packagePaths(pkg, 'workflows', '.js', gate));
  const locations = [
    ...local.map(dir => ({ dir, file: path.join(dir, filename) })),
    ...declared.flatMap(pkg => pkg.dirs.map(dir => ({ dir, file: path.join(dir, filename), pkg }))),
    ...declared.flatMap(pkg => pkg.files.filter(file => path.basename(file) === filename).map(file => ({ file, pkg }))),
  ];
  for (const { dir, file, pkg } of locations) {
    try {
      if (dir && lstatSync(dir).isSymbolicLink()) continue;
      const script = readWorkflowFile(file, { named: true, root: pkg?.root, excluded: pkg?.excluded });
      if (script !== undefined) return { script, path: file };
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  throw new Error(`No saved workflow named '${name}'. Looked in ${local.join(', ')} and enabled package declarations.`);
}

export function checkTemplate({ agentDir, cwd, type, parseFrontmatter, packages, gate }) {
  const expected = templatePath(type);
  const canonical = realpathSync(expected);
  const template = readFileSync(expected, 'utf8');
  const definition = parseFrontmatter(template.replace(/^\uFEFF/, '')).frontmatter;
  const role = type.slice(TEMPLATE_PREFIX.length);
  const staticFields = { name: type, extensions: true, skills: true, allowed_subagents: 'none', prompt_mode: 'replace', inherit_context: false };
  const allowedFields = new Set([...Object.keys(staticFields), 'description', 'tools', 'disallowed_tools']);
  const configured = type === CONFIGURED_TYPE;
  const tools = configured ? ['*'] : PI_ROLE_TOOLS[role];
  const denied = configured ? CONTROL_TOOLS : [...PI_DENIED_TOOLS, 'task_router'];
  if (Object.keys(definition).some(name => !allowedFields.has(name))
    || Object.entries(staticFields).some(([name, value]) => definition[name] !== value)
    || !sameList(csv(definition.tools), tools)
    || !sameList(csv(definition.disallowed_tools), denied)) {
    throw new Error(`${expected}: does not match the reviewed Task Router permissions for '${type}'.`);
  }
  const local = [path.join(agentDir, 'agents'), path.join(cwd, '.agents', 'agents'), path.join(cwd, '.pi', 'agents')];
  const candidates = new Set([...local.flatMap(directoryAgents), ...packages.flatMap(pkg => packageAgents(pkg, gate))]);
  for (const filename of candidates) {
    let declared;
    try {
      if (realpathSync(filename) === canonical) continue;
      declared = readFrontmatter(filename, parseFrontmatter).name;
    } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const name = (typeof declared === 'string' && declared.trim()) || path.basename(filename, '.md');
    if (name.toLowerCase() === type) throw new Error(`${filename}: conflicts with reserved Task Router template '${type}'.`);
  }
  return template;
}
