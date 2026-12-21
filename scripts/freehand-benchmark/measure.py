"""Matched live Pi cells. Only numeric accounting and fixed labels leave a cell."""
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
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from oracles import verify
import quality

FIXTURE = HERE / 'fixtures/tasks.sh'
HOST = Path(os.environ.get('BENCH_AGENT_DIR', Path.home() / '.pi/agent')).resolve()
PI = Path(os.environ.get('BENCH_PI', HOST / 'bin/pi')).absolute()
PROVIDER = Path(os.environ.get('BENCH_PROVIDER', HOST / 'npm/node_modules/@indexyz/pi-provider-sub2api/index.ts')).resolve()
AMOX = Path(os.environ.get('BENCH_AMOX', HERE.parents[1])).resolve()
EXT = {'amox': AMOX / 'packages/amox-pi-freehand/index.ts' if AMOX.is_dir() else AMOX}
PINS = {'xi': 'fef346fea68d0304a81f24ac9e55ee1db5e1ea6e', 'li': 'b1c6f4a32519c666f7cf1665eef95ef28e768439'}
MODEL = os.environ.get('BENCH_MODEL', 'sub2api-mixed/grok-4.7')
COUNTERS = ('input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens')


class Invalid(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Invalid(reason)


def preflight_pi(controls=('xi', 'li')):
    provider, _, model = MODEL.partition('/')
    require(provider.strip() and model.strip(), 'expected BENCH_MODEL=provider/model')
    for variant in controls:
        entry = {'xi': 'extensions/index.ts', 'li': 'index.ts'}[variant]
        key = 'BENCH_' + variant.upper()
        require(os.environ.get(key), f'set {key} to the pinned checkout root')
        root = Path(os.environ[key]).resolve()
        git = ['git', '-C', root]
        try:
            require(Path(sp.check_output([*git, 'rev-parse', '--show-toplevel'], text=True).strip()) == root and
                    sp.check_output([*git, 'rev-parse', 'HEAD'], text=True).strip() == PINS[variant] and
                    not sp.check_output([*git, 'status', '--porcelain', '--untracked-files=all']),
                    f'{variant} requires a clean checkout at {PINS[variant]}')
        except sp.CalledProcessError:
            raise Invalid(f'{key} must point to a Git checkout root') from None
        EXT[variant] = root / entry
    for path in (PI, PROVIDER, EXT['amox'], *(EXT[v] for v in controls), HOST / 'sub2api.json'):
        require(path.is_file() and os.access(path, os.R_OK), f'missing or unreadable: {path}')
    require(os.access(PI, os.X_OK), f'not executable: {PI}')
    with tempfile.TemporaryDirectory() as tmp, relay_config(Path(tmp)):
        pass  # Verify the selected relay can be staged without starting Pi.


def preflight():
    preflight_pi()
    for path in (HERE / 'observe.ts', FIXTURE):
        require(path.is_file() and os.access(path, os.R_OK), f'missing or unreadable: {path}')
    for path in (HERE / 'sandbox.sh', Path('/usr/bin/bwrap')):
        require(path.is_file() and os.access(path, os.X_OK), f'not executable: {path}')
    require(hashlib.sha256(FIXTURE.read_bytes()).hexdigest() ==
            'a4fea1b3967a69c4f9b7ba8b293e50f170720e31f45a415d46f865c36d3fd4c5', 'fixture source changed')


def account(stream, prompts):
    totals = dict.fromkeys((*COUNTERS, 'requests'), 0)
    users, starts, ends, settled, sessions, assistants = [], 0, 0, 0, 0, 0
    last_stop = None
    for line in stream:
        e = json.loads(line)
        kind = e['type']
        require(kind not in {'error', 'extension_error', 'auto_retry_start', 'auto_retry_end'} and not e.get('error'), 'Pi error or retry')
        if kind == 'session':
            sessions += 1
        elif kind == 'agent_start':
            require(starts == settled, 'overlapping agents')
            starts += 1
            last_stop = None
        elif kind == 'agent_end':
            require(not e.get('willRetry'), 'agent retry')
            # A maintenance reply can stop and still request continuation. Charge it,
            # but require a final completed response for each individual user turn.
            require(starts == ends + 1 and last_stop == 'stop', 'unfinished agent turn')
            ends += 1
        elif kind == 'agent_settled':
            require(ends == settled + 1 and e['aborted'] is False, 'agent aborted or incomplete')
            settled += 1
        elif kind == 'message_start' and e['message']['role'] == 'assistant':
            assistants += 1
        elif kind == 'message_end':
            m = e['message']
            if m['role'] == 'user':
                users.append(''.join(b['text'] for b in m['content'] if b['type'] == 'text'))
            elif m['role'] == 'assistant':
                require(m['stopReason'] in ('stop', 'toolUse') and not m.get('errorMessage'), 'incomplete model response')
                require(m['provider'] + '/' + m['model'] == MODEL, 'model mismatch')
                u = m.get('usage', {})
                require(all(type(u.get(k)) is int and u[k] >= 0 for k in COUNTERS), 'missing or invalid usage')
                require(u['totalTokens'] == sum(u[k] for k in COUNTERS[:-1]) and u['totalTokens'] > 0
                        and u['input'] + u['cacheRead'] + u['cacheWrite'] > 0, 'inconsistent usage')
                for k in COUNTERS:
                    totals[k] += u[k]
                totals['requests'] += 1
                last_stop = m['stopReason']
            # A command failure may be part of a legitimate repair attempt.
            # Charge the whole conversation and grade its final artifact.
    require(sessions == 1 and users == prompts and starts == ends == settled == len(prompts)
            and assistants == totals['requests'] >= len(prompts), 'incomplete Pi event stream')
    return totals


def fixture(task, work):
    script = 'source "$1"; "setup_$2" "$3"; key=prompt_$2; printf %s "${!key}"'
    prompt = sp.check_output(['/bin/bash', '-c', script, 'fixture', FIXTURE, task, work],
                             env={'PATH': '/usr/bin:/bin', 'CODEX_PYTHON': sys.executable}, stderr=sp.DEVNULL).decode()
    if task == 'multi':
        prompts = [(work / f'step{i}.txt').read_text().strip() for i in range(1, 5)]
        for i in range(1, 5):
            (work / f'step{i}.txt').unlink()  # Future requests must not be visible early.
    else:
        prompts = [prompt]
    return prompts, {p.name: p.read_bytes() for p in work.iterdir() if p.name != 'app.conf'}


def relay_config(agent):
    # Make just the selected relay visible to the provider. The private payload
    # lives in an anonymous Linux file; the agent directory contains a symlink.
    provider = MODEL.split('/')[0]
    try:
        selected = json.loads((HOST / 'sub2api.json').read_bytes())[provider]
    except (ValueError, KeyError, TypeError):
        raise Invalid('sub2api.json must contain the selected provider') from None
    require(isinstance(selected, dict) and selected, 'selected relay must be a nonempty configuration object')
    stream = tempfile.TemporaryFile(dir='/dev/shm')
    try:
        stream.write(json.dumps({provider: selected}).encode())
        stream.seek(0)
        (agent / 'sub2api.json').symlink_to(f'/proc/self/fd/{stream.fileno()}')
        return stream
    except BaseException:
        stream.close()
        raise


def timed_pi(command, env, work, events, stderr, relay_fd):
    start = time.monotonic_ns()
    with sp.Popen(command, stdin=sp.DEVNULL, stdout=events, stderr=stderr, env=env, cwd=work,
                  start_new_session=True, pass_fds=(relay_fd,)) as proc:
        try:
            status = proc.wait(timeout=360)
        finally:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
    wall = (time.monotonic_ns() - start) / 1e9
    require(status == 0, f'Pi exit {status}')
    require(stderr.tell() == 0, 'Pi wrote a diagnostic to stderr')
    return wall


def cell(task, variant, rep=1):
    with tempfile.TemporaryDirectory(prefix='pi-matched-', dir='/tmp') as tmp:
        root = Path(tmp)
        agent, work = root / 'agent', root / 'work'
        for path in (work, agent / 'freehand-memory', agent / 'freehand', root / 'home', root / 'sessions', root / 'tmp'):
            path.mkdir(parents=True)
        states = None
        if task in quality.TASKS:
            prompts, states = quality.scenario(task, work, rep)
            inputs = {p.name: p.read_bytes() for p in work.iterdir()}
        else:
            prompts, inputs = fixture(task, work)
        env = dict(PATH='/usr/bin:/bin', HOME=str(root / 'home'), TMPDIR=str(root / 'tmp'),
                   PI_CODING_AGENT_DIR=str(agent), BENCH_TASK=task, LANG='C.UTF-8')
        # Probe the real shell before staging credentials or contacting the provider.
        probe = 'test "$PWD" = /work && test /work -ef "$1/work" && test ! -e "$1/agent/settings.json"'
        (agent / 'settings.json').write_text(json.dumps({'shellPath': str(HERE / 'sandbox.sh'),
                                      'pi-freehand': {'enabledByDefault': True, 'showBar': False}}))
        sp.run([HERE / 'sandbox.sh', '-c', probe, 'probe', root], cwd=work, env=env, check=True)
        for filename in ('sub2api-models.json', 'models-store.json'):
            path = HOST / filename
            if path.is_file():
                shutil.copyfile(path, agent / filename)
        if variant == 'amox':
            (agent / 'freehand.json').write_text('{"defaultMode":"on"}')
        tools = ['bash', 'context_freehand'] if variant == 'li' else ['bash']
        cmd = [PI, '--offline', '--no-extensions', '-e', PROVIDER, '-e', EXT[variant], '-e', HERE / 'observe.ts',
               '--no-mcp', '--no-context-files', '--no-skills', '--no-prompt-templates', '--model', MODEL,
               '--thinking', 'medium', '--tools', ','.join(tools), '--session-dir', root / 'sessions',
               '--mode', 'json', '--print', *prompts]
        with tempfile.TemporaryFile(dir=root) as events, tempfile.TemporaryFile(dir=root) as stderr:
            with relay_config(agent) as relay:
                wall = timed_pi(cmd, env, work, events, stderr, relay.fileno())
            events.seek(0)
            counters = account(events, prompts)
        receipts = [json.loads(line) for line in (agent / 'load.jsonl').read_text().splitlines()]
        require(receipts == [{'source': str(EXT[variant]), 'tools': tools}] * len(prompts), 'extension or tool receipt mismatch')
        score = (quality.grade(task, work, agent, inputs, states) if states is not None
                 else verify(task, work, agent, inputs))
        return dict(task=task, variant=variant, wall_s=wall, score=score, **counters)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    suite = parser.add_mutually_exclusive_group()
    suite.add_argument('--quality', action='store_true', help='run matched multi-turn quality scenarios')
    suite.add_argument('--holdout', action='store_true', help='run reserved deep incident task separately')
    parser.add_argument('--reps', type=int, default=1, help='matched repetitions, rotating the starting variant')
    parser.add_argument('--check', action='store_true', help='validate inputs and generate all fixtures without starting Pi')
    parser.add_argument('--first-seed', type=int, default=1, help='first deterministic quality scenario seed')
    args = parser.parse_args()
    require(args.reps >= 1, 'reps must be positive')
    preflight()
    if args.check:
        if args.quality:
            for rep in range(1, args.reps + 1):
                for task in quality.TASKS:
                    with tempfile.TemporaryDirectory() as tmp:
                        quality.scenario(task, Path(tmp), args.first_seed + rep - 1)
            print('Quality inputs and fixtures OK')
            return
        for task in ('config', 'multi', 'audit', 'deep'):
            with tempfile.TemporaryDirectory() as tmp:
                fixture(task, Path(tmp))
        print('Inputs and fixtures OK')
        return
    variants = list(EXT)
    tasks = quality.TASKS if args.quality else ['deep'] if args.holdout else ['config', 'multi', 'audit']
    rows = []
    for rep in range(args.reps):
        for index, task in enumerate(tasks):
            shift = (index + rep) % 3
            for variant in variants[shift:] + variants[:shift]:
                label = f'{task}/{variant}/rep{rep + 1}'
                print(f'Running {label}', file=sys.stderr, flush=True)
                try:
                    row = cell(task, variant, args.first_seed + rep)
                except (OSError, ValueError, TypeError, KeyError, sp.SubprocessError) as exc:
                    # Exceptions can contain full argv, raw events or provider diagnostics.
                    raise Invalid(f'{label} failed ({type(exc).__name__})') from None
                rows.append(row)
                print(json.dumps(dict(rep=rep + 1, seed=args.first_seed + rep, **row)), file=sys.stderr, flush=True)
    for variant in variants:
        group = [r for r in rows if r['variant'] == variant]
        metrics = {k: sum(r[k] for r in group) for k in (*COUNTERS, 'requests', 'wall_s')}
        metrics['score'] = sum(r['score'] for r in group) / len(group)
        metrics['total_tokens'] = metrics.pop('totalTokens')
        for k, value in metrics.items():
            print(f'METRIC {variant}_{k}={value}')
            if variant == 'amox' and k in ('wall_s', 'score', 'total_tokens'):
                print(f'METRIC {k}={value}')


if __name__ == '__main__':
    def interrupted(signum, _frame):
        raise KeyboardInterrupt
    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, interrupted)
    try:
        main()
    except Invalid as exc:
        sys.exit(f'benchmark invalid: {exc}')
    except KeyboardInterrupt:
        sys.exit(130)
