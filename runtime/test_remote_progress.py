"""Offline Paperclip runner feed tests. No credentials, network or notifications."""
import json
from unittest import TestCase
from unittest.mock import patch
import uuid

from muse import RunProgress, Stop, result, wait_for_result

ISSUE = str(uuid.uuid4())
RUN = str(uuid.uuid4())


class BoardFixture:
    co = 'co'
    agent = 'agent'

    def __init__(self):
        self.issue = dict(id=ISSUE, status='in_progress')
        self.run = dict(runId=RUN, contextIssueId=ISSUE, agentId=self.agent, status='running')
        self.comment = dict(authorType='agent', authorAgentId=self.agent, issueId=ISSUE,
                            companyId=self.co, createdByRunId=RUN, body='[share] Approved')
        self.comments = [self.comment]
        self.events = []
        self.paths = []

    def validate(self, record):
        assert record is self.issue

    def event(self, seq, event, **overrides):
        return dict(dict(companyId=self.co, runId=RUN, agentId=self.agent, seq=seq,
                         eventType=event, message='private'), **overrides)

    def api(self, path):
        self.paths.append(path)
        if path.startswith('heartbeat-runs/' + RUN + '/events?'):
            return self.events
        return {'issues/'+ISSUE: self.issue, 'issues/'+ISSUE+'/runs': [self.run],
                'issues/'+ISSUE+'/comments': self.comments}[path]

    def finish(self):
        self.issue['status']='done'
        self.run['status']='succeeded'


class RemoteProgress(TestCase):
    def setUp(self):
        self.board=BoardFixture()
        self.events=[]
        self.progress=RunProgress(lambda **event:self.events.append(event))

    def read(self, provider='dot'):
        return result(self.board, ISSUE, provider, self.progress)

    @patch('muse.safe', side_effect=lambda text, _:text)
    def test_share_preview_cannot_be_counted_as_final(self, gate):
        self.assertIsNone(self.read())
        self.assertIsNone(self.read())
        self.assertEqual(self.events,[{'progress':'run_running'},{'progress':'share_pending'}])
        self.board.issue['status']='done'
        self.assertIsNone(self.read())
        gate.assert_not_called()
        self.board.finish()
        self.assertEqual(self.read(),'Approved')
        gate.assert_called_once()
        self.assertEqual(self.events[-1],{'progress':'share_verified'})

    @patch('muse.safe', side_effect=lambda text, _:text)
    def test_event_cursor_scope_and_fixed_labels(self, gate):
        b=self.board
        def tool(operation):
            return {'prpEvent':{'payload':{'semantic_tool':{'operationId':operation,
                                                           'input':'private'}}}}
        b.events=[b.event(1,'session.started'), b.event(1,'session.started'),
                  b.event(2,'semantic_tool.input',payload=tool('report_progress')),
                  b.event(2,'semantic_tool.input',payload=tool('report_progress')),
                  b.event(3,'semantic_tool.input',payload=tool('private')),
                  b.event(4,'semantic_tool.input',payload=tool('paperclip_finish')),
                  b.event(5,'run.terminal',agentId='other'),
                  b.event(6,'run.terminal',companyId='other'),
                  b.event(7,'run.terminal',runId='other'),b.event(8,'private')]
        self.assertIsNone(self.read('muse'))
        self.assertIsNone(self.read('muse'))
        self.assertTrue(any(p.endswith('afterSeq=8') for p in b.paths))
        b.finish()
        self.assertEqual(self.read('muse'),'Approved')
        self.assertNotIn('private',json.dumps(self.events))
        self.assertNotIn('run_terminal',[e['progress'] for e in self.events])
        self.assertIn({'progress':'tool_count','count':3},self.events)
        for code in ('session_started','tool_report','tool_finish','tool_input'):
            self.assertEqual(self.events.count({'progress':code}),1)

    def test_hidden_or_cross_scope_comment_never_emits_share(self):
        b=self.board
        for change in [dict(noSync=True),dict(deletedAt='deleted'),dict(internal=True),
                       dict(agencyId='other',authorAgentId='other'),dict(authorType='user'),
                       dict(createdByRunId='other'),dict(companyId='other'),dict(issueId='other')]:
            b.comments=[dict(b.comment,**change)]
            self.assertIsNone(self.read())
        self.assertNotIn({'progress':'share_pending'},self.events)
        b.issue['status']='blocked'
        with self.assertRaises(Stop):
            self.read('muse')
        self.assertEqual(self.events[-1],{'progress':'blocked'})

    @patch('muse.safe', side_effect=lambda text, _:text)
    def test_muse_mirror_and_dot_identity_rules(self, gate):
        b=self.board
        b.finish()
        b.comments=[dict(b.comment,createdByRunId=None)]
        self.assertIsNone(self.read('dot'))
        b.comments.append(b.comment)
        self.assertEqual(self.read('muse'),'Approved')
        b.comments.append(dict(b.comment,body='[share] Another'))
        for role in ('muse','dot'):
            with self.assertRaises(Stop):
                self.read(role)

    @patch('muse.time.sleep')
    @patch('muse.safe', side_effect=lambda text, _:text)
    def test_no_sleep_before_fast_completion(self, gate, sleep):
        self.board.finish()
        answer=wait_for_result(self.board, ISSUE, 'dot', self.progress)
        self.assertEqual(answer,dict(answer='Approved',issueId=ISSUE))
        sleep.assert_not_called()

    def test_failed_or_mismatched_run_not_accepted(self):
        self.board.finish()
        self.board.run['contextIssueId']='other'
        self.assertIsNone(self.read())
        self.board.run['contextIssueId']=ISSUE
        self.board.run['status']='failed'
        self.assertIsNone(self.read('muse'))
        self.assertNotIn({'progress':'share_verified'},self.events)

    @patch('muse.time.sleep')
    @patch('muse.time.monotonic',side_effect=[0,1,2,120,121,300,301,1201])
    @patch('muse.result',return_value=None)
    def test_slow_worker_notifies_once_without_duplicate_dispatch(self, poll, clock, sleep):
        answer=wait_for_result(self.board, ISSUE, 'muse', self.progress)
        self.assertEqual(answer['error'],'muse_pending_timeout')
        self.assertEqual(self.events.count({'progress':'slow_worker'}),1)
        self.assertEqual(self.events[-1],{'progress':'timeout'})

    @patch('muse.safe',side_effect=lambda text,_:text)
    def test_only_latest_success_can_supply_current_vote(self, gate):
        b=self.board
        b.finish()
        new=dict(b.run,runId=str(uuid.uuid4()))
        current=dict(b.comment,createdByRunId=new['runId'],body='[share] Revise')
        api=b.api
        b.api=lambda path:[new,b.run] if path.endswith('/runs') else api(path)
        for provider in ('muse','dot','grok'):
            with self.subTest(provider=provider):
                b.comments=[current,b.comment]
                for status in ('queued','running','scheduled_retry','failed'):
                    new['status']=status
                    self.assertIsNone(result(b,ISSUE,provider))
                new['status']='succeeded'
                self.assertEqual(result(b,ISSUE,provider),'Revise')
                b.comments=[b.comment,dict(current,createdByRunId=None)]
                self.assertIsNone(result(b,ISSUE,provider))

    @patch('muse.time.sleep')
    @patch('muse.time.monotonic', side_effect=range(0, 20000, 5))
    def test_completed_issue_without_verified_output_stops_after_grace(self, clock, sleep):
        for provider in ('muse', 'dot', 'grok'):
            for status in ('failed', 'succeeded'):
                self.board.finish()
                self.board.run['status'] = status
                self.board.comments = []
                start = clock.call_count
                answer = wait_for_result(self.board, ISSUE, provider, RunProgress(lambda **_:None))
                self.assertEqual(answer, dict(error=provider + '_result_missing', issueId=ISSUE))
                self.assertTrue(2 < clock.call_count - start < 20)

    @patch('muse.time.sleep')
    @patch('muse.time.monotonic', side_effect=range(0, 20000, 5))
    @patch('muse.safe', side_effect=lambda text, _:text)
    def test_active_run_then_late_share_is_accepted(self, gate, clock, sleep):
        b = self.board
        b.issue['status'] = 'done'
        b.comments = []
        def advance(_):
            if sleep.call_count == 8:
                b.finish()
            elif sleep.call_count == 9:
                b.comments = [b.comment]
        sleep.side_effect = advance
        self.assertEqual(wait_for_result(b, ISSUE, 'dot', self.progress)['answer'], 'Approved')
        self.assertEqual(sleep.call_count, 9)

    @patch('muse.time.sleep')
    def test_three_windows_resume_seen_stages_and_run_cursor(self, sleep):
        b = self.board
        checkpoint = None
        for i in range(1, 4):
            b.events.append(b.event(i, 'semantic_tool.input'))
            out=[]
            progress=RunProgress(lambda **e:self.events.append(e), checkpoint, lambda **e:out.append(e))
            progress.once('binding_verified')
            with patch('muse.time.monotonic', side_effect=[0, 1, 130, 1201]):
                self.assertEqual(wait_for_result(b, ISSUE, 'muse', progress)['error'],'muse_pending_timeout')
            checkpoint=out[-1]['progressState']
            self.assertEqual(checkpoint['cursors'],{RUN:i})
            self.assertEqual(checkpoint['tools'],i)
            self.assertTrue(any(p.endswith('afterSeq='+str(i-1)) for p in b.paths))
            self.assertNotIn('private',json.dumps(checkpoint))
        for code in ('binding_verified','issue_bound','slow_worker','timeout','share_pending','run_running'):
            self.assertEqual(self.events.count({'progress':code}),1)
        self.assertEqual(self.events.count({'progress':'tool_input'}),3)
