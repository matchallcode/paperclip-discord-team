"""Read local identity pins from owner-only metadata next to the deployed code."""
import json
import os
import stat
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent

def deployment():
    with os.fdopen(os.open(ROOT / 'deployment.json', os.O_RDONLY | os.O_NOFOLLOW)) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError('invalid deployment file')
        return json.load(stream)

def read(name):
    result = subprocess.run(['/usr/bin/security', 'find-generic-password', '-a', name,
                             '-s', deployment()['keychainService'], '-w'],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15)
    if result.returncode == 44:
        return None
    if result.returncode:
        raise RuntimeError('Keychain locked')
    return result.stdout.decode().strip()
