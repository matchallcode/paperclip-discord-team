import re
import unittest
from unittest.mock import Mock, patch
from pathlib import Path
from tempfile import TemporaryDirectory
import workspace
from execute import Stop
from github_context import _pack, _usable
from pr_review import analyze


class Review(unittest.TestCase):
    def test_all_batches_and_synthesis(self):
        files,parts=_pack([dict(filename='src/'+'large-module/'*5+'main.py',status='added',
                                patch='+ok\n'*60000+'+last_line')],68000)
        self.assertEqual(files[0]['kind'],'text')
        self.assertGreater(len(parts),3)
        self.assertTrue(parts[-1].endswith('last_line'))
        snap=Mock(parts=parts,files=files,number=1,header='PR')
        def ask(prompt):
            tag=re.search(r'B(\d+)-[a-f0-9]{12}',prompt)
            if tag:return 'id',tag[0]+'\nnote '+tag[1]
            self.assertIn('note '+str(len(parts)),prompt)
            return 'final','summary'
        sid,report=analyze(snap,ask,Mock(),3)
        self.assertEqual(sid,'final')
        self.assertEqual(report.count('note '),len(parts))
        snap.validate.assert_called_once()

    def test_reject_partial_or_changed(self):
        snap=Mock(parts=['one'],files=[1],number=1,header='PR')
        ask=Mock(return_value=('id','summary'))
        with self.assertRaises(Stop):analyze(snap,ask,Mock())
        self.assertEqual(ask.call_count,2)
        snap.validate.side_effect=Stop('changed')
        with self.assertRaisesRegex(Stop,'changed'):
            analyze(snap,lambda p:('id',re.search('B1-[a-f0-9]{12}',p)[0]+'\nbody'),Mock())

    def test_unsafe_and_incomplete(self):
        self.assertFalse(_usable(dict(filename='a',patch='+one',additions=2)))
        files,parts=_pack([dict(filename='.env.local',status='added',patch='+not-shared')],68000)
        self.assertEqual(files[0]['kind'],'protected')
        self.assertNotIn('not-shared',parts[0])


    def test_workspace_resume_id_belongs_only_to_final_turn(self):
        final='00000000-0000-0000-0000-000000000001'
        local=dict(role='codex',session=None,pin='pin',prompt='review',alias='demo',
                   githubReview=dict(number=1))
        task=dict(thread='1'*18,local=local,models=dict(codex=None))
        for count in (1,10):
            snap=Mock(parts=['diff']*count,files=[1],number=1,header='PR')
            persistent=[]
            def run(cwd,question,choice,sid,event,*,read_only,ephemeral=False):
                self.assertTrue(read_only)
                tag=re.search('B[0-9]+-[a-f0-9]{12}',question)
                if ephemeral:
                    self.assertIsNone(sid)
                    self.assertIsNotNone(tag)
                    return 'temporary',tag[0]+'\nreviewed'
                persistent.append(sid)
                if count==1:
                    return final,'retry' if not sid else tag[0]+'\nresult'
                self.assertEqual(question.count('reviewed'),count)
                return final,'result'
            with TemporaryDirectory() as folder, patch.object(workspace,'ROOT',Path(folder)), \
                    patch.object(workspace,'directory',return_value=Path(folder)), \
                    patch.object(workspace,'emit'), patch.object(workspace,'write_handoff') as handoff, \
                    patch('github_context.snapshot',return_value=snap), patch('codex_native.run',run):
                result=workspace.main(task)
                self.assertEqual(result['session'],final)
                self.assertIn('result',result['answer'])
                self.assertEqual(handoff.call_args.args[3],final)
                self.assertEqual(persistent,[None,final] if count==1 else [None])

    def test_reduction_layers_are_ephemeral_too(self):
        snap=Mock(parts=['one']*4,files=[1],number=1,header='PR')
        def scratch(question):
            tag=re.search('B[0-9]+-[a-f0-9]{12}',question)
            return 'temporary',tag[0]+'\n'+'x'*30000 if tag else 'reduced'
        final=Mock(return_value=('durable','summary'))
        sid,_=analyze(snap,final,Mock(),scratch=scratch)
        self.assertEqual(sid,'durable')
        final.assert_called_once()
        self.assertEqual(final.call_args.args[0].count('reduced'),2)
