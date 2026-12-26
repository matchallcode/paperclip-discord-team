"""Synthetic authors only. Real macOS Seatbelt and unittest subprocesses."""
import contextlib
import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest

from execute import Stop, generate, verify

APP = 'def double(x):\n    return x*2\n'
TEST = '''import unittest
from app import double
class T(unittest.TestCase):
    def test_zero(self):
        self.assertEqual(double(0),0)
    def test_neg(self):
        self.assertEqual(double(-2),-4)
'''
REQ = dict(session='offline',proposal='double(x)',developer='antigravity',tester='codex')


class ExecutorTests(unittest.TestCase):
    def test_sandbox(self):
        self.assertEqual(verify(APP, TEST), (True,2,[]))
        for src in ['import os','import socket','open("/etc/hosts")','import ctypes','import subprocess']:
            self.assertFalse(verify(src,TEST)[0])

    def test_no_false_positive(self):
        for t in ['', TEST.replace('double(-2)','-4'), TEST.replace('self.assertEqual','print'),
                  TEST.replace(',-4',',4'), TEST.replace('self.assertEqual(double(-2),-4)','self.skipTest("ignore")')]:
            try:
                self.assertFalse(verify(APP,t)[0])
            except Stop as exc:
                self.assertEqual(str(exc),'invalid_test_output')

    def test_repair_review_and_dedup(self):
        counts={'codex':0,'antigravity':0}
        def fixture(role,prompt):
            counts[role]+=1
            if '独立交叉审查' in prompt:
                return 'FIX 负数错误' if counts[role]==2 else 'PASS 边界覆盖完整'
            if role=='codex':
                return TEST
            return APP.replace('x*2','x') if counts[role]==1 else APP
        with tempfile.TemporaryDirectory() as wd,contextlib.redirect_stdout(io.StringIO()) as events:
            r=generate(REQ,Path(wd),fixture)
            self.assertTrue(r['ok'])
            self.assertEqual(r['digest'],hashlib.sha256(APP.encode()+b'\0'+TEST.encode()).hexdigest())
            report=json.loads((Path(r['path'])/'report.json').read_text())
            self.assertEqual(report['attempt'],2)
            self.assertEqual(len(events.getvalue().splitlines()),10)
            with self.assertRaisesRegex(Stop,'already_started'):
                generate(REQ,Path(wd),fixture)
            self.assertEqual(counts,{'codex':4,'antigravity':4})

    def test_rejected(self):
        with tempfile.TemporaryDirectory() as wd:
            with self.assertRaisesRegex(Stop,'invalid_inputs'):
                generate(dict(REQ,tester='antigravity'),Path(wd),None)
            with self.assertRaisesRegex(Stop,'invalid_inputs'):
                generate(dict(REQ,proposal='token=not-a-real-credential'),Path(wd),None)
            self.assertFalse(list(Path(wd).iterdir()))


if __name__=='__main__':
    unittest.main()
