"""Local fixtures only. The GitHub adapter is always stubbed."""
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from execute import Stop
from gitops import GIT, Refused, public_text, run
import github_context as ctx


class ReviewContext(TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.cwd = Path(folder.name).resolve()
        self.git('init', '--template=', '-b', 'main')
        self.git('remote', 'add', 'origin', 'git@github.com:org/demo.git')
        self.info = dict(number=18, state='open', merged=False, draft=False, changed_files=1,
                         base=dict(repo=dict(full_name='Org/demo'), sha='a'*40), head=dict(sha='b'*40))
        self.files = [dict(filename='src/main.py', status='modified', changes=2, patch='@@ -1 +1 @@\n-old()\n+new()')]
        self.runs = dict(total_count=1,check_runs=[dict(name='unit', head_sha='b'*40,
                                                       status='completed', conclusion='failure')])
        self.legacy = dict(total_count=0,statuses=[])
        self.open = [self.info]
        stub = patch.object(ctx, 'api', side_effect=self.request)
        self.api = stub.start()
        self.addCleanup(stub.stop)

    def git(self,*args):
        run([GIT, '-C', str(self.cwd), *args])

    def request(self,route):
        self.assertTrue(route.startswith('repos/org/demo/'))
        if '/pulls?state=open' in route:
            return self.open
        if '/pulls?state=all' in route:
            return [self.info]
        if route.endswith('/pulls/18'):
            return self.info
        if '/pulls/18/files?' in route:
            start = 100 * (int(route.split('&page=')[1])-1)
            return self.files[start:start+100]
        self.assertIn('/commits/'+'b'*40+'/',route)
        if '/check-runs?' in route:
            return self.runs
        if '/status?' in route:
            return self.legacy
        self.fail('Unexpected route')

    def test_latest_or_number_and_actual_ci(self):
        for number in (None,18,'18'):
            self.api.reset_mock()
            result = ctx.review(self.cwd,number)
            for item in ('org/demo','#18','open','b'*40,'unit','failure','src/main.py','+new()'):
                self.assertIn(item,result)
            self.assertEqual(number is None,any('/pulls?' in a.args[0] for a in self.api.call_args_list))
        self.info.update(merged=True,state='closed')
        self.open = []
        self.assertIn('merged',ctx.review(self.cwd))

    def test_ambiguous_foreign_and_invalid_inputs_do_not_contact_github(self):
        for n in (0,True,'18/commits','18?foo',-1,1.5,'90000000000000000000000'):
            with self.assertRaises(Stop):
                ctx.review(self.cwd,n)
        for url in ('https://github.com.evil/org/demo', 'https://user@github.com/org/demo',
                    'file:///tmp/demo','https://github.com/org/../demo','https://github.com/org/demo?access=1'):
            self.git('remote','set-url','origin',url)
            with self.assertRaises(Stop):
                ctx.review(self.cwd)
        self.git('remote','set-url','origin','https://github.com/org/demo')
        self.git('remote','set-url','--add','origin','https://github.com/org/two')
        with self.assertRaises(Stop):
            ctx.review(self.cwd)
        self.api.assert_not_called()

    def test_no_raw_identity_secrets_or_unsafe_files(self):
        self.files[0]['patch'] += ('\n+password = "never-print"\n+https://host/abc\n+user@example.com'
                                   '\n+-----BEGIN PRIVATE KEY-----\n+ABCD\n+-----END PRIVATE KEY-----')
        self.files[0]['changes']=8
        self.files.extend([dict(filename=n,status='modified',patch='+blocked') for n in
                           ['.env','private/k.py','../outside.py','keys/access.ts','secrets.py']])
        self.info['changed_files'] = len(self.files)
        self.runs['check_runs'][0]['name'] = 'user@example.com'
        result = ctx.review(self.cwd)
        for term in ('never-print','blocked','user@example.com','https://host/abc','ABCD','PRIVATE KEY'):
            self.assertNotIn(term,result)
        public_text(result,18000)

    def test_all_pages_and_all_changed_lines(self):
        self.files = [dict(filename=f'dir{i//100}/m{i}.ts' if i>=100 else f'dir{i}x/m{i}.ts',status='added',changes=500,patch='+sample()\n'*500)
                      for i in range(557)]
        self.info['changed_files'] = len(self.files)
        result = ctx.review(self.cwd)
        self.assertEqual(result.count('+sample()'),557*500)
        for term in ['557','dir0x/','dir2/','dir5/']:
            self.assertIn(term,result)
        self.assertEqual(self.api.call_count,11)

    def test_missing_patch_and_count_mismatch(self):
        self.info.update(additions=1,deletions=1)
        self.files[0].update(additions=1,deletions=1,patch='+only')
        fixed=dict(self.files[0],patch='-old\n+complete')
        with patch('pr_git.files',return_value=[fixed]) as git:
            self.assertIn('+complete',ctx.review(self.cwd))
            git.assert_called_once()
            self.info.update(additions=2)
            with self.assertRaisesRegex(Stop,'github_incomplete_diff'):
                ctx.review(self.cwd)

    def test_moving_head_and_errors_do_not_leak(self):
        changed = dict(self.info,head={'sha':'c'*40})
        self.api.side_effect = lambda route: changed if route.endswith('/pulls/18') and self.api.call_count>2 else self.request(route)
        with self.assertRaisesRegex(Stop,'github_pr_changed'):
            ctx.review(self.cwd)
        self.api.side_effect = Refused('unsafe detail')
        with self.assertRaisesRegex(Stop,'^github_[a-z_]+$'):
            ctx.review(self.cwd)

    def test_unavailable_checks_are_not_passing_evidence(self):
        self.api.side_effect = lambda route: self.request(route) if '/commits/' not in route else (_ for _ in ()).throw(Refused('denied'))
        self.assertIn('无法读取',ctx.review(self.cwd))
