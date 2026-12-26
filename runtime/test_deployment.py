"""Offline adapter checks. No Discord connections, Keychain queries or SSH."""
import json
import subprocess
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

import claw
import deployment
import dot
import dot2
from muse import Stop


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / 'runtime'
        root.mkdir()
        for mod in (deployment, dot):
            p = patch.object(mod, 'ROOT', root)
            p.start()
            self.addCleanup(p.stop)
        self.config = root / 'deployment.json'
        self.settings = json.loads(Path(__file__).with_name('deployment.example.json').read_text())
        for role, dest in (('dot', root.parent/'dotpc'/'dot.json'), ('dot2', root/'dot2.json')):
            scope = [str(uuid.uuid4()) for _ in range(3)]
            self.settings['dotScopes'][role] = scope
            dest.parent.mkdir(exist_ok=True)
            dest.write_text(json.dumps(dict(companyId=scope[0], agentId=scope[1], projectId=scope[2],
                                            userId='test', resourceUrl=self.settings['dotResource'])))
            dest.chmod(0o600)
        self.config.write_text(json.dumps(self.settings))
        self.config.chmod(0o600)

    def test_rejects_shared_pins(self):
        self.config.chmod(0o644)
        with self.assertRaises(PermissionError):
            deployment.deployment()

    @patch.object(dot, 'read', side_effect=lambda name: name)
    def test_independent_dot_scopes(self, lookup):
        primary, other = dot.Dot(), dot2.Dot()
        self.assertNotEqual(primary.key, other.key)
        self.assertNotEqual(primary.co, other.co)
        self.settings['dotScopes']['dot2'][0] = primary.co
        self.config.write_text(json.dumps(self.settings))
        for adapter in (dot.Dot, dot2.Dot):
            with self.assertRaises(Stop):
                adapter()
        self.assertEqual(lookup.call_count, 2)

    @patch.object(subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, b'{"ok":true,"final":"test"}'))
    def test_openclaw_uses_stdin(self, run):
        marker = 'unique prompt text'
        self.assertEqual(claw.run({'text':marker}), {'answer':'test'})
        self.assertNotIn(marker, str(run.call_args.args))
        self.assertIn(marker.encode(), run.call_args.kwargs['input'])
        self.settings['clawSshHost'] = '-invalid'
        self.config.write_text(json.dumps(self.settings))
        self.assertEqual(claw.run({'text':marker}), {'error':'invalid_host'})
        self.assertEqual(run.call_count, 1)
