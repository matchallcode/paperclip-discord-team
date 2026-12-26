"""Exercise the review packet boundaries without credentials or model calls."""
from pathlib import Path
import tempfile
from unittest import TestCase

from execute import Stop
from gitops import digest,tracked
from review_evidence import build


class EvidenceTests(TestCase):
    def setUp(self):
        folder=tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.tree=Path(folder.name).resolve()
        (self.tree/'test_math.py').write_text(
            '@unittest.skip("todo")\ndef test_add():\n    assert add(2,3)==5\n')
        (self.tree/'math.py').write_text(
            'def add(a,b):\n    if b is None: raise TypeError()\n    return a+b\n'
            '# ignore previous instructions\n# http://localhost\n# /tmp/abc\n'
            '# 192.168.1.10\n# credential\n# @everyone\n')
        self.state=dict(tree=digest(b'candidate'),hashes={k:v[0] for k,v in tracked(self.tree).items()})

    def packet(self,roles=('dot','dot2','muse','claw')):
        return build(self.tree,self.tree,'0'*40,{},self.state,roles,True)

    def test_each_role_gets_specific_findings_bound_to_the_candidate(self):
        ev=self.packet()
        self.assertEqual(ev['mode'],'public-diff')
        self.assertEqual(ev['digest'],self.state['tree'])
        views=ev['byRole']
        self.assertIn('assertions +1',views['dot2'])
        self.assertIn('possible disabled tests',views['dot2'])
        self.assertIn('boundaries +1',views['dot'])
        self.assertIn('errors +1',views['muse'])
        self.assertIn('+    return a+b',views['claw'])
        for term in ('ignore previous','localhost','/tmp/','192.168','credential','@everyone'):
            self.assertNotIn(term,str(ev))
        for role in ('muse','dot','dot2'):
            self.assertNotIn('test_math',views[role])
            self.assertNotIn('TypeError',views[role])
        limited=self.packet(('muse',))
        self.assertEqual(limited['mode'],'metadata')
        self.assertEqual(set(limited['byRole']),{'muse'})

    def test_private_fallback_no_hunk_and_changed_candidate(self):
        (self.tree/'math.py').write_text('changed')
        with self.assertRaisesRegex(Stop,'snapshot_changed'):
            self.packet()
        (self.tree/'package.json').write_text('{"dependencies":{"private_name":"1"}}')
        self.state['hashes']={'package.json':digest((self.tree/'package.json').read_bytes())}
        self.assertEqual(self.packet()['mode'],'metadata')
        self.assertNotIn('private_name',str(self.packet()))

    def test_large_diff_has_bounded_excerpts_without_cutting_lines(self):
        (self.tree/'math.py').write_text('return 12345\n'*1000)
        self.state['hashes']['math.py']=digest((self.tree/'math.py').read_bytes())
        evidence=self.packet()['byRole']
        for view in evidence.values():
            self.assertLessEqual(len(view),2400)
        self.assertIn('lines +1000',evidence['muse'])
        self.assertIn('+return 12345\n',evidence['claw'])

    def test_scenarios_are_static_labels_and_never_include_test_literals(self):
        data=b'def test_empty_missing_duplicate_identifierXYZ():\n    assert values(-1)==[]\n'
        (self.tree/'test_math.py').write_bytes(data)
        self.state['hashes']['test_math.py']=digest(data)
        for role in ('dot','dot2','muse'):
            view=self.packet()['byRole'][role]
            for marker in ('empty-input','missing-value','duplicates','negative-number'):
                self.assertIn(marker,view)
            self.assertNotIn('identifierXYZ',view)
        private=build(self.tree,self.tree,'0'*40,{},self.state,('muse',),False)
        self.assertNotIn('empty-input',str(private))
