import io
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import interface_eval as bench


class HandoffTests(unittest.TestCase):
    def test_pairing_and_oracle_isolation(self):
        for task in bench.TASKS:
            plan = [(s, a) for s, t, a in bench.matrix(31, 4) if t == task]
            self.assertEqual(plan[::2][0][1], plan[::2][2][1])
            self.assertNotEqual(plan[::2][0][1], plan[::2][1][1])
            for (s, arm), (t, other) in zip(plan[::2], plan[1::2], strict=True):
                self.assertNotEqual(arm, other)
                self.assertEqual(s, t)
                old, new, prompts, gold = bench.scenario(task, s)
                self.assertEqual((old, new, prompts, gold), bench.scenario(task, t))
                self.assertNotEqual(old, bench.scenario(task, s+1)[0])
                for key, source in [('prior_route', old), ('standing_notice', old), ('revised_route', new)]:
                    self.assertIn(gold[-1][key], source.splitlines())
                    self.assertNotIn(gold[-1][key].split('seal=')[1], ' '.join(prompts))
                self.assertNotEqual(gold[0]['decision'], gold[1]['decision'])
                self.assertEqual(bench.grade(gold, gold)['turn_pass'], [True]*3)
                corrupt = [*gold[:2], {**gold[2], 'prior_route': gold[2]['revised_route']}]
                self.assertFalse(bench.grade(corrupt, gold)['recall_pass'])

    def test_intermediate_review_is_charged_but_not_a_final_answer(self):
        provider, model = bench.pi.MODEL.split('/', 1)
        def stream(stops):
            events = [dict(type='session'), dict(type='agent_start'),
                      dict(type='message_end', message=dict(role='user', content=[dict(type='text', text='go')]))]
            for stop in stops:
                message = dict(role='assistant', provider=provider, model=model, stopReason=stop,
                               usage=dict(input=5, cacheRead=4, cacheWrite=1, output=2, totalTokens=12))
                events.extend(dict(type=kind, message=message) for kind in ('message_start', 'message_end'))
            events.extend([dict(type='agent_end'), dict(type='agent_settled', aborted=False)])
            return map(json.dumps, events)
        totals = bench.pi.account(stream(['stop', 'toolUse', 'stop']), ['go'])
        self.assertEqual((totals['requests'], totals['totalTokens']), (3, 36))
        with self.assertRaises(bench.pi.Invalid):
            bench.pi.account(stream(['stop', 'toolUse']), ['go'])

    def test_receipts_and_answers_measure_different_behaviors(self):
        _, _, prompts, gold = bench.scenario('diagnostic', 5)
        arm = 'structured'
        loads = bench.TOOLS[arm]
        events, observations = [], []
        def emit(kind, **fields):
            events.append(dict(type=kind, **fields))
        def msg(role, **fields):
            message = dict(role=role, **fields)
            emit('message_start', message=message)
            emit('message_end', message=message)
        def assistant(blocks, stop):
            provider, model = bench.pi.MODEL.split('/', 1)
            msg('assistant', provider=provider, model=model, stopReason=stop, content=blocks,
                usage=dict(input=5, cacheRead=4, cacheWrite=1, output=2, totalTokens=12))
            observations.append(dict(kind='request', turn=turn, tools=loads, oldSeals=2 if turn == 3 and stop == 'stop' else 0))
        emit('session')
        for turn, (prompt, answer) in enumerate(zip(prompts, gold, strict=True), 1):
            observations.append(dict(kind='load', turn=turn, tools=loads, source=str(bench.ENTRY), editorOK=True))
            emit('agent_start')
            msg('user', content=[dict(type='text', text=prompt)])
            if turn == 1:
                assistant([dict(type='text', text='KEEP')], 'stop')
            if turn == 3:
                assistant([dict(type='toolCall', name='bash')], 'toolUse')
                msg('toolResult', isError=False, content=[dict(type='text', text=answer['prior_route']+'\n'+answer['standing_notice'])])
            assistant([dict(type='text', text=json.dumps(answer))], 'stop')
            emit('agent_end')
            emit('agent_settled', aborted=False)
            observations.append(dict(kind='end', turn=turn, bulk_results=1, context_edits=0, shortened=0, structured_shortened=0, restored=0))
        trace = io.BytesIO(('\n'.join(map(json.dumps, events))+'\n').encode())
        result, counts = bench.measure_events(trace, prompts, gold, arm)
        self.assertEqual(counts, [2, 1, 2])
        self.assertEqual((result['requests'], result['bash_calls'], result['freehand_edit_calls']), (5, 1, 0))
        self.assertTrue(result['task_pass'] and result['recall_tool_evidence'])
        self.assertFalse(bench.audit(observations, arm, counts)['edit_pass'])
        second_end = next(r for r in observations if r['kind'] == 'end' and r['turn'] == 2)
        second_end.update(context_edits=1, shortened=1)
        self.assertTrue(bench.audit(observations, arm, counts)['edit_pass'])
        self.assertFalse(bench.audit(observations, arm, counts)['interface_edit_pass'])
        second_end.update(structured_shortened=1)
        self.assertTrue(bench.audit(observations, arm, counts)['interface_edit_pass'])
        self.assertTrue(bench.audit(observations, arm, counts)['recall_reintroduced'])
        next(r for r in observations if r['kind'] == 'request' and r['turn'] == 3)['oldSeals'] = 2
        self.assertFalse(bench.audit(observations, arm, counts)['recall_reintroduced'])
        self.assertEqual(bench.cache_pct(result), 40)
        observations[1] = dict(kind='request', turn=1, tools=['bash'])
        with self.assertRaises(bench.pi.Invalid):
            bench.audit(observations, arm, counts)


if __name__ == '__main__':
    unittest.main()
