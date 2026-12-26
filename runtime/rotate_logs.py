"""Run before Paperclip starts. Archive only an idle, private server.log.

Use --apply to enable changes. Existing archives are never pruned. Startup
must serialize this command and the server start under the same launcher.
"""
from pathlib import Path
import argparse
import gzip
import hashlib
import json
import os
import shutil
import stat
import subprocess
import tempfile

THRESHOLD=16*1024*1024


def idle(path):
    try:
        p=subprocess.run(['/usr/sbin/lsof','-nP',str(path)],timeout=8,
                         capture_output=True)
    except (OSError,subprocess.SubprocessError):
        return False
    return p.returncode==1 and not p.stdout and not p.stderr


def digest(stream):
    checksum=hashlib.sha256()
    for block in iter(lambda:stream.read(1024*1024),b''):
        checksum.update(block)
    return checksum.digest()


def identity(path):
    s=path.lstat()
    if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.getuid() or s.st_nlink!=1:
        return None
    return s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns


def rotate(root,apply=False):
    parent=root.lstat()
    if (root.resolve()!=root or parent.st_uid!=os.getuid() or parent.st_mode & 0o022):
        return 'unsafe'
    path=root/'server.log'
    try:
        original=identity(path)
    except FileNotFoundError:
        return 'missing'
    if not original:
        return 'unsafe'
    size=original[2]
    if size<=THRESHOLD:
        return 'small'
    if not idle(path):
        return 'busy_or_unknown'
    if not apply:
        return 'eligible'
    if shutil.disk_usage(root).free < size*2+(512<<20):
        return 'disk_low'
    # A private temporary directory avoids exposing raw logs. Publish by
    # hardlink only after decompression and a full byte digest comparison.
    with tempfile.TemporaryDirectory(dir=root,prefix='.archive-') as folder:
        tmp=Path(folder)/'compressed'
        with os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW),'rb') as src:
            if identity(path)!=original or os.fstat(src.fileno()).st_ino!=original[1]:
                return 'changed'
            with tmp.open('xb') as dst:
                os.fchmod(dst.fileno(),0o600)
                with gzip.GzipFile(filename='',mode='wb',fileobj=dst,compresslevel=3) as gz:
                    shutil.copyfileobj(src,gz,1024*1024)
                dst.flush()
                os.fsync(dst.fileno())
            src.seek(0)
            with gzip.open(tmp,'rb') as gz:
                if digest(src)!=digest(gz):
                    return 'changed'
        if not idle(path) or identity(path)!=original:
            return 'changed'
        final=root/f'server.log.{original[3]}.{original[1]}.gz'
        try:
            os.link(tmp,final)
        except FileExistsError:
            return 'archive_exists'
        # Avoid deleting a replacement or new material on a racing start.
        if not idle(path) or identity(path)!=original:
            return 'retained'
        path.unlink()
    return 'archived'


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply',action='store_true')
    try:
        result=rotate(Path(__file__).resolve().parent,parser.parse_args().apply)
    except (OSError,EOFError):
        result='io_error'
    print(json.dumps(dict(rotation=result)))
