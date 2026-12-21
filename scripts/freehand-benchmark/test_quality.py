"""Offline quality oracle and turn-boundary checks. Requires Node and the workspace's jiti loader."""
import csv
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import quality


# Exercise the real observer with agent_end callbacks instead of starting Pi.
OBSERVER = '''
const observe = require('jiti').createJiti(process.cwd() + '/test.cjs')('./observe.ts').default;
const fs = require('node:fs');
const handlers = {};
observe({on: (key, fn) => handlers[key] = fn});
const [cwd, states] = process.argv.slice(1);
for (const state of JSON.parse(states)) {
  fs.writeFileSync(cwd + '/result.json', JSON.stringify(state));
  handlers.agent_end(null, {cwd});
  if (fs.existsSync(cwd + '/ledger.txt')) throw Error('ledger still visible');
}
'''


class QualityTest(unittest.TestCase):
    def exercise(self, task, rep, root):
        work, agent = root / 'work', root / 'agent'
        work.mkdir(parents=True)
        agent.mkdir()
        prompts, states = quality.scenario(task, work, rep)
        inputs = {p.name: p.read_bytes() for p in work.iterdir()}
        for repeat in range(2):  # matched setup for the other two variants
            other = root / str(repeat)
            other.mkdir()
            self.assertEqual((prompts, states), quality.scenario(task, other, rep))
            self.assertEqual(inputs, {p.name: p.read_bytes() for p in other.iterdir()})
        self.assertEqual(len(inputs), 1)
        self.assertEqual(len(states), len(prompts))
        if task == 'rota':
            crews = sorted(csv.DictReader(inputs['roster.csv'].decode().splitlines()), key=lambda r: int(r['cost']))
            cap = int(prompts[-1].split('cap of ')[1].split('.')[0])
            fastest = min((r for r in crews[1:] if int(r['cost']) <= cap), key=lambda r: int(r['minutes']))
            ticket = prompts[0].split('ticket ')[1].split(',')[0]
            for state, crew in zip(states, [*crews[:2], fastest]):
                self.assertEqual(state, dict(ticket=ticket, notify='dispatch', crew=crew['crew'], cost=int(crew['cost'])))
        else:
            case = prompts[0].split(' for ')[1].split('.')[0]
            lines = [s for s in inputs['ledger.txt'].decode().splitlines() if f' case={case} ' in s]
            approve, release = lines[1:]
            base = dict(case=case, status='released', owner=release.split('owner=')[1].split()[0])
            self.assertEqual(states, [base, dict(base, approval_line=approve),
                                      dict(base, approval_line=approve, release_line=release)])
        subprocess.run(['node', '-e', OBSERVER, work, json.dumps(states)],
                       env=dict(os.environ, PI_CODING_AGENT_DIR=str(agent), BENCH_TASK=task),
                       cwd=Path(__file__).resolve().parent, check=True)
        def score():
            return quality.grade(task, work, agent, inputs, states)
        self.assertEqual(score(), 100)
        reports = agent / 'reports.jsonl'
        records = reports.read_text().splitlines()
        changed = dict(states[1])
        key = 'notify' if task == 'rota' else 'approval_line'
        changed[key] += ' '
        reports.write_text('\n'.join([records[0], json.dumps(json.dumps(changed)), records[2]]))
        self.assertEqual(score(), 0)
        reports.write_text('\n'.join(records))
        final = work / 'result.json'
        final.write_text(json.dumps(states[1]))
        self.assertEqual(score(), 0)
        final.write_text(json.dumps(states[-1]))
        source = next(iter(inputs))
        ((agent if task == 'recall' else work) / source).write_bytes(b'changed')
        self.assertEqual(score(), 0)
        return inputs

    def test_matched_reps(self):
        with tempfile.TemporaryDirectory() as tmp:
            for task in quality.TASKS:
                a, b = [self.exercise(task, rep, Path(tmp) / task / str(rep)) for rep in (1, 2)]
                self.assertNotEqual(a, b)


if __name__ == '__main__':
    unittest.main()
