"""No installed SDK or active desktop account is needed for these tests."""
from contextlib import nullcontext
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import agy_native
import codex_native
import dev_env


class Tools(unittest.TestCase):
    def setUp(self):
        tmp=self.enterContext(tempfile.TemporaryDirectory())
        root=Path(tmp).resolve()
        self.home=root/'home'
        self.brew=root/'brew'
        self.project=root/'project'
        self.project.mkdir()
        self.home.mkdir()
        self.enterContext(patch.dict(os.environ,dict(HOME=str(self.home),PATH=str(self.project),
                JAVA_HOME='/bad',DISCORD_BOT_TOKEN='never',PDT_CODEX_BIN=str(self.home/'cli/codex'),
                PDT_AGY_BIN=str(self.home/'app/agy')),clear=True))
        self.enterContext(patch.object(dev_env,'_BREW',self.brew))

    def exe(self,path):
        path.parent.mkdir(exist_ok=True,parents=True)
        path.write_text('not executed')
        path.chmod(0o700)
        return str(path)

    def test_real_sdk_precedes_shims_and_only_sdk_environment_is_added(self):
        java=self.exe(self.brew/'opt/openjdk@21/libexec/openjdk.jdk/Contents/Home/bin/java')
        self.exe(self.brew/'bin/java')
        self.exe(self.brew/'bin/python3')
        py=self.exe(self.brew/'opt/python@3.13/libexec/bin/python3')
        self.exe(self.project/'java')
        codex=self.exe(self.home/'cli/codex')
        agy=self.exe(self.home/'app/agy')
        env=dev_env.environment(self.project)
        self.assertEqual(env['JAVA_HOME'],str(Path(java).parents[1]))
        self.assertEqual(set(env),{'PATH','JAVA_HOME'})
        self.assertNotIn(str(self.project),env['PATH'])
        for name,expected in [('java',java),('python3',py),('codex',codex),('agy',agy)]:
            self.assertEqual(shutil.which(name,path=env['PATH']),expected)
        self.assertEqual(env['PATH'],codex_native._local_path())
        with patch.object(agy_native,'_process',return_value=nullcontext()) as process:
            with agy_native._client(self.project,None,None,lambda _:True,'/fake',
                                    network=True,owner_tools=True):
                pass
            self.assertEqual(process.call_args.args[2]['JAVA_HOME'],env['JAVA_HOME'])
            self.assertNotIn('DISCORD_BOT_TOKEN',process.call_args.args[2])

    def test_only_installed_numeric_versions_are_considered(self):
        default=self.exe(self.brew/'opt/node@24/bin/node')
        custom=self.exe(self.brew/'opt/node@22/bin/node')
        marker=self.project/'.nvmrc'
        def selected():
            return shutil.which('node',path=dev_env.environment(self.project)['PATH'])
        marker.write_text('v22.3.0\n')
        self.assertEqual(selected(),custom)
        restricted=dev_env.environment(self.project,owner=False)
        self.assertEqual(set(restricted),{'PATH'})
        self.assertEqual(shutil.which('node',path=restricted['PATH']),default)
        for invalid in ('99','../../bin','$(echo 22)','22'+' '*100):
            marker.write_text(invalid)
            self.assertEqual(selected(),default)
        marker.unlink()
        external=self.home/'outside'
        external.write_text('22')
        marker.symlink_to(external)
        self.assertEqual(selected(),default)

    def test_preflight_is_metadata_only(self):
        exe=self.home/'.local/bin/gh'
        self.exe(exe)
        marker=self.home/'unexpected'
        exe.write_text('#!/bin/sh\ntouch '+str(marker))
        result=subprocess.run([sys.executable,'-B',str(Path(__file__).with_name('desktop-preflight.py')),
              str(self.project)],capture_output=True,check=True,text=True)
        self.assertTrue(json.loads(result.stdout)['resolved']['gh'])
        self.assertNotIn(str(self.home),result.stdout)
        self.assertNotIn('never',result.stdout)
        self.assertFalse(marker.exists())
