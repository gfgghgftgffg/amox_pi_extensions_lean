#!/home/ubuntu/miniforge3/envs/codex/bin/python -I
"""Pi shellPath. Only Podman receives the model's command, as a single argv item."""
import errno
import fcntl
import json
import os
from pathlib import Path
import stat
import tempfile
import subprocess
import sys
import time
from contextlib import ExitStack


def podman_env():
    return {'PATH': '/usr/bin:/bin', 'HOME': os.environ['TB_PODMAN_HOME'],
            'XDG_RUNTIME_DIR': os.environ['TB_PODMAN_RUNTIME'], 'LANG': 'C.UTF-8'}


def open_mirror(stack, root, rel):
    # Every path component in the shared directory is controlled by the task.
    # Hold directory fds so concurrent renames cannot redirect host file access.
    flags = os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open(root, flags)
    stack.callback(os.close, directory)
    for part in rel.parts[:-1]:
        try:
            os.mkdir(part, mode=0o700, dir_fd=directory)
        except FileExistsError:
            pass
        directory = os.open(part, flags, dir_fd=directory)
        stack.callback(os.close, directory)
    fd = os.open(rel.name, os.O_RDWR | os.O_CREAT | os.O_NONBLOCK | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    file = stack.enter_context(os.fdopen(fd, 'r+b'))
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError('invalid transcript mirror')
    return file


def safe_xi_images(data):
    # xi resolves image paths inside the Pi process. A task can supply inline
    # image bytes, but a path from its JSONL must never be opened on the host.
    for line in data.split(b'\n'):
        if not line.strip():
            continue
        try:
            pending = [json.loads(line)]
        except (ValueError, RecursionError):
            return False
        while pending:
            item = pending.pop()
            if isinstance(item, list):
                pending.extend(item)
            elif isinstance(item, dict):
                if item.get('type') in ('image', 'input_image', 'image_url') and isinstance(item.get('path'), str):
                    return False
                pending.extend(item.values())
    return True


def copy_transcript(cell, private, path, *, export):
    try:
        with ExitStack() as stack:
            mirror = open_mirror(stack, cell / 'share', path.relative_to(private))
            if export:
                mirror.write(path.read_bytes())
                mirror.truncate()
                return
            data = mirror.read(64 * 1024 * 1024 + 1)
            if len(data) > 64 * 1024 * 1024:
                raise ValueError('oversized transcript')
            if data != path.read_bytes():
                if private.name == 'freehand' and not safe_xi_images(data):
                    print('Transcript needs valid JSONL and inline data for images', file=sys.stderr)
                    return
                path.write_bytes(data)
    except OSError as exc:
        if exc.errno not in (errno.ELOOP, errno.ENOTDIR, errno.EISDIR, errno.ENOENT, errno.EACCES, errno.EPERM, errno.ENXIO):
            raise
        print('Cannot synchronize the edited transcript path', file=sys.stderr)
    except ValueError:
        print('Cannot synchronize the edited transcript file', file=sys.stderr)


def execute(args):
    env = podman_env()
    cell = Path(os.environ['PI_CODING_AGENT_DIR']).parent
    # Merge the task command's stderr inside the container. Podman's own errors stay
    # on a separate host fd, so even `exit 125` in a healthy shell is ordinary.
    def run():
        program = ['/bin/bash', *args]
        if 'TB_DEADLINE' in os.environ:
            remaining = float(os.environ['TB_DEADLINE']) - time.monotonic()
            if remaining <= 0:
                return 124
            program = ['/usr/bin/timeout', '-k', '1', str(remaining), *program]
        cmd = ['/usr/bin/podman', 'exec', '--workdir', os.environ['TB_CWD'], '--', os.environ['TB_CONTAINER'],
               '/bin/bash', '-c', 'exec 2>&1; exec "$@"', 'tb', *program]
        with tempfile.TemporaryFile(dir=cell) as diagnostic:
            status = subprocess.run(cmd, env=env, stderr=diagnostic).returncode
            if status and diagnostic.tell():
                raise OSError('Podman exec failed')
            return status
    mem = os.environ.get('TB_MEMORY')
    if not mem:
        return run()
    private = cell / 'agent' / mem
    with (cell / 'sync.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        paths = list(private.rglob('transcript.jsonl'))
        for path in paths:
            copy_transcript(cell, private, path, export=True)
        status = run()
        for path in paths:
            copy_transcript(cell, private, path, export=False)
        return status


if __name__ == '__main__':
    try:
        agent = Path(os.environ['PI_CODING_AGENT_DIR'])
        with (agent / 'phase.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
            if (agent / 'closed').exists():
                sys.exit('agent phase closed')
            status = execute(sys.argv[1:])
    except (ValueError, OSError, KeyError, subprocess.SubprocessError):
        (Path(os.environ['PI_CODING_AGENT_DIR']) / 'shell-failed').touch()
        sys.exit('container shell transport failed')
    sys.exit(status)
