"""Exercise isolation, concurrent authors and review/repair without a network."""
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

import multiauthor as multi
from execute import Stop


class MultiAuthorTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.tree = Path(temp.name).resolve()
        self.assignments = {'codex': ['src/a.ts','tests/a.test.ts'],
                            'antigravity': ['lib/b.py','tests/test_b.py']}
        self.models = {role: {'model':role} for role in self.assignments}
        self.checks = {role:'criteria' for role in ('muse','claw','dot','dot2')}
        self.notes = []
        self.calls = []

    def run_edit(self, fake):
        with patch.object(multi,'emit',side_effect=lambda **d:self.notes.append(d)), \
             patch.object(multi,'ask',side_effect=fake):
            return multi.develop(self.tree,self.assignments,'source changes',self.models,self.checks)

    def task(self, role, prompt, choice):
        self.assertEqual(choice, self.models[role])
        payload = json.loads(prompt.split('\n',1)[1])
        self.assertEqual(payload['acceptance'],self.checks)
        self.calls.append((role, payload))
        if 'batch' in payload:
            return json.dumps({k: 'draft '+role+' '+k for k in payload['batch']})
        return 'PASS coverage checked'

    def test_parallel_cross_review_matches_the_real_peer_changes(self):
        barrier = threading.Barrier(2, timeout=3)
        private = self.tree/'unrelated.ts'
        private.write_text('keep me local')
        def fake(role,prompt,choice):
            self.assertNotIn('keep me local',prompt)
            answer = self.task(role,prompt,choice)
            barrier.wait()
            self.assertFalse((self.tree/'src').exists())
            return answer
        result = self.run_edit(fake)
        for role, payload in self.calls:
            if 'peerDiff' in payload:
                other = next(r for r in self.assignments if r != role)
                for name in self.assignments[other]:
                    self.assertIn('draft '+other+' '+name,payload['peerDiff'])
        self.assertEqual(len(self.calls),4)
        self.assertEqual(len(result['hashes']),4)
        for name, digest in result['hashes'].items():
            self.assertEqual(multi.digest((self.tree/name).read_bytes()), digest)
        self.assertNotIn('draft',str(self.notes))
        self.assertEqual(private.read_text(),'keep me local')

    def test_repair_reruns_both_reviews(self):
        def fake(role,prompt,choice):
            answer = self.task(role,prompt,choice)
            if role=='codex' and 'peerDiff' in prompt and 'fixed' not in prompt:
                return 'FIX missing test'
            if 'missing test' in prompt and 'batch' in prompt:
                return answer.replace('draft','fixed')
            return answer
        self.run_edit(fake)
        self.assertEqual(len(self.calls),7)
        self.assertIn('fixed',(self.tree/'lib/b.py').read_text())

    def test_rejected_review_leaves_tree_untouched(self):
        def fake(role,prompt,choice):
            return 'FIX bad' if 'peerDiff' in prompt else self.task(role,prompt,choice)
        with self.assertRaisesRegex(Stop,'peer_review_failed'):
            self.run_edit(fake)
        self.assertFalse(list(self.tree.iterdir()))

    def test_invalid_targets_do_not_reach_cli(self):
        for bad in ('SRC/A.ts','../a.ts','.git/key.py','private/script.py'):
            self.assignments['antigravity']=[bad]
            with self.assertRaises(Stop):
                self.run_edit(self.task)
        self.assertFalse(self.calls)

    def test_symlink_and_secrets_refused_before_drafting(self):
        (self.tree/'src').symlink_to(self.tree)
        with self.assertRaises(Stop):
            self.run_edit(self.task)
        (self.tree/'src').unlink()
        (self.tree/'src').mkdir()
        (self.tree/'src/a.ts').write_text('password='+'forbidden')
        with self.assertRaises(Stop):
            self.run_edit(self.task)
        self.assertFalse(self.calls)

    def test_overscope_and_duplicate_outputs_refused(self):
        for output in ['{"f": "A","f":"B"}','{"f":"A","g":"extra"}','{}']:
            with self.assertRaises(Stop):
                multi._decode(output, {'f': None})

    def test_late_change_blocks_integration(self):
        def fake(role,prompt,choice):
            if role=='antigravity' and 'peerDiff' in prompt:
                (self.tree/'src').mkdir()
                (self.tree/'src/a.ts').write_text('local')
            return self.task(role,prompt,choice)
        with self.assertRaisesRegex(Stop,'changed_during_review'):
            self.run_edit(fake)
        self.assertFalse((self.tree/'lib').exists())
        self.assertEqual((self.tree/'src/a.ts').read_text(),'local')

    def test_large_file_anchored_edit_preserves_unseen_text_and_mode(self):
        old='// start\n'+'// misc\n'*5000+'// end\n'
        (self.tree/'src').mkdir()
        target=self.tree/'src/a.ts'
        target.write_text(old)
        target.chmod(0o700)
        def fake(role,prompt,choice):
            answer = self.task(role,prompt,choice)
            if 'batch' in prompt and '"excerpts"' in prompt:
                self.assertLess(len(prompt),20000)
                return json.dumps({'src/a.ts':[{'old':'// end','new':'// changed'}]})
            return answer
        self.run_edit(fake)
        self.assertEqual(target.read_text(),old.replace('// end','// changed'))
        self.assertEqual(target.stat().st_mode&0o777,0o700)
        for bad in ('truncated',[{'old':'misc','new':'?'}]):
            with self.assertRaises(Stop):
                multi._patch(old,bad)

    def test_many_existing_modules_batched_and_fully_reviewed(self):
        for role, ext in [('codex','ts'), ('antigravity','py')]:
            files = [f'modules/{i}/component.{ext}' for i in range(30)]
            self.assignments[role] = files
            for name in files:
                path = self.tree/name
                path.parent.mkdir(parents=True,exist_ok=True)
                path.write_text('original ' + 'a' * 1700)
        result = self.run_edit(self.task)
        self.assertEqual(len(result['hashes']),60)
        for role, files in self.assignments.items():
            batches = [p['batch'] for r,p in self.calls if r==role and 'batch' in p]
            self.assertEqual([key for b in batches for key in b],files)
            diffs = [p['peerDiff'] for r,p in self.calls if r!=role and 'peerDiff' in p]
            self.assertGreater(len(diffs),1)
            reviewed = ''.join(diffs)
            for name in files:
                self.assertIn('draft '+role+' '+name,reviewed)
