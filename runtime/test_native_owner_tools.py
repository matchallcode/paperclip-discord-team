"""Owner tools are opt-in per invocation, never enabled by network alone."""
from contextlib import nullcontext
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import agy_native
import codex_native


SID = '12345678-1111-2222-3333-123456789abc'


class OwnerTools(unittest.TestCase):
    def test_mixed_scopes_rejected_before_launch(self):
        for client, exception in [(codex_native,ValueError),(agy_native,agy_native.AgyError)]:
            for options in [dict(read_only=True),dict(permission=None),dict(network=False),
                            dict(owner_tools='true'),dict(owner_tools=1)]:
                flags = dict(owner_tools=True, network=True, permission=lambda _:True)
                with self.assertRaisesRegex(exception, 'owner_scope'):
                    client.run(Path.cwd(),'q',{},None,None,**(flags|options))
        with self.assertRaisesRegex(ValueError,'codex_ephemeral_scope'):
            codex_native.run(Path.cwd(),'q',{},SID,None,ephemeral=True,owner_tools=True,
                             network=True,permission=lambda _:True)

    def test_acp_invocation_is_scoped(self):
        for owner in (False, True):
            with patch.object(agy_native,'_process',return_value=nullcontext()) as spawn, \
                    patch.object(agy_native,'_network_profile',return_value=nullcontext()) as profile:
                with agy_native._client(Path.cwd(),None,None,lambda _:True,'/fake',
                                        network=True,owner_tools=owner):
                    pass
                command = spawn.call_args.args[0]
                self.assertEqual('--dangerously-skip-permissions' in command,owner)
                self.assertNotEqual('--sandbox' in command,owner)
                self.assertNotEqual(profile.called,owner)

    def test_codex_checks_effective_scope_and_persistence_before_prompt(self):
        root=Path.cwd()
        for sandbox,temporary,success in [('dangerFullAccess',True,True),
                                          ('dangerFullAccess',False,False),('workspaceWrite',True,False)]:
            info=dict(thread=dict(id=SID,ephemeral=temporary),approvalPolicy='never',
                      approvalsReviewer='user',cwd=str(root),sandbox={'type':sandbox})
            messages=[dict(id=1,result={}),dict(id=2,result=info),dict(id=3,result=dict(turn={'id':'t'})),
                      dict(method='item/completed',params=dict(threadId=SID,turnId='t',
                           item=dict(type='agentMessage',text='OK'))),
                      dict(method='turn/completed',params=dict(threadId=SID,turn=dict(id='t',status='completed')))]
            proc=SimpleNamespace(stdin=io.BytesIO(),stdout=io.BytesIO(b''.join(
                json.dumps(m).encode()+b'\n' for m in messages)))
            def run():
                return codex_native._server(proc,root,'question','model','medium',None,None,lambda _:True,
                                            ephemeral=True,network=True,owner_tools=True)
            if success:
                self.assertEqual(run(),(SID,'OK'))
            else:
                with self.assertRaisesRegex(RuntimeError,'codex_(scope|persistence)_mismatch'):
                    run()
            sent=[json.loads(s) for s in proc.stdin.getvalue().splitlines()]
            opts=sent[2]['params']
            self.assertEqual(opts['sandbox'],'danger-full-access')
            self.assertEqual(opts['config']['web_search'],'live')
            self.assertEqual(opts['approvalPolicy'],'never')
            self.assertEqual(any(s.get('method')=='turn/start' for s in sent),success)
