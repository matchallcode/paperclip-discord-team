import json
import os
from pathlib import Path
import shlex
import shutil
import signal
import sqlite3
import subprocess
from tempfile import TemporaryDirectory
import time
from unittest import TestCase
from unittest.mock import patch

import desktop_command as dc

SID = '00000000-0000-4000-8000-000000000003'
MARKER = 'PDT24-'+'a'*32
THREAD = '123456789012345678'


class DesktopCommand(TestCase):
    def setUp(self):
        temp = TemporaryDirectory(prefix='desktop command ')
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.cwd = self.base/'project'
        self.cwd.mkdir()
        for name in ['dev_env','desktop_command','desktop_transcript','sync_legacy','handoff','agy_native']:
            shutil.copyfile(Path(dc.__file__).with_name(name+'.py'),self.base/(name+'.py'))
        patcher = patch.multiple(dc.dt,_DB=self.base/'discord.sqlite',_STOPS=self.base/'desktop-stops')
        patcher.start()
        self.addCleanup(patcher.stop)
        self.receipt = dc.dt._receipt(SID,MARKER).with_suffix('.interrupted')
        self.db = sqlite3.connect(dc.dt._DB)
        self.addCleanup(self.db.close)
        self.db.execute('create table team_discussion(thread text,state text,payload text)')
        self.payload = dict(initiator='owner',development=dict(approvedBy='owner',status='executing',
                 authorization='owner-native',desktop=dict(sid=SID,marker=MARKER)),
                 local=dict(role='antigravity',ownerTools=True,pin=dc._identity(self.cwd,THREAD,SID)['pin']))
        self.db.execute("insert into team_discussion values (?,'running',?)",(THREAD,json.dumps(self.payload)))
        self.db.commit()

    def wrap(self,command,**args):
        event = dict(hookEventName='PreToolUse',cwd=str(self.cwd),
                     toolCall=dict(name='run_command',args=dict(CommandLine=command,**args)))
        with patch.object(dc,'__file__',str(self.base/'desktop_command.py')):
            return dc.hook(event,SID,MARKER)

    def test_scope(self):
        self.assertIsNone(self.wrap('true',IsDaemon='false'))
        self.assertIsNone(self.wrap(''))
        self.assertIsNone(self.wrap('true',Cwd='/elsewhere'))
        self.assertFalse(dc._running(SID,MARKER,self.base))
        self.assertFalse(dc._running(SID,MARKER[:-1]+'b',self.cwd))
        self.assertFalse(dc._running(SID[:-1]+'4',MARKER,self.cwd))
        self.db.execute("update team_discussion set payload=json_set(payload,'$.development.approvedBy','other')")
        self.db.commit()
        self.assertIsNone(self.wrap('true'))

    def test_preserves_quoting_permissions_and_exit(self):
        command = """printf '%s' "what's this?" && exit 7"""
        answer = self.wrap(command)
        self.assertEqual(set(answer),{'overwrite'})
        wrapper = answer['overwrite']['CommandLine']
        self.assertEqual(shlex.split(wrapper)[-1],command)
        result = subprocess.run(['/bin/zsh','-c',wrapper],cwd=self.cwd,capture_output=True,timeout=6)
        self.assertEqual(result.returncode,7,result.stderr)
        self.assertEqual(result.stdout,b"what's this?")
        self.assertFalse(self.receipt.exists())

    def test_delayed_approval_cannot_restart(self):
        cmd = self.wrap('touch should-not-run')['overwrite']['CommandLine']
        self.db.execute("update team_discussion set state='stopped'")
        self.db.commit()
        result = subprocess.run(shlex.split(cmd),cwd=self.cwd,timeout=6)
        self.assertEqual(result.returncode,125)
        self.assertFalse((self.cwd/'should-not-run').exists())

    def test_interrupt_owned_group(self):
        cmd = self.wrap("trap '' TERM; echo $$ > child; sleep 12; touch late")['overwrite']['CommandLine']
        proc = subprocess.Popen(shlex.split(cmd),cwd=self.cwd)
        try:
            until = time.monotonic()+4
            while not (self.cwd/'child').exists() and time.monotonic()<until:
                time.sleep(.05)
            pid = int((self.cwd/'child').read_text())
            self.assertEqual(os.getpgid(pid),pid)
            self.db.execute("update team_discussion set state='stopped',payload=json_set(payload,'$.stopMessage','123')")
            self.db.commit()
            self.assertEqual(proc.wait(timeout=4),130)
            receipt = json.loads(self.receipt.read_bytes())
            self.assertEqual(receipt['pid'],pid)
            self.assertEqual(receipt['exitCode'],-signal.SIGKILL)
            self.assertGreaterEqual(receipt['endedAt'],receipt['startedAt'])
            self.assertEqual(self.receipt.stat().st_mode&0o777,0o600)
            with self.assertRaises(ProcessLookupError):
                os.kill(pid,0)
            self.assertFalse((self.cwd/'late').exists())
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=4)

    def test_real_subdirectories_and_approval_race(self):
        target = self.cwd/'sub dir'
        target.mkdir()
        (self.cwd/'escape').symlink_to(self.base)
        self.assertFalse(self.wrap('true',Cwd='escape'))
        self.assertFalse(self.wrap('true',Cwd='..'))
        for path in ['sub dir',str(target)]:
            wrapper = self.wrap('pwd',Cwd=path)['overwrite']['CommandLine']
            self.assertEqual(subprocess.check_output(shlex.split(wrapper),cwd=target,timeout=4).decode().strip(),str(target))
        target.rename(self.cwd/'original')
        target.mkdir()
        self.assertEqual(subprocess.run(shlex.split(wrapper),cwd=target,timeout=4).returncode,125)

    def start(self,command,**args):
        target = self.cwd / args.get('Cwd','.')
        wrapped = self.wrap(command,**args)['overwrite']
        self.assertEqual(list(wrapped),['CommandLine'])
        proc = subprocess.Popen(shlex.split(wrapped['CommandLine']),cwd=target)
        def cleanup():
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=4)
        self.addCleanup(cleanup)
        until = time.monotonic()+4
        while not (target/'ready').exists() and time.monotonic()<until:
            time.sleep(.025)
        self.assertTrue((target/'ready').exists())
        return proc

    def stop_registered(self,proc):
        self.db.execute("update team_discussion set state='stopped',payload=json_set(payload,'$.stopMessage','123')")
        self.db.commit()
        self.assertEqual(proc.wait(timeout=4),130)
        self.assertEqual(list(self.receipt.parent.glob('*.active')),[])
        return json.loads(self.receipt.read_bytes())

    def test_daemon_subdir_handles_normal_term_and_keeps_unrelated_service(self):
        other = subprocess.Popen(['/bin/sleep','10'],start_new_session=True)
        self.addCleanup(other.wait,timeout=4)
        self.addCleanup(other.terminate)
        (self.cwd/'src').mkdir()
        proc = self.start('touch ready; exec /bin/sleep 10',IsDaemon=True,Cwd='src')
        receipt = self.stop_registered(proc)
        self.assertEqual(receipt['exitCode'],-signal.SIGTERM)
        self.assertIsNone(other.poll())

    def test_term_ignoring_grandchild_dies_even_after_shell_exits(self):
        inner = "trap '' TERM; echo $$ > ready; exec /bin/sleep 10"
        proc = self.start('/bin/zsh -c '+shlex.quote(inner)+' & wait',IsDaemon=True)
        pid = int((self.cwd/'ready').read_text())
        group = os.getpgid(pid)
        self.assertNotEqual(group,pid)
        self.assertEqual(self.stop_registered(proc)['pid'],group)
        until = time.monotonic()+1
        while time.monotonic()<until:
            try:
                os.getpgid(pid)
            except ProcessLookupError:
                return
            time.sleep(.02)
        self.fail('orphaned background command')

    def test_background_without_wait_keeps_stop_after_shell_exit(self):
        proc = self.start("trap '' TERM; /bin/sleep 8 </dev/null >/dev/null 2>&1 & echo $! > ready; exit 7")
        pid = int((self.cwd/'ready').read_text())
        self.assertEqual(proc.wait(timeout=3),7)
        group = os.getpgid(pid)
        self.assertNotEqual(pid,group)
        self.assertTrue(list(self.receipt.parent.glob('*.active')))
        self.db.execute("update team_discussion set state='stopped',payload=json_set(payload,'$.stopMessage','123')")
        self.db.commit()
        until = time.monotonic()+3
        while time.monotonic()<until:
            if self.receipt.exists() and not list(self.receipt.parent.glob('*.active')):
                try:
                    os.getpgid(pid)
                except ProcessLookupError:
                    break
            time.sleep(.025)
        else:
            self.fail('background process escaped cancellation after shell exited')
        self.assertEqual(json.loads(self.receipt.read_text())['pid'],group)

    def test_done_turn_releases_background_without_wait(self):
        proc = self.start('(sleep 3; touch done) </dev/null >/dev/null 2>&1 & echo $! > ready')
        self.assertEqual(proc.wait(timeout=2),0)
        self.db.execute("update team_discussion set state='done'")
        self.db.commit()
        until = time.monotonic()+5
        while time.monotonic()<until and not (self.cwd/'done').exists():
            time.sleep(.05)
        self.assertTrue((self.cwd/'done').exists())
        self.assertFalse(list(self.receipt.parent.glob('*.active')))
        self.assertFalse(self.receipt.exists())

    def test_successful_turn_does_not_stop_service(self):
        proc = self.start('touch ready; sleep 3; echo ok > done',IsDaemon=True)
        self.db.execute("update team_discussion set state='done'")
        self.db.commit()
        self.assertTrue(dc._finished(SID,MARKER))
        self.assertFalse(dc._finished(SID,MARKER[:-1]+'c'))
        self.assertEqual(proc.wait(timeout=6),0)
        self.assertTrue((self.cwd/'done').exists())
        self.assertFalse(self.receipt.exists())
