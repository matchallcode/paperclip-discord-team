import importlib.util
import json
from pathlib import Path
import stat
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('setup_coord', Path(__file__).with_name('coordinator-setup.py'))
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class SetupTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / 'coordinator.json'
        projects = self.root / 'projects.json'
        projects.write_text('{"demo":"/example"}')
        projects.chmod(0o600)
        run = patch.object(setup.subprocess, 'run')
        self.security = run.start()
        self.addCleanup(run.stop)

    def apply(self, action, *answers):
        with patch('builtins.input', side_effect=answers), patch('builtins.print'):
            setup.configure(action, self.root)
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
        return json.loads(self.path.read_text())

    def test_independent_settings_and_removal(self):
        cloud = self.apply('cloud', 'example', '40', 'demo demo')
        self.assertEqual(cloud, {'cloud': dict(enabled=True, keychain=True, model='example', projects=['demo'], monthlyLimit=40)})
        self.security.assert_called_once_with(['/usr/bin/security', 'add-generic-password', '-U', '-a', 'coordinator',
                                               '-s', 'local.matchall.discordlab.openai', '-w'], check=True)
        both = self.apply('windows', '', 'qwen4', 'n')
        self.assertEqual(self.security.call_count, 1)
        self.assertEqual(both['local'], dict(model='qwen4', keychain=False, baseUrl='http://10.10.10.2:8080/v1'))
        self.assertEqual(self.apply('disable-windows'), cloud)
        self.apply('windows', '14280', 'qwen4', 'y')
        self.assertEqual(self.security.call_args.args[0][-2:], ['local.matchall.discordlab.windows', '-w'])
        self.assertEqual(self.apply('disable-cloud'), {'local':dict(model='qwen4', keychain=True, baseUrl='http://10.10.10.2:14280/v1')})
        self.assertEqual(self.apply('disable-all'), {})
        self.assertEqual(self.security.call_count, 2)

    def test_reject_invalid_before_keychain(self):
        for args in [('cloud', 'a', '0'), ('cloud', 'a', '2', 'unknown'), ('cloud', 'a', '2', ''),
                     ('windows', '65536'), ('windows', '', '', 'n'), ('windows', '', 'a', 'invalid')]:
            with self.assertRaises(ValueError):
                self.apply(*args)
        self.assertFalse(self.path.exists())
        self.security.assert_not_called()

    def test_cancel_and_keychain_failure_preserve_config(self):
        self.apply('windows', '', 'a', 'n')
        saved = self.path.read_bytes()
        self.security.side_effect = subprocess.CalledProcessError(1, 'security')
        with self.assertRaises(subprocess.CalledProcessError):
            self.apply('cloud', 'example', '40', 'demo')
        self.assertEqual(self.path.read_bytes(), saved)
        self.assertEqual(len(list(self.root.iterdir())), 2)

    def test_reject_symlinks_and_plaintext(self):
        self.path.symlink_to(self.root / 'projects.json')
        with self.assertRaises(OSError):
            self.apply('disable-all')
        self.path.unlink()
        self.path.write_text('{"apiKey":"unsafe"}')
        self.path.chmod(0o600)
        with self.assertRaises(ValueError):
            self.apply('windows', '', 'a', 'y')
        self.security.assert_not_called()
