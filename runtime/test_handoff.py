from pathlib import Path
import os
import stat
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
        self.assertEqual(len(list(self.dir.iterdir())), 4)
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
