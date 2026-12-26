"""The event path must never forward arbitrary agent text or tool arguments."""
import os
import subprocess
import time
import unittest

import claw


class ClawProgress(unittest.TestCase):
    def stream(self, data):
        r,w=os.pipe()
        with os.fdopen(w,'wb') as writer:
            writer.write(data)
        events=[]
        with os.fdopen(r,'rb') as reader:
            result=claw.drain(reader,events.append,time.monotonic()+2)
        return events,result

    def test_envelope(self):
        envelope=b'{\n "ok":true,\n "final":"PDT_CLAW:failed"\n}\n'
        events,data=self.stream(b'PDT_CLAW:model\nPDT_CLAW:opaque raw tool arguments\nPDT_CLAW:reply\nPDT_CLAW:completed\n'+envelope)
        self.assertEqual(events,['model','reply','completed'])
        self.assertEqual(claw.extract(subprocess.CompletedProcess([],0,data)),{'answer':'PDT_CLAW:failed'})

    def test_bound(self):
        events,raw=self.stream(b'PDT_CLAW:reply\n'*200+b'{}')
        self.assertEqual(len(events),128)
        self.assertEqual(raw,b'{}')

    def test_timeout(self):
        r,w=os.pipe()
        with os.fdopen(r,'rb') as reader,os.fdopen(w,'wb'):
            with self.assertRaises(subprocess.TimeoutExpired):
                claw.drain(reader,self.fail,time.monotonic()-1)

    def test_original_isolation(self):
        self.assertIn('"deny":["*"]',claw.REMOTE)
        self.assertIn('node:diagnostics_channel',claw.REMOTE)
        self.assertIn('openclaw/plugin-sdk/diagnostic-runtime',claw.REMOTE)
        self.assertIn('onDiagnosticEvent',claw.REMOTE)
        self.assertIn('run.execution_phase',claw.REMOTE)
        self.assertIn('"--message-file","-"',claw.REMOTE)
        self.assertNotIn('data.text',claw.REMOTE)
        compile(claw.REMOTE,'<openclaw-remote>','exec')

    def test_usage_is_numeric_only(self):
        import json
        events=[]
        result=dict(ok=True,final='OK',usage=dict(input=10,output=3),assistantTurns=2,
                    bridgeCalls=dict(search=1,describe=2,call=3),provider='private')
        for count in [10,-1,True,None,'private',10**40]:
            result['usage']['input']=count
            response=subprocess.CompletedProcess([],0,json.dumps(result))
            self.assertEqual(claw.extract(response,events.append),dict(answer='OK'))
        self.assertEqual(events,[dict(progress='usage',input=10,output=3,turns=2,bridgeCalls=6)])
