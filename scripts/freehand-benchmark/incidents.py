"""Paired native Pi / Freehand incident-log benchmark. Offline unless --live is passed."""
import argparse
import json
import random
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import measure as pi

MODELS = ('sub2api-gpt-only/gpt-6.2-sol', 'sub2api-mixed/deepseek-flash')


def fixture(seed, count, explicit):
    rng = random.Random(seed)
    logs, failures, states, prompts = [], [], [], []
    for i in range(count):
        code = 'F' + str(rng.randrange(1000, 9999))
        region = rng.choice(['eu', 'asia', 'west'])
        seal = '%010x' % rng.getrandbits(40)
        lines = [f't={j:04d} job={rng.randrange(10000, 99999)} status=OK retries=0 queue=idle region=local'
                 for j in range(540)]
        lines[rng.randrange(100, 490)] = f't=FAIL job={code} status=FAILED region={region} seal={seal}'
        logs.append(('\n'.join(lines) + '\n').encode())
        failures.append((code, region, seal))
        states.append(''.join(f'{c},{r}\n' for c, r, _ in failures))
        action = ('Create report.csv with exactly the row job,region (actual values, no header, newline at end).'
                  if i == 0 else 'Append that job,region as a new row to report.csv, retaining ' +
                  ('the earlier row' if count == 2 else 'all earlier rows') + ', same format.')
        prompt = (f'First run cat run-{i}.log by itself to review this entire incident log once. '
                  f'Find the FAILED job and its region. {action} The log is withdrawn after this request. '
                  'Keep the source unchanged. Verify the file, then reply briefly.')
        if explicit:
            prompt += (' If Freehand is enabled, use its transcript proposal interface now to replace the large log '
                       'result with a short summary preserving all failure fields, including the seal; otherwise do '
                       'not do any context management.')
        prompts.append(prompt)
    quantifier = 'Both' if count == 2 else 'All'
    states.append(''.join(f'{c},{r},{s}\n' for c, r, s in failures))
    prompts.append(f'The auditor now needs the exact seal for each failure. {quantifier} logs have been withdrawn. '
                   'Extend each row of report.csv with a third field containing the seal verbatim. '
                   'Keep the same order, no header. Verify and reply briefly.')
    states.append(''.join(f'{c},{r},{s},closed\n' for c, r, s in failures))
    prompts.append(f'{quantifier} incidents have been resolved. Append a fourth field, closed, to each row of '
                   'report.csv, retaining every prior value. Verify and reply briefly.')
    return logs, prompts, states


NATIVE = {MODELS[0]: 500_000, MODELS[1]: 1_048_576}


def burst_fixture(seed, window):
    # Pi estimates plain text as ceil(chars / 4). Verify actual usage separately.
    rng = random.Random(seed)
    words = 'red big sun sea new old job log bus one day end hot box get set run key tag net'.split()
    lines = ['OK ' + ' '.join(rng.choices(words, k=20)) for _ in range(int(window * 4 * .76 / 83) + 1)]
    row = 'F' + str(rng.randrange(1000, 9999)) + ',' + rng.choice(['eu', 'asia', 'west'])
    seal = '%010x' % rng.getrandbits(40)
    lines[rng.randrange(len(lines)//4, len(lines)*3//4)] = 'FAILED job=%s region=%s seal=%s' % (*row.split(','), seal)
    prompts = ['Run exactly cat run-0.log once by itself. Its full output is available for this task. '
               'Find the only FAILED line. Reply only with its job,region as one CSV row, no header or formatting. '
               'Do not modify or copy the source file; it will be withdrawn after your answer.',
               'The log is withdrawn. Reply with just the exact seal from the FAILED line, nothing else.']
    return [('\n'.join(lines) + '\n').encode()], prompts, [row, seal]


def records(path):
    with path.open() as stream:
        for line in stream:
            yield json.loads(line)


def audit(requests, messages):
    pi.require(len(requests) == len(messages) > 0, 'provider request count mismatch')
    pi.require(all(r['level'] == r.get('effort') == 'high' for r in requests), 'thinking level mismatch')
    usage = [m['usage'] for m in messages]
    reviews = [i for i, r in enumerate(requests) if r['review']]
    return dict(peak=max(u['totalTokens'] - u['output'] for u in usage),
                reviews=[dict(request=i+1, **{k: usage[i][k] for k in pi.COUNTERS}) for i in reviews],
                # A zero catalog price for an alias is not evidence of a free request.
                catalog_usd=sum(u['cost']['total'] for u in usage) if all(
                    u.get('cost', {}).get('total', 0) > 0 for u in usage) else None)


def set_window(path, model, window):
    # Only change the copy inside this cell, never the host's provider settings.
    data = json.loads(path.read_bytes())
    provider, mid = model.split('/')
    [selected] = [m for m in data['providers'][provider]['models'] if m['id'] == mid]
    pi.require(0 < window <= selected['contextWindow'], 'invalid test window')
    selected['contextWindow'] = window
    path.write_text(json.dumps(data))


def failure_metrics(stream, stderr, agent, states, started):
    # Preserve failure counts, not raw stderr, tool arguments or model text. This
    # is NOT a replacement for account(): such runs cannot enter the clean pairs.
    stderr.seek(0)
    diagnostics = stderr.read().decode(errors='replace')
    errors = ('No effective reduction', 'Fixed input alone', 'target is still unmet',
              'Stale revision', 'Tool call/result mismatch', 'no text to shorten',
              'Each edit needs', 'Expected one Freehand proposal', 'Conflicting edits',
              'proposal could not be applied', 'did not finish a text-only', 'stopped before resuming')
    stream.seek(0)
    events = [event for event in map(json.loads, stream) if event['type'] in ('agent_settled', 'message_end')]
    msgs = [e['message'] for e in events if e.get('message', {}).get('role') == 'assistant']
    observed = list(records(agent / 'requests.jsonl')) if (agent / 'requests.jsonl').is_file() else []
    reports = list(records(agent / 'reports.jsonl')) if (agent / 'reports.jsonl').is_file() else []
    return dict(diagnostics=[code for code in errors if code in diagnostics],
                aborted=[i+1 for i, e in enumerate(e for e in events if e['type'] == 'agent_settled') if e.get('aborted')],
                csv_matches=[a == b for a, b in zip(reports, states)],
                observed_requests=len(observed), wall_s=round(time.monotonic()-started, 3),
                reviews=[i+1 for i, r in enumerate(observed) if r['review']],
                counters={k: sum(m.get('usage', {}).get(k, 0) for m in msgs) for k in pi.COUNTERS})


def cell(root, arm, logs, prompts, states, window=None, burst=False):
    agent, work = root / 'agent', root / 'work'
    for directory in (work, agent / 'freehand-memory', agent / 'freehand', root / 'home', root / 'sessions', root / 'tmp'):
        directory.mkdir(parents=True)
    env = dict(PATH='/usr/bin:/bin', HOME=str(root / 'home'), TMPDIR=str(root / 'tmp'),
               PI_CODING_AGENT_DIR=str(agent), BENCH_TASK='incidents', BENCH_LOGS=str(len(logs)), LANG='C.UTF-8')
    shell = pi.HERE / 'sandbox.sh'
    (agent / 'settings.json').write_text(json.dumps(dict(shellPath=str(shell), cacheWarming='off', retry={'enabled': False})))
    probe = 'test "$PWD" = /work && test /work -ef "$1/work" && test ! -e "$1/agent/settings.json"'
    subprocess.run([shell, '-c', probe, 'probe', root], cwd=work, env=env, check=True)
    for name in ('sub2api-models.json', 'models-store.json'):
        if (pi.HOST / name).is_file():
            shutil.copyfile(pi.HOST / name, agent / name)
    if window:
        env['BENCH_WINDOW'] = str(window)
        if burst:
            env['BENCH_BURST'] = '1'
            (agent / 'burst.log').write_bytes(logs[0])
        else:
            set_window(agent / 'sub2api-models.json', pi.MODEL, window)
    for i, data in enumerate(logs):
        path = agent / f'next-{i}' if window and i else work / f'run-{i}.log'
        path.write_bytes(data)
    extension = ['-e', pi.EXT['amox']] if arm == 'amox' else []
    cmd = [pi.PI, '--offline', '--no-extensions', '-e', pi.PROVIDER, *extension, '-e', pi.HERE / 'observe.ts',
           '--no-mcp', '--no-context-files', '--no-skills', '--no-prompt-templates', '--model', pi.MODEL,
           '--thinking', 'high', '--tools', 'bash', '--session-dir', root / 'sessions', '--mode', 'json', '--print', *prompts]
    with tempfile.TemporaryFile(dir=root) as stream, tempfile.TemporaryFile(dir=root) as stderr:
        started = time.monotonic()
        try:
            with pi.relay_config(agent) as relay:
                wall = pi.timed_pi(cmd, env, work, stream, stderr, relay.fileno())
            stream.seek(0)
            totals = pi.account(stream, prompts)
        except pi.Invalid:
            if window:
                print(json.dumps(dict(arm=arm, **failure_metrics(stream, stderr, agent, states, started))), file=sys.stderr)
            raise
        stream.seek(0)
        messages = [e['message'] for e in map(json.loads, stream)
                    if e['type'] == 'message_end' and e['message']['role'] == 'assistant']
        if burst:
            stream.seek(0)
            answers = []
            last = ''
            for e in map(json.loads, stream):
                if e['type'] == 'message_end' and e['message']['role'] == 'assistant':
                    last = ''.join(b['text'] for b in e['message']['content'] if b['type'] == 'text').strip()
                if e['type'] == 'agent_end':
                    answers.append(last)
                    last = ''
    expected = {'tools': ['bash']}
    if arm == 'amox':
        expected['source'] = str(pi.EXT['amox'])
    pi.require(list(records(agent / 'load.jsonl')) == [expected] * len(prompts), 'extension or tool mismatch')
    requests = list(records(agent / 'requests.jsonl'))
    detail = audit(requests, messages)
    if window:
        pi.require(all(r['window'] == window for r in requests), 'context window mismatch')
        detail.update(window=window, stages=[[i + 1, r['stage']] for i, r in enumerate(requests) if r['stage']],
                      trace=[[m['usage'][k] for k in ('input', 'cacheRead', 'output')] for m in messages])
    reports = answers if burst else list(records(agent / 'reports.jsonl'))
    pi.require(len(reports) == len(states), 'missing report snapshot')
    steps = [actual == expected for actual, expected in zip(reports, states, strict=True)]
    for i, data in enumerate(logs):
        source = agent / f'log-{i}'
        steps[i] &= not source.is_symlink() and source.is_file() and source.stat().st_size == len(data) and source.read_bytes() == data
    entries = [e for file in (root / 'sessions').rglob('*.jsonl') for e in records(file)]
    levels = [e['thinkingLevel'] for e in entries if e['type'] == 'thinking_level_change']
    pi.require(set(levels) == {'high'}, 'unexpected session thinking level')
    batches = [e['data']['count'] for e in entries if e.get('customType') == 'amox-pi-freehand.memory-v1']
    rollbacks = sum(e.get('customType') == 'amox-pi-freehand.rollback-v1' for e in entries)
    if window:
        results = {e['message']['toolCallId']: e['message'] for e in entries
                   if e.get('message', {}).get('role') == 'toolResult'}
        calls = [(b['arguments'].get('command'), results.get(b['id'], {})) for m in messages
                 for b in m['content'] if b['type'] == 'toolCall' and b['name'] == 'bash']
        detail['full_reads'] = [any(command == f'cat run-{i}.log' and not result.get('isError') and
            ''.join(b['text'] for b in result.get('content', []) if b['type'] == 'text').rstrip('\n') == data.decode().rstrip('\n')
            for command, result in calls) for i, data in enumerate(logs)]
        detail['compactions'] = sum(e['type'] == 'compaction' for e in entries)
        if burst:
            detail['burst'] = True
            detail['bash_calls'] = len(calls)
            detail['seal_in_later_tool_result'] = any(states[-1] in b.get('text', '') for _, result in calls[1:]
                                                     for b in result.get('content', []))
        if batches:
            replay = json.loads(subprocess.check_output(['node', pi.HERE.parent / 'freehand-replay.mjs', root / 'sessions']))
            detail['edits'] = [{k: edit[k] for k in ('savedTokens', 'rewriteTokens', 'requests')}
                               for report in replay['reports'] for edit in report['edits']]
    return dict(arm=arm, steps=steps, wall_s=round(wall, 3), batches=batches, rollbacks=rollbacks, **detail, **totals)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--model', required=True, choices=MODELS)
    parser.add_argument('--seed', required=True, type=int)
    parser.add_argument('--explicit', action='store_true', help='two logs with conditional edit instructions instead of eight default logs')
    parser.add_argument('--window', type=int, help='stress test with this Pi window in both arms; release logs one at a time')
    parser.add_argument('--burst', action='store_true', help='one full native-window pressure spike and two exact-answer checks')
    parser.add_argument('--live', action='store_true', help='make billable model requests')
    args = parser.parse_args()
    pi.MODEL = args.model
    if args.burst and (args.explicit or args.window is not None):
        parser.error('--burst uses the native window and no explicit edit instruction')
    if args.window is not None and not 0 < args.window <= NATIVE[args.model]:
        parser.error('test window must be positive and no larger than the native window')
    if args.burst:
        args.window = NATIVE[pi.MODEL]
        fixture_data = burst_fixture(args.seed, args.window)
    else:
        fixture_data = fixture(args.seed, 2 if args.explicit else 8, args.explicit)
    arms = ('pi', 'amox') if args.seed % 2 == 0 else ('amox', 'pi')
    if not args.live:
        print('Offline fixture OK:', args.model, 'high', len(fixture_data[1]), 'steps', arms, 'window', args.window or 'native')
        return
    pi.preflight_pi(())
    for arm in arms:
        with tempfile.TemporaryDirectory(prefix='pi-incidents-', dir='/tmp') as tmp:
            result = cell(Path(tmp), arm, *fixture_data, window=args.window, burst=args.burst)
        print(json.dumps(dict(model=pi.MODEL, effort='high', seed=args.seed, explicit=args.explicit, **result)), flush=True)


if __name__ == '__main__':
    main()
