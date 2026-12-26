import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from agy_native import AgyError
import desktop_transcript as dt

SID='00000000-0000-4000-8000-000000000003'
MARKER='PDT24-'+'a'*32
MODEL='gemini-4-neon-xhigh'


class DesktopTranscript(TestCase):
    def setUp(self):
        temp=TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base=Path(temp.name).resolve()
        paths=patch.multiple(dt,_BRAIN=base/'brain',_STOPS=base/'stops')
        paths.start()
        self.addCleanup(paths.stop)
        self.log=dt._path(SID)
        self.log.parent.mkdir(parents=True)
        self.append('PLANNER_RESPONSE','older')
        self.cursor=dt.cursor(SID)

    def append(self,kind,text,**fields):
        row=dict(type=kind,source='MODEL',status='DONE',content=text,model=MODEL)
        with self.log.open('a') as f:
            f.write(json.dumps(row|fields)+'\n')

    def user(self):
        self.append('USER_INPUT','<USER_REQUEST>\n'+MARKER+'\nquestion\n</USER_REQUEST>',source='USER_EXPLICIT')

    def stop(self,**fields):
        dt.stop_hook(dict(hookEventName='Stop',conversationId=SID,rootConversationId=SID,
                          transcriptPath=str(self.log),fullyIdle=True,terminationReason='NO_TOOL_CALL',
                          lastUserInput=MARKER+'\nquestion')|fields)

    def wait(self,timeout=.2):
        return dt.wait_reply(SID,self.cursor,MARKER,MODEL,None,timeout=timeout)

    def test_hook_reports_full_path_but_only_public_file_is_opened(self):
        self.user()
        self.append('PLANNER_RESPONSE','visible')
        self.stop(transcriptPath=str(self.log.with_name('transcript_full.jsonl')))
        self.assertEqual(self.wait(),'visible')

    def test_only_visible_final_answer(self):
        self.user()
        self.append('PLANNER_RESPONSE','work in progress',tool_calls=['hidden'])
        self.append('RUN_COMMAND','private')
        self.append('PLANNER_RESPONSE','visible',thinking='never shared')
        self.stop()
        receipt=dt._receipt(SID,MARKER)
        self.assertEqual(json.loads(receipt.read_bytes()),{'ok':True})
        self.assertEqual(receipt.stat().st_mode&0o077,0)
        self.assertEqual(self.wait(),'visible')
        self.assertFalse(receipt.exists())

    def test_truncated_stop_is_not_a_deliverable(self):
        self.user()
        self.append('PLANNER_RESPONSE','older draft')
        self.append('PLANNER_RESPONSE','partial',truncated_fields=['content'])
        self.stop()
        with self.assertRaisesRegex(AgyError,'desktop_reply_truncated'):
            self.wait()
        self.assertTrue(dt._receipt(SID,MARKER).exists())
        # Only a complete, visible answer in this turn can redeem the same receipt.
        self.append('PLANNER_RESPONSE','complete')
        self.assertEqual(self.wait(),'complete')

    def test_ignore_unrelated_hooks(self):
        for extra in [dict(rootConversationId='sub'),dict(transcriptPath='/tmp/no'),
                      dict(fullyIdle=False),dict(lastUserInput='unrelated\n'+MARKER),
                      dict(hookEventName='SessionStart'),dict(conversationId='../other')]:
            self.stop(**extra)
        self.assertFalse(dt._STOPS.exists())

    def test_no_terminal_evidence(self):
        self.user()
        self.append('PLANNER_RESPONSE','in progress')
        with self.assertRaisesRegex(AgyError,'desktop_reply_timeout'):
            self.wait()
        self.stop(terminationReason='USER_CANCELED')
        with self.assertRaisesRegex(AgyError,'desktop_turn_failed'):
            self.wait()

    def test_mismatch(self):
        self.user()
        self.append('PLANNER_RESPONSE','wrong model',model='flash')
        self.stop()
        with self.assertRaisesRegex(AgyError,'model_mismatch'):
            self.wait()

    def test_interleaving(self):
        self.user()
        self.append('PLANNER_RESPONSE','visible')
        self.stop()
        self.append('USER_INPUT','interleaved',source='USER_EXPLICIT')
        with self.assertRaisesRegex(AgyError,'interleaved'):
            self.wait()

    def test_truncated_log(self):
        self.log.write_text('')
        with self.assertRaisesRegex(AgyError,'transcript_changed'):
            self.wait()

    def test_reject_redirected_log_and_bad_uuid(self):
        with self.assertRaisesRegex(AgyError,'desktop_session'):
            dt.cursor('../other')
        self.log.unlink()
        self.log.symlink_to(self.log.parent/'other')
        with self.assertRaisesRegex(AgyError,'transcript_path'):
            dt.cursor(SID)

    def test_first_turn_and_partial_line(self):
        self.log.unlink()
        self.cursor=dt.cursor(SID)
        self.user()
        self.append('PLANNER_RESPONSE','final')
        self.log.write_bytes(self.log.read_bytes()[:-1])
        self.stop()
        def finish(_):
            with self.log.open('ab') as f:
                f.write(b'\n')
        with patch.object(dt.time,'sleep',side_effect=finish):
            self.assertEqual(self.wait(),'final')

    def test_planner_tool_names_without_arguments(self):
        self.user()
        self.append('PLANNER_RESPONSE','',tool_calls=[{'name':'run_command','args':'private'}])
        self.append('GENERIC','private output')
        self.append('PLANNER_RESPONSE','visible')
        self.stop()
        events=[]
        self.assertEqual(dt.wait_reply(SID,self.cursor,MARKER,MODEL,events.append,timeout=.2),'visible')
        self.assertEqual(events,['tool:run_command'])
