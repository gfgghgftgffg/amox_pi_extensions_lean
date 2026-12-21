"""Offline tests, no Pi session or provider needed."""
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import incidents
from summarize_incidents import summarize


class IncidentTests(unittest.TestCase):
    def test_matched_logs_and_exact_oracle(self):
        for seed, count, explicit in [(6, 2, True), (8, 8, False), (9, 8, False)]:
            logs, prompts, states = incidents.fixture(seed, count, explicit)
            self.assertEqual((logs, prompts, states), incidents.fixture(seed, count, explicit))
            self.assertEqual(len(prompts), count + 2)
            self.assertEqual(len(states), len(prompts))
            rows = []
            for i, log in enumerate(logs):
                self.assertEqual(len(log.splitlines()), 540)
                [failure] = [line for line in log.decode().splitlines() if 'status=FAILED' in line]
                fields = dict(field.split('=') for field in failure.split())
                self.assertNotIn(fields['seal'], ' '.join(prompts))
                self.assertEqual('If Freehand is enabled' in prompts[i], explicit)
                rows.append((fields['job'], fields['region'], fields['seal']))
                self.assertEqual(states[i], ''.join(f'{c},{r}\n' for c, r, _ in rows))
            self.assertEqual(states[-2], ''.join(','.join(row) + '\n' for row in rows))
            self.assertEqual(states[-1], ''.join(','.join(row) + ',closed\n' for row in rows))

    def test_burst_uses_real_text_at_both_native_sizes(self):
        for size in incidents.NATIVE.values():
            [log], prompts, [row, seal] = incidents.burst_fixture(12, size)
            self.assertTrue(.75 < len(log) / (4 * size) < .77)
            [failure] = [line for line in log.decode().splitlines() if line.startswith('FAILED')]
            self.assertEqual(failure, 'FAILED job=%s region=%s seal=%s' % (*row.split(','), seal))
            self.assertNotIn(seal, ''.join(prompts))

    def test_long_input_cost_is_per_request_including_cache(self):
        base = dict(model=incidents.MODELS[0], effort='high', seed=12, explicit=False, arm='pi',
                    window=500000, burst=True, trace=[[1000, 271000, 10], [1001, 271000, 10]],
                    steps=[True] * 2, input=2001, cacheRead=542000, output=20, cacheWrite=0,
                    peak=272001, totalTokens=544021, requests=2, wall_s=10)
        other = dict(base, arm='amox')
        [result] = summarize([base, other])
        self.assertEqual(result['pi']['estimated_usd'], (2000+27100+100+4004+54200+150)/1e6)
        for bad in [dict(other, trace=[]), dict(other, peak=272000), dict(other, window=120000),
                    dict(other, burst=False), dict(other, trace=[[1, 2, 3]] * 2)]:
            with self.assertRaises(incidents.pi.Invalid):
                summarize([base, bad])

    def test_pressure_diagnostics_do_not_disclose_the_response(self):
        with tempfile.TemporaryDirectory() as tmp:
            stream = io.BytesIO(b'{"type":"agent_settled","aborted":true}\n')
            stderr = io.BytesIO(b'Freehand stopped before resuming: Stale revision for private-data')
            info = incidents.failure_metrics(stream, stderr, Path(tmp), [], 0)
            self.assertEqual(info['aborted'], [1])
            self.assertIn('Stale revision', info['diagnostics'])
            self.assertNotIn('private-data', json.dumps(info))

    def test_pressure_observer_stages_future_logs_and_reports_only_thresholds(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'work'
            work.mkdir()
            (work / 'run-0.log').write_text('first')
            (Path(tmp) / 'next-1').write_text('second')
            script = '''
const observe = require('jiti').createJiti(process.cwd() + '/test.cjs')('./observe.ts').default;
const handlers = {};
observe({on: (key, fn) => handlers[key] = fn, getThinkingLevel: () => 'high'});
for (const msg of ['Freehand review: context usage reached 40%', 'Freehand review: context usage reached 60%', '<freehand-target-review> Required review at 75%']) {
  handlers.before_provider_request({payload: {input: [msg + ' private'], reasoning: {effort: 'high'}}}, {model: {contextWindow: 120000}});
}
handlers.agent_end(null, {cwd:process.argv[1]});
'''
            subprocess.run(['node', '-e', script, work], check=True, cwd=Path(__file__).resolve().parent,
                           env=dict(os.environ, PI_CODING_AGENT_DIR=tmp, BENCH_TASK='incidents',
                                    BENCH_LOGS='2', BENCH_WINDOW='120000'))
            self.assertFalse((work / 'run-0.log').exists())
            self.assertEqual((work / 'run-1.log').read_text(), 'second')
            events = list(incidents.records(Path(tmp) / 'requests.jsonl'))
            self.assertEqual([r['stage'] for r in events], [40, 60, 75])
            self.assertNotIn('private', json.dumps(events))

    def test_actual_request_effort_is_checked(self):
        req = dict(level='high', effort='high', review=True)
        msg = dict(usage=dict(input=4, output=5, cacheRead=3, cacheWrite=0, totalTokens=12, cost={'total': 0}))
        result = incidents.audit([req], [msg])
        self.assertIsNone(result['catalog_usd'])
        self.assertEqual(result['peak'], 7)
        self.assertEqual(result['reviews'][0]['request'], 1)
        for requests in [[], [dict(req, effort='medium')], [dict(req, level='medium')], [dict(level='high')]]:
            with self.assertRaises(incidents.pi.Invalid):
                incidents.audit(requests, [msg])

    def test_comparison_requires_exact_pairs_and_keeps_failed_steps(self):
        base = dict(model=incidents.MODELS[0], effort='high', seed=8, explicit=False, arm='pi',
                    steps=[True] * 10, input=100, output=20, cacheRead=1000, cacheWrite=0,
                    peak=1100, totalTokens=1120, requests=10, wall_s=10)
        other = dict(base, arm='amox', cacheRead=500, totalTokens=620, steps=[True] * 9 + [False])
        [result] = summarize([other, base])
        self.assertEqual(result['pi']['estimated_usd'], 0.0005)
        self.assertEqual(result['amox']['passed'], 9)
        self.assertEqual(result['change_pct']['estimated_usd'], -10)
        self.assertEqual(result['delta_usd']['cacheRead'], -0.00005)
        for bad in [[], [base], [base, base, other], [base, dict(other, seed=9)],
                    [base, dict(other, peak=272001)], [base, dict(other, totalTokens=621)],
                    [base, dict(other, cacheWrite=1, totalTokens=621)]]:
            with self.assertRaises(incidents.pi.Invalid):
                summarize(bad)

    def test_observer_withdraws_only_current_log_and_omits_payload(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'work'
            work.mkdir()
            logs, _, states = incidents.fixture(6, 2, True)
            for i, log in enumerate(logs):
                (work / f'run-{i}.log').write_bytes(log)
            script = '''
const observe = require('jiti').createJiti(process.cwd() + '/test.cjs')('./observe.ts').default;
const fs = require('node:fs');
const handlers = {};
observe({on: (key, fn) => handlers[key] = fn, getThinkingLevel: () => 'high'});
const [cwd, states] = process.argv.slice(1);
handlers.before_provider_request({payload: {input: ['<freehand-target-review>private'], reasoning: {effort: 'high'}}});
for (const [i, state] of JSON.parse(states).entries()) {
  fs.writeFileSync(cwd + '/report.csv', state);
  handlers.agent_end(null, {cwd});
  for (let j = 0; j < 2; j++) {
    if (fs.existsSync(cwd + '/run-' + j + '.log') !== (j > i)) throw Error('wrong log visibility');
  }
}
'''
            subprocess.run(['node', '-e', script, work, json.dumps(states)], check=True,
                           cwd=Path(__file__).resolve().parent,
                           env=dict(os.environ, PI_CODING_AGENT_DIR=tmp, BENCH_TASK='incidents', BENCH_LOGS='2'))
            self.assertEqual(list(incidents.records(Path(tmp) / 'requests.jsonl')),
                             [dict(level='high', effort='high', review=True)])
            self.assertEqual(list(incidents.records(Path(tmp) / 'reports.jsonl')), states)
            self.assertEqual([(Path(tmp) / f'log-{i}').read_bytes() for i in range(2)], logs)


if __name__ == '__main__':
    unittest.main()
