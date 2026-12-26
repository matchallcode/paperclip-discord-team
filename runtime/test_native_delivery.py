import json
from unittest import TestCase
from unittest.mock import patch

import codex_context_hook as hook
import native_sync as sync
import test_native_writeback as f


class Delivered(TestCase):
    def setUp(self):
        f.Writeback.setUp(self)
        self.enterContext(patch.object(sync,'ROOT',self.root))
        self.enterContext(patch.object(sync.workspace,'ROOT',self.root))
        self.scope=(f.THREAD,)*3
        self.sessions={'codex':f.SID,'antigravity':f.SID[:-1]+'5'}
        self.apps={'codex':'123456789012345671','antigravity':'123456789012345672'}
        self.target=sync._directory(self.root,f.THREAD)
        self.pin=self.data['local']['pin']
        sync._save(self.root,'owner-tools.json',json.dumps(dict(self.owner,enabled=True,nativeSync=True)))
        sync._save(self.root,'deployment.json',json.dumps(dict(guild=f.THREAD,channel=f.THREAD,apps=self.apps)))
        sync._save(self.target,'antigravity-binding.json',json.dumps(dict(pin=self.pin,thread=f.THREAD,
                   original=self.sessions['antigravity'],selected=self.sessions['antigravity'],desktop=True)))
        (self.root/'workspace-locks').mkdir()
        self.db.execute('DELETE FROM team_discussion')
        for role in self.apps:
            self.add(role,role+' reply')
        self.pair,=list(sync.pairs(self.scope))
        self.event=dict(conversationId=self.sessions['antigravity'],cwd=str(self.cwd),
                         transcriptPath=str(sync._path(self.sessions['antigravity'])))
        self.codex=dict(hook_event_name='UserPromptSubmit',session_id=f.SID,cwd=str(self.cwd))

    def add(self,role,answer,change=None):
        d=json.loads(json.dumps(self.data))
        key='native:'+role
        d.update(text='owner prompt',sent={key:True},receipts={key+':0':f.MESSAGE},roles=[role])
        d['local'].update(role=role,prompt=d['text'])
        d['development']['result'].update(events={},session=self.sessions[role],
                  delivered=dict(bot=self.apps[role],answer=answer))
        if change:change(d)
        n=self.db.execute('SELECT COUNT(*) FROM team_discussion').fetchone()[0]+1
        self.db.execute("insert into team_discussion values (?,?,'done',?,?)",
                        (str(int(f.MESSAGE)+n),f.THREAD,n,json.dumps(d)))
        self.db.commit()

    def test_bidirectional_before_first_tick_and_no_auto_wakeup(self):
        with patch('native_writeback.inject') as send:
            first=sync.pre_invocation(self.event)
            self.assertIn('codex-discord.jsonl',str(first))
            self.assertIsNone(sync.pre_invocation(self.event))
            second=hook.context(self.codex)
            self.assertIn('antigravity-discord.jsonl',str(second))
            for output in [first,second]:
                self.assertNotIn('reply',str(output))
                self.assertNotIn('owner prompt',str(output))
            send.assert_not_called()
            self.add('codex','next answer')
            self.assertIn('codex-discord.jsonl',str(sync.pre_invocation(self.event)))
        for role in self.apps:
            body=(self.target/(self.pair[-1]+'-'+role+'-discord.jsonl')).read_text()
            self.assertIn(role+' reply',body)
            self.assertNotIn('owner prompt',body)
            self.assertEqual(len(body.splitlines()),2 if role=='codex' else 1)

    def test_unsafe_and_mismatched_records_do_not_enter_index(self):
        for change in [lambda d:d.update(initiator=f.MESSAGE),lambda d:d.update(receipts={}),
                       lambda d:d.update(sent={}),lambda d:d['local'].update(pin='other'),
                       lambda d:d['local'].update(githubReview={}),
                       lambda d:d['development']['result']['delivered'].update(bot=f.MESSAGE),
                       lambda d:d['development']['result'].update(session=f.SID)]:
            self.add('antigravity','not delivered',change)
        self.add('antigravity','Bearer hiddenvalue')
        self.add('antigravity','new '+str(self.cwd)+'/a.txt')
        path=sync._discord_snapshot(self.scope,self.pair,'antigravity')
        body=path.read_text()
        self.assertEqual(len(body.splitlines()),2)
        self.assertIn('new ./a.txt',body)
        self.assertNotIn('hiddenvalue',body)
        self.assertNotIn('not delivered',body)
        self.assertEqual(path.stat().st_mode & 0o777,0o600)

    def test_offer_only_once_for_same_discord_history(self):
        with patch.object(sync.native_history,'read',return_value=[]), \
                patch('native_writeback.inject',return_value='accepted') as inject:
            self.assertEqual(sync.poll()['errors'],0)
            sync.poll()
            inject.assert_called_once()
            self.assertIn('antigravity-discord.jsonl',inject.call_args.args[-1])
            self.assertNotIn('antigravity reply',inject.call_args.args[-1])
            self.add('antigravity','updated')
            sync.poll()
            self.assertEqual(inject.call_count,2)
