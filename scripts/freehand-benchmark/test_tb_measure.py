"""Offline checks. Integration uses real Pi and a scripted loopback SSE fixture."""
import io
import json
from pathlib import Path
import tempfile
import threading
import unittest
from contextlib import redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

import tb_measure as m
import tb_shell


class ResumeTests(unittest.TestCase):
    def test_paired_rotations(self):
        first, second = (m.matrix(f'paired-{i}') for i in (0, 1))
        self.assertCountEqual(first, [(task, arm) for task in m.TASKS for arm in m.PAIRED_ARMS])
        self.assertNotEqual(first[0][0], second[0][0])
        for task in m.TASKS:
            self.assertEqual([arm for t, arm in first if t == task],
                             [arm for t, arm in reversed(second) if t == task])

    def test_matrix_resume_and_invalidation(self):
        results = dict(score=0, wall_s=1, requests=1, input=2, output=1, cacheRead=3, cacheWrite=0, totalTokens=6)
        with tempfile.TemporaryDirectory() as tmp, m.records(Path(tmp)) as db, redirect_stdout(io.StringIO()):
            images = dict.fromkeys(m.TASKS, 'fixture')
            with patch.object(m, 'cell', side_effect=[results, RuntimeError('private text')]), patch.object(m, 'fingerprint', return_value=('a', images)):
                with self.assertRaises(m.pi.Invalid):
                    m.run(db, 'baseline', 'a', images)
            results.update(provider_requests=1, inspect_calls=0, submit_calls=0, context_edits=0)
            for phase, build, expected in [('baseline', 'a', 11), ('candidate', 'b', 12), ('candidate', 'c', 12),
                                           ('paired-0', 'c', 6), ('paired-0', 'c', 0), ('paired-1', 'c', 6)]:
                with patch.object(m, 'cell', return_value=results) as cell, patch.object(m, 'fingerprint', return_value=(build, images)):
                    m.run(db, phase, build, images)
                    self.assertEqual(cell.call_count, expected)
            self.assertEqual(db.execute("SELECT count(*) FROM attempts WHERE status='infra' AND result IS NULL").fetchone(), (1,))
            self.assertNotIn('private text', str(list(db.iterdump())))


class ReceiptTests(unittest.TestCase):
    def test_timeout_after_edit(self):
        with tempfile.TemporaryDirectory() as tmp:
            agent = Path(tmp) / 'agent'
            agent.mkdir()
            sessions = agent.parent / 'sessions'
            sessions.mkdir()
            (sessions / 'trial.jsonl').write_bytes(b'{"type":"context_edit"}\n{"type":')
            arm = 'amox_structured'
            tools = m.tools_for(arm)
            source = str(m.pi.EXT['amox'])
            rows = [dict(event='load', source=source, editor=source, tools=tools),
                    dict(event='request', tools=tools), dict(event='summary_request'), dict(event='request', tools=tools)]
            with patch.object(m, 'amox_commit', return_value='fixture'):
                def receipt():
                    (agent / 'receipt.jsonl').write_text('\n'.join(map(json.dumps, rows)))
                    return m.receipts(agent, arm, True, 1)
                row = receipt()
                self.assertEqual((row['context_edits'], row['provider_requests'], row['unfinished_requests']), (1, 3, 1))
                rows[-1]['tools'] = ['bash']
                with self.assertRaisesRegex(m.pi.Invalid, 'provider tool receipt mismatch'):
                    receipt()


class MirrorTests(unittest.TestCase):
    def test_transcript_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            public = root / 'share'
            private = root / 'agent/freehand'
            public.mkdir()
            private.mkdir(parents=True)
            path = private / 'transcript.jsonl'
            path.write_text('{"id":1}\n')
            tb_shell.copy_transcript(root, private, path, export=True)
            mirror = public / path.name
            self.assertEqual(mirror.read_bytes(), path.read_bytes())
            mirror.write_text('{"replaces":[1],"content":"summary"}\n')
            tb_shell.copy_transcript(root, private, path, export=False)
            self.assertEqual(path.read_bytes(), mirror.read_bytes())
            self.assertFalse(tb_shell.safe_xi_images(b'{"content":[{"type":"image","path":"/private"}]}'))
            mirror.unlink()
            secret = root / 'secret'
            secret.write_text('preserved')
            mirror.symlink_to(secret)
            with patch('sys.stderr', io.StringIO()):
                tb_shell.copy_transcript(root, private, path, export=True)
                tb_shell.copy_transcript(root, private, path, export=False)
            self.assertEqual(secret.read_text(), 'preserved')
            self.assertNotEqual(path.read_bytes(), secret.read_bytes())


class ScriptedRelay(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.server.tools.append(sorted(t['function']['name'] for t in body['tools']))
        # A failed Bash command is a valid model action. Include shell metacharacters and a newline.
        step = len(self.server.tools)
        name = 'bash'
        args = {'command': getattr(self.server, 'command', 'printf "%s\\n" "a b"\nexit 23')}
        if 'freehand_edit' in self.server.tools[-1] and step in (2, 3):
            name = 'freehand_edit'
            args = {'action': 'inspect'}
            if step == 3:
                result = next(msg['content'] for msg in reversed(body['messages']) if msg['role'] == 'tool')
                page = json.loads(result)
                row = next(r for r in page['rows'] if r['role'] == 'toolResult')
                args = dict(action='submit', scope=page['scope'], edits=[dict(id=row['id'], rev=row['rev'],
                                                                              op='summary', text='Exit 23')])
        elif step > 1:
            name = None
        if name is None:
            chunks = [({'role': 'assistant', 'content': 'Done'}, None), ({}, 'stop')]
        else:
            chunks = [({'role': 'assistant', 'tool_calls': [{'index': 0, 'id': f'fixture_{step}', 'type': 'function',
                       'function': {'name': name, 'arguments': json.dumps(args)}}]}, None), ({}, 'tool_calls')]
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for delta, stop in chunks:
            data = dict(id='fixture', created=1, model='fixture', object='chat.completion.chunk',
                        choices=[dict(index=0, delta=delta, finish_reason=stop)])
            if stop:
                data['usage'] = dict(prompt_tokens=10, completion_tokens=2, total_tokens=12)
            self.wfile.write(('data: ' + json.dumps(data) + '\n\n').encode())
        self.wfile.write(b'data: [DONE]\n\n')


class PiIntegration(unittest.TestCase):
    def test_scripted_four_arms(self):
        self.scripted(m.ARMS)

    def test_scripted_pair(self):
        self.scripted(m.PAIRED_ARMS)

    def scripted(self, arms):
        # No production provider module or credentials are loaded by the child Pi.
        m.pi.preflight_pi(controls=('xi', 'li') if arms == m.ARMS else ())
        with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(('127.0.0.1', 0), ScriptedRelay) as server:
            root = Path(tmp)
            server.tools = []
            threading.Thread(target=server.serve_forever, daemon=True).start()
            stub = root / 'fixture.ts'
            stub.write_text('''export default function(pi) { pi.registerProvider('fixture', {
              baseUrl:'http://127.0.0.1:%d/v1', apiKey:'local', api:'openai-completions',
              models:[{id:'fixture',name:'fixture',reasoning:false,input:['text'],
              cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:64000,maxTokens:2048}]
            }); }''' % server.server_port)
            (root / 'sub2api.json').write_text('{"fixture":{"token":"local"}}')
            try:
                with patch.multiple(m.pi, MODEL='fixture/fixture', PROVIDER=stub, HOST=root), patch.object(m.tb.Trial, 'verify', return_value=0):
                    task = m.TASKS[0]
                    import subprocess, tomllib
                    config = tomllib.loads((m.tb.CACHE / m.tb.REVISION / task / 'task.toml').read_text())
                    image = subprocess.check_output(['podman', 'image', 'inspect', '-f', '{{.ID}}', 'docker.io/' + config['environment']['docker_image']], text=True).strip()
                    self.assertTrue(all(m.tb.IMAGE_DIGESTS.values()))
                    for arm in arms:
                        with self.subTest(arm=arm):
                            server.tools.clear()
                            row = m.cell(task, arm, image, lambda _: None)
                            structured = arm == 'amox_structured'
                            requests = 4 if structured else 2
                            self.assertEqual(server.tools, [m.tools_for(arm)] * requests)
                            self.assertEqual((row['score'], row['requests'], row['totalTokens']), (0, requests, 12 * requests))
                            if arm in m.PAIRED_ARMS:
                                self.assertEqual(row['provider_tools'], server.tools[0])
                                self.assertEqual((row['inspect_calls'], row['submit_calls'], row['context_edits']),
                                                 (int(structured),) * 3)
                    if arms == m.PAIRED_ARMS:
                        return
                    class ShortTrial(m.tb.Trial):
                        def __enter__(self):
                            trial = super().__enter__()
                            trial.timeout = 6
                            return trial
                    server.tools.clear()
                    server.command = 'sleep 30'
                    with patch.object(m.tb, 'Trial', ShortTrial):
                        row = m.cell(task, 'native', image, lambda _: None)
                    self.assertTrue(row['timed_out'])
                    self.assertEqual(row['requests'], 1)
            finally:
                server.shutdown()


if __name__ == '__main__':
    unittest.main()
