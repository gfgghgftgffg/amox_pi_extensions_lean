#!/home/ubuntu/miniforge3/envs/codex/bin/python -I
"""Final Terminal-Bench validation for the frozen cce8c7b milestone."""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess as sp
import sys
import tempfile
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import tb_measure as runner

backend = runner.tb
pi = runner.pi
TASK = 'large-scale-text-editing'
FROZEN = 'cce8c7b1fc4350522793b947047a29180dc541fa'
PHASE = 'holdout-' + FROZEN
REVISION = '2fd12b88aafdd04a52c298e3940bcb189f9766d6'
DIGEST = 'sha256:719adca3f1388220546ce6a155eee56eff3c4fe318183100320606a210f6b59c'
IMAGE = f'docker.io/alexgshaw/{TASK}@{DIGEST}'
CACHE = Path.home() / '.cache/freehand-terminalbench-holdout'
RECORDS = Path.home() / '.local/state/freehand-tb-holdout' / FROZEN[:7]
# Git blob IDs of the upstream instruction, manifest, environment and verifier.
GENERATOR = 'e0e334593ac39c3df988bf8725fffcec47f44767'
TEST_OUTPUTS = '40608390730133e8bdd63aea8d5cac13264758d2'
BLOBS = {'instruction.md': '7efb83a766a5391f558fe10ff3885974f4c408d5',
         'task.toml': 'ffdb5d6ec9d9ab1adba7f05bc27d5097a673f494',
         'environment/Dockerfile': '887e3ce11ae5c8c80c5adffac9a09127fb93fa30',
         'environment/gen_large_csv.py': GENERATOR, 'environment/tests/gen_large_csv.py': GENERATOR,
         'environment/tests/test_outputs.py': TEST_OUTPUTS, 'tests/test_outputs.py': TEST_OUTPUTS,
         'tests/gen_large_csv.py': GENERATOR, 'tests/test.sh': '1ac3a12c7522e54368710e0ced7b765941dc7cc6'}


def local_assets(task):
    pi.require(task == TASK, 'unexpected holdout task')
    root = CACHE / REVISION / task
    pi.require(root.is_dir() and not root.is_symlink(), 'holdout assets unavailable; run --prepare')
    files = set()
    for path in root.rglob('*'):
        pi.require(not path.is_symlink(), 'symlink in holdout assets')
        if not path.is_dir():
            files.add(str(path.relative_to(root)))
    pi.require(files == BLOBS.keys(), 'holdout asset list mismatch')
    for name, expected in BLOBS.items():
        path = root / name
        pi.require(path.is_file(), f'invalid holdout asset: {name}')
        data = path.read_bytes()
        blob = hashlib.sha1(f'blob {len(data)}\0'.encode() + data).hexdigest()
        pi.require(blob == expected, f'upstream blob mismatch: {name}')
    return root


def frozen_candidate():
    git = ['git', '-C', pi.AMOX]
    pi.require(pi.AMOX.is_dir() and pi.EXT['amox'] == pi.AMOX / 'packages/amox-pi-freehand/index.ts',
               'set BENCH_AMOX to the frozen checkout root')
    pi.require(Path(sp.check_output([*git, 'rev-parse', '--show-toplevel'], text=True).strip()) == pi.AMOX and
               sp.check_output([*git, 'rev-parse', 'HEAD'], text=True).strip() == FROZEN and
               not sp.check_output([*git, 'status', '--porcelain', '--untracked-files=all']),
               f'BENCH_AMOX requires a clean checkout at {FROZEN}')


shared_fingerprint = runner.fingerprint


def fingerprint(phase, check):
    pi.require(phase == PHASE and check, 'holdout requires prepared inputs')
    frozen_candidate()
    local_assets(TASK)
    pi.require(sp.run(['podman', 'image', 'exists', IMAGE], check=False).returncode == 0,
               'holdout image unavailable; run --prepare and check Podman storage')
    build, images = shared_fingerprint(phase, True)
    build = hashlib.sha256((build + runner.checksum(Path(__file__))).encode()).hexdigest()
    return build, images


def report(line, **kwargs):
    if line.startswith('METRIC '):
        line = 'METRIC holdout_' + line.removeprefix('METRIC ')
    print(line, **kwargs)


class HoldoutTrial(backend.Trial):
    def verify(self):
        # This task submits a file. Restarting preserves the submission and ends
        # any background agent commands before tests or verifier egress appear.
        backend._podman('restart', '-t', '0', self.name, capture_output=True)
        score = super().verify()
        if score == 1:
            report = json.loads((CACHE / 'verifier-logs' / self.name / 'ctrf.json').read_bytes())
            pi.require(report['results']['summary']['passed'] == 5, 'incomplete passing holdout verifier report')
        return score


@contextmanager
def suite():
    # Scope the development modules' fixed suite bindings to this invocation.
    pi.require(backend.REVISION == REVISION and runner.ARMS == ('native', 'amox', 'xi', 'li'),
               'upstream revision or Pi arms changed')
    with patch.multiple(backend, TASKS=(TASK,), IMAGE_DIGESTS={TASK: DIGEST}, CACHE=CACHE, Trial=HoldoutTrial), \
         patch.multiple(runner, TASKS=(TASK,), fingerprint=fingerprint), \
         patch.object(runner, 'print', report, create=True):
        yield


def check_layouts(image):
    for task, arm in runner.matrix():
        with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
            root = Path(tmp)
            for name in ('agent', 'share', 'home', 'tmp'):
                (root / name).mkdir()
            with backend.Trial(task, [root / 'share'] if arm in runner.MEMORY else []) as trial:
                runner.configure(root, trial, arm, image)
                print(f'{task}/{arm}: shell and mounts verified, storage_quota_enforced={trial.storage_quota_enforced}')


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--prepare', action='store_true', help='cache pinned upstream assets and image, without Pi')
    action.add_argument('--check', action='store_true', help='check prepared inputs and all four shells offline')
    action.add_argument('--run', action='store_true', help='run the four final-validation cells using live models')
    args = parser.parse_args()
    with suite():
        if args.prepare:
            backend.assets(TASK)
            local_assets(TASK)
            sp.run(['podman', 'pull', IMAGE], check=True)
            return
        pi.require(pi.MODEL == 'sub2api-mixed/grok-4.7', 'holdout requires the milestone model sub2api-mixed/grok-4.7')
        with patch.object(backend, 'assets', local_assets):
            build, images = fingerprint(PHASE, True)
            if args.check:
                check_layouts(images[TASK])
                print(f'Offline checks passed for 4 holdout cells, build {build}')
                return
            with runner.records(RECORDS) as db:
                runner.run(db, PHASE, build, images)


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
