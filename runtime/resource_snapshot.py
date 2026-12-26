"""Read-only macOS resource snapshot. Prints no user paths or command lines."""
from pathlib import Path
import argparse
import json
import os
import re
import shutil
import subprocess
import time

import rotate_logs


def read(*args):
    try:
        return subprocess.check_output(args, text=True, timeout=10,
                                       stderr=subprocess.DEVNULL).strip()
    except (OSError, subprocess.SubprocessError):
        return ''


def bridge_pid():
    info=read('/bin/launchctl','print',f'gui/{os.getuid()}/local.matchall.discordlab.bridge')
    m=re.search(r'^\s*pid = (\d+)\s*$', info, re.M)
    return int(m[1]) if m else None


def allocated(path):
    if path.is_symlink() or not path.exists():
        return None
    size=read('/usr/bin/du','-skx',str(path)).split()
    return int(size[0])*1024 if size and size[0].isdigit() else None


def snapshot(root):
    pid=bridge_pid()
    rss=read('/bin/ps','-p',str(pid),'-o','rss=') if pid else ''
    free=shutil.disk_usage(root).free
    sizes={key:allocated(root/key) for key in ('projects','handoffs','server.log','discord.sqlite','discord.sqlite-wal')}
    return dict(time=int(time.time()), bridgePid=pid,
                bridgeRssBytes=int(rss)*1024 if rss.isdigit() else None,
                diskAvailableBytes=free, diskBelow40GiB=free<40*(1<<30),
                allocatedBytes=sizes,serverLogs=rotate_logs.usage(root))


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root',type=Path,default=Path(__file__).resolve().parent)
    print(json.dumps(snapshot(parser.parse_args().root.resolve(strict=True))))
