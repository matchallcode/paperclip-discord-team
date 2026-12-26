import json
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch

import native_writeback as wb
import test_native_writeback as fixture


class Reports(TestCase):
    setUp=fixture.Writeback.setUp

    def answer(self,text):
        self.data['development']['result']['delivered']['answer']=text
        self.db.execute('update team_discussion set payload=?',(json.dumps(self.data),))
        self.db.commit()

    def test_local_references_and_summary_on_non_retry_tick(self):
        self.answer(f'changed [file](file://{self.cwd}/a.ts) https://discord.com/channels/1/2/3?x=4 {fixture.MESSAGE} passed')
        stats={}
        with patch.object(wb,'inject',return_value='busy') as send:
            self.assertEqual(wb.poll(self.root,by_thread=stats),{'busy':1})
            self.assertEqual(send.call_args.args[-1],'changed [file](./a.ts) [Discord 消息] [ID] passed')
            self.assertEqual(wb.poll(self.root,by_thread=stats),{})
            self.assertEqual(stats,{fixture.THREAD:{'busy':1}})
            send.assert_called_once()

    def test_skip_is_recorded_without_body(self):
        self.answer('https://discord.com/api/webhooks/123/example-secret')
        stats={}
        with patch.object(wb,'inject') as send:
            self.assertEqual(wb.poll(self.root),{'skipped':1})
            self.assertEqual(wb.poll(self.root,by_thread=stats),{})
            self.assertEqual(stats,{fixture.THREAD:{'skipped':1}})
            send.assert_not_called()
        folder=wb._directory(self.root,fixture.THREAD)
        self.assertFalse(list(folder.glob('*.txt')))
        self.assertEqual(json.loads(next(folder.glob('*.json')).read_text()),
                         dict(status='skipped',reason='sensitive'))

    def test_large_report_local_only(self):
        body='x'*(1024*1024+1)
        self.answer(body)
        with patch.object(wb,'inject',return_value='accepted') as send:
            self.assertEqual(wb.poll(self.root),{'accepted':1})
            report=wb._directory(self.root,fixture.THREAD)/('codex-fork-'+fixture.MESSAGE+'.txt')
            self.assertIn(str(report),send.call_args.args[-1])
            self.assertEqual(report.read_text(),body)
            self.assertEqual(report.stat().st_mode & 0o777,0o600)

    def test_retry_order_and_unprocessed_queue(self):
        another=str(int(fixture.MESSAGE)+1)
        self.db.execute("insert into team_discussion values (?,?,'done',1,?)",
                        (another,fixture.THREAD,json.dumps(self.data)))
        self.db.commit()
        stats={}
        with patch.object(wb,'inject',side_effect=['busy','accepted']) as send:
            wb.poll(self.root,limit=1,by_thread=stats)
            self.assertEqual(stats[fixture.THREAD],dict(busy=1,pending=1))
            with patch.object(wb.time,'time',return_value=9999999999):
                wb.poll(self.root,limit=1,by_thread=stats)
            self.assertEqual(send.call_args.args[2],'fork-'+another)
            self.assertEqual(stats[fixture.THREAD],dict(busy=1,accepted=1))

    def test_no_false_negative_on_credentials(self):
        for value in ('a'*22+'.'+'b'*10+'.'+'c'*40,'user@example.invalid',
                      '/Users/elsewhere/filename','Bearer private','"api_key": "supersecret"'):
            self.assertEqual(wb._report(Path('/Users/example/code'),value),(None,'sensitive'))
