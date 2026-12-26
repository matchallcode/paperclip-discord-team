import re
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch, Mock

from execute import Stop
import github_context
import multiproject
import team_pr


class TeamReview(TestCase):
    def setUp(self):
        self.cwd = Path('/repo')
        self.q = dict(op='review-pin', number=None, multi=True, alias='demo', pin='a'*64)
        self.info = dict(number=7, state='open', changed_files=2,
                         base=dict(repo=dict(full_name='team/demo'), sha='1'*40), head=dict(sha='2'*40))
        self.pin = dict(ok=True, number=7, repo='team/demo', head='2'*40, base='1'*40, count=2)
        self.q.update(role='codex', choice=dict(model='gpt-6.3-astra', effort='medium'), expected=self.pin)
        items = [dict(filename=f'{name}.py',status='modified',patch='@@ -1 +1 @@\n-old()\n+new()')
                 for name in ('first','second')]
        files, _ = github_context._pack(items, 68000)
        parts = [p.replace('F1 ', f'F{i} ')+'\ncontext'
                 for i,item in enumerate(items, 1) for p in github_context._pack([item],68000)[1]]
        self.snap = Mock(repo='team/demo', number=7, identity=('2'*40,'1'*40,'open',2),
                         header='Repository context\n', files=files, parts=parts)
        for module, key, result in [(multiproject,'directory',self.cwd), (team_pr,'directory',self.cwd),
                                    (team_pr,'_origin','team/demo'), (team_pr,'snapshot',self.snap),
                                    (team_pr,'emit',None)]:
            stub = patch.object(module,key,return_value=result)
            stub.start()
            self.addCleanup(stub.stop)

    def read(self, **updates):
        return multiproject.project(dict(self.q, op='review-local', **updates), None)

    def test_pin_resolves_latest_or_specific_and_exposes_no_body(self):
        with patch.object(team_pr,'api',side_effect=[[self.info],dict(self.info,body='private')]) as api:
            self.assertEqual(multiproject.project(self.q,None), self.pin)
            self.assertIn('state=open',api.call_args_list[0].args[0])
        with patch.object(team_pr,'api',return_value=self.info) as api:
            self.assertEqual(multiproject.project(dict(self.q,number=7),None), self.pin)
            api.assert_called_once_with('repos/team/demo/pulls/7')

    def test_each_local_role_uses_all_pinned_batches_and_isolated_native_turns(self):
        for role,model,effort in [('codex','gpt-6.3-astra','medium'),('antigravity','gemini-4-neon','xhigh')]:
            turns = []
            def run(path, prompt, choice, sid, event, **opts):
                self.assertNotEqual(path, self.cwd)
                self.assertTrue(path.is_dir())
                self.assertIsNone(sid)
                self.assertEqual(opts, {'read_only':True,'ephemeral':True} if role=='codex' else {'read_only':True})
                self.assertEqual(choice, dict(model=model,effort=effort))
                turns.append(path)
                tag = re.search(r'B([12])-[a-f0-9]{12}', prompt)
                if tag:
                    self.assertIn('context', prompt)
                    return 'temp', tag[0]+'\nreview '+tag[1]
                self.assertIn('review 1', prompt)
                self.assertIn('review 2', prompt)
                return 'temp', 'combined'
            with patch('codex_native.run' if role=='codex' else 'agy_native.run',run):
                out = self.read(role=role, choice=dict(model=model, effort=effort))
            self.assertEqual(len(turns), 3)
            self.assertFalse(any(p.exists() for p in turns))
            self.assertIn('分批回执 2/2', out['answer'])
            self.assertIn('combined', out['answer'])
            self.assertEqual(out['withheld'], 0)
            self.assertEqual(out['head'], self.pin['head'])
            team_pr.snapshot.assert_called_with(self.cwd,7,context=True)
            self.snap.validate.assert_called()
            team_pr.emit.assert_called_with(role=role,text='PR 审查回执 2/2')

    def test_no_model_called_for_foreign_incomplete_or_moved_target(self):
        with patch('codex_native.run') as run:
            for delta in [dict(count=3),dict(base='b'*40),dict(repo='other/demo'),dict(head='d'*40)]:
                with self.assertRaises(Stop):
                    self.read(expected=dict(self.pin,**delta))
            for delta in [dict(role='grok'),dict(number=10),dict(choice={'model':'invalid'})]:
                with self.assertRaises(Stop):
                    self.read(**delta)
            self.snap.parts.pop()
            with self.assertRaisesRegex(Stop,'github_incomplete_diff'):
                self.read()
            run.assert_not_called()

    def test_no_unsafe_or_incomplete_report(self):
        for response in ['no receipt', 'password=do-not-transmit']:
            with patch('codex_native.run',return_value=('temp',response)), self.assertRaises(Stop):
                self.read()

    def test_default_selection_discloses_withheld_or_hidden_changes(self):
        self.snap.files[0].update(kind='binary')
        self.snap.files[1].update(redacted=1)
        with patch.object(team_pr,'analyze',return_value=('tmp','report')), \
             patch.object(team_pr,'choice_args') as selected:
            self.assertEqual(self.read(choice={})['withheld'], 2)
            selected.assert_called_once_with('codex',dict(model='gpt-6.3-astra',effort='medium'))
            self.q.pop('choice')
            self.assertEqual(self.read(role='antigravity')['withheld'], 2)
            selected.assert_called_with('antigravity',dict(model='gemini-4-neon',effort='xhigh'))

    def test_preflight_requires_pinned_complete_context_and_never_invokes_a_reviewer(self):
        q = dict(self.q, preflight=True, number=7)
        with patch('codex_native.run') as run:
            out = multiproject.project(q, None)
            self.assertEqual(out['preview'], self.snap.header+'\n'+''.join(self.snap.parts))
            self.assertEqual(out['withheld'], 0)
            self.assertEqual(out['base'], self.pin['base'])
            run.assert_not_called()
        with self.assertRaisesRegex(Stop, 'github_pr_changed'):
            multiproject.project(dict(q, expected=dict(self.pin, head='4'*40)), None)
        self.snap.parts.pop()
        with self.assertRaisesRegex(Stop, 'github_incomplete_diff'):
            multiproject.project(q, None)

    def test_preflight_does_not_sample_oversized_snapshots(self):
        self.snap.parts[-1] += 'x'*34000
        result = multiproject.project(dict(self.q, preflight=True), None)
        self.assertEqual(result, dict(self.pin, oversized=True))

    def test_pi_uses_same_complete_context_and_checks_every_batch_nonce(self):
        import json
        prompts = []
        def reply(limit):
            event = team_pr.emit.call_args.kwargs['review']
            prompts.append(event['prompt'])
            tag = re.search(r'B[12]-[a-f0-9]{12}', event['prompt'])
            return json.dumps(dict(id=event['id'], answer=(tag[0]+'\nchecked' if tag else 'combined')))
        with patch('team_pr.sys.stdin') as channel:
            channel.readline.side_effect = reply
            out = self.read(role='qwen', developer='qwen')
            self.assertEqual(len(prompts), 3)
            self.assertIn('F1 ', prompts[0])
            self.assertIn('F2 ', prompts[1])
            self.assertIn('context', prompts[0])
            self.assertIn('分批回执 2/2', out['answer'])
            self.assertIn('combined', out['answer'])
            team_pr.snapshot.assert_called_with(self.cwd, 7, context=True, budget=17500)
            self.snap.validate.assert_called_once()
            channel.readline.side_effect = None
            channel.readline.return_value = json.dumps(dict(id='0'*32, answer='stale'))
            with self.assertRaisesRegex(Stop, 'github_unsafe_response'):
                self.read(role='qwen', developer='qwen')
