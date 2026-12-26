import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

from execute import Stop
from gitops import tracked,save
from multiauthor import develop
from reviewer_index import ReviewIndex,consult


class NativeIndex(TestCase):
    def setUp(self):
        tmp=self.enterContext(tempfile.TemporaryDirectory())
        self.root=Path(tmp).resolve()
        self.tree=self.root/'candidate'
        self.tree.mkdir()
        (self.tree/'caller.py').write_text('from foo import total\nprint(total(8))\npassword="exampleSecret"\n')
        (self.tree/'foo.py').write_text('original\n')
        (self.tree/'private').mkdir()
        (self.tree/'private'/'file.py').write_text('personal')
        self.base=tracked(self.tree)
        self.index=ReviewIndex(self.tree,self.base,{'foo.py':'new code','test.py':'assert total(2)==3'})
        (self.tree/'untracked.py').write_text('untracked')

    def test_snapshot_and_pending_edits(self):
        found=self.index.query('{"find":"total"}')
        self.assertEqual(found['matches'],[['caller.py',1],['test.py',1]])
        self.assertEqual(self.index.query('{"read":"foo.py"}')['rows'],[[1,'new code']])
        self.assertEqual(self.index.query('{"read":"caller.py","line":2}')['rows'],
                         [[2,'print(total(8))'],[3,'[hidden]']])

    def test_reject_invalid_scope_and_mutated_snapshot(self):
        for name in ['untracked.py','../foo.py','/etc/passwd','private/file.py','.git/config','foo.py;ls']:
            self.assertIn('error',self.index.query(json.dumps(dict(read=name))))
        self.assertNotIn('caller.py',str(self.index.query('{"find":"exampleSecret"}')))
        (self.tree/'caller.py').write_text('edited')
        with self.assertRaisesRegex(Stop,'review_snapshot_changed'):
            self.index.query('{"read":"caller.py"}')
        (self.tree/'caller.py').unlink()
        (self.tree/'caller.py').symlink_to('untracked.py')
        with self.assertRaisesRegex(Stop,'review_snapshot_changed'):
            self.index.query('{"read":"caller.py"}')

    def test_caller_scan_has_continuation_and_bounded_queries(self):
        idx=ReviewIndex(self.tree,{},dict.fromkeys([str(i)+'.py' for i in range(47)],'test'))
        page=idx.query('{"find":"test"}')
        self.assertEqual(page['nextOffset'],32)
        self.assertEqual(len(idx.query('{"find":"test","offset":32}')['matches']),15)
        calls=[]
        consult(idx,'{}',lambda q:calls.append(q) or '{}',lambda:None)
        self.assertEqual(len(calls),8)
        self.assertIn('Final verdict',calls[-1])

    def test_local_native_authors_query_peers_without_context_in_digest_receipts(self):
        folder=self.root/'checkpoint'
        folder.mkdir(mode=0o700)
        save(folder/'base.json',self.base)
        requests=[]
        def native(role,prompt,choice,where):
            self.assertEqual(folder,where)
            body=json.loads(prompt.split('\n',1)[1])
            if 'batch' in body:
                return json.dumps({name:'candidate '+role for name in body['batch']})
            if 'peerDiff' in body:
                self.assertIn('read-only evidence',prompt)
                return '{"find":"total"}'
            if 'matches' in body:
                self.assertEqual(body['matches'],[['caller.py',1]])
                return '{"read":"caller.py","line":2}'
            self.assertEqual(body['rows'][0][1],'print(total(8))')
            requests.append(role)
            return 'PASS inspected references'
        with patch.dict('sys.modules',team_native=SimpleNamespace(ask=native)),patch('multiauthor.emit') as log:
            result=develop(self.tree,dict(codex=['foo.py'],antigravity=['test.py']),'contract',{},
                           dict(claw='checks'),folder=folder)
        self.assertCountEqual(requests,['codex','antigravity'])
        self.assertNotIn('total(8)',str(result)+str(log.call_args_list))
