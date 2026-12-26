import json
import unittest
from unittest.mock import patch

import claw


@patch.object(claw,'deployment',return_value=dict(clawSshHost="test",clawProvider="model",clawEnvName="KEY"))
class Review(unittest.TestCase):
    def test_only_explicit_bounded_review(self,_settings):
        with patch.object(claw.subprocess,'Popen') as start:
            for review in [None,1,{},[],False,""," ","a\0b","a"*10001]:
                self.assertEqual(claw.run(dict(text="test",publicReview=review)),dict(error="invalid_request"))
            start.assert_not_called()

    def turn(self,answer):
        events=[]
        with patch.object(claw.subprocess,'Popen') as start, patch.object(claw.secrets,'token_hex',return_value='abc'), \
             patch.object(claw,'drain',return_value=json.dumps(dict(ok=True,final=answer))):
            proc=start.return_value.__enter__.return_value
            proc.wait.return_value=0
            result=claw.run(dict(text="test",publicReview="+代码"),events.append)
            cmd=start.call_args.args[0][-1]
            self.assertTrue(cmd.endswith(" model KEY review"))
            self.assertNotIn("+代码",cmd)
            prompt,file=json.loads(proc.stdin.write.call_args.args[0])
            self.assertNotIn("abc",prompt)
            self.assertNotIn("+代码",prompt)
            self.assertEqual(file,"PROOF abc\n+代码")
            return events,result

    def test_file_read_verified(self,_settings):
        self.assertEqual(self.turn("PROOF abc\nPASS"),(["review_verified"],dict(answer="PASS")))
        for reply in ["PROOF abc","PROOF xyz\nPASS","PASS","PROOF abc\nPASS abc"]:
            self.assertEqual(self.turn(reply),([],dict(error="review_unverified")))

    def test_remote_isolation(self,_settings):
        for token in ['"allow":["read"]','"workspaceOnly":True','"elevated":{"enabled":False}',
                      '"/usr/bin/bwrap"','"--cap-drop","ALL"','"--ro-bind",str(work),"/workspace"',
                      '"--code-mode","direct"']:
            self.assertIn(token,claw.REMOTE)
