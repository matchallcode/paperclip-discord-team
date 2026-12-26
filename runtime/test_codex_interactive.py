import io
import json
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock

from codex_interactive import messages, respond

SID='aaaccccc-1234-40a0-8030-100000000001'
TURN='turn'
NOTE='123456789012345679'
USER='item/tool/requestUserInput'
MCP='mcpServer/elicitation/request'


class Interactive(TestCase):
    def stream(self,receipt):
        proc=SimpleNamespace(stdout=io.BytesIO(b''.join(json.dumps(msg).encode()+b'\n' for msg in [
            dict(id='steer-'+NOTE,**receipt),
            dict(method='item/started',params={'turnId':TURN}),
            dict(method='turn/completed',params=dict(threadId=SID,turn=dict(id=TURN))) ])))
        steer=Mock()
        steer.peek.return_value=dict(id=NOTE,text='a second task')
        event,send=Mock(),Mock()
        out=list(messages(proc,SID,TURN,send,event,steer))
        self.assertEqual([x['method'] for x in out],['item/started','turn/completed'])
        send.assert_called_once_with(id='steer-'+NOTE,method='turn/steer',
            params=dict(threadId=SID,expectedTurnId=TURN,clientUserMessageId=NOTE,
                        input=[dict(text='a second task',type='text')]))
        return steer,event

    def test_matching_receipt_once(self):
        steer,event=self.stream(dict(result={'turnId':TURN}))
        steer.ack.assert_called_once_with(NOTE,'sent')
        event.assert_called_once_with('steered')

    def test_explicit_error_and_unknown_delivery(self):
        steer,event=self.stream(dict(error={'code':-32000}))
        steer.ack.assert_called_once_with(NOTE,'rejected')
        event.assert_not_called()
        steer,event=self.stream(dict(result={'turnId':'another'}))
        steer.ack.assert_not_called()
        event.assert_not_called()

    def test_user_questions(self):
        q=dict(id='a',header='Choice',question='Which?',isSecret=False,isOther=False,
               options=[dict(label='A',description='Alpha'),dict(label='B',description='Beta')])
        p=dict(threadId=SID,turnId=TURN,questions=[q,dict(q,id='b',options=None)])
        self.assertEqual(respond(USER,p,SID,TURN,Mock(side_effect=[1,'text'])),
                         {'answers':{'a':{'answers':['B']},'b':{'answers':['text']}}})
        for patch in (dict(turnId='other'),dict(threadId='other'),dict(questions=[dict(q,isSecret=True)])):
            ask=Mock()
            self.assertEqual(respond(USER,p|patch,SID,TURN,ask),dict(answers={}))
            ask.assert_not_called()

    def test_mcp_bounded_form_only(self):
        p=dict(threadId=SID,turnId=TURN,mode='form',message='Choose task',serverName='demo',
               requestedSchema=dict(type='object',properties=dict(mode=dict(type='string',enum=['a','b']),
                                     show=dict(type='boolean'),other=dict(type='string'))))
        self.assertEqual(respond(MCP,p,SID,TURN,Mock(side_effect=[0,1,'hello'])),
                         dict(action='accept',content=dict(mode='a',show=False,other='hello'),_meta=None))
        for patch in (dict(mode='url'),dict(turnId=None),dict(message='Send password'),
                      dict(requestedSchema=dict(type='object',properties=dict(password=dict(type='string'))))):
            ask=Mock()
            self.assertEqual(respond(MCP,p|patch,SID,TURN,ask),dict(action='cancel',content=None,_meta=None))
            ask.assert_not_called()
