"""Boot checks use offline evidence only in CI."""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import recovery_check as rc


class RecoveryChecks(unittest.TestCase):
    def setUp(self):
        self.last = dict(prefix='test', boot='a'*24, boot_time=100, checked=150, services={'bridge': {}}, ready=True)
        self.now = dict(self.last, boot='b'*24, boot_time=200, checked=300)

    def test_service_restart_does_not_count_as_new_boot(self):
        self.assertEqual(rc.compare(self.last, dict(self.last, checked=999)), 'same_boot')

    def test_requires_later_boot_and_all_services(self):
        self.assertEqual(rc.compare(self.last, self.now), 'ready_after_boot')
        self.assertEqual(rc.compare(self.last, dict(self.now, ready=False)), 'unready_after_boot')
        self.assertEqual(rc.compare(self.last, dict(self.now, boot_time=130)), 'inconsistent_time')
        for change in [dict(prefix='other'), dict(services={}), dict(boot=None), dict(checked=9000)]:
            with self.assertRaises(ValueError):
                rc.compare(dict(self.last, **change), self.now)

    def test_current_marker_required(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / 'log'
            ok = b'Discord bridge started with team discussion.\n'
            path.write_bytes(ok)
            os.utime(path, (100, 100))
            self.assertFalse(rc.marker(path, 200))
            self.assertTrue(rc.marker(path, 50))
            for latest in [b'Discord bridge started without Muse.', b'paperclip verified',
                           b'{"event":"startup_recovery_complete"}', b'Discord bridge initialization failed.']:
                path.write_bytes(ok + latest)
                self.assertFalse(rc.marker(path, 50))

    @patch.object(rc.http.client, 'HTTPConnection')
    def test_http_checks_are_local_and_fail_closed(self, conn):
        response = conn.return_value.getresponse.return_value
        response.status = 200
        response.read.return_value = json.dumps(dict(status=200, readyConnections=0)).encode()
        self.assertFalse(rc.local_health('musetunnel', 43124))
        conn.assert_called_once_with('127.0.0.1', 43124, timeout=2)
        response.read.return_value = b'{"status":200,"readyConnections":2}'
        self.assertTrue(rc.local_health('musetunnel', 43124))
        response.status = 302
        self.assertFalse(rc.local_health('musetunnel', 43124))
        response.status = 200
        response.read.return_value = b'{"status":"ok"}'
        self.assertTrue(rc.local_health('paperclip', 43121))

    @patch.object(rc, 'query', side_effect=['8bf31387-4694-4b0d-8a96-431891c40375', '{ sec = 100, usec = 42 }'])
    @patch.object(rc, 'check_service')
    def test_missing_job_never_discloses_launch_context(self, check, query):
        check.side_effect = [FileNotFoundError('private_marker')] + [dict(ready=True)]*(len(rc.PORTS)-1)
        result = rc.snapshot('test')
        self.assertFalse(result['ready'])
        self.assertNotIn('private_marker', json.dumps(result))
        self.assertEqual(len(result['services']), len(rc.PORTS))
