"""Local tool resolution check. Only report booleans, never run project binaries."""
import json
from pathlib import Path
import shutil
import sys

from dev_env import environment

TOOLS = ('codex','agy','gh','git','node','pnpm','npm','python3','uv','go','cargo',
         'rustc','flutter','dart','adb','java','javac','docker','xcodebuild','xcrun')


def check(root):
    env = environment(root)
    result = {name:bool(shutil.which(name,path=env['PATH'])) for name in TOOLS}
    # The stock macOS java shim exists even on machines without an installed JDK.
    for name in ('java','javac'):
        if shutil.which(name,path=env['PATH'])=='/usr/bin/'+name:
            result[name] = False
    return {'resolved':result, 'sdkVariables':sorted(set(env)-{'PATH'})}


if __name__ == '__main__':
    print(json.dumps(check(Path(sys.argv[1]).resolve() if len(sys.argv)>1 else Path.cwd())))
