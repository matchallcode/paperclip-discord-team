"""Owner-only tools are separate from both discussion and read-only review."""
import json
import subprocess
import unittest
from unittest.mock import patch

import claw


@patch.object(claw,'deployment',return_value=dict(clawSshHost="main",clawProvider="model",clawEnvName="KEY"))
class CloudTests(unittest.TestCase):
    def test_only_boolean_true_selects_disposable_worker(self,_settings):
        text="owner-cloud; touch example"
        with patch.object(claw.subprocess,'run',return_value=subprocess.CompletedProcess([],0,
                          json.dumps(dict(ok=True,final='yes')).encode())) as run:
            for value in ({},{'ownerCloud':1},{'ownerCloud':'true'},{'ownerCloud':False},{'ownerCloud':True}):
                self.assertEqual(claw.run(dict(value,text=text)),{'answer':'yes'})
                command=run.call_args.args[0][-1]
                body=run.call_args.kwargs['input'].decode()
                self.assertNotIn(text,command)
                self.assertTrue(body.endswith(text))
                if value.get('ownerCloud') is True:
                    self.assertEqual(command,claw.CLOUD_CMD+' model KEY owner-cloud')
                    self.assertIn('cloud_command',body)
                else:
                    self.assertEqual(command,claw.CMD+' model KEY')
                    self.assertIn('不使用工具',body)

    def test_public_review_never_gets_commands(self,_settings):
        with patch.object(claw.subprocess,'Popen') as start, patch.object(claw,'drain',return_value=b'{"ok":false}'):
            proc=start.return_value.__enter__.return_value
            proc.wait.return_value=0
            claw.run(dict(ownerCloud=True,text='inspect',publicReview='+diff'),lambda _:None)
            self.assertEqual(start.call_args.args[0][-1],claw.CMD+' model KEY review')
            instruction,review=json.loads(proc.stdin.write.call_args.args[0])
            self.assertNotIn('cloud_command',instruction)
            self.assertTrue(review.endswith('+diff'))

    def test_sibling_has_no_model_environment_or_network(self,_settings):
        self.assertIn('--expand-environment=no',claw.CLOUD_CMD)
        for limit in ('TasksMax=','MemoryMax=','RuntimeMaxSec=','TemporaryFileSystem=/tmp:'):
            self.assertIn(limit,claw.CLOUD_CMD)
        sandbox=claw.REMOTE.split('cmd=["/usr/bin/bwrap"',1)[1].split('threading.Thread',1)[0]
        for expected in ('"--unshare-all"','"--disable-userns"','"--cap-drop","ALL"',
                         '"--bind",str(work),"/workspace"','env={"HOME":"/tmp"', 'timeout=12'):
            self.assertIn(expected,sandbox)
        for forbidden in ('secret','provider','"--proc"','"--share-net"','"--ro-bind","/"'):
            self.assertNotIn(forbidden,sandbox)
        self.assertIn('["read","write","edit","cloud_command","web_fetch"]',claw.REMOTE)
