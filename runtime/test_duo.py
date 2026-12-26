"""Synthetic author outputs. Actual sandboxed Node and Python execution."""
import contextlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import duo

SRC='export function dbl(x:number){return x*2}'
TEST="""import {dbl} from '../lib/a.ts'
import {test} from 'node:test'
import {equal, throws} from 'node:assert'
test('a',()=>equal(dbl(2),4))
test('b',()=>equal(dbl(3),6))
"""

class DualTests(unittest.TestCase):
    def setUp(self):
        w=tempfile.TemporaryDirectory()
        self.addCleanup(w.cleanup)
        self.dir=Path(w.name)
        self.source='lib/a.ts'
        self.test='test/a.test.ts'

    def test_pair(self):
        (self.dir/'lib').mkdir()
        f=self.dir/self.source
        f.write_text('export function dbl(x:number){return 0}')
        f.chmod(0o700)
        def fake(role,prompt):
            self.assertIn('return 0',prompt) if '请根据' not in prompt else None
            return 'PASS 覆盖正常输入' if '请根据' in prompt else (SRC if role=='codex' else TEST)
        with patch.object(duo,'ask',fake),patch.object(duo,'emit') as notify:
            result=duo.develop(self.dir,'double any number','codex','antigravity',self.source,self.test)
        self.assertTrue(result['ok'])
        self.assertEqual(result['tests'],2)
        self.assertEqual(notify.call_count,6)
        self.assertEqual(result['digest'],duo.verify(self.dir,self.source,self.test)['digest'])
        self.assertEqual(f.stat().st_mode & 0o111,0o100)
        f.write_text(SRC.replace('*2','*3'))
        self.assertFalse(duo.verify(self.dir,self.source,self.test)['ok'])

    def test_denied_access(self):
        suite=TEST+"""
import fs from 'node:fs'
import {spawnSync} from 'node:child_process'
test('isolation',()=>{
  throws(()=>fs.readFileSync('/etc/hosts'))
  throws(()=>fs.writeFileSync('new.txt','not allowed'))
  equal(!!spawnSync('/usr/bin/git',['--version']).error,true)
  equal(process.env.GITHUB_TOKEN,undefined)
})
"""
        self.assertTrue(duo.checked_run(self.source,self.test,SRC.encode(),suite.encode())['ok'])

    def test_irrelevant_tests(self):
        suite=TEST.replace("import {dbl} from '../lib/a.ts'", SRC)
        self.assertFalse(duo.checked_run(self.source,self.test,SRC.encode(),suite.encode())['ok'])

    def test_python(self):
        impl=b'def dbl(x):return x*2'
        test=b"""import unittest
from a import dbl
class T(unittest.TestCase):
 def test_positive(self):self.assertEqual(dbl(2),4)
 def test_negative(self):self.assertEqual(dbl(-3),-6)
"""
        self.assertTrue(duo.checked_run('lib/a.py','test/test_a.py',impl,test)['ok'])

    def test_paths(self):
        (self.dir/'link').symlink_to(self.dir)
        for bad in ('link/a.ts','../b.ts','/a.ts','.git/a.ts','foo/.secrets.ts','a.json','node_modules/a.ts'):
            with self.assertRaises(duo.Stop):
                duo.locations(self.dir,bad,self.test)

if __name__=='__main__':
    unittest.main()
