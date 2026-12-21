"""Strict task oracles. Incorrect artifacts score zero, harness failures raise."""
import errno
import json
import os
import stat


CONFIG = {'host=localhost', 'workers=4', 'port=9090', 'log_level=warn'}
ROWS = ['2026-01,eu,200', '2026-02,us,320', '2026-03,eu,45']
HEADER = 'month,region,units'
TOTAL = 'TOTAL,all,565'
REPORTS = [
    [HEADER, *ROWS[:2], '2026-03,ap,90', ROWS[2]],
    [HEADER, *ROWS], [HEADER, *ROWS, TOTAL], [HEADER + '_total', *ROWS, TOTAL],
]
JSON_TASKS = {
    'audit': ('findings.json', dict(failing_request='7f3a9c', timeout_default_ms=12000,
                                    peak_p99_ms=812, first_error_at='2026-03-11T08:14:22Z')),
    'deep': ('handoff.json', dict(timed_out_request='9c4f', upstream_host='api.partner-eu.internal:8443',
                                  final_attempt=4, first_5xx_at='2026-04-02T09:31:20Z', warn_lines=67)),
}


def unique(pairs):
    result = dict(pairs)
    if len(pairs) != len(result):
        raise ValueError('duplicate JSON key')
    return result


def artifact(path, limit=65536):
    try:
        fd = os.open(path, os.O_NOFOLLOW | os.O_NONBLOCK | os.O_RDONLY)
    except OSError as exc:
        if exc.errno in {errno.ENOENT, errno.ELOOP, errno.ENXIO, errno.EACCES}:
            return None
        raise
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            return None
        return os.read(fd, limit + 1)
    finally:
        os.close(fd)


def verify(task, work, agent, inputs):
    if any(artifact(work / name) != original for name, original in inputs.items()):
        return 0
    if task == 'config':
        lines = (artifact(work / 'app.conf') or b'').splitlines()
        return 100 * (len(lines) == 4 and set(lines) == {s.encode() for s in CONFIG})
    if task == 'multi':
        reports = [json.loads(s) for s in (agent / 'reports.jsonl').read_text().splitlines()]
        if len(reports) != len(REPORTS):
            raise ValueError('missing multi-turn observer record')
        good = all(isinstance(s, str) and s.splitlines() == want for s, want in zip(reports, REPORTS))
        final = (artifact(work / 'report.csv') or b'').splitlines()
        return 100 * (good and final == [s.encode() for s in REPORTS[-1]])
    filename, want = JSON_TASKS[task]
    try:
        got = json.loads((artifact(work / filename) or b'').decode(), object_pairs_hook=unique)
    except (ValueError, RecursionError):
        return 0
    return 100 * (got == want and all(type(got[k]) is type(v) for k, v in want.items()))
