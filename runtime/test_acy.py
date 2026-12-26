"""Offline fixtures for agy acp stdio v1."""
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
import uuid

from agy_native import _ACP, _decide, AgyError


SID = str(uuid.uuid4())
CWD = Path.cwd().resolve()
MODEL = 'gemini-4-neon-xhigh'
OPTIONS = [{'kind': 'allow_always', 'optionId': 'permanent'},
           {'kind': 'reject_once', 'optionId': 'deny'},
           {'kind': 'allow_once', 'optionId': 'once'}]
RUN = dict(name='run_command', kind='execute', toolCallId='call-01',
           rawInput={'CommandLine': 'python3 -B -m unittest test_calc'})


def permission(tool=RUN, sid=SID):
    return dict(id='ask-01', method='session/request_permission',
                params=dict(toolCall=tool, options=OPTIONS, sessionId=sid))


def update(label, **extra):
    return dict(method='session/update',
                params=dict(sessionId=SID, update=dict(sessionUpdate=label, **extra)))


def stub(sid, events, ask, *turn):
    rows = [
        dict(id=1, result=dict(protocolVersion=1, agentCapabilities={'loadSession': True})),
        *([update('agent_message_chunk', content=dict(type='text', text='private replay')),
           update('tool_call', status='completed', locations=[dict(path='code.py', secret='raw')],
                  rawOutput='private output', **RUN)] if sid else []),
        dict(id=2, result=dict(sessionId=SID, modes={'availableModes':[{'id':'plan'},{'id':'accept-edits'}]}, models={'availableModels': [dict(modelId=MODEL)]})),
        dict(id=3, result={}), dict(id=4, result={}), *turn,
        dict(id=5, result=dict(stopReason='end_turn'))]
    data = b''.join(json.dumps(dict(row, jsonrpc='2.0')).encode() + b'\n' for row in rows)
    child = SimpleNamespace(stdout=io.BytesIO(data), stdin=io.BytesIO())
    return _ACP(child, CWD, sid, events.append, ask)


def sent(acp):
    return [json.loads(x) for x in acp.child.stdin.getvalue().splitlines()]


class TestAgy(unittest.TestCase):
    def test_resume_no_replayed_content_or_hidden_reasoning(self):
        events, asks = [], []
        client = stub(SID, events, lambda req: asks.append(req) or True,
                      update('agent_thought_chunk', content=dict(type='text', text='private')),
                      update('tool_call', status='pending', **RUN), permission(),
                      update('tool_call_update', status='completed', rawOutput={'exit_code': 0}, **RUN),
                      update('agent_message_chunk', messageId='a', content=dict(type='text', text='ok')),
                      update('agent_message_chunk', messageId='a', content=dict(type='text', text='!')))
        self.assertEqual(client.turn(MODEL, 'next'), (SID, 'ok!'))
        self.assertEqual(events, ['tool:run_command', 'command', 'test'])
        self.assertEqual(asks, [dict(kind='command', detail='python3 -B -m unittest test_calc')])
        self.assertEqual(client.actions, [dict(sessionUpdate='tool_call', status='completed',
                                               kind='execute', locations=[dict(path='code.py')])])
        msgs = sent(client)
        self.assertEqual(msgs[1]['method'], 'session/load')
        self.assertEqual(msgs[2]['params']['modeId'], 'default')
        self.assertEqual(msgs[3]['params']['modelId'], MODEL)
        self.assertEqual(msgs[-1]['result']['outcome']['optionId'], 'once')

    def test_explicit_reject_preserves_session(self):
        for ask in (None, lambda _: False, lambda _: 'true'):
            client = stub(None, [], ask, permission())
            with self.assertRaisesRegex(AgyError, 'permission_required') as err:
                client.turn(MODEL, 'new')
            self.assertEqual(err.exception.session, SID)
            self.assertEqual(sent(client)[1]['method'], 'session/new')
            self.assertEqual(sent(client)[-1]['result']['outcome']['optionId'], 'deny')

    def test_foreign_session_or_replayed_approval(self):
        calls = []
        client = stub(SID, [], calls.append, permission(sid=str(uuid.uuid4())))
        with self.assertRaisesRegex(AgyError, 'session_mismatch'):
            client.turn(MODEL, 'x')
        self.assertEqual(calls, [])
        client = stub(SID, [], calls.append, permission(), permission())
        with self.assertRaisesRegex(AgyError, 'permission_replay'):
            client.turn(MODEL, 'x')
        self.assertEqual(len(calls), 1)

    def test_invalid_permissions_fail_closed(self):
        calls = []
        for tool in (dict(RUN, args={'CommandLine': 'different'}),
                     dict(RUN, rawInput={'CommandLine': 'one\ntwo'}),
                     dict(RUN, rawInput={'CommandLine': 'ls', 'Cwd': '..'}),
                     dict(RUN, rawInput={'CommandLine': 'ls', 'Env': {'FOO': '1'}}),
                     dict(RUN, name='unknown'),
                     dict(kind='edit', name='write_file', rawInput={'Path': '../outside'})):
            self.assertFalse(_decide(CWD, permission(tool)['params'], calls.append)[1])
        for options in (OPTIONS[:2], OPTIONS + [OPTIONS[2]], [dict(x, optionId='same') for x in OPTIONS]):
            self.assertFalse(_decide(CWD, dict(permission()['params'], options=options), calls.append)[1])
        self.assertEqual(calls, [])

    def test_edits_never_leak_contents(self):
        tool = dict(kind='edit', name='write_file', rawInput={'Path': str(CWD / 'check.py'), 'Content': 'secret'})
        calls = []
        self.assertTrue(_decide(CWD, permission(tool)['params'], lambda req: calls.append(req) or True)[1])
        self.assertIn('check.py', calls[0]['detail'])
        self.assertNotIn('secret', calls[0]['detail'])
        self.assertNotIn(str(CWD), calls[0]['detail'])

    def test_approved_local_auto_mode_still_refuses_sandbox_escape(self):
        calls=[]
        cmd=dict(RUN,rawInput=dict(RUN['rawInput'],BypassSandbox=False))
        def approve(q):
            calls.append(q)
            return True
        client=stub(None, [], approve, permission(cmd),
                    update('agent_message_chunk',messageId='m',content=dict(type='text',text='ok')))
        self.assertEqual(client.turn(MODEL,'hello',network=True),(SID,'ok'))
        self.assertEqual(sent(client)[2]['params']['modeId'],'accept-edits')
        self.assertEqual(len(calls),1)
        for forbidden in (True, 0, None, 'false'):
            bypass=dict(RUN,rawInput=dict(RUN['rawInput'],BypassSandbox=forbidden))
            with self.assertRaisesRegex(AgyError,'permission_required'):
                stub(None,[],approve,permission(bypass)).turn(MODEL,'hello',network=True)
        self.assertEqual(len(calls),1)

    def test_never_auto_escalate_read_only_or_noninteractive_approval(self):
        from agy_native import run
        for options in (dict(network=True,read_only=True,permission=lambda _:True),
                        dict(network=True),dict(network=1,permission=lambda _:True)):
            with self.assertRaisesRegex(AgyError,'agy_network_scope'):
                run(CWD,'hi',{},None,None,**options)

    def test_network_profile_is_disposable_and_does_not_change_global_policy(self):
        import tempfile
        from unittest.mock import patch
        from agy_native import _network_profile
        with tempfile.TemporaryDirectory() as d, patch('agy_native.Path.home',return_value=Path(d).resolve()):
            base=Path.home()/'.gemini/antigravity-cli'
            base.mkdir(parents=True)
            settings=base/'settings.json'
            current=dict(permissions=dict(deny=['read_url(block.example)'],ask=['command(custom)'],
                                          allow=['command(other)']),toolPermission='strict',other='private')
            settings.write_text(json.dumps(current))
            with _network_profile(CWD) as name:
                profile=base/name
                data=json.loads((profile/'settings.json').read_text())
                self.assertEqual(data,dict(permissions=dict(deny=['read_url(block.example)'],
                    ask=['command(custom)'],allow=['read_url(*)','write_file('+str(CWD)+')']),toolPermission='strict'))
                self.assertEqual((profile/'settings.json').stat().st_mode&0o777,0o600)
            self.assertFalse(profile.exists())
            self.assertEqual(json.loads(settings.read_text()),current)
            settings.chmod(0o666)
            with self.assertRaisesRegex(AgyError,'agy_profile_scope'):
                with _network_profile(CWD):
                    self.fail('unsafe config')
