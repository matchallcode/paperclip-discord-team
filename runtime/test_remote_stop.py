import subprocess
import unittest
from unittest.mock import patch
import uuid

import claw
import muse
import remote_stop as stop


class Board:
    def __init__(self):
        self.co,self.issue,self.agent,self.run=[str(uuid.uuid4()) for _ in range(4)]
        self.sent=[]
        self.row=dict(agentId=self.agent,runId=self.run,contextIssueId=self.issue,status='running',
                      runtimeMode='native')
        self.receipt=dict(schema='paperclip.native-cancellation.v1',runId=self.run,
                          companyId=self.co,dispatchState='acknowledged')
        self.result=dict(nativeCancellation=self.receipt,executionCancellation=dict(state='acknowledged'))

    def validate(self,i):
        assert i['companyId']==self.co

    def api(self,path,body=None):
        if path=='issues/'+self.issue:return dict(id=self.issue,companyId=self.co)
        if path=='issues/'+self.issue+'/runs':return [self.row]
        assert path=='heartbeat-runs/'+self.run+'/cancel'
        self.sent.append(uuid.UUID(body['cancellationRequestId']))
        self.row.update(status='cancelled',resultJson=self.result)


class StopTests(unittest.TestCase):
    def test_confirm_native_stop_once(self):
        board=Board()
        self.assertEqual(stop.stop_issue(board,board.issue,0),'paperclip')
        self.assertEqual(len(board.sent),1)

    def test_pending_native_stop(self):
        for change in [dict(dispatchState='pending'),dict(runId='other'),dict(companyId='other'),
                       dict(schema='old')]:
            board=Board()
            board.receipt.update(change)
            self.assertEqual(stop.stop_issue(board,board.issue,0),'pending')
            self.assertEqual(len(board.sent),1)
        board=Board()
        board.result['executionCancellation']['state']='requested'
        self.assertEqual(stop.stop_issue(board,board.issue,0),'pending')

    def test_runs_are_bound_to_exact_issue(self):
        for change in [dict(agentId='other'),dict(contextIssueId='other'),dict(companyId='other'),
                       dict(contextIssueId=None),dict(status='succeeded')]:
            board=Board()
            board.row.update(change)
            self.assertEqual(stop.stop_issue(board,board.issue,0),'unknown')
            self.assertEqual(board.sent,[])

    def test_stop_interrupts_poll(self):
        board=Board()
        with patch.object(stop,'requested',return_value=True),patch.object(stop,'receipt') as ack:
            self.assertEqual(muse.wait_for_result(board,board.issue,'dot',None),dict(error='remote_stopped'))
            ack.assert_called_once_with('paperclip')

    def test_claw_unit_and_receipt(self):
        unit='pdt-claw-'+'b'*32+'.service'
        for cmd in [claw.CMD,claw.CLOUD_CMD]:
            self.assertIn('--unit='+unit+' ',claw.service(cmd+' model KEY',unit))
        with patch.object(claw.subprocess,'run') as run:
            with self.assertRaises(ValueError):claw.stop_service('foo','openclaw.service')
            run.assert_not_called()
            for code,output,outcome in [(255,b'inactive','unknown'),(3,b'inactive','worker'),
                                        (3,b'active','unknown'),(0,b'active','unknown')]:
                run.return_value=subprocess.CompletedProcess([],code,output)
                self.assertEqual(claw.stop_service('foo',unit),outcome)
                self.assertIn('stop '+unit+' &&',run.call_args.args[0][-1])
