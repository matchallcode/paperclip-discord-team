"""Read local identity pins from owner-only metadata next to the deployed code."""
import json
import os
import stat
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent

def metadata(name):
    with os.fdopen(os.open(ROOT / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError('invalid deployment file')
        return json.load(stream)

def deployment():
    return metadata('deployment.json')


_EXTERNAL = {
    'claw': ('OpenClaw', 'OPENCLAW'),
    'dot': ('OpenAI Dot', 'DOT'),
    'dot2': ('OpenAI Dot 2', 'DOT2'),
    'grok': ('Grok', 'GROK'),
    'qwen': ('Qwen4', 'QWEN'),
}


def team_bots(apps):
    try:
        pins = metadata('team-bots.json')
    except FileNotFoundError:
        return {}
    if not isinstance(pins, dict) or not pins or set(pins) - {'grok', 'qwen'} not in (
        set(), {'claw', 'dot'}, {'claw', 'dot', 'dot2'}
    ):
        raise ValueError('invalid team bots')
    seen = set(apps.values())
    bots = {}
    for role, (display, suffix) in _EXTERNAL.items():
        if role not in pins:
            continue
        bot_id = pins[role]
        if not (isinstance(bot_id, str) and bot_id.isascii() and bot_id.isdecimal()
                and 17 <= len(bot_id) <= 20 and bot_id not in seen):
            raise ValueError('invalid ' + role + ' identity')
        seen.add(bot_id)
        bots[role] = dict(role=role, displayName=display, applicationId=bot_id,
                          botUserId=bot_id, tokenEnv='DISCORD_BOT_TOKEN_' + suffix,
                          enabled=True, hasMessageContentIntent=False)
    return bots


def check_discord_identity(role, bot, token, guild, channel, dc):
    if not token:
        raise SystemExit(role + ' missing Discord credential')
    me = dc('users/@me', token)
    if me.get('id') != bot['botUserId'] or me.get('bot') is not True:
        raise SystemExit(role + ' identity mismatch')
    room = dc('channels/' + channel, token)
    if room.get('id') != channel or room.get('guild_id') != guild:
        raise SystemExit(role + ' channel mismatch')


def check_grok(bot, token, guild, channel, dc):
    # Reuse the same read-only binding checks that run before each dispatch.
    check_discord_identity('grok', bot, token, guild, channel, dc)
    try:
        from grok import Grok
        Grok().verify()
    except Exception:
        raise SystemExit('grok binding unavailable or unverified') from None


def read(name):
    result = subprocess.run(['/usr/bin/security', 'find-generic-password', '-a', name,
                             '-s', deployment()['keychainService'], '-w'],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15)
    if result.returncode == 44:
        return None
    if result.returncode:
        raise RuntimeError('Keychain locked')
    return result.stdout.decode().strip()
