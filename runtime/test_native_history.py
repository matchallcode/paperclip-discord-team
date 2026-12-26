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

    def test_codex_steering_links_but_never_exports_bridge_turn(self):
        bridge=turn(nh._OWNER+' including private reference')
        bridge['items'].insert(-1,turn('steer bridge')['items'][0])
        manual=turn('manual')
        manual['items'].insert(-1,turn('steer manual')['items'][0])
        with patch.object(nh,'_thread',return_value=[turn('before'),bridge,manual,turn('next',id='2')]):
            rows=nh.read(ROOT,'codex',SID)
            self.assertEqual([r['request'] for r in rows],['manual\nsteer manual','next'])
            self.assertNotIn('bridge',str(rows))
            self.assertNotIn('private',str(rows))

    def test_codex_steering_never_leaks_filtered_or_misattributed_inputs(self):
        spoof=turn('before')
        spoof['items'].insert(-1,turn(nh._OWNER)['items'][0])
        rows=[spoof,turn('still before'),turn(nh._OWNER)]
        for extra in ('api_key=privateexample','PDT linked project reference','late'):
            manual=turn('manual')
            manual['items'].insert(len(manual['items']) if extra=='late' else -1,
                                   turn(extra)['items'][0])
            rows.append(manual)
        with patch.object(nh,'_thread',return_value=rows):
            self.assertEqual(nh.read(ROOT,'codex',SID),[])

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


class TestNativeAttachments(TestCase):
    def setUp(self):
        from tempfile import TemporaryDirectory
        import base64
        self.tmp=TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name).resolve()
        self.file=self.root/'readme.md'
        self.file.write_text('project overview')
        self.png=self.root/'Chart 1.png'
        self.png.write_bytes(base64.b64decode(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='))

    def codex(self,*parts):
        entry=turn('review')
        entry['items'][0]['content'].extend(parts)
        with patch.object(nh,'_thread',return_value=[turn(nh._OWNER),entry]):
            return nh.read(self.root,'codex',SID)

    def test_native_file_mention_and_local_image(self):
        for image in (dict(type='localImage',path=str(self.png)),dict(type='image',url=self.png.as_uri())):
            result=self.codex(dict(type='mention',name='readme',path=str(self.file)),image)
            self.assertNotIn(str(self.root),str(result))
            self.assertNotIn('project overview',str(result))
            text,picture=result[0]['attachments']
            self.assertEqual((text['kind'],text['path']),('text','readme.md'))
            self.assertEqual(picture,dict(path=self.png.name,bytes=self.png.stat().st_size,kind='image',
                                          sha256=nh.hashlib.sha256(self.png.read_bytes()).hexdigest()))

    def test_desktop_only_explicit_user_files(self):
        marker=user('PDT24-'+'a'*32+'\nbridge')
        rows=[user('old',attachments=[str(self.file)]),answer(),marker,answer(),
              user('Check [doc](readme.md)',attachments=[dict(path=str(self.png))]),
              answer(content='[hidden](unrelated.md)')]
        f=BytesIO(b''.join((json.dumps(x)+'\n').encode() for x in rows))
        with patch.object(nh.desktop_sidecar,'project'),patch.object(nh.transcript,'_open',return_value=f):
            records=nh.read(self.root,'antigravity',SID)
        self.assertEqual(len(records),1)
        self.assertEqual([item['path'] for item in records[0]['attachments']],[self.png.name,self.file.name])

    def test_reject_redirects_and_sensitive_paths(self):
        import os
        (self.root/'other').symlink_to(self.root)
        (self.root/'internal.md').symlink_to(self.file)
        (self.root/'private.txt').write_text('not for sharing')
        (self.root/'notes.txt').write_text('secret=abcdefg')
        (self.root/'api-key.txt').write_text('unsafe')
        (self.root/'bogus.png').write_text('fake')
        (self.root/'oversize.txt').write_bytes(b'x'*(256*1024+1))
        for name in ('./other/readme.md','internal.md','../readme.md','/etc/hosts','file://other/readme.md',
                     'private.txt','notes.txt','api-key.txt','bogus.png'):
            with self.subTest(name=name):
                self.assertEqual(self.codex(dict(type='mention',path=name)),[])
        result=self.codex(dict(type='mention',path='oversize.txt'))
        self.assertEqual(result[0]['attachments'][0]['status'],'unavailable')
        os.link(self.file,self.root/'copy.md')
        self.assertEqual(self.codex(dict(type='mention',path=self.file.name)),[])

    def test_no_remote_data_or_excess_attachments(self):
        for image in (dict(type='image',url='https://example.invalid/chart.png'),
                      dict(type='image',fileId='unresolved'),dict(type='image',url='data:image/png;base64,AA'),
                      dict(type='localImage',path=self.file.name)):
            self.assertEqual(self.codex(image),[])
        self.assertEqual(self.codex(*[dict(type='localImage',path=self.png.name)]*5),[])
        with self.assertRaises(ValueError):
            nh._attachment(self.root,self.png.name,True,[1])
