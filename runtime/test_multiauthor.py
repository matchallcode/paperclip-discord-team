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

    def persistent(self, fake, **options):
        from types import SimpleNamespace
        if not hasattr(self,'session'):
            tmp = tempfile.TemporaryDirectory()
            self.addCleanup(tmp.cleanup)
            self.session = Path(tmp.name).resolve()
        def native(role,prompt,choice,folder):
            self.assertEqual(self.session,folder)
            return fake(role,prompt,choice)
        with patch.dict('sys.modules',team_native=SimpleNamespace(ask=native)), \
             patch.object(multi,'emit',side_effect=lambda **d:self.notes.append(d)):
            return multi.develop(self.tree,self.assignments,'source changes',self.models,
                                 self.checks,folder=self.session,**options)

    def test_resume_after_one_author_loses_connection(self):
        self.assignments['codex'] += ['src/m'+str(i)+'.ts' for i in range(5)]
        self.checks={'claw':'check imports'}
        context={'imports':['src/util.ts']}
        def disconnect(role,prompt,choice):
            payload = json.loads(prompt.split('\n',1)[1])
            self.assertEqual(payload['context'],context)
            if 'src/m4.ts' in payload.get('batch',{}):
                raise Stop('disconnected')
            return self.task(role,prompt,choice)
        with self.assertRaisesRegex(Stop,'disconnected'):
            self.persistent(disconnect,context=context)
        self.assertFalse(list(self.tree.iterdir()))
        self.assertEqual(len(self.calls),2)
        with self.assertRaises(Stop):
            self.persistent(self.task,context={'imports':['changed.ts']})
        first=self.persistent(self.task,context=context)
        self.assertEqual(len(self.calls),5)
        self.assertEqual(self.persistent(self.task,context=context),first)
        self.assertEqual(len(self.calls),5)
        self.assertTrue(all(not (p.stat().st_mode & 0o077) for p in self.session.rglob('*')))

    def test_repair_partial_replacement_and_review_both_sides(self):
        self.persistent(self.task)
        self.calls.clear()
        before=(self.tree/'lib/b.py').stat().st_ino
        def fix(role,prompt,choice):
            self.task(role,prompt,choice)
            payload=json.loads(prompt.split('\n',1)[1])
            self.assertEqual(payload['repair'],'type error in a.ts')
            if 'batch' in payload:
                return json.dumps({'src/a.ts':'fixed'} if role=='codex' else {})
            self.assertIn('fixed',payload['peerDiff']+payload['ownDiff'])
            return 'PASS repaired'
        info=self.persistent(fix,repair='type error in a.ts')
        self.assertEqual(len(info['hashes']),4)
        self.assertEqual((self.tree/'src/a.ts').read_text(),'fixed\n')
        self.assertEqual(before,(self.tree/'lib/b.py').stat().st_ino)
        self.assertEqual(len(self.calls),4)
        self.assertEqual(self.persistent(fix,repair='type error in a.ts'),info)
        self.assertEqual(len(self.calls),4)
        with self.assertRaisesRegex(Stop,'unchanged_repair'):
            self.persistent(lambda *args:'{}',repair='no progress')
        with self.assertRaisesRegex(Stop,'wrong_assignment'):
            self.persistent(lambda *args:'{"forbidden.ts":"bad"}',repair='wrong scope')

    def test_cannot_resume_with_mutated_inputs_or_false_criteria(self):
        def disconnect(role,prompt,choice):
            if role=='codex' and 'peerDiff' in prompt:
                raise Stop('disconnected')
            return self.task(role,prompt,choice)
        with self.assertRaisesRegex(Stop,'disconnected'):
            self.persistent(disconnect)
        self.assertEqual(len(self.calls),3)
        (self.tree/'src').mkdir()
        (self.tree/'src/a.ts').write_text('manually changed')
        with self.assertRaises(Stop):
            self.persistent(self.task)
        self.assertEqual(len(self.calls),3)
        (self.tree/'src/a.ts').unlink()
        self.persistent(self.task)
        self.assertEqual(len(self.calls),4)
        for criteria in ({},{'codex':'approve myself'}):
            self.checks=criteria
            with self.assertRaisesRegex(Stop,'criteria'):
                self.persistent(self.task)

    def test_partial_integration_reuses_both_reviews(self):
        replace=multi.os.replace
        def interrupt(old,new):
            if Path(new)==self.tree/'tests/a.test.ts':
                raise OSError('interrupted')
            return replace(old,new)
        with patch.object(multi.os,'replace',side_effect=interrupt):
            with self.assertRaises(Stop):
                self.persistent(self.task)
        self.assertTrue((self.tree/'src/a.ts').is_file())
        self.assertEqual(len(self.calls),4)
        result=self.persistent(self.task)
        self.assertEqual(len(self.calls),4)
        self.assertEqual(len(result['hashes']),4)
        self.assertEqual(set(p.relative_to(self.tree).as_posix() for p in self.tree.rglob('*')
                            if p.is_file()),set(result['hashes']))

    def test_unsafe_hints_and_changed_approval_refused(self):
        with self.assertRaisesRegex(Stop,'unsafe_public_text'):
            self.persistent(self.task,context='password='+'forbidden')
        self.assertFalse(self.calls)
        self.persistent(self.task)
        self.models['codex']['effort']='changed'
        with self.assertRaisesRegex(Stop,'changed_approval'):
            self.persistent(self.task)
        self.assertEqual(len(self.calls),4)

    def test_checkpoint_rejects_permission_drift_and_corruption(self):
        self.persistent(self.task)
        file=self.tree/'src/a.ts'
        file.chmod(0o700)
        with self.assertRaisesRegex(Stop,'changed_mode'):
            self.persistent(self.task)
        file.chmod(0o600)
        manifest=next(self.session.glob('.authors/*/reviewed.json'))
        value=json.loads(manifest.read_text())
        value['data']['files']['src/a.ts']='stale'
        manifest.write_text(json.dumps(value))
        with self.assertRaisesRegex(Stop,'corrupt_checkpoint'):
            self.persistent(self.task)
        self.assertEqual(len(self.calls),4)

    def test_retry_format_once_without_manufacturing_votes(self):
        def fake(role,prompt,choice):
            answer = self.task(role,prompt,choice)
            if role=='codex' and 'peerDiff' in prompt and 'Incorrect review format' not in prompt:
                return 'Please look at this'
            return answer
        result=self.persistent(fake)
        self.assertEqual(len(self.calls),5)
        self.assertEqual(result['reviews']['codex'],'PASS coverage checked')
        self.assertEqual(self.persistent(fake),result)
        self.assertEqual(len(self.calls),5)
