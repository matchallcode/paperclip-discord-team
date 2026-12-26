"""Read-only macOS GUI LaunchAgent and local endpoint probe.

Before a planned restart, save stdout from python3 -B recovery_check.py to a
private JSON file. After signing in, run again with --baseline /path/to/file.
Exit 0 means ready now, and a later boot if a baseline was supplied. This does
not attest to a power cycle, unattended login, or Discord message delivery.
"""
import argparse
import calendar
import hashlib
import http.client
import json
import os
from pathlib import Path
import plistlib
import re
import stat
import subprocess
import sys
import time
import uuid

PORTS = {'paperclip': 43121, 'musepc': 43122, 'musegate': 43123, 'musetunnel': 43124,
         'dotpc': 43125, 'dotgate': 43126, 'dottunnel': 43127, 'bridge': None}


def query(*args):
    # No shell, no credentials, no output from launchctl or process logs is forwarded.
    return subprocess.run(args, env={'LC_ALL': 'C', 'TZ': 'UTC'}, check=True,
                          timeout=5, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          text=True, errors='replace').stdout


def local_health(name, port):
    tunnel = name.endswith('tunnel')
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=2)
    try:
        conn.request('GET', '/ready' if tunnel else '/api/health')
        response = conn.getresponse()
        if response.status != 200:
            return False
        info = json.loads(response.read(65536))
        if not isinstance(info, dict):
            return False
        if tunnel:
            count = info.get('readyConnections')
            return info.get('status') == 200 and type(count) is int and count > 0
        return info.get('status') == 'ok'
    finally:
        conn.close()


def marker(path, started):
    # A stale bridge log from the last process or a degraded startup is insufficient.
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_mtime < started:
            return False
        f.seek(max(info.st_size - 65536, 0))
        lines = f.read(65536).splitlines()
    for line in reversed(lines):
        if line.startswith(b'Discord bridge '):
            return line == b'Discord bridge started with team discussion.'
        if b'startup_recovery_complete' in line or line.endswith(b' verified'):
            return False
    return False


def check_service(name, label, boot_time):
    plist = Path.home() / 'Library/LaunchAgents' / (label + '.plist')
    config = plistlib.loads(plist.read_bytes())
    target = f'gui/{os.getuid()}/{label}'
    job = query('/bin/launchctl', 'print', target)
    attrs = dict(re.findall(r'^\t([^\t\n=]+?) = (.+)$', job, re.M))
    flags = set(attrs.get('properties', '').split(' | '))
    configured = (config.get('Label') == label and config.get('RunAtLoad') is True
                  and config.get('KeepAlive') is True and not config.get('Disabled')
                  and {'keepalive', 'runatload'} <= flags and attrs.get('path') == str(plist))
    pid = int(attrs.get('pid', '0'))
    if attrs.get('state') != 'running' or pid <= 0:
        return {'ready': False, 'configured': configured, 'running': False}
    start = query('/bin/ps', '-p', str(pid), '-o', 'lstart=').strip()
    started = calendar.timegm(time.strptime(start, '%a %b %d %H:%M:%S %Y'))
    port = PORTS[name]
    if port:
        sockets = query('/usr/sbin/lsof', '-nP', '-a', '-p', str(pid), '-iTCP', '-sTCP:LISTEN', '-Fn')
        healthy = 'n127.0.0.1:' + str(port) in sockets.splitlines()
        if healthy and not name.endswith('gate'):
            healthy = local_health(name, port)
    else:
        sockets = query('/usr/sbin/lsof', '-nP', '-a', '-p', str(pid), '-iTCP', '-sTCP:ESTABLISHED', '-Fn')
        healthy = any('->' in line for line in sockets.splitlines()) and marker(config['StandardOutPath'], started)
    return dict(ready=configured and boot_time <= started <= time.time() and healthy,
                configured=configured, running=True, started=started, healthy=healthy, runs=int(attrs['runs']))


def snapshot(prefix):
    session = uuid.UUID(query('/usr/sbin/sysctl', '-n', 'kern.bootsessionuuid').strip())
    stamp = query('/usr/sbin/sysctl', '-n', 'kern.boottime')
    boot_time = int(re.search(r'\bsec = (\d+)', stamp)[1])
    services = {}
    for name in PORTS:
        try:
            services[name] = check_service(name, prefix + '.' + name, boot_time)
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError,
                plistlib.InvalidFileException, http.client.HTTPException) as exc:
            services[name] = {'ready': False, 'reason': type(exc).__name__}
    return {'prefix': prefix, 'boot': hashlib.sha256(session.bytes).hexdigest()[:24],
            'boot_time': boot_time, 'checked': int(time.time()), 'services': services,
            'ready': all(v['ready'] for v in services.values())}


def compare(before, now):
    if (not isinstance(before, dict) or before.get('prefix') != now['prefix']
            or not re.fullmatch('[0-9a-f]{24}', str(before.get('boot', '')))
            or not isinstance(before.get('services'), dict)
            or before['services'].keys() != now['services'].keys()
            or type(before.get('checked')) is not int or type(before.get('boot_time')) is not int
            or not 0 < before['boot_time'] <= before['checked'] <= now['checked']):
        raise ValueError('invalid baseline')
    if before['boot'] == now['boot']:
        return 'same_boot'
    if before['checked'] >= now['boot_time']:
        return 'inconsistent_time'
    return 'ready_after_boot' if now['ready'] else 'unready_after_boot'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--prefix', default='local.matchall.discordlab')
    parser.add_argument('--baseline', type=Path)
    args = parser.parse_args()
    if sys.platform != 'darwin' or not re.fullmatch(r'[\w.-]{1,128}', args.prefix):
        parser.error('requires macOS and a LaunchAgent label prefix')
    try:
        result = snapshot(args.prefix)
        if args.baseline:
            result['comparison'] = compare(json.loads(args.baseline.read_bytes()), result)
        print(json.dumps(result, indent=2))
        return 0 if result['ready'] and (not args.baseline or result['comparison'] == 'ready_after_boot') else 1
    except (OSError, ValueError, TypeError, subprocess.SubprocessError) as exc:
        print(json.dumps({'ready': False, 'reason': type(exc).__name__}))
        return 2


if __name__ == '__main__':
    sys.exit(main())
