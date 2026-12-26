from pathlib import Path
from unittest import TestCase
from workspace import shareable


class WorkspacePaths(TestCase):
    root = Path('/Users/example/Project')
    def test_project_links(self):
        self.assertEqual(shareable('[a](file:///Users/example/Project/a.ts) /Users/example/Project/b.py:12',self.root),
                         '[a](./a.ts) ./b.py:12')

    def test_retains_response_gate(self):
        for unsafe in ('/Users/example/Project-copy/x','/Users/other/a', 'Bearer fake-example-1234'):
            self.assertIn('敏感信息',shareable(str(self.root)+'/src/a '+unsafe,self.root))

    def test_owner_worktree_links_and_private_lines(self):
        from unittest.mock import patch
        from workspace import owner_report
        cwd=Path.home()/'demo'
        sibling=Path.home()/'feature'
        worktrees=f'worktree {cwd}\0HEAD x\0\0worktree {sibling}\0HEAD y\0'
        with patch('subprocess.check_output',return_value=worktrees.encode()):
            text=owner_report(f'[test]({sibling}/tests/a.py)\n/Users/other/file\nBearer fake-example-1234\n'
                              '-----BEGIN RSA PRIVATE KEY-----\nprivate-material\n-----END RSA PRIVATE KEY-----\n133 passed',cwd)
        self.assertIn('[test](./tests/a.py)',text)
        self.assertIn('133 passed',text)
        for private in ('/Users/','fake-example','private-material'):
            self.assertNotIn(private,text)
