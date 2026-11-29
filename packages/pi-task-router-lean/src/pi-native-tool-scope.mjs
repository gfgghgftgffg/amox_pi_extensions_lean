import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { CONFIGURED_TYPE, STRUCTURED_OUTPUT } from './pi-native-templates.mjs';

const BRIDGE = Symbol.for('task-router.native.pi-1.7-tool-scope.v1');

// Lean 0.26.3 reads tool selectors only from disk-backed definitions. Pi 1.7.0
// has a registry allowlist at session construction but no extension API to narrow
// it after a routed child claims its brief. Capture the session at binding, then
// let the authenticated lean child handler narrow its registry before its first turn.
// Keep filtering on every refresh, including late registrations.
export function configuredToolScope(AgentSession) {
  const prototype = AgentSession?.prototype;
  if (typeof prototype?.bindExtensions !== 'function'
      || typeof prototype._refreshToolRegistry !== 'function') return;
  if (Object.hasOwn(prototype, BRIDGE)) return prototype[BRIDGE];
  const bound = new AsyncLocalStorage();
  const bind = prototype.bindExtensions;
  prototype.bindExtensions = function (bindings) {
    return bound.run(this, () => bind.call(this, bindings));
  };
  const current = () => {
    const session = bound.getStore();
    if (typeof session?.systemPrompt !== 'string' || !session.systemPrompt.startsWith(`<active_agent name="${CONFIGURED_TYPE}"/>\n\n`)) return;
    const runner = session.extensionRunner;
    if (typeof runner?.getAllRegisteredTools !== 'function'
        || typeof session.agent?.prepareRequest !== 'function') return;
    const registered = runner.getAllRegisteredTools.bind(runner);
    const prepare = session.agent.prepareRequest;
    let selectors = new Map();
    let structured = false;
    let authorized = false;
    const aliases = new Map();
    session._allowedTools = name => selectors.has(name) || (structured && name === STRUCTURED_OUTPUT);
    session._allowlistFiltersMcp = true;
    runner.getAllRegisteredTools = () => registered().filter(({ definition, sourceInfo }) => {
      const extension = selectors.get(definition.name);
      if (!extension || !sourceInfo?.path) return false;
      if (sourceInfo.source === 'builtin' || extension.startsWith('builtin:')) {
        return sourceInfo.source === 'builtin' && sourceInfo.path === extension;
      }
      if (!aliases.has(sourceInfo.path)) aliases.set(sourceInfo.path, extensionNames(sourceInfo.path));
      return aliases.get(sourceInfo.path).has(extension);
    });
    session.agent.prepareRequest = function (...args) {
      if (!authorized) throw new Error('Reserved Task Router children require a live configured template route.');
      return prepare.call(this, ...args);
    };
    session._refreshToolRegistry();
    return ({ tools, allowStructured }) => {
      selectors = tools;
      structured = allowStructured;
      session._refreshToolRegistry();
      authorized = true;
    };
  };
  Object.defineProperty(prototype, BRIDGE, { value: current });
  return current;
}

// Match Lean's exact ext:extension/tool grammar. Like the engine, take the
// file/directory alias and the short name of the closest declaring Pi package.
function extensionNames(filename) {
  const base = path.basename(filename);
  const names = new Set([(base === 'index.js' || base === 'index.ts'
    ? path.basename(path.dirname(filename)) : base.replace(/\.(js|ts)$/, '')).toLowerCase()]);
  if (filename.startsWith('builtin:') || !path.isAbsolute(filename)) return names;
  const entry = path.resolve(filename);
  for (let dir = path.dirname(entry); path.basename(dir) !== 'node_modules'; dir = path.dirname(dir)) {
    let manifest;
    try { manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')); }
    catch {
      if (dir === path.dirname(dir)) break;
      continue;
    }
    if (typeof manifest.name === 'string' && Array.isArray(manifest.pi?.extensions) && manifest.pi.extensions.some(value => {
      if (typeof value !== 'string') return false;
      const declared = path.resolve(dir, value);
      return entry === declared || entry.startsWith(`${declared}${path.sep}`);
    })) names.add(manifest.name.split('/').at(-1).toLowerCase());
    break;
  }
  return names;
}
