import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import workspace


class ProjectReference(TestCase):
    def test_larger_than_wire_prompt(self):
        with TemporaryDirectory() as root, patch.object(workspace,'ROOT',Path(root)):
            thread='123456789012345678'
            records=[{'answer':'first'+'中'*30000},{'answer':'last'}]
            text=json.dumps(records,ensure_ascii=False)
            prompt=workspace.reference(thread,text)
            file=Path(root)/'handoffs'/thread/'project-context.json'
            self.assertIn(str(file),prompt)
            self.assertLess(len(prompt.encode()),32000)
            self.assertIn('last',prompt)
            self.assertEqual(file.stat().st_mode&0o777,0o600)
            self.assertEqual(json.loads(file.read_text()),records)
