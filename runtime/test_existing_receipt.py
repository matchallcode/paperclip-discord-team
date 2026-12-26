"""Remote retries never assign work. Require exact text, role scope and a unique task."""
import unittest
from unittest.mock import Mock
import uuid
from muse import existing, Stop


class ReceiptTest(unittest.TestCase):
    def test_only_read_and_require_complete_detail(self):
        item=dict(id=str(uuid.uuid4()),title='exact',description='long prompt')
        board=Mock(root='companies/bound/')
        board.api.side_effect=[[dict(item,description='long')],item]
        self.assertEqual(existing(board,'exact','long prompt'),item)
        self.assertEqual([c.args for c in board.api.call_args_list],
                         [('companies/bound/issues?limit=100',),('issues/'+item['id'],)])
        board.validate.assert_called_once_with(item)

    def test_refuse_duplicates_absent_or_changed_text(self):
        item=dict(id=str(uuid.uuid4()),title='exact',description='old')
        for rows in [[],[item,item],[item]]:
            board=Mock(root='companies/bound/')
            board.api.side_effect=[rows,item]
            with self.assertRaises(Stop):
                existing(board,'exact','new')

    def test_valid_saved_receipt_reads_detail_directly_and_rejects_scope_change(self):
        item=dict(id=str(uuid.uuid4()),title='exact',description='full')
        board=Mock(root='companies/bound/')
        board.api.return_value=item
        self.assertEqual(existing(board,'exact','full',item['id']),item)
        board.api.assert_called_once_with('issues/'+item['id'])
        for issue in [str(uuid.uuid4()),'bad/id',False]:
            with self.assertRaises(Stop):
                existing(board,'exact','full',issue)
        with self.assertRaises(Stop):
            existing(board,'exact','new',item['id'])

    def test_walk_legacy_offsets_and_check_uniqueness_across_pages(self):
        item=dict(id=str(uuid.uuid4()),title='exact',description='full')
        first=[dict(id=str(uuid.uuid4()),title='other') for _ in range(100)]
        board=Mock(root='companies/bound/')
        board.api.side_effect=[first,{'issues':[item]},item]
        self.assertEqual(existing(board,'exact','full'),item)
        self.assertEqual(board.api.call_args_list[1].args,('companies/bound/issues?limit=100&offset=100',))
        first[0]['title']='exact'
        for second in ([item], first):
            board.api.side_effect=[first,second]
            with self.assertRaisesRegex(Stop,'receipt_not_unique'):
                existing(board,'exact','full')
