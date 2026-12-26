import re
import unittest
from unittest.mock import Mock
from execute import Stop
from github_context import _pack, _usable
from pr_review import analyze


class Review(unittest.TestCase):
    def test_all_batches_and_synthesis(self):
        files,parts=_pack([dict(filename='src/'+'large-module/'*5+'main.py',status='added',
                                patch='+ok\n'*60000+'+last_line')],68000)
        self.assertEqual(files[0]['kind'],'text')
        self.assertGreater(len(parts),3)
        self.assertTrue(parts[-1].endswith('last_line'))
        snap=Mock(parts=parts,files=files,number=1,header='PR')
        def ask(prompt):
            tag=re.search(r'B(\d+)-[a-f0-9]{12}',prompt)
            if tag:return 'id',tag[0]+'\nnote '+tag[1]
            self.assertIn('note '+str(len(parts)),prompt)
            return 'final','summary'
        sid,report=analyze(snap,ask,Mock(),3)
        self.assertEqual(sid,'final')
        self.assertEqual(report.count('note '),len(parts))
        snap.validate.assert_called_once()

    def test_reject_partial_or_changed(self):
        snap=Mock(parts=['one'],files=[1],number=1,header='PR')
        ask=Mock(return_value=('id','summary'))
        with self.assertRaises(Stop):analyze(snap,ask,Mock())
        self.assertEqual(ask.call_count,2)
        snap.validate.side_effect=Stop('changed')
        with self.assertRaisesRegex(Stop,'changed'):
            analyze(snap,lambda p:('id',re.search('B1-[a-f0-9]{12}',p)[0]+'\nbody'),Mock())

    def test_unsafe_and_incomplete(self):
        self.assertFalse(_usable(dict(filename='a',patch='+one',additions=2)))
        files,parts=_pack([dict(filename='.env.local',status='added',patch='+not-shared')],68000)
        self.assertEqual(files[0]['kind'],'protected')
        self.assertNotIn('not-shared',parts[0])
