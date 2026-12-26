import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from uuid import uuid4

from agy_native import AgyError
import desktop_discovery as dd


class DesktopDiscovery(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cwd = Path(tmp.name).resolve() / '项目 #1'
        self.cwd.mkdir()
        self.uri = self.cwd.as_uri()
        index = self.cwd.parent / 'index.db'
        db = sqlite3.connect(index, isolation_level=None)
        self.addCleanup(db.close)
        self.db = db
        db.executescript("""
            CREATE TABLE conversation_summaries(
              conversation_id PRIMARY KEY, workspace_uris, pinned DEFAULT 0,
              app_data_dir DEFAULT 'antigravity', source DEFAULT '',
              non_top_level DEFAULT 0, nesting_depth DEFAULT 0, killed DEFAULT 0,
              parent_conversation_id DEFAULT '', spawner_conversation_id DEFAULT '',
              battle_id DEFAULT '');
            CREATE VIRTUAL TABLE conversations_fts USING fts5(
              conversation_id UNINDEXED, archived UNINDEXED, title);
        """)
        dbpatch = patch.object(dd, '_INDEX', index)
        dbpatch.start()
        self.addCleanup(dbpatch.stop)
        verify = patch.object(dd.desktop_sidecar, 'project')
        self.verify = verify.start()
        self.addCleanup(verify.stop)

    def add(self, folders=None, flags=(0,), **values):
        row = dict(conversation_id=str(uuid4()), workspace_uris=json.dumps(
            [self.uri] if folders is None else folders))
        row.update(values)
        fields = ','.join(row)
        placeholders = ','.join(':' + key for key in row)
        self.db.execute(f'INSERT INTO conversation_summaries ({fields}) VALUES ({placeholders})', row)
        sid = row['conversation_id']
        self.db.executemany('INSERT INTO conversations_fts(conversation_id, archived) VALUES (?, ?)',
                            [(sid, flag) for flag in flags])
        return sid

    def test_exact_desktop_project_only(self):
        for folders in ([], [self.uri, 'file:///other'], [self.uri + '-copy'],
                        [self.cwd.parent.as_uri()], [self.uri + '/sub'], self.uri):
            self.add(folders)
        for flags in ((1,), (1, 0), (), (None,)):
            self.add(flags=flags)
        for field, value in dict(source='CORTEX_TRAJECTORY_SOURCE_CLI',
                                 app_data_dir='antigravity-cli', killed=1, nesting_depth=1,
                                 parent_conversation_id='parent', non_top_level=1,
                                 battle_id='battle', spawner_conversation_id='child',
                                 workspace_uris='{', conversation_id='../other').items():
            self.add(**{field: value})
        self.assertIsNone(dd.discover(self.cwd))
        self.verify.assert_not_called()
        sid = self.add([self.uri + '/'], flags=(0, 0))
        self.assertEqual(dd.discover(self.cwd), sid)
        self.verify.assert_called_once_with(sid, self.cwd)

    def test_only_unique_pin_resolves_ambiguity(self):
        self.add()
        self.add()
        with self.assertRaisesRegex(AgyError, 'ambiguous'):
            dd.discover(self.cwd)
        self.verify.assert_not_called()
        sid = self.add(pinned=1)
        self.assertEqual(dd.discover(self.cwd), sid)
        self.add(pinned=1)
        with self.assertRaisesRegex(AgyError, 'ambiguous'):
            dd.discover(self.cwd)
        self.verify.assert_called_once_with(sid, self.cwd)

    def test_live_mismatch_never_tries_other_sessions(self):
        self.add()
        sid = self.add(pinned=1)
        self.verify.side_effect = AgyError('desktop_project_mismatch')
        with self.assertRaisesRegex(AgyError, 'mismatch'):
            dd.discover(self.cwd)
        self.verify.assert_called_once_with(sid, self.cwd)

    def test_incompatible_index_and_absent_index(self):
        self.db.execute('DROP TABLE conversation_summaries')
        with self.assertRaisesRegex(AgyError, 'discovery_unavailable'):
            dd.discover(self.cwd)
        missing = self.cwd / 'absent.db'
        with patch.object(dd, '_INDEX', missing):
            self.assertIsNone(dd.discover(self.cwd))
            self.assertFalse(missing.exists())
        self.verify.assert_not_called()

    def setup_binding(self):
        import sync_legacy as sl
        self.root=self.cwd.parent
        self.thread='1000000000000000002'
        self.old=str(uuid4())
        self.pin=sl._identity(self.cwd,self.thread,self.old)['pin']
        sl.bind_created(self.root,self.cwd,self.thread,self.old,self.pin)
        (self.root/'conversations').mkdir()
        self.args=(self.root,self.cwd,self.thread,self.pin,self.old,'model')
        def project(sid,cwd):
            if sid==self.old:raise AgyError('desktop_conversation_missing')
        self.verify.side_effect=project

    def test_only_confirmed_missing_rebinds(self):
        import sync_legacy as sl
        self.setup_binding()
        new=self.add()
        self.assertEqual(dd.recover(*self.args),new)
        self.assertEqual(sl.binding(self.root,self.cwd,self.thread,new),(new,True))
        file=sl._directory(self.root,self.thread)/('antigravity-binding-'+self.old+'.json')
        self.assertEqual(json.loads(file.read_bytes())['selected'],self.old)

    def test_missing_creates_new_scoped_session(self):
        self.setup_binding()
        sid=str(uuid4())
        with patch('desktop_create.create',return_value=sid) as create:
            self.assertEqual(dd.recover(*self.args),sid)
            create.assert_called_once_with(self.cwd,self.pin,'model',replacing=self.old)

    def test_keep_binding_if_not_confirmed_deleted(self):
        import sync_legacy as sl
        self.setup_binding()
        self.add()
        dbfile=self.root/'conversations'/(self.old+'.db')
        dbfile.touch()
        with self.assertRaisesRegex(AgyError,'missing'):dd.recover(*self.args)
        dbfile.unlink()
        self.add(conversation_id=self.old,flags=(1,))
        with self.assertRaisesRegex(AgyError,'missing'):dd.recover(*self.args)
        self.db.execute('DELETE FROM conversation_summaries WHERE conversation_id=?',(self.old,))
        for exc in (AgyError('desktop_metadata_unavailable'),AgyError('desktop_project_mismatch'),TimeoutError()):
            self.verify.side_effect=exc
            with self.assertRaises(type(exc)):dd.recover(*self.args)
        self.assertEqual(sl.binding(self.root,self.cwd,self.thread,self.old),(self.old,True))

    def test_missing_with_two_choices_stays_bound(self):
        self.setup_binding()
        self.add()
        self.add()
        with self.assertRaisesRegex(AgyError,'ambiguous'):dd.recover(*self.args)
