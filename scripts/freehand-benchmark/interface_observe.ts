import { appendFileSync, existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Keep the user's prompts and Pi's normal editing, staging and approval paths intact.
export default function observe(pi: ExtensionAPI) {
  const agent = process.env.PI_CODING_AGENT_DIR!;
  const allowed = process.env.BENCH_TOOLS!.split(',');
  const record = (row: object) => appendFileSync(join(agent, 'interface.jsonl'), JSON.stringify(row) + '\n');
  const register = readFileSync(join(agent, 'register.reference'), 'utf8').trimEnd();
  const seals: string[] = JSON.parse(readFileSync(join(agent, 'audit-seals.json'), 'utf8'));
  let turn = 0;
  let tidyStart = Infinity;
  let auditStart = Infinity;
  const bulk = new Set<string>();
  const exact = (names: (string | undefined)[]) => JSON.stringify(names.sort()) === JSON.stringify(allowed);
  pi.on('before_agent_start', (_event, ctx) => {
    turn++;
    const source = pi.getCommands().find(c => c.source === 'extension' && c.name === 'freehand')?.sourceInfo.path;
    const tools = pi.getActiveTools().sort();
    const editorSource = pi.getAllTools().find(t => t.name === 'freehand_edit')?.sourceInfo.path;
    record({kind: 'load', turn, source, tools, editorOK: !allowed.includes('freehand_edit') || editorSource === source});
    if (source !== process.env.BENCH_ENTRY || (allowed.includes('freehand_edit') && editorSource !== source) || !exact(tools)) ctx.abort();
  });
  pi.on('before_provider_request', (event, ctx) => {
    const payload = event.payload as {tools?: {name?: string; type?: string; function?: {name?: string}}[]};
    // As in the existing sandbox benchmark, exclude provider-added hosted tools.
    const tools = (payload.tools ?? []).filter(t => (!t.type || t.type === 'function' || t.type === 'custom') &&
      allowed.includes(t.name ?? t.function?.name ?? ''));
    const names = tools.map(t => t.name ?? t.function?.name).sort();
    // Observe exactly what the audit model can see; keep the private source checks out of the payload.
    const auditInput = turn === 3 ? JSON.stringify(payload) : '';
    record({kind: 'request', turn, tools: names, oldSeals: seals.filter(s => auditInput.includes(s)).length});
    if (!exact(names)) ctx.abort();
    return {...payload, tools};
  });
  pi.on('agent_end', (_event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    if (turn === 1) {
      for (const e of branch) {
        if (e.type === 'message' && e.message.role === 'toolResult' && !e.message.isError &&
            e.message.content.some(b => b.type === 'text' && b.text.includes(register))) bulk.add(e.id);
      }
      tidyStart = branch.length;
      const old = join(ctx.cwd, 'register.txt');
      if (existsSync(old)) renameSync(old, join(agent, 'retired.txt'));
      renameSync(join(agent, 'next.txt'), join(ctx.cwd, 'amendment.txt'));
    }
    // Last persisted replacement wins. Restoring a row before the audit undoes the tidy.
    const edits = branch.filter(e => e.type === 'context_edit');
    const compact = new Map<string, boolean>();
    const structured = new Set<string>();
    const submitted = new Set<string>();
    const restored = new Set<string>();
    for (const [i, e] of branch.entries()) {
      if (e.type === 'message' && e.message.role === 'toolResult' && e.message.toolName === 'freehand_edit' && !e.message.isError) {
        for (const b of e.message.content) {
          const match = b.type === 'text' && /^Proposal (tool-[\w-]+) pending turn-boundary processing\.$/.exec(b.text);
          if (match) submitted.add(match[1]);
        }
      }
      if (e.type === 'custom' && e.customType === 'amox-pi-freehand.memory-v1') {
        const batch = e.data as {id?: string; count?: number};
        if (batch.id && submitted.has(batch.id) && batch.count && batch.count <= i) {
          for (const part of branch.slice(i - batch.count, i)) {
            if (part.type === 'context_edit' && bulk.has(part.targetId)) structured.add(part.targetId);
          }
        }
      }
      if (e.type !== 'context_edit' || !bulk.has(e.targetId)) continue;
      const content = e.replacement?.content;
      const text = typeof content === 'string' ? content : (content ?? []).map(b => b.type === 'text' ? b.text : '').join('\n');
      if (i >= auditStart && compact.get(e.targetId) && text.includes(register)) restored.add(e.targetId);
      compact.set(e.targetId, i >= tidyStart && text.length <= register.length / 2);
      structured.delete(e.targetId); // A later batch owns the current edit, including a restore.
    }
    if (turn === 2) auditStart = branch.length;
    record({kind: 'end', turn, context_edits: edits.length, bulk_results: bulk.size, restored: restored.size,
      structured_shortened: [...structured].filter(id => compact.get(id)).length,
      shortened: [...compact.values()].filter(Boolean).length});
  });
}
