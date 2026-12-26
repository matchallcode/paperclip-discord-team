import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import desktop_transcript as dt
from native_activity import Budget, NativeTimer, IDLE, TOTAL


class ActivityTests(unittest.TestCase):
    @patch('native_activity.time.monotonic')
    def test_progress_and_hard_limit(self, clock):
        clock.return_value = 0
        budget = Budget()
        clock.return_value = 1900
        self.assertTrue(budget.live(lambda:False))
        budget.touch()
        clock.return_value = IDLE+10
        self.assertTrue(budget.live(lambda:False))
        clock.return_value = 1900+IDLE
        self.assertTrue(budget.live(lambda:True))
        clock.return_value += IDLE
        self.assertFalse(budget.live(lambda:False))
        clock.return_value = TOTAL
        budget.touch()
        self.assertFalse(budget.live(lambda:True))

    def test_idle_expiry_is_reported(self):
        child=Mock()
        child.poll.return_value=None
        timer=NativeTimer(child)
        timer.budget=Budget(0,10)
        with patch.object(timer.done,'wait',return_value=False):
            timer.run()
        child.kill.assert_called_once()
        with self.assertRaisesRegex(TimeoutError,'native_activity_timeout'):
            timer.cancel()

    def test_shell_liveness_and_completion_do_not_keep_other_turns_alive(self):
        with tempfile.TemporaryDirectory() as tmp, subprocess.Popen(
                ['/bin/sh','-c','/bin/sleep 5 & echo ready; wait'],start_new_session=True,
                stdout=subprocess.PIPE) as child:
            try:
                self.assertEqual(child.stdout.readline(),b'ready\n')
                timer=NativeTimer(child)
                item=dict(type='commandExecution',id='a')
                timer.touch(dict(method='item/started',params=dict(item=item)))
                self.assertTrue(timer.active())
                timer.touch(dict(method='item/completed',params=dict(item=item)))
                self.assertFalse(timer.active())
                receipt=Path(tmp)/'test.json'
                path=receipt.with_suffix(f'.{child.pid}.active')
                path.write_text(json.dumps({'pid':child.pid}))
                path.chmod(0o600)
                self.assertTrue(dt._live_command(receipt))
                self.assertFalse(dt._live_command(Path(tmp)/'other.json'))
                path.write_text(json.dumps({'pid':1}))
                self.assertFalse(dt._live_command(receipt))
            finally:
                if child.poll() is None:os.killpg(child.pid,15)

    def test_acp_lease_ends_on_completion(self):
        child=Mock()
        timer=NativeTimer(child)
        for phase in ('in_progress','completed'):
            update=dict(sessionUpdate='tool_call_update',name='run_command',toolCallId='job',status=phase)
            timer.touch(dict(method='session/update',params=dict(update=update)))
            self.assertEqual(bool(timer.commands),phase=='in_progress')
