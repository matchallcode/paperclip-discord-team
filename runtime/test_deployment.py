"""Offline adapter checks. No Discord connections, Keychain queries or SSH."""
import json
import subprocess
import sys
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import Mock, patch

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

    def test_team_bots_include_independent_optional_grok(self):
        path = self.config.with_name('team-bots.json')
        self.assertEqual(deployment.team_bots({}), {})
        pins = dict(claw='1'*18, dot='2'*18, dot2='3'*18, grok='4'*18)
        for keys in (('claw','dot'), ('claw','dot','dot2'), ('grok',), tuple(pins)):
            path.write_text(json.dumps({role:pins[role] for role in keys}))
            path.chmod(0o600)
            bots = deployment.team_bots({})
            self.assertEqual(set(bots), set(keys))
        grok = bots['grok']
        self.assertEqual(grok['tokenEnv'], 'DISCORD_BOT_TOKEN_GROK')
        self.assertEqual(grok['botUserId'], pins['grok'])
        self.assertEqual(grok['applicationId'], pins['grok'])
        self.assertFalse(grok['hasMessageContentIntent'])
        self.assertNotIn('paperclipAgentId', grok)

    def test_qwen_independent_identity_and_preflight(self):
        path = self.config.with_name('team-bots.json')
        qwen_id = '5'*18
        for extra in ({}, {'grok':'4'*18}, {'claw':'1'*18, 'dot':'2'*18, 'dot2':'3'*18, 'grok':'4'*18}):
            path.write_text(json.dumps(dict(extra, qwen=qwen_id)))
            path.chmod(0o600)
            bots = deployment.team_bots({})
            self.assertEqual(set(bots), set(extra) | {'qwen'})
            self.assertEqual(bots['qwen'], dict(role='qwen', applicationId=qwen_id,
                botUserId=qwen_id, enabled=True, displayName='Qwen4',
                tokenEnv='DISCORD_BOT_TOKEN_QWEN', hasMessageContentIntent=False))
        bot = bots['qwen']
        me = {'id':qwen_id, 'bot':True}
        room = {'id':'parent', 'guild_id':'scope'}
        dc = Mock(side_effect=[me, room])
        deployment.check_discord_identity('qwen', bot, 'k', 'scope', 'parent', dc)
        self.assertEqual(dc.call_count, 2)
        for user, channel, token in ((me, room, None), (dict(me, id='4'*18), room, 'k'),
                                    (me, dict(room, guild_id='other'), 'k')):
            with self.assertRaisesRegex(SystemExit, '^qwen '):
                deployment.check_discord_identity('qwen', bot, token, 'scope', 'parent',
                                                  Mock(side_effect=[user,channel]))

    def test_team_bots_reject_alias_or_malformed_pins(self):
        path = self.config.with_name('team-bots.json')
        for pins in ({'qwen':'1'*18}, {'qwen':'4'*18,'grok':'4'*18}, {'grok':'1'*18}, {'claw':'2'*18,'dot':'3'*18,'grok':'2'*18},
                     {'grok':'１'*18}, {'grok':42}, {'fake':'4'*18}, {'dot2':'4'*18}):
            path.write_text(json.dumps(pins))
            path.chmod(0o600)
            with self.assertRaises(ValueError):
                deployment.team_bots({'paperclip':'1'*18})
        path.chmod(0o666)
        with self.assertRaises(PermissionError):
            deployment.team_bots({})

    def test_grok_preflight_requires_identity_channel_and_verified_binding(self):
        adapter = Mock()
        me = {'id':'4'*18,'bot':True}
        channel = {'id':'parent','guild_id':'scope'}
        bot = {'botUserId':me['id']}
        with patch.dict(sys.modules, {'grok':adapter}):
            for identity, room, key in ((me, channel, None), (dict(me,bot=False), channel, 'k'),
                                         (dict(me,id='9'*18), channel, 'k'),
                                         (me, dict(channel,guild_id='elsewhere'), 'k')):
                with self.assertRaises(SystemExit):
                    deployment.check_grok(bot, key, 'scope', 'parent', Mock(side_effect=[identity, room]))
            adapter.Grok.assert_not_called()
            dc = Mock(side_effect=[me,channel,me,channel])
            deployment.check_grok(bot, 'k', 'scope', 'parent', dc)
            adapter.Grok.return_value.verify.assert_called_once_with()
            adapter.Grok.return_value.verify.side_effect = RuntimeError('private board failure')
            with self.assertRaisesRegex(SystemExit, '^grok binding unavailable or unverified$'):
                deployment.check_grok(bot, 'k', 'scope', 'parent', dc)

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
