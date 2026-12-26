import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from uuid import uuid4

import workspace
from sync_legacy import _directory,_save


class LongContext(TestCase):
    def setUp(self):
        temp=TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name).resolve()
        self.thread='123456789012345678'
        self.folder=_directory(self.root,self.thread)
        patcher=patch.object(workspace,'ROOT',self.root)
        patcher.start()
        self.addCleanup(patcher.stop)

    def descriptor(self,turns):
        shared=json.dumps(turns,ensure_ascii=False)
        uid=str(uuid4())
        _save(self.folder,'exchange-'+uid+'.json',shared)
        pin='a'*64
        digest=hashlib.sha256((self.thread+'\0'+pin+'\0'+shared).encode()).hexdigest()
        return dict(role='codex',pin=pin,ownerTools=True,historyFile=dict(
            id=uid,digest=digest,bytes=len(shared.encode())))

    def test_large_shared_context_and_native_records(self):
        turns=[dict(answer='a'*65536) for _ in range(258)]+[dict(answer='last Discord')]
        local=self.descriptor(turns)
        self.assertGreater(local['historyFile']['bytes'],16*1024*1024)
        prompt=workspace.project_reference(self.thread,local,self.root)
        self.assertIn('last Discord',prompt)
        self.assertLess(len(prompt.encode()),32000)
        file=self.folder/'project-context.json'
        self.assertEqual(file.stat().st_mode&0o777,0o600)
        self.assertEqual(len(file.read_bytes().splitlines()),len(turns)+2)
        self.assertEqual(json.loads(file.read_bytes()),turns)
        mixed=[dict(answer='last Discord'),dict(origin='native',answer='x'*40000),
               dict(origin='native',answer='last native')]
        prompt=workspace.reference(self.thread,json.dumps(mixed))
        self.assertIn('last Discord',prompt)
        self.assertIn('last native',prompt)

    def test_no_scope_change_tamper_or_link(self):
        local=self.descriptor([dict(answer='x')])
        for change in [dict(pin='wrong'),dict(sharedContext='other'),dict(ownerTools=False)]:
            with self.assertRaises(workspace.Stop):
                workspace._load_shared(self.thread,local|change)
        file=self.folder/('exchange-'+local['historyFile']['id']+'.json')
        file.write_text(file.read_text().replace('x','y'))
        with self.assertRaises(workspace.Stop):
            workspace._load_shared(self.thread,local)
        file.unlink()
        file.symlink_to(self.root)
        with self.assertRaises(OSError):
            workspace._load_shared(self.thread,local)
