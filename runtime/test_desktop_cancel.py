import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import desktop_transcript as dt

SID = '00000000-0000-4000-8000-000000000003'
MARKER = 'PDT24-'+'a'*32


class DesktopCancel(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name).resolve()
        patcher = patch.multiple(dt, _BRAIN=base/'brain', _STOPS=base/'stops', _DB=base/'discord.sqlite')
        patcher.start()
        self.addCleanup(patcher.stop)
        self.receipt = dt._receipt(SID, MARKER)

    def row(self, state='stopped', stop='123', sid=SID, marker=MARKER):
        db = sqlite3.connect(dt._DB)
        self.addCleanup(db.close)
        db.execute('CREATE TABLE IF NOT EXISTS team_discussion(state TEXT, payload TEXT)')
        payload = {'development': {'desktop': {'sid': sid, 'marker': marker}}}
        if stop is not None:
            payload['stopMessage'] = stop
        db.execute('INSERT INTO team_discussion VALUES (?,?)', (state, json.dumps(payload)))
        db.commit()

    def hook(self, event, **extra):
        return dt.stop_hook(dict(hookEventName=event, conversationId=SID, rootConversationId=SID,
                                 transcriptPath=str(dt._path(SID).with_name('transcript_full.jsonl')),
                                 lastUserInput='<USER_REQUEST>\n'+MARKER+'\ntask') | extra)

    def test_cancel_only_the_requested_app_turn(self):
        self.assertFalse(self.hook('PreInvocation'))
        self.assertFalse(dt._DB.exists())
        self.row(state='running')
        self.row(stop=None)
        self.row(marker='PDT24-'+'b'*32)
        self.row(sid=SID[:-1]+'4')
        self.assertFalse(self.hook('PostInvocation'))
        self.row()
        for extra in [dict(rootConversationId='other'), dict(lastUserInput='new task'),
                      dict(transcriptPath='/tmp/transcript.jsonl')]:
            self.assertFalse(self.hook('PreToolUse', **extra))
        self.assertFalse(self.hook('SessionStart'))
        for event in ('PreInvocation', 'PostInvocation'):
            self.assertEqual(self.hook(event)['terminationBehavior'], 'terminate')
        self.assertEqual(self.hook('PreToolUse')['decision'], 'deny')
        self.assertFalse(self.receipt.exists())

    def test_confirm_only_on_terminal_idle_evidence(self):
        self.row()
        for reason in ('TERMINAL_CUSTOM_HOOK', 'USER_CANCELED'):
            self.hook('Stop', terminationReason=reason, fullyIdle=False)
            self.assertFalse(self.receipt.exists())
            self.hook('Stop', terminationReason=reason, fullyIdle=True)
            self.assertEqual(json.loads(self.receipt.read_bytes()), {'ok': False, 'cancelled': True})
            self.receipt.unlink()
        self.hook('Stop', terminationReason='NO_TOOL_CALL', fullyIdle=True)
        self.assertEqual(json.loads(self.receipt.read_bytes()), {'ok': True})
        self.hook('Stop', terminationReason='ERROR', fullyIdle=True)
        self.assertEqual(json.loads(self.receipt.read_bytes()), {'ok': False})

    def test_drain_queued_result_without_spinning_or_allowing_tools(self):
        self.row()
        self.hook('Stop',terminationReason='TERMINAL_CUSTOM_HOOK',fullyIdle=False)
        self.assertFalse(self.hook('PreInvocation'))
        self.assertEqual(self.hook('PreToolUse')['decision'],'deny')
        self.assertEqual(self.hook('PostInvocation')['terminationBehavior'],'terminate')
        self.assertFalse(self.receipt.exists())
