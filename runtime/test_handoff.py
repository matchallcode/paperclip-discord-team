from pathlib import Path
import os
import stat
import sys
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from handoff import write_handoff

SESSION = '00000000-0000-4000-8000-000000000123'
THREAD = '1000000000000000001'


class Handoff(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.project = self.root / "project ' $(touch danger)"
        self.project.mkdir()
        self.dir = self.root / 'handoffs' / THREAD

    def create(self, role='codex', uuid=SESSION, thread=THREAD):
        write_handoff(self.root, self.project, role, uuid, 'demo', 'prompt_private',
                      'answer_private', thread)

    def test_launchers_do_not_send_or_embed_raw_messages(self):
        with patch.dict(os.environ, {'PDT_CODEX_BIN':'/demo binary', 'PDT_AGY_BIN':'/demo binary'}):
            for role in ('antigravity', 'codex'):
                self.create(role)
                self.create(role)
        self.assertEqual(len(list(self.dir.iterdir())), 7)
        for file in self.dir.iterdir():
            text=file.read_text()
            self.assertNotIn('_private',text)
            self.assertIn(SESSION,text)
            self.assertEqual(stat.S_IMODE(file.stat().st_mode),0o700)
            subprocess.run(['/bin/bash','-n',str(file)],check=True)
        codex=(self.dir/'codex-desktop.command').read_text()
        self.assertIn('codex://threads/'+SESSION,codex)
        agy=(self.dir/'antigravity-desktop.command').read_text()
        self.assertIn('/usr/bin/pbcopy',agy)
        self.assertNotIn('prompt=',agy)
        self.assertIn('--conversation '+SESSION,(self.dir/'antigravity-resume.command').read_text())
        self.assertIn('resume --include-non-interactive '+SESSION,(self.dir/'codex-resume.command').read_text())

    def test_invalid_scope_and_link(self):
        for args in ({'uuid':'bad; bad'}, {'thread':'../abc'}, {'role':'other'}):
            with self.assertRaises(ValueError):
                self.create(**args)
        (self.root / 'handoffs').symlink_to(self.project)
        with self.assertRaises(PermissionError):
            self.create()

    @unittest.skipUnless(sys.platform == 'darwin', 'Mac launchers require BSD stat')
    def test_hub_only_runs_upstream_locally_and_checks_workspace(self):
        fake = self.root / 'fake agy'
        fake.write_text('#!/bin/bash\nprintf "%s" "$*"\n')
        fake.chmod(0o700)
        with patch.dict(os.environ, {'PDT_AGY_BIN': str(fake)}):
            self.create('antigravity')
        args = [str(self.dir/'antigravity-hub.command')]
        text=Path(args[0]).read_text()
        self.assertIn('agy_hub.py', text)
        self.assertIn(SESSION + ' ' + THREAD + ' local', text)
        self.assertNotIn('http://', text)
        # Never print the access URL when logs are redirected.
        out = subprocess.run(args, capture_output=True, text=True)
        self.assertNotEqual(out.returncode, 0)
        self.assertNotIn('#', out.stdout)
        self.project.rename(self.root / 'moved')
        self.project.mkdir()
        self.assertNotEqual(subprocess.run(args, capture_output=True).returncode, 0)

    def test_live_handoff_includes_only_safe_metadata(self):
        from handoff import _context
        (self.project/'safe.py').touch()
        (self.project/'.env').touch()
        (self.project/'api_token.key').touch()
        outside = self.root/'outside.py'
        outside.touch()
        (self.project/'linked.py').symlink_to(outside)
        replay = [
            dict(sessionUpdate='agent_thought_chunk', content='private_marker'),
            dict(sessionUpdate='tool_call', status='completed', kind='execute', rawInput='private_marker'),
            dict(sessionUpdate='tool_call', status='completed', kind='edit', rawOutput='private_marker',
                 locations=[dict(path=str(p)) for p in self.project.iterdir()] + [dict(path=str(outside))])]
        with patch('agy_native.history', return_value=replay) as load:
            result = _context('/demo', self.project, SESSION, THREAD, [4, 1, 1])
        load.assert_called_once_with(self.project, SESSION, binary='/demo')
        for word in ('private_marker', '.env', 'api_token', 'linked', 'outside.py'):
            self.assertNotIn(word, result)
        self.assertIn('safe.py', result)
        self.assertIn('编辑 4 次', result)
        self.assertIn('编辑 1 次', result)

    def test_replay_failure_does_not_leak_error(self):
        from handoff import _context
        with patch('agy_native.history', side_effect=ValueError('private_marker')):
            result = _context('/demo', self.project, SESSION, THREAD, [0, 1, 1])
        self.assertNotIn('private_marker', result)
        self.assertIn('未能获取', result)

    def test_replay_scoped_to_exact_workspace(self):
        from agy_native import AgyError, replay_project
        with patch('agy_native._client') as client:
            rpc = client.return_value.__enter__.return_value.rpc
            init = dict(protocolVersion=1, agentCapabilities={'loadSession': True})
            rpc.side_effect = [init, dict(sessions=[dict(sessionId=SESSION, cwd=str(self.root))])]
            with self.assertRaisesRegex(AgyError, 'session_not_in_project'):
                replay_project(self.project, SESSION, '/fake')
            self.assertEqual(rpc.call_count, 2)
            rpc.side_effect = [init, dict(sessions=[], nextCursor='b'),
                               dict(sessions=[dict(sessionId=SESSION, cwd=str(self.project))]), {}]
            replay_project(self.project, SESSION, '/fake')
            rpc.assert_called_with(4, 'session/load', sessionId=SESSION, cwd=str(self.project), mcpServers=[])

    def test_local_transcript_excludes_tools_private_and_sensitive_data(self):
        from sync_legacy import _transcript, _save
        def replay(cwd, session, binary, visible):
            visible('user_message_chunk', 'u', 'approved project. User request:\nhello')
            visible('agent_thought_chunk', 'private', 'private_marker')
            visible('tool_call', 'output', 'private_marker')
            visible('agent_message_chunk', 'a', str(self.project) + '/safe.py')
            visible('user_message_chunk', 'x', 'api_')
            visible('user_message_chunk', 'x', 'key=private_marker')
        with patch('agy_native.replay_project', side_effect=replay):
            text = _transcript(self.project, SESSION, '/fake')
        self.assertIn('hello', text)
        self.assertIn('./safe.py', text)
        self.assertNotIn('private_marker', text)
        self.assertNotIn('approved project', text)
        _save(self.root, 'file.txt', text)
        self.assertEqual(stat.S_IMODE((self.root / 'file.txt').stat().st_mode), 0o600)

    def test_bind_needs_consent_and_idle_scoped_thread(self):
        from handoff import resolve_session
        from sync_legacy import _bind, _identity
        import json, sqlite3
        self.create('antigravity')
        args = (self.root, self.project, THREAD, SESSION)
        new = SESSION[:-1] + '9'
        self.assertEqual(resolve_session(*args), SESSION)
        db = sqlite3.connect(self.root / 'discord.sqlite')
        self.addCleanup(db.close)
        db.execute('CREATE TABLE team_discussion(thread, state, payload, at)')
        payload = dict(local=dict(role='antigravity', pin=_identity(*args[1:])['pin'], session=SESSION))
        db.execute('INSERT INTO team_discussion VALUES (?, ?, ?, 1)', (THREAD, 'pending', json.dumps(payload)))
        db.commit()
        with patch('agy_native.replay_project') as replay:
            self.assertFalse(_bind(*args, new, '/fake', lambda: False))
            self.assertEqual(resolve_session(*args), SESSION)
            with self.assertRaisesRegex(ValueError, 'active_turn'):
                _bind(*args, new, '/fake', lambda: True)
            db.execute("UPDATE team_discussion SET state='done'")
            db.commit()
            self.assertTrue(_bind(*args, new, '/fake', lambda: True))
            replay.assert_called_with(self.project, new, '/fake')
        self.assertEqual(resolve_session(*args), new)
        self.assertEqual(resolve_session(*args[:3], new), new)
        with self.assertRaises(ValueError):
            resolve_session(self.root, self.root, THREAD, SESSION)
        path = self.dir / 'antigravity-binding.json'
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        path.chmod(0o644)
        with self.assertRaises(PermissionError):
            resolve_session(*args)
        path.unlink()
        path.symlink_to(self.root / 'discord.sqlite')
        with self.assertRaises(OSError):
            resolve_session(*args)

    def test_hub_link_only_targets_upstream_loopback_fragment_and_exact_id(self):
        from agy_hub import link
        line = '  Open in your browser:  http://localhost:45678/#auth=sample_1-abc\n'
        self.assertEqual(link(line,45678,SESSION),'http://localhost:45678/c/'+SESSION+'#auth=sample_1-abc')
        for bad in ('localhost.evil','127.0.0.1','localhost@evil'):
            self.assertIsNone(link(line.replace('localhost',bad),45678,SESSION))
        self.assertIsNone(link(line,45679,SESSION))
        self.assertIsNone(link(line.replace('#','?'),45678,SESSION))
        with self.assertRaises(ValueError):
            link(line,45678,SESSION+'/bad')

    def test_desktop_bind_requires_exact_user_confirmation_then_reuses_uuid(self):
        from sync_legacy import _bind, binding, _identity
        import json, sqlite3
        self.create('antigravity')
        args=(self.root,self.project,THREAD,SESSION)
        new=SESSION[:-1]+'9'
        marker='PDT-'+'f'*32
        db=sqlite3.connect(self.root/'discord.sqlite')
        self.addCleanup(db.close)
        db.execute('CREATE TABLE team_discussion(thread, state, payload, at)')
        payload=dict(local=dict(role='antigravity',pin=_identity(*args[1:])['pin'],session=SESSION))
        db.execute("INSERT INTO team_discussion VALUES (?, 'done', ?, 1)",(THREAD,json.dumps(payload)))
        db.commit()
        def replay(cwd,selected,binary,collect,desktop):
            self.assertTrue(desktop)
            self.assertEqual(selected,new)
            # Actual agy 1.6.4 user chunks have no ID, including earlier turns.
            collect('user_message_chunk',None,'previous request')
            collect('agent_message_chunk','step-1',marker)
            collect('user_message_chunk',None,marker[:4])
            collect('user_message_chunk',None,marker[4:])
            collect('agent_message_chunk','step-3','ack')
        with patch('agy_native.replay_project',side_effect=replay):
            with self.assertRaisesRegex(ValueError,'desktop_confirmation_missing'):
                _bind(*args,new,'/fake',lambda:True,marker='PDT-'+'0'*32)
            self.assertEqual(binding(*args),(SESSION,False))
            self.assertTrue(_bind(*args,new,'/fake',lambda:True,marker=marker))
        self.assertEqual(binding(*args),(new,True))
        # The very first launch after binding must already resolve to the App.
        from sync_legacy import _open_desktop
        with patch('sync_legacy.subprocess.run') as launch:
            with self.assertRaisesRegex(ValueError,'stale_handoff'):
                _open_desktop(*args)
            launch.assert_not_called()
            _open_desktop(self.root,self.project,THREAD,new)
            self.assertEqual(launch.call_args_list[0].kwargs['input'],new)
            self.assertEqual(launch.call_args_list[1].args[0],['/usr/bin/open','-W','-a','Antigravity'])
        for mode in ('desktop','hub','resume'):
            body=(self.dir/f'antigravity-{mode}.command').read_text()
            self.assertIn(new,body)
            self.assertNotIn('--conversation',body)
            self.assertNotIn(marker,body)

    def test_workspace_native_creation_is_explicit_then_automatic_for_same_thread(self):
        import json, workspace
        from execute import Stop
        from sync_legacy import _identity, binding, bind_created
        config = self.root/'projects.json'
        config.write_text(json.dumps({'demo':str(self.project)}))
        config.chmod(0o600)
        pin = _identity(self.project,THREAD,SESSION)['pin']
        local = dict(alias='demo',role='antigravity',pin=pin,session=None,network=True,prompt='ordinary')
        request = dict(thread=THREAD,local=local,models=dict(antigravity=dict(model='gemini-4-neon',effort='xhigh')))
        def run(cwd,prompt,choice,sid,event,**options):
            if 'on_created' in options:
                self.assertIsNone(sid)
                self.assertTrue(options['desktop'])
                self.assertTrue(prompt.endswith('User request:\nhello'))
                options['on_created'](SESSION)
            return SESSION,'ok'
        with patch.object(workspace,'ROOT',self.root), patch('agy_native.run',side_effect=run) as native:
            self.assertTrue(workspace.main(request)['ok'])
            self.assertNotIn('desktop',native.call_args.kwargs)
            local.update(session=SESSION,prompt='桌面原会话 hello')
            with self.assertRaises(Stop):
                workspace.main(request)  # never reinterpret an existing CLI ID
            local.update(session=None)
            self.assertTrue(workspace.main(request)['handoff'])
            self.assertEqual(binding(self.root,self.project,THREAD,SESSION),(SESSION,True))
            with self.assertRaises(ValueError):
                bind_created(self.root,self.project,THREAD,SESSION,pin)
            local.update(session=SESSION,prompt='continue')
            self.assertTrue(workspace.main(request)['ok'])
            self.assertTrue(native.call_args.kwargs['desktop'])
            self.assertNotIn('on_created',native.call_args.kwargs)

    def test_guard_covers_projects_sharing_the_native_app(self):
        from agy_native import desktop_guard, AgyError
        with desktop_guard(self.root):
            with self.assertRaisesRegex(AgyError, 'desktop_busy'):
                with desktop_guard(self.root):
                    self.fail('second desktop owner')
        with desktop_guard(self.root):
            pass

    def test_desktop_turn_requires_new_durable_matching_prompt_and_answer(self):
        import agy_native as a
        from contextlib import nullcontext
        choice = dict(model='gemini-4-neon', effort='xhigh')
        with patch.object(a,'desktop_guard',return_value=nullcontext()), \
             patch.object(a,'_binary',return_value='/fake'), patch.object(a,'_client') as client, \
             patch.object(a,'replay_project') as replay:
            writer=client.return_value.__enter__.return_value
            def old_turn(collect):
                collect('user_message_chunk',None,'question')
                collect('agent_message_chunk','step-1','answer')
            def turn(*args,**kwargs):
                old_turn(writer.visible)
                return SESSION,'answer'
            writer.turn.side_effect=turn
            def run():
                return a.run(self.project,'question',choice,SESSION,None,desktop=True)
            for prompt,answer in [(None,None),('different','answer'),('question','stale'),('question','answer')]:
                def read(cwd,sid,binary,collect,desktop):
                    self.assertTrue(desktop)
                    self.assertEqual((cwd,sid,binary),(self.project,SESSION,'/fake'))
                    self.assertEqual(client.return_value.__exit__.call_count,writer.turn.call_count)
                    old_turn(collect)
                    if prompt:
                        collect('user_message_chunk',None,'/plan')
                        collect('user_message_chunk',None,' '+prompt)
                        collect('agent_message_chunk','step-3',answer[:1])
                        collect('agent_message_chunk','step-3',answer[1:])
                replay.side_effect=read
                if (prompt,answer)==('question','answer'):
                    self.assertEqual(run(),(SESSION,'answer'))
                else:
                    with self.assertRaisesRegex(a.AgyError,'desktop_replay_unverified'):
                        run()
            replay.side_effect=a.AgyError('session_not_in_project')
            with self.assertRaisesRegex(a.AgyError,'desktop_replay_unverified'):
                run()
            self.assertEqual(writer.turn.call_count,5)  # no implicit prompt retry

    def test_running_app_blocks_desktop_writer_without_affecting_cli(self):
        import agy_native
        with patch('agy_native.sys.platform','darwin'), patch('agy_native.subprocess.run') as status:
            status.return_value.returncode=0
            with self.assertRaisesRegex(agy_native.AgyError,'close_antigravity_desktop'):
                with agy_native._client(self.project,SESSION,None,None,'/fake',desktop=True):
                    self.fail('desktop conflict')
