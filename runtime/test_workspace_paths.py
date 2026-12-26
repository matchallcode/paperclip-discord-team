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
