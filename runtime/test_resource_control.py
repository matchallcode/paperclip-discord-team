"""No active service is queried or changed by these tests."""
from pathlib import Path
import gzip
import os
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import full_suite
import resource_snapshot
import rotate_logs


class Resources(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name).resolve()
        self.log=self.root/'server.log'
        self.log.write_bytes(b'first line\n'*20)
        limit=patch.object(rotate_logs,'THRESHOLD',64)
        limit.start()
        self.addCleanup(limit.stop)

    def test_slot_held_across_phases_and_released_on_exception(self):
        slot=full_suite.build_slot
        def phase(*args,**kwargs):
            with self.assertRaisesRegex(full_suite.SuiteFailure,'suite_slot_timeout'):
                with slot(wait=0,directory=self.root):
                    self.fail('entered busy slot')
            if kwargs.get('offset'):
                raise RuntimeError()
        with patch.object(full_suite,'build_slot',side_effect=lambda:slot(directory=self.root)), \
             patch.object(full_suite,'_phase',side_effect=phase) as run:
            with self.assertRaises(RuntimeError):
                full_suite.verify(self.root,[['true']],[['true']])
            self.assertEqual(run.call_count,2)
        with slot(wait=0,directory=self.root):
            pass

    def test_concurrent_process_exits_and_releases_slot(self):
        code="""import sys,fcntl,os
fd=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY)
fcntl.flock(fd,fcntl.LOCK_EX)
print('locked',flush=True)
sys.stdin.read()
"""
        with subprocess.Popen([sys.executable,'-B','-c',code,str(self.root)],stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE) as proc:
            try:
                self.assertEqual(proc.stdout.readline(),b'locked\n')
                with self.assertRaisesRegex(full_suite.SuiteFailure,'suite_slot_timeout'):
                    with full_suite.build_slot(wait=0.01,directory=self.root):
                        self.fail('entered busy slot')
            finally:
                proc.kill()
        with full_suite.build_slot(wait=0,directory=self.root):
            pass

    @patch('rotate_logs.idle',return_value=True)
    def test_archive_preserves_history(self,idle):
        old=self.root/'server.log.123.gz'
        old.write_bytes(b'old')
        contents=self.log.read_bytes()
        self.assertEqual(rotate_logs.rotate(self.root),'eligible')
        self.assertEqual(self.log.read_bytes(),contents)
        self.assertEqual(rotate_logs.rotate(self.root,True),'archived')
        self.assertFalse(self.log.exists())
        self.assertEqual(old.read_bytes(),b'old')
        archive,=set(self.root.glob('*.gz'))-{old}
        self.assertEqual(archive.stat().st_mode&0o777,0o600)
        self.assertEqual(gzip.decompress(archive.read_bytes()),contents)

    @patch('rotate_logs.idle',side_effect=[True,False])
    def test_racing_restart(self,idle):
        self.assertEqual(rotate_logs.rotate(self.root,True),'changed')
        self.assertEqual(list(self.root.iterdir()),[self.log])

    @unittest.skipUnless(sys.platform=='darwin','macOS lsof')
    def test_mac_lsof(self):
        with self.log.open('ab'):
            self.assertEqual(rotate_logs.rotate(self.root,True),'busy_or_unknown')
        self.assertEqual(rotate_logs.rotate(self.root),'eligible')

    def test_unsafe(self):
        raw=self.log.rename(self.root/'target')
        self.log.symlink_to(raw)
        self.assertEqual(rotate_logs.rotate(self.root,True),'unsafe')
        self.log.unlink()
        os.link(raw,self.log)
        self.assertEqual(rotate_logs.rotate(self.root,True),'unsafe')

    @patch('resource_snapshot.read',side_effect=['pid = 12345','900','24 server.log'])
    def test_counters(self,read):
        stats=resource_snapshot.snapshot(self.root)
        self.assertEqual(stats['bridgeRssBytes'],900*1024)
        self.assertEqual(stats['allocatedBytes']['server.log'],24*1024)
        self.assertNotIn(str(self.root),str(stats))
