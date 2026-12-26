"""Grok native runner contracts, using a synthetic private board."""
import io
import json
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

import deployment
import dot
import grok
import muse


def uid():
    return str(uuid.uuid4())


class GrokTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        for target in (deployment, dot):
            p = patch.object(target, 'ROOT', root)
            p.start()
            self.addCleanup(p.stop)
        read = patch.object(dot, 'read', return_value='test')
        self.key = read.start()
        self.addCleanup(read.stop)
        self.cfg = dict(companyId=uid(), agentId=uid(), projectId=uid(), bindingId=uid(),
                        userId='test-user', resourceUrl='https://example.org/mcp/runner')
        self.pins = dict(dotResource=self.cfg['resourceUrl'], dotScopes=dict(
            dot=[uid(), uid(), uid()], grok=[self.cfg[k] for k in ('companyId','agentId','projectId')]))
        self.write_metadata()
        self.board = g = grok.Grok()
        self.agent = dict(id=g.agent, companyId=g.co, status='idle', adapterType='paperclip_runner',
                          adapterConfig=dict(provider='grok_bot'))
        self.routine = dict(configured=True, verified=True, recoveryNeeded=False, bindingId=g.binding_id)
        self.binding = dict(id=g.binding_id, providerKind='grok_bot', agentId=g.agent,
                            companyId=g.co, connected=True, status='ready', readyAt='today',
                            wakeVerified=True, subscriptionVerified=False, routine=self.routine)
        self.info = dict(resourceUrl=g.origin, enabled=True, binding=self.binding, recoveryNeeded=False)
        self.paths = {
            'health':dict(status='ok', deploymentMode='authenticated', deploymentExposure='private'),
            g.root+'agents':[self.agent], g.root+'projects':[dict(companyId=g.co, id=g.project)],
            g.root+'agents/'+g.agent+'/grok-binding':self.info
        }
        g.api = self.paths.__getitem__

    def write_metadata(self):
        for name, data in (('deployment', self.pins), ('grok', self.cfg)):
            file = deployment.ROOT / (name + '.json')
            file.write_text(json.dumps(data))
            file.chmod(0o600)

    def test_credentials_are_role_scoped(self):
        self.key.assert_called_once_with('GROK_TEAM_BOARD_TOKEN')
        for call in (lambda: dot.Dot('grok'), lambda: grok.Grok('dot')):
            with self.assertRaises(muse.Stop):
                call()
        self.pins['dotScopes']['dot'][1] = self.board.agent
        self.write_metadata()
        with self.assertRaises(muse.Stop):
            grok.Grok()
        self.key.assert_called_once()

    def test_no_implicit_dot_fallback_or_unverified_dispatch(self):
        self.board.verify()
        for row, field, value in (
            (self.agent,'status','paused'), (self.agent['adapterConfig'],'provider','openai_dot'),
            (self.binding,'providerKind','openai_dot'), (self.binding,'companyId',uid()),
            (self.binding,'agentId',uid()), (self.binding,'id',uid()), (self.routine,'bindingId',uid()),
            (self.info,'enabled',False), (self.info,'resourceUrl','https://example.net/'),
            (self.binding,'connected',False), (self.binding,'wakeVerified',False),
            (self.routine,'configured',False), (self.routine,'verified',False),
            (self.info,'recoveryNeeded',True), (self.routine,'recoveryNeeded',True),
        ):
            with self.subTest(field=field), patch.dict(row, {field:value}), self.assertRaises(muse.Stop):
                self.board.verify()

    def test_reuse_exact_issue_for_recovery_and_keep_cloud_tools_explicit(self):
        g = self.board
        posts = []
        def api(path, body=None):
            if body is None:
                return self.paths[path]
            self.assertEqual(path,g.root+'issues')
            posts.append(body)
            item = dict(body,id=uid(),companyId=g.co)
            self.paths[path+'?limit=100'] = [item]
            self.paths['issues/'+item['id']] = item
            return item
        g.api = api
        with patch.object(dot, 'wait_for_result') as wait, patch.object(dot, 'emit'):
            g.run('review','one')
            g.run('review','one',recover_only=True)
            self.assertEqual(wait.call_args_list[0],wait.call_args_list[1])
            self.assertEqual(wait.call_args.args[2],'grok')
            with self.assertRaises(muse.Stop):
                g.run('changed','one',recover_only=True)
            self.assertEqual(len(posts),1)
            g.run('review','two',owner_cloud=True)
        first, second = posts
        self.assertEqual(first['status'],'todo')
        self.assertTrue(first['idempotencyKey'].startswith('discord-grok:'))
        self.assertNotEqual(first['idempotencyKey'],second['idempotencyKey'])
        self.assertIn('只读',first['description'])
        self.assertNotIn('云电脑',first['description'])
        self.assertIn('云电脑',second['description'])
        for row in posts:
            self.assertIn('[share]',row['description'])
            self.assertNotIn('report_progress',row['description'])

    @patch.object(muse,'safe',side_effect=lambda text, _:text)
    def test_only_exact_run_and_share_are_forwarded(self, safe):
        g = self.board
        issue, rid = uid(), uid()
        path = 'issues/'+issue
        run = dict(agentId=g.agent, runId=rid, status='succeeded', contextIssueId=issue)
        comment = dict(companyId=g.co, issueId=issue, authorAgentId=g.agent,
                       createdByRunId=rid, authorType='agent', body='[share] PASS')
        self.paths[path] = dict(companyId=g.co,projectId=g.project,assigneeAgentId=g.agent,
                                responsibleUserId=g.user,id=issue,status='done')
        self.paths[path+'/runs'] = [run]
        self.paths[path+'/comments'] = [comment]
        self.paths['heartbeat-runs/'+rid+'/events?limit=100&afterSeq=0'] = [
            dict(runId=rid, companyId=g.co, agentId=g.agent, seq=1, eventType='run.terminal')]
        for row, field, value in ((run,'contextIssueId',None),(run,'contextIssueId',uid()),
                                 (run,'status','failed'),(comment,'createdByRunId',None),
                                 (comment,'body','private'),(comment,'authorAgentId',uid())):
            with patch.dict(row, {field:value}):
                self.assertIsNone(muse.result(g,issue,'grok'))
        safe.assert_not_called()
        events = []
        progress = muse.RunProgress(lambda **event: events.append(event['progress']))
        self.assertEqual(muse.result(g,issue,'grok',progress),'PASS')
        self.assertEqual(events,['run_terminal','run_succeeded','share_verified'])
        safe.assert_called_once_with('PASS',False)

    def test_misrouted_request_rejected_before_dispatch(self):
        request = json.dumps(dict(session='one', role='dot', text='test'))
        with patch.object(dot.sys, 'stdin', io.StringIO(request)), patch.object(dot,'safe') as gate:
            with self.assertRaises(muse.Stop):
                dot.main('grok', grok.Grok)
            gate.assert_not_called()

    def test_resume_saved_id_checks_identity_then_consumes_queued_stop(self):
        g = self.board
        issue = uid()
        def api(path, body=None):
            if body is not None:
                self.paths['issues/'+issue]=dict(body,id=issue,companyId=g.co)
            return self.paths['issues/'+issue] if body else self.paths[path]
        g.api=api
        with patch.object(dot,'emit') as emit, patch.object(dot,'wait_for_result'):
            g.run('review','one')
            emit.assert_called_once_with(pending=True,issueId=issue)
        with patch.object(dot,'emit') as emit, patch.object(dot.remote_stop,'requested',return_value=True), \
             patch.object(dot.remote_stop,'cancel',return_value={'error':'remote_stopped'}) as cancel:
            with self.assertRaises(muse.Stop):
                g.run('review','one',issue_id=issue)
            with self.assertRaises(muse.Stop):
                g.run('changed','one',recover_only=True,issue_id=issue)
            cancel.assert_not_called()
            self.assertEqual(g.run('review','one',recover_only=True,issue_id=issue),{'error':'remote_stopped'})
            emit.assert_called_once_with(pending=True,issueId=issue)
            cancel.assert_called_once_with(g,issue)
