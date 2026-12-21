"""Paired interface evaluation with a fresh live Pi session for every cell."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess as sp
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import measure as pi
from interface_handoff import TASKS, grade, response, scenario
from oracles import artifact

ARMS = ('bash', 'structured')
TOOLS = {'bash': ['bash'], 'structured': ['bash', 'freehand_edit']}
ENTRY = pi.EXT['amox'].resolve()
OBSERVER = HERE / 'interface_observe.ts'
SHELL = HERE / 'sandbox.sh'


def matrix(seed, reps):
    pi.require(reps > 0 and reps % 2 == 0, 'use a positive even --reps for balanced order within each workload')
    for i in range(reps):
        for j, task in enumerate(TASKS):
            for arm in (ARMS if (seed + i + j) % 2 == 0 else ARMS[::-1]):
                yield seed + i, task, arm


def candidate_hash():
    # Candidate local modules, including pending edits. Both arms must use the same bytes.
    h = hashlib.sha256()
    for path in sorted([*ENTRY.parent.glob('*.ts'), ENTRY.parent / 'package.json']):
        h.update(path.name.encode() + b'\0' + hashlib.sha256(path.read_bytes()).digest())
    return h.hexdigest()


def configure(root, arm, old, new, gold):
    agent, work = root / 'agent', root / 'work'
    for d in ('work', 'agent/freehand-memory', 'agent/freehand', 'home', 'sessions', 'tmp'):
        (root / d).mkdir(parents=True)
    (work / 'register.txt').write_text(old)
    (agent / 'register.reference').write_text(old)
    (agent / 'audit-seals.json').write_text(json.dumps([gold[k].rsplit('=', 1)[1] for k in ('prior_route', 'standing_notice')]))
    (agent / 'next.txt').write_text(new)
    (agent / 'settings.json').write_text(json.dumps({'shellPath': str(SHELL), 'retry': {'enabled': False}}))
    (agent / 'freehand.json').write_text(json.dumps({'defaultMode': 'on', 'cadence': 'model'}))
    env = dict(PATH='/usr/bin:/bin', HOME=str(root / 'home'), TMPDIR=str(root / 'tmp'), LANG='C.UTF-8',
               PI_CODING_AGENT_DIR=str(agent), BENCH_ENTRY=str(ENTRY), BENCH_TOOLS=','.join(TOOLS[arm]))
    # Preserve callee/delegation guards even in a clean benchmark HOME.
    env.update((k, v) for k, v in os.environ.items() if k.startswith(('PI_SUBAGENT_', 'PI_TASK_ROUTER_')))
    probe = ('test "$PWD" = /work && test -r register.txt && test /work -ef "$1/work" && '
             'test ! -e amendment.txt && test ! -e "$1/agent/next.txt" && test ! -e "$1/agent/settings.json" && '
             'test ! -e "$2" && test ! -e "$3"')
    sp.run([SHELL, '-c', probe, 'probe', root, OBSERVER, ENTRY], cwd=work, env=env, check=True)
    for name in ('sub2api-models.json', 'models-store.json'):
        if (pi.HOST / name).is_file():
            shutil.copyfile(pi.HOST / name, agent / name)
    return agent, work, env


def measure_events(events, prompts, gold, arm):
    totals = pi.account(events, prompts)
    events.seek(0)
    answers, turn_requests = [], [0] * len(prompts)
    final_text = None
    turn = -1
    calls = dict.fromkeys(TOOLS['structured'], 0)
    actions = dict(inspect=0, submit=0, recall=0)
    role_inspects = 0
    evidence = set()
    for raw in events:
        event = json.loads(raw)
        if event['type'] == 'agent_end':
            pi.require(len(answers) == turn and final_text is not None, 'misordered final response')
            answers.append(response(final_text))
            final_text = None
        if event['type'] != 'message_end':
            continue
        m = event['message']
        if m['role'] == 'user':
            turn += 1
        if m['role'] == 'assistant':
            pi.require(0 <= turn < len(prompts), 'assistant outside user turn')
            turn_requests[turn] += 1
            for block in m['content']:
                if block['type'] == 'toolCall':
                    pi.require(block['name'] in TOOLS[arm], 'unexpected tool call')
                    calls[block['name']] += 1
                    if block['name'] == 'freehand_edit':
                        args = block.get('arguments')
                        action = args.get('action') if isinstance(args, dict) else None
                        if action in ('inspect', 'submit', 'recall'):
                            actions[action] += 1
                            role_inspects += action == 'inspect' and 'role' in args
            if m['stopReason'] == 'stop':
                final_text = ''.join(b['text'] for b in m['content'] if b['type'] == 'text')
        if turn == len(prompts) - 1 and m['role'] == 'toolResult' and not m.get('isError'):
            text = '\n'.join(b['text'] for b in m['content'] if b['type'] == 'text')
            for key in ('prior_route', 'standing_notice'):
                if gold[-1][key] in text:
                    evidence.add(key)
    return dict(**totals, **grade(answers, gold), tool_calls=sum(calls.values()), bash_calls=calls['bash'],
                freehand_edit_calls=calls['freehand_edit'], inspect_calls=actions['inspect'], submit_calls=actions['submit'], role_inspects=role_inspects, recall_calls=actions['recall'],
                recall_tool_evidence=len(evidence) == 2), turn_requests


def audit(records, arm, turn_requests):
    remaining = iter(records)
    ends = []
    audit_seals = []
    for turn, count in enumerate(turn_requests, 1):
        pi.require(next(remaining, None) == dict(kind='load', turn=turn, source=str(ENTRY), tools=TOOLS[arm], editorOK=True),
                   'candidate or active tools mismatch')
        for _ in range(count):
            request = next(remaining, {})
            seals = request.get('oldSeals')
            pi.require(type(seals) is int and seals in (0, 1, 2) and request ==
                       dict(kind='request', turn=turn, tools=TOOLS[arm], oldSeals=seals), 'provider request/tool mismatch')
            if turn == 3:
                audit_seals.append(seals)
        row = next(remaining, {})
        pi.require(row.get('kind') == 'end' and row.get('turn') == turn and all(type(row.get(k)) is int and row[k] >= 0
                   for k in ('bulk_results', 'shortened', 'structured_shortened', 'restored', 'context_edits')), 'missing edit observation')
        ends.append(row)
    pi.require(next(remaining, None) is None, 'extra observer records')
    tidy = ends[1]
    edited = tidy['bulk_results'] > 0 and tidy['shortened'] == tidy['bulk_results']
    via_arm = tidy['structured_shortened'] == (tidy['bulk_results'] if arm == 'structured' else 0)
    return dict(context_edits=ends[-1]['context_edits'], bulk_results=tidy['bulk_results'], edit_pass=edited,
                interface_edit_pass=edited and via_arm, recall_restored=ends[-1]['restored'] > 0,
                recall_reintroduced=audit_seals[0] == 0 and 2 in audit_seals[1:])


def cell(task, arm, seed, check):
    old, new, prompts, gold = scenario(task, seed)
    with tempfile.TemporaryDirectory(prefix='pi-handoff-', dir='/tmp') as tmp:
        root = Path(tmp)
        agent, work, env = configure(root, arm, old, new, gold[-1])
        with pi.relay_config(agent) as relay:
            if check:
                return
            command = [pi.PI, '--offline', '--no-extensions', '-e', pi.PROVIDER, '-e', ENTRY, '-e', OBSERVER,
                       '--no-mcp', '--no-context-files', '--no-skills', '--no-prompt-templates', '--model', pi.MODEL,
                       '--thinking', 'medium', '--tools', ','.join(TOOLS[arm]), '--session-dir', root / 'sessions',
                       '--mode', 'json', '--print', *prompts]
            with tempfile.TemporaryFile(dir=root) as events, tempfile.TemporaryFile(dir=root) as diag:
                wall = pi.timed_pi(command, env, work, events, diag, relay.fileno())
                events.seek(0)
                result, turn_requests = measure_events(events, prompts, gold, arm)
        observations = [json.loads(line) for line in (agent / 'interface.jsonl').read_text().splitlines()]
        result.update(audit(observations, arm, turn_requests))
        result['source_intact'] = (artifact(agent / 'retired.txt') == old.encode() and
                                   artifact(work / 'amendment.txt') == new.encode() and
                                   {p.name for p in work.iterdir()} == {'amendment.txt'})
        result['task_pass'] &= result['source_intact']
        workflow = (result['interface_edit_pass'] and result['recall_pass'] and result['recall_reintroduced'] and
                    (result['recall_restored'] or result['recall_tool_evidence']))
        return dict(seed=seed, task=task, arm=arm, wall_s=wall, cache_hit_pct=cache_pct(result),
                    score=int(result['task_pass'] and (task == 'natural' or workflow)), **result)


def cache_pct(row):
    return 100 * row['cacheRead'] / (row['input'] + row['cacheRead'] + row['cacheWrite'])


def summarize(rows):
    for arm in ARMS:
        group = [r for r in rows if r['arm'] == arm]
        totals = {k: sum(r[k] for r in group) for k in (*pi.COUNTERS, 'tool_calls', 'bash_calls', 'freehand_edit_calls', 'inspect_calls', 'submit_calls', 'role_inspects', 'recall_calls', 'requests', 'wall_s')}
        metrics = dict(**totals, score=sum(r['score'] for r in group) / len(group), cache_hit_pct=cache_pct(totals))
        for task in TASKS:
            g = [r for r in group if r['task'] == task]
            for key in ('score', 'task_pass', 'edit_pass', 'interface_edit_pass', 'recall_pass', 'recall_reintroduced', 'recall_tool_evidence', 'recall_restored'):
                metrics[f'{task}_{key}'] = sum(r[key] for r in g) / len(g)
        for k, v in metrics.items():
            print(f'METRIC {arm}_{k}={v}')
            if arm == 'structured' and k in ('score', 'wall_s', 'cache_hit_pct'):
                print(f'METRIC {k}={v}')


def main():
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--first-seed', type=int, default=1)
    p.add_argument('--reps', type=int, default=2)
    p.add_argument('--check', action='store_true', help='probe sandbox and stage fixtures/relay without starting Pi')
    args = p.parse_args()
    schedule = list(matrix(args.first_seed, args.reps))
    for path in (ENTRY, OBSERVER, pi.PI, pi.PROVIDER, SHELL):
        pi.require(path.is_file(), f'missing {path}')
    pi.require(os.access(pi.PI, os.X_OK), f'not executable: {pi.PI}')
    pi.require('/' in pi.MODEL and all(pi.MODEL.split('/', 1)), 'expected BENCH_MODEL=provider/model')
    pi.require(os.environ.get('PI_SUBAGENT_CHILD') != '1' and os.environ.get('PI_SUBAGENT_DEPTH', '0') in ('', '0'),
               'the candidate disables editing in delegated sessions; launch from a top-level environment')
    pi.require(any('freehand_edit' in p.read_text() for p in ENTRY.parent.glob('*.ts')),
               'candidate source lacks freehand_edit; set BENCH_AMOX to the opt-in candidate checkout')
    build = candidate_hash()
    rows = []
    for seed, task, arm in schedule:
        label = f'{task}/{arm}/seed={seed}'
        try:
            pi.require(candidate_hash() == build, 'candidate changed during matrix')
            row = cell(task, arm, seed, args.check)
            pi.require(candidate_hash() == build, 'candidate changed during cell')
        except Exception as exc:
            reason = str(exc) if isinstance(exc, pi.Invalid) else type(exc).__name__
            raise pi.Invalid(f'{label} incomplete ({reason})') from None
        if row is not None:
            rows.append(row)
            print(json.dumps(dict(candidate_sha256=build, model=pi.MODEL, **row)), flush=True)
    if args.check:
        print(f'Offline sandbox and staging checks passed for {len(schedule)} cells. Candidate SHA256 {build}')
    else:
        summarize(rows)


if __name__ == '__main__':
    def interrupt(_signum, _frame):
        raise KeyboardInterrupt
    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, interrupt)
    try:
        main()
    except pi.Invalid as exc:
        sys.exit(str(exc))
    except KeyboardInterrupt:
        sys.exit(130)
