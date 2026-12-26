import test from 'node:test'
import assert from 'node:assert/strict'
import {copyFileSync,writeFileSync,mkdtempSync,readFileSync,realpathSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'

// Exercise the production detached pipe and repo dispatch with a stand-in suite.
// Its grandchild ignores TERM, retains stdout, and exits after a short failsafe.
for(const stop of [false,true])test('multi executor clears descendants on '+(stop?'stop':'normal exit'),async t=>{
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'pdt-launch-')))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const file=name=>join(dir,name)
 for(const name of ['execute.py','repoexec.py','gitops.py'])
  copyFileSync(new URL(name,import.meta.url),file(name))
 const source=readFileSync(new URL('launch.mjs',import.meta.url),'utf8')
 writeFileSync(file('launch.mjs'),process.platform==='darwin'?source:source.replace('/opt/homebrew/bin/python3','/usr/bin/python3'))
 writeFileSync(file('workspace.py'),'def watch_parent():\n    import os\n    assert os.getpgrp()==os.getpid()\n    import pathlib\n    pathlib.Path(__file__).with_name("guard").touch()\n')
 writeFileSync(file('multiproject.py'),`
import subprocess,sys,time
def project(q,root):
    proc=subprocess.Popen([sys.executable,'-c',"""
import signal,time,pathlib
signal.signal(signal.SIGTERM,signal.SIG_IGN)
pathlib.Path('ready').touch()
time.sleep(2)
pathlib.Path('leaked').touch()
"""],cwd=root.parent)
    while not (root.parent/'ready').exists():
        if proc.poll() is not None: raise RuntimeError()
        time.sleep(.01)
    if q['stop']: proc.wait()
    return dict(ok=True)
`)
 const {launch}=await import(pathToFileURL(file('launch.mjs')))
 const result=await launch({multi:true,op:'suite',stop},{stopped:()=>stop&&existsSync(file('ready'))})
 assert.equal(result.ok,!stop)
 assert.equal(existsSync(file('ready')),true)
 assert.equal(existsSync(file('leaked')),false)
 assert.equal(existsSync(file('guard')),true)
})
