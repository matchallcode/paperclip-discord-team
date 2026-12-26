import json
import unittest

import multiauthor as multi
from execute import Stop


class CompactAuthor(unittest.TestCase):
    def test_index_and_test_excerpt_keep_target_and_preserve_unseen_code(self):
        path = 'scripts/test_health.py'
        source = ('import health\n' + '# omitted\n'*500 +
                  'def test_unknown_failure(): pass\n' + '# other\n'*500)
        data = dict(context='Read-only Git index.\n'+'unrelated\n'*800+path+'\n  imports health\n',
                    assignments={'antigravity':[path]}, proposal='failure unknown', batch={path:source})
        before = multi._key(data)
        result = multi._focused(data)
        self.assertEqual(multi._key(data),before)
        self.assertLess(len(str(result)),5000)
        self.assertIn('imports health',result['context'])
        self.assertIn('import health',result['batch'][path]['excerpts'][0])
        anchor = 'def test_unknown_failure(): pass'
        self.assertIn(anchor,result['batch'][path]['excerpts'][1])
        with self.assertRaisesRegex(Stop,'full_rewrite'):
            multi._decode(json.dumps({path:'truncated'}),data['batch'],anchored=[path])
        edits = json.dumps({path:[dict(old=anchor,new='replacement')]})
        self.assertEqual(multi._decode(edits,data['batch'],anchored=[path])[path],
                         source.replace(anchor,'replacement'))

    def test_leave_caller_provided_context_intact(self):
        data = dict(context={'imports':['src/util.ts']})
        self.assertIs(multi._focused(data),data)
