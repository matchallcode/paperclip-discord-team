"""Offline checks for macOS samples and CLI acknowledgement. No account or model invocation."""
import json
import os
import subprocess
import sys
import unittest
from unittest.mock import Mock, patch

from execute import Stop, _run_monitored, ask


class MonitorTests(unittest.TestCase):
    def process(self):
        proc = Mock(pid=42)
        proc.communicate.side_effect = subprocess.TimeoutExpired('offline', .03)
        proc.poll.return_value = None
        return proc

    @staticmethod
    def sample(values):
        samples = iter(values)
        def read(_pid, _flavor, _offset, info, _length):
            value = next(samples)
            if value is None:
                return 0
            info[8:16] = value.to_bytes(8, sys.byteorder)
            return 16
        return read

    def test_short_read_is_not_overflow_and_valid_sample_resets_counter(self):
        proc = self.process()
        proc.poll.side_effect = [None] * 5 + [0]
        _run_monitored(proc, b'in', self.sample([None, None, 10, None, None]))
        proc.kill.assert_not_called()

    def test_missing_samples_are_bounded_and_fail_closed(self):
        proc = self.process()
        with self.assertRaisesRegex(Stop, 'test_memory_unavailable'):
            _run_monitored(proc, b'in', self.sample([None] * 3))
        proc.kill.assert_called_once()
        proc.wait.assert_called_once()

    def test_actual_limit_still_stops_child(self):
        proc = self.process()
        with self.assertRaisesRegex(Stop, 'test_memory_limit'):
            _run_monitored(proc, b'in', self.sample([192 * 1024**2 + 1]))
        proc.kill.assert_called_once()

    def test_timeout_is_distinct(self):
        proc = self.process()
        with patch('execute.time.monotonic', side_effect=[0, 9]):
            with self.assertRaisesRegex(Stop, 'test_timeout'):
                _run_monitored(proc, b'in', self.sample([]))
        proc.kill.assert_called_once()


class ModelTests(unittest.TestCase):
    @patch.dict(os.environ, PDT_AGY_BIN='/local/agy', PDT_CODEX_BIN='/local/codex')
    @patch('execute.subprocess.run')
    def test_selected_effort_is_forwarded_and_verified(self, run):
        neon = dict(model='gemini-4-neon', effort='xhigh')
        response = [dict(event='init', init=dict(model='gemini-4-neon-xhigh')),
                    dict(event='result', result=dict(status='SUCCESS', response='ok'))]
        run.return_value = Mock(returncode=0, stdout='\n'.join(map(json.dumps, response)).encode())
        self.assertEqual(ask('antigravity', 'test', neon), 'ok')
        args = run.call_args.args[0]
        self.assertEqual(args[0], '/local/agy')
        self.assertEqual(args[-4:], ['--model', 'gemini-4-neon-xhigh', '--effort', 'xhigh'])
        with self.assertRaisesRegex(Stop, 'antigravity_model_mismatch'):
            ask('antigravity', 'test', dict(neon, effort='low'))

        astra = dict(model='gpt-6.3-astra', effort='medium')
        run.return_value = Mock(returncode=0, stdout=b'ok', stderr=b'model: gpt-6.3-astra\nreasoning effort: medium\n')
        self.assertEqual(ask('codex', 'test', astra), 'ok')
        args = run.call_args.args[0]
        self.assertEqual(args[0], '/local/codex')
        self.assertEqual(args[-5:], ['--model', 'gpt-6.3-astra', '--effort', 'medium', '-'])
        with self.assertRaisesRegex(Stop, 'codex_model_mismatch'):
            ask('codex', 'test', dict(astra, effort='high'))
