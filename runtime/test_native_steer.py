import json
from unittest import TestCase

import test_native_writeback as fixture
from native_steer import Steering


class TestSteering(TestCase):
    def setUp(self):
        fixture.Writeback.setUp(self)
        self.data['development']['status']='executing'
        self.data['models']={'codex':{'model':'demo'}}
        self.db.execute("UPDATE team_discussion SET state='running',payload=?",(json.dumps(self.data),))
        self.db.execute("CREATE TABLE team_steer(message TEXT PRIMARY KEY,thread TEXT,origin TEXT,state TEXT,payload TEXT)")
        self.msg='123456789012345680'
        self.data['local']['prompt']='additional tests'
        self.db.execute("INSERT INTO team_steer VALUES (?,?,?,'steer',?)",
                        (self.msg,fixture.THREAD,fixture.MESSAGE,json.dumps(self.data)))
        self.db.commit()
        self.channel=Steering(self.root,fixture.MESSAGE,fixture.THREAD,self.data['local']['pin'])

    def test_sent_once(self):
        self.assertEqual(self.channel.peek(),dict(id=self.msg,text='additional tests'))
        self.assertIsNone(self.channel.peek())
        self.channel.ack(self.msg,'sent')
        self.assertEqual(self.state(),'sent')
        self.channel.ack(self.msg,'rejected')
        self.assertEqual(self.state(),'sent')

    def state(self):
        return self.db.execute('SELECT state FROM team_steer').fetchone()[0]

    def test_rejected_is_queued(self):
        self.channel.peek()
        self.channel.ack(self.msg,'rejected')
        self.assertIsNone(self.channel.peek())
        self.assertEqual(self.state(),'queued')

    def test_late_response_never_restarts_stopped_input(self):
        self.channel.peek()
        self.db.execute("UPDATE team_steer SET state='stopped'")
        self.db.commit()
        self.channel.ack(self.msg,'rejected')
        self.assertEqual(self.state(),'stopped')

    def test_reject_changed_owner_and_stopped_turn(self):
        self.data['initiator']='other'
        self.db.execute('UPDATE team_steer SET payload=?',(json.dumps(self.data),))
        self.db.commit()
        self.assertIsNone(self.channel.peek())
        self.data['initiator']=fixture.THREAD
        self.db.execute('UPDATE team_steer SET payload=?',(json.dumps(self.data),))
        self.db.execute("UPDATE team_discussion SET state='stopped'")
        self.db.commit()
        self.assertIsNone(self.channel.peek())
