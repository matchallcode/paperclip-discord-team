"""Run using the same macOS sandbox as the two real authors."""
import sys
import tempfile
import unittest
from pathlib import Path
import duo

SRC = b'export const add = (a,b) => a+b'
TEST = b"""
import {test} from 'node:test'
import {equal} from 'node:assert/strict'
import {add} from '../src/add.js'
test('positive', () => equal(add(1, 2), 3))
test('zero', () => equal(add(0, 0), 0))
"""
PYTEST = b"""
import unittest
from add import add
class T(unittest.TestCase):
    def test_positive(self): self.assertEqual(add(1,2),3)
    def test_zero(self): self.assertEqual(add(0,0),0)
"""

@unittest.skipUnless(sys.platform=='darwin', 'Requires macOS Seatbelt')
class TestPairQuality(unittest.TestCase):
    def setUp(self):
        td=tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.root=Path(td.name)
        (self.root/'src').mkdir()
        (self.root/'tests').mkdir()
        (self.root/'src/add.js').write_bytes(SRC)
        (self.root/'tests/add.test.js').write_bytes(TEST)

    def verify(self):
        return duo.verify(self.root,'src/add.js','tests/add.test.js')['ok']

    def test_empty_or_independent(self):
        (self.root/'src/add.js').write_bytes(b'export function add(){return 0}')
        for body in (b'{}', b'add(1,2)', b'equal(1,1)', b'equal(add(1,2),3)'):
            suite=TEST.split(b"test('positive'")[0]+b"test('a',()=>"+body+b")\ntest('b',()=>"+body+b")"
            (self.root/'tests/add.test.js').write_bytes(suite)
            with self.subTest(body=body):
                self.assertFalse(self.verify())

    def test_nested_package_semantics(self):
        self.assertTrue(self.verify())
        (self.root/'package.json').write_text('{"type":"commonjs"}')
        self.assertFalse(self.verify())
        (self.root/'tests/package.json').write_text('{"type":"module"}')
        self.assertFalse(self.verify())
        (self.root/'src/package.json').write_text('{"type":"module"}')
        self.assertTrue(self.verify())
        (self.root/'tests/package.json').write_text('{')
        with self.assertRaisesRegex(duo.Stop,'invalid_package'):
            self.verify()

    def test_commonjs(self):
        (self.root/'package.json').write_text('{"type":"commonjs"}')
        (self.root/'src/add.js').write_bytes(b'exports.add=function(a,b){return a+b}')
        (self.root/'tests/add.test.js').write_bytes(b"""
const {test}=require('node:test'), {equal}=require('node:assert/strict')
const {add}=require('../src/add.js')
"""+TEST[TEST.index(b"test('positive'"):])
        self.assertTrue(self.verify())

    def test_python_assertions(self):
        def ok(suite):
            return duo.checked_run('src/add.py','tests/test_add.py',b'def add(a,b):return a+b',suite)['ok']
        self.assertTrue(ok(PYTEST))
        self.assertFalse(ok(PYTEST.replace(b'self.assertEqual(add(1,2),3)',b'add(1,2)')))
        self.assertFalse(ok(PYTEST.replace(b'self.assertEqual(add(0,0),0)',b'pass')))
