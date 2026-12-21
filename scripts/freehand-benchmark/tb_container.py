"""Podman backend for the pinned Terminal-Bench development cells (Python 3.11+)."""

from __future__ import annotations

import fcntl
import hashlib
import ipaddress
import json
from pathlib import Path
import subprocess
import tempfile
import tomllib
import urllib.request
import uuid
import warnings


REVISION = "2fd12b88aafdd04a52c298e3940bcb189f9766d6"
# Registry digests resolved from the three docker_image tags in this revision.
IMAGE_DIGESTS = {
    'cancel-async-tasks': 'sha256:84c7fae6b256dcc56a350790e2a9715eefc7dad662a9d8e8a472363aa71ef18d',
    'multi-source-data-merger': 'sha256:8b32782078ff7383a1b4e5d3cecca8ce287e30f50bb4c0e5db009a18064e666e',
    'git-multibranch': 'sha256:5bc449921c138295f6ddd8dca2977319fee2ce523811dbe56cec4ca663385fb5',
}
TASKS = tuple(IMAGE_DIGESTS)
CACHE = Path.home() / ".cache/freehand-terminalbench"
REPO = "laude-institute/terminal-bench-2"


def _download(url):
    with urllib.request.urlopen(url, timeout=60) as response:
        return response.read()


def _fetch_files(task, subdir, dest):
    rel = f"{task}/{subdir}".rstrip("/")
    entries = json.loads(_download(f"https://api.github.com/repos/{REPO}/contents/{rel}?ref={REVISION}"))
    for entry in entries:
        name = entry["name"]
        if not subdir and name not in {"environment", "instruction.md", "task.toml", "tests"}:
            continue
        target = dest / name
        if entry["type"] == "dir":
            target.mkdir()
            _fetch_files(task, f"{subdir}/{name}".strip("/"), target)
        elif entry["type"] == "file" and Path(name).name == name:
            data = _download(entry["download_url"])
            if hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest() != entry["sha"]:
                raise RuntimeError(f"Upstream blob mismatch for {rel}/{name}")
            target.write_bytes(data)
        else:
            raise RuntimeError(f"Unsupported asset {rel}/{name}")


def assets(task):
    if task not in TASKS:
        raise ValueError(f"Unsupported development task: {task!r}")
    parent = CACHE / REVISION
    parent.mkdir(parents=True, exist_ok=True)
    dest = parent / task
    with (parent / f".{task}.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not dest.exists():
            with tempfile.TemporaryDirectory(dir=parent) as tmp:
                staging = Path(tmp) / task
                staging.mkdir()
                _fetch_files(task, "", staging)
                staging.rename(dest)
    return dest


class VerifierError(RuntimeError):
    """The official verifier could not establish a reward for this trial."""


def _podman(*args, timeout=30, **kwargs):
    return subprocess.run(["podman", *args], check=True, timeout=timeout, **kwargs)


def _resolver_config():
    # A loopback systemd-resolved stub on the host is unreachable inside the cell.
    for source in (Path('/run/systemd/resolve/resolv.conf'), Path('/etc/resolv.conf')):
        if source.exists():
            servers = [line.split()[1] for line in source.read_text().splitlines()
                       if line.split()[:1] == ['nameserver']]
            servers = [s for s in servers if not ipaddress.ip_address(s).is_loopback]
            if servers:
                return ''.join(f'nameserver {s}\n' for s in servers).encode()
    raise VerifierError('No upstream DNS resolver available for verifier downloads')


class Trial:
    """Use `with Trial(task, memory_dirs) as trial` and verify once after Pi exits."""

    def __init__(self, task, memory_dirs=()):
        self.assets = assets(task)
        self.task = task
        self.config = tomllib.loads((self.assets / 'task.toml').read_text())
        self.prompt = (self.assets / 'instruction.md').read_text()
        self.timeout = int(self.config['agent']['timeout_sec'])
        self.name = f'freehand-tb-{task}-{uuid.uuid4().hex}'
        self.mounts = []
        pairs = memory_dirs.items() if isinstance(memory_dirs, dict) else memory_dirs
        for mount in pairs:
            source, target = mount if isinstance(mount, (tuple, list)) else (mount, mount)
            source = Path(source).resolve(strict=True)
            target = Path(target)
            if not source.is_dir() or source.is_relative_to(CACHE) or CACHE.is_relative_to(source):
                raise ValueError(f'Invalid Freehand state directory: {source}')
            if not target.is_absolute():
                raise ValueError(f'Mount destination must be absolute: {target}')
            self.mounts.extend(('--volume', f'{source}:{target}:rw'))
        self.active = False
        self.verifying = False

    def __enter__(self):
        return self.start()

    def start(self):
        if self.active or self.verifying:
            raise RuntimeError('Trial already started')
        env = self.config['environment']
        image_repo = env['docker_image'].rsplit(':', 1)[0]
        image = f'docker.io/{image_repo}@{IMAGE_DIGESTS[self.task]}'
        args = ['run', '--detach', '--init', '--name', self.name, '--pull=missing',
                '--network=none', '--http-proxy=false', '--cpus', str(env['cpus']),
                '--memory', f"{env['memory_mb']}m", *self.mounts, image, 'sleep', 'infinity']
        quota = f"size={env['storage_mb']}m"
        self.storage_quota_enforced = True
        try:
            result = subprocess.run(['podman', *args[:1], '--storage-opt', quota, *args[1:]],
                                    capture_output=True, timeout=env['build_timeout_sec'])
            if result.returncode and b'only supported for backingFS XFS' in result.stderr:
                self.storage_quota_enforced = False
                warnings.warn(f'{self.name}: Podman backing filesystem cannot enforce {quota}', stacklevel=2)
                _podman(*args, capture_output=True, timeout=env['build_timeout_sec'])
            elif result.returncode:
                raise RuntimeError(f'Podman startup failed: {result.stderr.decode(errors="replace").strip()}')
            self.active = True
            return self
        except BaseException as exc:
            self._remove(exc)
            raise

    def exec(self, *argv, **kwargs):
        """Execute an argv in the official image's working directory during the agent phase."""
        if not self.active or self.verifying:
            raise RuntimeError('Trial is outside its agent phase')
        return subprocess.run(['podman', 'exec', '-i', self.name, *argv], **kwargs)

    def _verifier_network(self):
        # Attach egress to the existing netns only now. This preserves services started by Pi.
        ns = _podman('inspect', '-f', '{{.NetworkSettings.SandboxKey}}', self.name,
                     capture_output=True, text=True).stdout.strip()
        # pasta detaches when configured and exits when Podman removes this namespace.
        _podman('unshare', 'pasta', '--quiet', '-t', 'none', '-u', 'none', '-T', 'none',
                '-U', 'none', '--no-map-gw', '--config-net', '--netns', ns,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
        _podman('exec', '-i', self.name, 'sh', '-c', 'cat > /etc/resolv.conf',
                input=_resolver_config(), capture_output=True)

    def verify(self):
        if not self.active or self.verifying:
            raise RuntimeError('Verification requires an active, unverified trial')
        self.verifying = True
        logs = CACHE / 'verifier-logs' / self.name
        try:
            logs.mkdir(mode=0o700, parents=True)
            self._verifier_network()
            _podman('exec', self.name, 'sh', '-ec',
                    'rm -rf /tests /logs && mkdir -p /logs/verifier', capture_output=True)
            _podman('cp', str(self.assets / 'tests'), f'{self.name}:/tests', capture_output=True)
            with (logs / 'launcher.log').open('wb') as stream:
                # Preserve the upstream invocation and reward. Bash's ERR trap observes
                # bootstrap failures that its launcher might otherwise continue past.
                entry = '''trap 'if [[ $? != 1 || $BASH_COMMAND != uvx\\ * ]]; then exit 125; fi' ERR
source /tests/test.sh'''
                _podman('exec', self.name, '/bin/bash', '-o', 'pipefail', '-c', entry, stdout=stream,
                        stderr=subprocess.STDOUT, timeout=self.config['verifier']['timeout_sec'])
            # Stream regular files into host-created paths. Never unpack a writable
            # container directory or follow a container-supplied symlink on the host.
            for filename, limit in [('ctrf.json', 16 * 1024 * 1024), ('reward.txt', 64)]:
                path = f'/logs/verifier/{filename}'
                data = _podman('exec', self.name, 'sh', '-ec',
                               'test -f "$1" && test ! -L "$1" && head -c "$2" "$1"',
                               'sh', path, str(limit + 1), capture_output=True, timeout=15).stdout
                if len(data) > limit:
                    raise ValueError(f'Oversize verifier output: {filename}')
                (logs / filename).write_bytes(data)
            # The launcher can emit 0 even when the package installer or test runner failed.
            # A completed official report is evidence that test execution actually took place.
            report = json.loads((logs / 'ctrf.json').read_text())['results']
            summary = report['summary']
            if summary['tests'] < 1 or len(report['tests']) != summary['tests']:
                raise ValueError('Official test execution was incomplete')
            score = (logs / 'reward.txt').read_text().strip()
            if score not in {'0', '1'} or (score == '1') != (summary['passed'] == summary['tests']):
                raise ValueError('Official reward/report missing or inconsistent')
            return int(score)
        except (OSError, subprocess.SubprocessError, KeyError, TypeError, ValueError, VerifierError) as exc:
            raise VerifierError(f'{self.task}: verifier infrastructure failure ({exc}); logs: {logs}') from exc

    def _remove(self, original_error=None):
        try:
            _podman('rm', '-f', '-t', '0', '--ignore', self.name, stdout=subprocess.DEVNULL)
            self.active = False
        except (OSError, subprocess.SubprocessError) as err:
            if original_error is None:
                raise
            original_error.add_note(f'Cleanup failed for container {self.name}: {err}')

    def stop(self):
        if self.active:
            self._remove()

    def __exit__(self, exc_type, exc, traceback):
        if self.active:
            self._remove(exc)


def start(task, memory_dirs=()):
    """Start a trial without a context manager. Call trial.stop() in a finally block."""
    return Trial(task, memory_dirs).start()
