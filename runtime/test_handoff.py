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
        self.assertEqual(len(list(self.dir.iterdir())), 5)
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
        out = subprocess.run(args, capture_output=True, text=True, check=True)
        self.assertEqual(out.stdout.splitlines()[-1], '--hub')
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
