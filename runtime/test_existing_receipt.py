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
