#!/home/ubuntu/miniforge3/envs/codex/bin/python -I
"""Measure one complete Terminal-Bench development matrix, resuming the same build only."""
import argparse
from contextlib import closing, contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import stat
import subprocess as sp
import sys
import tempfile
import time
import tomllib

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import measure as pi
import tb_container as tb

ARMS = ('native', 'amox', 'xi', 'li')
PAIRED_ARMS = ('amox_bash', 'amox_structured')
TASKS = ('cancel-async-tasks', 'multi-source-data-merger', 'git-multibranch')
MEMORY = {'amox': 'freehand-memory', 'xi': 'freehand'}
SHELL = HERE / 'tb_shell.py'
OBSERVER = HERE / 'tb_observe.ts'
MODEL_FILES = ('sub2api-models.json', 'models-store.json')
require = pi.require


def plugin_for(arm):
    return 'amox' if arm in PAIRED_ARMS else arm


def tools_for(arm):
    if arm == 'amox_structured':
        return ['bash', 'freehand_edit']
    return ['bash', 'context_freehand'] if arm == 'li' else ['bash']


def matrix(phase='baseline'):
    if phase.startswith('paired-'):
        rotation = int(phase.removeprefix('paired-'))
        cells = []
        for i in range(len(TASKS)):
            index = (i + rotation) % len(TASKS)
            arms = PAIRED_ARMS[::-1] if (index + rotation) % 2 else PAIRED_ARMS
            cells.extend((TASKS[index], arm) for arm in arms)
        return cells
    return [(task, arm) for i, task in enumerate(TASKS) for arm in ARMS[i:] + ARMS[:i]]


def checksum(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def tree(path):
    return {str(p.relative_to(path)): checksum(p) for p in sorted(path.rglob('*'))
            if p.is_file() and not {'.git', 'node_modules', '__pycache__'}.intersection(p.relative_to(path).parts)}


def amox_commit():
    git = ['git', '-C', pi.EXT['amox'].parent]
    require(not sp.check_output([*git, 'status', '--porcelain', '--untracked-files=all', '--', '.']),
            'paired phase requires a clean amox plugin directory')
    return sp.check_output([*git, 'rev-parse', 'HEAD'], text=True).strip()


def fingerprint(phase, check):
    paired = phase.startswith('paired-')
    pi.preflight_pi(controls=() if paired else ('xi', 'li'))
    require(os.access(SHELL, os.X_OK) and OBSERVER.is_file(), 'missing shell or observer')
    require(tuple(tb.TASKS) == TASKS, 'development suite changed')
    manifest = dict(phase=phase, model=pi.MODEL, pins=pi.PINS, upstream=tb.REVISION,
                    pi_version=sp.check_output([pi.PI, '--version'], text=True).strip(),
                    wrapper=checksum(pi.PI), amox=tree(pi.EXT['amox'].parent), provider=tree(pi.PROVIDER.parent),
                    runner={p.name: checksum(p) for p in [Path(__file__), SHELL, OBSERVER,
                                                          Path(pi.__file__), Path(tb.__file__)]},
                    images={}, assets={}, relay_models={f: checksum(pi.HOST / f) for f in MODEL_FILES
                                                        if (pi.HOST / f).is_file()})
    if paired:
        manifest.update(amox_commit=amox_commit(), amox_entry=str(pi.EXT['amox']), cells=matrix(phase))
    managed = pi.PI.parent.parent / 'install' / 'releases' / manifest['pi_version'] / 'node_modules/.bin/pi'
    if managed.is_file():
        manifest['pi_bundle'] = tree(managed.resolve().parent)
    manifest['podman'] = checksum(Path('/usr/bin/podman'))
    with tempfile.TemporaryDirectory() as tmp, pi.relay_config(Path(tmp)) as relay:
        data = relay.read()
        require(not json.loads(data)[pi.MODEL.split('/')[0]].get('serverTools'), 'relay has hosted tools enabled')
        manifest['relay'] = hashlib.sha256(data).hexdigest()
    for task in TASKS:
        assets = tb.CACHE / tb.REVISION / task if check else tb.assets(task)
        require(assets.is_dir(), f'assets unavailable: {task}')
        manifest['assets'][task] = tree(assets)
        repo = tomllib.loads((assets / 'task.toml').read_text())['environment']['docker_image'].rsplit(':', 1)[0]
        image = f'docker.io/{repo}@{tb.IMAGE_DIGESTS[task]}'
        exists = sp.run(['podman', 'image', 'exists', image]).returncode
        if exists == 1 and not check:
            sp.run(['podman', 'pull', image], check=True, capture_output=True)
        manifest['images'][task] = sp.check_output(['podman', 'image', 'inspect', '-f', '{{.ID}}', image],
                                                  text=True, stderr=sp.DEVNULL).strip()
    return hashlib.sha256(json.dumps(manifest, sort_keys=True).encode()).hexdigest(), manifest['images']


def configure(root, trial, arm, expected_image):
    agent = root / 'agent'
    shellenv = dict(PATH='/usr/bin:/bin', HOME=str(root / 'home'), TMPDIR=str(root / 'tmp'), LANG='C.UTF-8',
                    PI_CODING_AGENT_DIR=str(agent), TB_PODMAN_HOME=str(Path.home()), TB_TOOLS=','.join(tools_for(arm)),
                    TB_PODMAN_RUNTIME=os.getenv('XDG_RUNTIME_DIR', f'/run/user/{os.getuid()}'), TB_CONTAINER=trial.name)
    inspect = json.loads(sp.check_output(['podman', 'inspect', trial.name], stderr=sp.DEVNULL))[0]
    require(inspect['HostConfig']['NetworkMode'] == 'none' and inspect['Image'] == expected_image,
            'agent image or network mismatch')
    mem = MEMORY.get(plugin_for(arm))
    mounts = [(m['Source'], m['Destination']) for m in inspect['Mounts']]
    require(mounts == ([(str(root / 'share'), str(root / 'share'))] if mem else []), 'unexpected container mounts')
    # Probe the actual image cwd before Pi starts. Only memory protocol bytes cross the boundary.
    script = '''set -eu
if test -d /app; then cd /app; fi
for path in /tests /solution /solutions "$1/settings.json"; do test ! -e "$path"; done
if test -n "$2"; then mkdir -p -- "$1"; ln -s -- "$3" "$1/$2"; fi
pwd -P'''
    cwd = sp.check_output(['podman', 'exec', '--', trial.name, '/bin/bash', '-c', script,
                           'setup', agent, mem or '', root / 'share'], stderr=sp.DEVNULL, text=True).strip()
    require(cwd.startswith('/') and '\n' not in cwd, 'invalid image cwd')
    shellenv['TB_CWD'] = cwd
    if mem:
        shellenv['TB_MEMORY'] = mem
        (agent / mem).mkdir()
    (agent / 'settings.json').write_text(json.dumps({'shellPath': str(SHELL), 'retry': {'enabled': False},
                                                     'pi-freehand': {'enabledByDefault': True, 'showBar': False}}))
    if plugin_for(arm) == 'amox':
        (agent / 'freehand.json').write_text('{"defaultMode":"on"}')
    for f in MODEL_FILES:
        if (pi.HOST / f).is_file():
            shutil.copyfile(pi.HOST / f, agent / f)
    probe = sp.check_output([SHELL, '-c', 'printf "%s|%s" "$PWD" "$1"', 'probe', 'a\nb "$x"'],
                            env=shellenv, stderr=sp.DEVNULL, text=True)
    require(probe == cwd + '|a\nb "$x"', 'container shell probe failed')
    return shellenv


def charge(totals, usage):
    require(all(type(usage.get(k)) is int and usage[k] >= 0 for k in pi.COUNTERS), 'invalid usage')
    inputs = usage['input'] + usage['cacheRead'] + usage['cacheWrite']
    require(inputs > 0 and usage['totalTokens'] == inputs + usage['output'], 'inconsistent usage')
    for k in pi.COUNTERS:
        totals[k] += usage[k]
    return inputs


def accounting(events, prompt, timeout, arm):
    actions = dict(inspect_calls=0, submit_calls=0)
    totals = dict.fromkeys((*pi.COUNTERS, 'requests'), 0)
    users = []
    sessions = starts = ends = settled = responses = peak = 0
    compaction_usage = dict.fromkeys(pi.COUNTERS, 0)
    stop = None
    for raw in events:
        if timeout and not raw.endswith(b'\n'):
            break  # Pi can be killed during a write.
        event = json.loads(raw)
        kind = event['type']
        require(kind not in ('error', 'extension_error', 'auto_retry_start', 'auto_retry_end') and not event.get('error'),
                'Pi error or retry')
        sessions += kind == 'session'
        starts += kind == 'agent_start'
        ends += kind == 'agent_end'
        if kind == 'tool_execution_start' and arm in PAIRED_ARMS:
            require(event['toolName'] in tools_for(arm), 'unexpected tool execution')
            if event['toolName'] == 'freehand_edit':
                action = event['args'].get('action')
                if action in ('inspect', 'submit'):
                    actions[action + '_calls'] += 1
        if kind == 'agent_end':
            require(not event.get('willRetry'), 'Pi retry')
        if kind == 'compaction_end':
            require(not event.get('aborted') and not event.get('error') and not event.get('errorMessage'), 'compaction failed')
            usage = (event.get('result') or {}).get('usage')
            if usage is not None:
                charge(compaction_usage, usage)
        if kind == 'agent_settled':
            require(event['aborted'] is False, 'Pi aborted')
            settled += 1
        if kind == 'message_start' and event['message']['role'] == 'assistant':
            responses += 1
        if kind != 'message_end':
            continue
        msg = event['message']
        if msg['role'] == 'user':
            users.append(''.join(p['text'] for p in msg['content'] if p['type'] == 'text'))
        if msg['role'] != 'assistant':
            continue
        stop = msg['stopReason']
        require(stop in ('stop', 'toolUse', 'length') and not msg.get('errorMessage'), 'provider failed')
        require(msg['provider'] + '/' + msg['model'] == pi.MODEL, 'response model mismatch')
        peak = max(peak, charge(totals, msg['usage']))
        totals['requests'] += 1
    require(sessions == starts == 1 and users == [prompt] and (timeout or totals['requests'] > 0), 'incomplete Pi stream')
    if not timeout:
        require(ends == settled == 1 and responses == totals['requests'] and stop in ('stop', 'length'), 'unsettled Pi stream')
    for k in pi.COUNTERS:
        totals[k] += compaction_usage[k]
    if arm in PAIRED_ARMS:
        totals.update(actions)
    return dict(**totals, peak_request_input_tokens=peak, compaction_tokens=compaction_usage['totalTokens'])


def receipts(agent, arm, timeout, count):
    rows = [json.loads(line) for line in (agent / 'receipt.jsonl').read_text().splitlines()]
    expected = tools_for(arm)
    source = None if arm == 'native' else str(pi.EXT[plugin_for(arm)])
    load = dict(event='load', source=source, tools=expected)
    if 'freehand_edit' in expected:
        load['editor'] = source
    require(rows and rows[0] == load, 'extension loadout mismatch')
    requests = [r for r in rows[1:] if r['event'] == 'request']
    require(requests and count <= len(requests) <= count + int(timeout) and all(r['tools'] == expected for r in requests),
            'provider tool receipt mismatch')
    last = [r for r in rows[1:] if r['event'] == 'settled']
    summary_calls = sum(r['event'] == 'summary_request' for r in rows[1:])
    require(len(rows) == 1 + len(requests) + summary_calls + len(last) and len(last) in ((0, 1) if timeout else (1,)),
            'observer did not settle')
    keys = ('context_edits', 'compactions', 'xi_edit_batches', 'li_tool_calls', 'final_context_tokens', 'context_window')
    values = {k: last[0][k] if last else None for k in keys}
    require(all(v is None or (type(v) is int and v >= 0) for v in values.values()), 'invalid context receipt')
    if arm in PAIRED_ARMS:
        values.update(amox_commit=amox_commit(), plugin_source=source, provider_tools=requests[0]['tools'],
                      provider_requests=len(requests) + summary_calls)
        if not last:
            # The print session has one branch. Pi may be killed mid-append before the settled receipt.
            sessions = list((agent.parent / 'sessions').rglob('*.jsonl'))
            require(len(sessions) <= 1, 'unexpected paired session count')
            values['context_edits'] = 0
            if sessions:
                with sessions[0].open('rb') as stream:
                    values['context_edits'] = sum(json.loads(line)['type'] == 'context_edit' for line in stream
                                                  if line.endswith(b'\n'))
        if 'editor' in load:
            values['editor_source'] = rows[0]['editor']
    return dict(**values, observed_summary_requests=summary_calls, unfinished_requests=len(requests) - count)


def cell(task, arm, image, stage):
    with tempfile.TemporaryDirectory(prefix='tb-pi-', dir='/tmp') as tmp:
        root = Path(tmp)
        agent = root / 'agent'
        for d in ('agent', 'home', 'sessions', 'work', 'tmp', 'share'):
            (root / d).mkdir()
        stage('startup')
        begin = time.monotonic()
        with tb.Trial(task, [root / 'share'] if plugin_for(arm) in MEMORY else []) as trial:
            env = configure(root, trial, arm, image)
            setup_s = time.monotonic() - begin
            cmd = [pi.PI, '--offline', '--no-extensions', '-e', pi.PROVIDER]
            if arm != 'native':
                cmd.extend(['-e', pi.EXT[plugin_for(arm)]])
            cmd.extend(['-e', OBSERVER, '--no-mcp', '--no-context-files', '--no-skills', '--no-prompt-templates',
                        '--model', pi.MODEL, '--thinking', 'medium', '--tools', ','.join(tools_for(arm)),
                        '--session-dir', root / 'sessions', '--mode', 'json', '--print', trial.prompt])
            stage('pi')
            with tempfile.TemporaryFile(dir=root) as events, tempfile.TemporaryFile(dir=root) as diag, pi.relay_config(agent) as relay:
                start = time.monotonic()
                env['TB_DEADLINE'] = str(start + trial.timeout)
                timeout = False
                with sp.Popen(cmd, cwd=root / 'work', env=env, stdin=sp.DEVNULL, stdout=events, stderr=diag,
                              start_new_session=True, pass_fds=(relay.fileno(),)) as proc:
                    try:
                        proc.wait(timeout=trial.timeout)
                    except sp.TimeoutExpired:
                        timeout = True
                    finally:
                        try:
                            os.killpg(proc.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                wall = time.monotonic() - start
                require(timeout or proc.returncode == 0, 'Pi exited unsuccessfully')
                require(diag.tell() == 0 and not (agent / 'shell-failed').exists(), 'Pi or shell diagnostic')
                events.seek(0)
                totals = accounting(events, trial.prompt, timeout, arm)
                context = receipts(agent, arm, timeout, totals['requests'])
            (agent / 'closed').touch()
            with (agent / 'phase.lock').open('a') as lock:
                # A detached Pi shell has the same deadline inside Podman. Wait for
                # the killed command and its wrapper to release the agent phase.
                cutoff = time.monotonic() + 5
                while True:
                    try:
                        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        require(time.monotonic() < cutoff, 'container shell did not quiesce')
                        time.sleep(0.05)
            stage('verifier')
            start = time.monotonic()
            score = trial.verify()
            require(type(score) in (int, float) and 0 <= score <= 1, 'invalid official reward')
            return dict(score=score, setup_s=setup_s, wall_s=wall, verifier_s=time.monotonic() - start,
                        timed_out=timeout, storage_quota_enforced=getattr(trial, 'storage_quota_enforced', None),
                        cache_hit_pct=cache_pct(totals), **totals, **context)


def cache_pct(row):
    inputs = row['input'] + row['cacheRead'] + row['cacheWrite']
    return 100 * row['cacheRead'] / inputs if inputs else None


@contextmanager
def records(directory):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    mode = directory.lstat()
    require(stat.S_ISDIR(mode.st_mode) and mode.st_uid == os.getuid() and not mode.st_mode & 0o077,
            'records directory must be private and owned by this user')
    fd = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        path = directory / 'attempts.sqlite3'
        f = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            st = os.fstat(f)
            require(stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and st.st_nlink == 1 and not st.st_mode & 0o077,
                    'invalid records database')
        finally:
            os.close(f)
        with closing(sqlite3.connect(path, isolation_level=None)) as db:
            db.execute('''CREATE TABLE IF NOT EXISTS attempts(id INTEGER PRIMARY KEY, phase TEXT, build TEXT,
                       task TEXT, arm TEXT, started REAL, status TEXT, stage TEXT, reason TEXT, result TEXT)''')
            db.execute("UPDATE attempts SET status='interrupted' WHERE status='running'")
            yield db
    finally:
        os.close(fd)


def run(db, phase, build, images):
    rows = []
    cells = matrix(phase)
    for task, arm in cells:
        identity = (phase, build, task, arm)
        cached = db.execute("SELECT result FROM attempts WHERE phase=? AND build=? AND task=? AND arm=? AND status='scored'",
                            identity).fetchone()
        if cached:
            row = json.loads(cached[0])
        else:
            attempt = db.execute("INSERT INTO attempts(phase,build,task,arm,started,status,stage) VALUES(?,?,?,?,?,'running','startup')",
                                 (*identity, time.time())).lastrowid
            def stage(label):
                db.execute('UPDATE attempts SET stage=? WHERE id=?', (label, attempt))
            try:
                row = cell(task, arm, images[task], stage)
                stage('identity')
                require(fingerprint(phase, True)[0] == build, 'benchmark inputs changed during run')
            except BaseException as exc:
                status = 'interrupted' if isinstance(exc, KeyboardInterrupt) else 'infra'
                # Only fixed harness checks and exception class names may leave a cell.
                reason = str(exc) if isinstance(exc, pi.Invalid) else type(exc).__name__
                db.execute('UPDATE attempts SET status=?, reason=? WHERE id=?', (status, reason, attempt))
                raise pi.Invalid(f'{task}/{arm} attempt {attempt} excluded ({reason})') from None
            db.execute("UPDATE attempts SET status='scored',stage='done',result=? WHERE id=?", (json.dumps(row), attempt))
        print(json.dumps(dict(phase=phase, build=build, task=task, arm=arm, **row)), flush=True)
        rows.append((arm, row))
    for arm in dict.fromkeys(arm for _, arm in cells):
        group = [r for variant, r in rows if variant == arm]
        totals = {k: sum(r[k] for r in group) for k in (*pi.COUNTERS, 'wall_s')}
        passed = [r for r in group if r['score'] == 1]
        metrics = dict(score=sum(r['score'] for r in group) / len(group), wall_s=totals['wall_s'],
                       cache_hit_pct=cache_pct(totals), passes=len(passed))
        if arm in PAIRED_ARMS:
            for key in ('requests', 'provider_requests', 'inspect_calls', 'submit_calls', 'context_edits'):
                if all(r[key] is not None for r in group):
                    metrics[key] = sum(r[key] for r in group)
        if passed:
            metrics['passed_mean_wall_s'] = sum(r['wall_s'] for r in passed) / len(passed)
        for k, v in metrics.items():
            if v is None:
                continue
            print(f'METRIC {arm}_{k}={v}')
            if arm == 'amox':
                print(f'METRIC {k}={v}')


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--phase', choices=('baseline', 'candidate', 'paired'), required=True)
    parser.add_argument('--rotation', type=int, help='paired repeat index (default 0), rotates tasks and arm priority')
    parser.add_argument('--records', type=Path, help='override the phase family’s records directory')
    parser.add_argument('--check', action='store_true', help='validate local inputs and probe all container shell layouts offline')
    args = parser.parse_args()
    if args.rotation is not None and (args.phase != 'paired' or args.rotation < 0):
        parser.error('--rotation requires --phase paired and a nonnegative index')
    phase = f'paired-{args.rotation or 0}' if args.phase == 'paired' else args.phase
    build, images = fingerprint(phase, args.check)
    if args.check:
        layouts = matrix(phase) if args.phase == 'paired' else zip(TASKS, ('amox', 'xi', 'native'))
        for task, arm in layouts:
            with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
                root = Path(tmp)
                for d in ('agent', 'share', 'home', 'tmp'):
                    (root / d).mkdir()
                with tb.Trial(task, [root / 'share'] if plugin_for(arm) in MEMORY else []) as trial:
                    configure(root, trial, arm, images[task])
        print(f'Offline checks passed for {phase}, {len(matrix(phase))} planned cells, build {build}')
        return
    directory = 'freehand-tb-paired' if args.phase == 'paired' else 'freehand-tb'
    with records(args.records or Path.home() / '.local/state' / directory) as db:
        run(db, phase, build, images)


if __name__ == '__main__':
    def interrupted(_signum, _frame):
        raise KeyboardInterrupt
    for sig in (signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, interrupted)
    try:
        main()
    except pi.Invalid as exc:
        sys.exit(str(exc))
    except KeyboardInterrupt:
        sys.exit(130)
    except Exception as exc:
        sys.exit(f'Benchmark incomplete ({type(exc).__name__})')
