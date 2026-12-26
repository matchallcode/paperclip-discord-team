from io import BytesIO
import json
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch, Mock

import native_history as nh


SID = '00000000-0000-4000-8000-000000000007'
ROOT = Path.cwd().resolve()


def turn(prompt, **extra):
    items = [dict(type='userMessage',content=[dict(type='text',text=prompt)]),
             dict(type='reasoning',summary='ignored'),
             dict(type='commandExecution',command='hidden'),
             dict(type='agentMessage',phase='commentary',text='private'),
             dict(type='agentMessage',phase='final_answer',text='final')]
    return dict(id='turn', items=items, status='completed') | extra


def user(prompt, **extra):
    return dict(step_index=1, type='USER_INPUT', source='USER_EXPLICIT', status='DONE',
                content=f'<USER_REQUEST>\n{prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>private') | extra


def answer(**extra):
    return dict(type='PLANNER_RESPONSE', source='MODEL', status='DONE', content='visible',
                thinking='private') | extra


class TestNativeHistory(TestCase):
    def test_codex_after_link(self):
        turns = [turn('old'), turn(nh._OWNER+' including shared data'),
                 turn('interrupted',status='interrupted'), turn('api_key=privateexample'),
                 turn('manual'), turn(nh._OWNER+' another copy')]
        with patch.object(nh, '_thread', return_value=turns):
            history = nh.read(ROOT,'codex',SID)
            self.assertEqual(history, nh.read(ROOT,'codex',SID))
        self.assertEqual(len(history),1)
        self.assertEqual(history[0]['request'],'manual')
        self.assertEqual(history[0]['answer'],'final')

    def test_codex_scope_checked_before_turns(self):
        server = Mock()
        server.stdout = iter([b'{"id":1,"result":{}}\n',
                              json.dumps(dict(id=2,result=dict(thread=dict(id=SID,cwd='/elsewhere'))))])
        server.stdin = BytesIO()
        with patch.object(nh.subprocess,'Popen') as popen, patch.object(nh.codex_native,'_DEFAULT','/bin/sh'):
            popen.return_value.__enter__.return_value = server
            with self.assertRaisesRegex(ValueError, 'native_thread_scope'):
                nh.read(ROOT,'codex',SID)
        self.assertNotIn(b'"includeTurns": true',server.stdin.getvalue())

    def test_ambiguous_and_private_exchanges_skipped(self):
        multimodal = turn('attachment')
        multimodal['items'][0]['content'].append(dict(type='image'))
        duplicate = turn('extra')
        duplicate['items'].append(duplicate['items'][-1])
        secret = turn('private')
        secret['items'][-1]['text']='Bearer confidential'
        with patch.object(nh, '_thread', return_value=[turn(nh._OWNER), multimodal,duplicate,secret]):
            self.assertEqual(nh.read(ROOT,'codex',SID),[])

    def test_desktop_after_link(self):
        marker = user('PDT24-'+'a'*32+'\nbridge', truncated_fields=['content'])
        rows = [user('old'),answer(),marker,answer(),user('unfinished'),answer(tool_calls=['cmd']),
                user('manual'),answer(tool_calls=['cmd']),dict(type='GENERIC'),answer(),
                user('partial'),answer(truncated_fields=['content']),marker,answer(),user('pending')]
        f = BytesIO(b''.join((json.dumps(x)+'\n').encode() for x in rows))
        with patch.object(nh.desktop_sidecar,'project') as check, patch.object(nh.transcript,'_open',return_value=f):
            history = nh.read(ROOT,'antigravity',SID)
        check.assert_called_once_with(SID,ROOT)
        self.assertEqual(len(history),1)
        self.assertEqual(history[0]['request'],'manual')
        self.assertEqual(history[0]['answer'],'visible')

    def test_desktop_mismatch_never_opens_file(self):
        with patch.object(nh.desktop_sidecar,'project',side_effect=ValueError), patch.object(nh.transcript,'_open') as log:
            with self.assertRaises(ValueError):
                nh.read(ROOT,'antigravity',SID)
            log.assert_not_called()

    def test_native_app_delegation_only_shares_final(self):
        delegated=turn('manual')
        delegated['items'][0]=dict(type='functionCallOutput',namespace='codex_app',
                                   name='send_message_to_thread',kind='delegation',output='hidden')
        with patch.object(nh,'_thread',return_value=[turn(nh._OWNER),delegated]):
            answer=nh.read(ROOT,'codex',SID)
            self.assertEqual(answer[0]['answer'],'final')
            self.assertNotIn('hidden',str(answer))
