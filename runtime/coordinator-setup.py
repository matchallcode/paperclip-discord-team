"""Configure routing on the Mac. Only /usr/bin/security reads the secret."""
import argparse
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent
ACTIONS = ('windows', 'cloud', 'disable-windows', 'disable-cloud', 'disable-all')
LOCAL = 'http://10.10.10.2:'
NAME = re.compile(r'[a-zA-Z0-9_./:-]{1,160}')


def read_private(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), encoding='utf-8') as stream:
        st = os.fstat(stream.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise PermissionError()
        data = json.load(stream)
    if not isinstance(data, dict):
        raise ValueError()
    return data


def number(text, maximum):
    if not re.fullmatch('[0-9]+', text) or not 1 <= int(text) <= maximum:
        raise ValueError()
    return int(text)


def model():
    name = input('模型名或服务端别名（不要在此输入密钥）› ').strip()
    if not NAME.fullmatch(name) or name.startswith('sk-'):
        raise ValueError()
    return name


def validate(config):
    # Do not carry over any plaintext credentials or unknown options.
    if set(config) - {'local', 'cloud', 'cooldownMs'}:
        raise ValueError()
    if 'cooldownMs' in config:
        number(str(config['cooldownMs']), 86400000)
    for key in ('local', 'cloud'):
        if key not in config:
            continue
        item = config[key]
        if (not isinstance(item, dict) or not NAME.fullmatch(item.get('model', ''))
                or item['model'].startswith('sk-')):
            raise ValueError()
        fields = {'model', 'timeoutMs', 'keychain'}
        if 'timeoutMs' in item:
            number(str(item['timeoutMs']), 60000)
        if key == 'local':
            fields.add('baseUrl')
            m = re.fullmatch(re.escape(LOCAL) + r'([0-9]+)/v1', item.get('baseUrl', ''))
            if not m or type(item.get('keychain', False)) is not bool:
                raise ValueError()
            number(m[1], 65535)
        else:
            fields.update(('enabled', 'monthlyLimit', 'projects'))
            aliases = item.get('projects')
            if (item.get('enabled') is not True or item.get('keychain') is not True
                    or not isinstance(aliases, list) or not aliases or
                    not all(re.fullmatch(r'[\w.-]{1,64}', alias) for alias in aliases)):
                raise ValueError()
            number(str(item.get('monthlyLimit')), 9007199254740991)
        if set(item) - fields:
            raise ValueError()


def configure(action, root=ROOT):
    path = root / 'coordinator.json'
    try:
        config = read_private(path)
    except FileNotFoundError:
        config = {}
    service = None
    if action == 'windows':
        port = number(input('Windows 10.10.10.2 上的 llama-server 端口 [8080] › ').strip() or '8080', 65535)
        name = model()
        choice = input('本地服务使用专用令牌吗？仅输入 y 或 n，密钥稍后由钥匙串提示 › ').strip().lower()
        if choice not in ('y', 'n'):
            raise ValueError()
        if choice == 'y':
            service = 'windows'
        config['local'] = dict(baseUrl=f'{LOCAL}{port}/v1', model=name, keychain=choice == 'y')
    elif action == 'cloud':
        print('OpenAI 备用会发送允许项目的简短指令。请求可能产生费用，超时也计入次数。')
        name = model()
        limit = number(input('每个 UTC 自然月的付费请求次数上限（正整数）› ').strip(), 9007199254740991)
        projects = read_private(root / 'projects.json')
        aliases = list(dict.fromkeys(input('允许云端备用的已绑定项目别名（空格分隔）› ').split()))
        if not aliases or not all(alias in projects for alias in aliases):
            raise ValueError()
        config['cloud'] = dict(enabled=True, keychain=True, projects=aliases, model=name, monthlyLimit=limit)
        service = 'openai'
    elif action == 'disable-all':
        config = {}
    elif action in ('disable-cloud', 'disable-windows'):
        config.pop('cloud' if action == 'disable-cloud' else 'local', None)
    else:
        raise ValueError()
    validate(config)
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=root, delete=False) as f:
        tmp = Path(f.name)
        try:
            os.fchmod(f.fileno(), 0o600)
            json.dump(config, f, ensure_ascii=False, indent=2)
            f.write('\n')
            f.flush()
            os.fsync(f.fileno())
            if service:
                print('请在下一条系统提示中输入专用密钥。将更新对应的钥匙串项目。', flush=True)
                subprocess.run(['/usr/bin/security', 'add-generic-password', '-U', '-a', 'coordinator',
                                '-s', 'local.matchall.discordlab.' + service, '-w'], check=True)
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', nargs='?', choices=ACTIONS)
    action = parser.parse_args().action
    try:
        if not action:
            action = ACTIONS[number(input('1 配置 Windows / 2 配置云端 / 3 关闭 Windows / 4 关闭云端 / 5 全关 › ').strip(), 5)-1]
        if action in ('windows', 'cloud') and not sys.stdin.isatty():
            raise PermissionError()
        configure(action)
        print('已更新本机协调配置。关闭选项保留钥匙串记录。未执行联网测试。')
        return 0
    except (OSError, ValueError, TypeError, EOFError, KeyboardInterrupt, subprocess.CalledProcessError):
        print('未发布新配置。请在终端中核对输入、已绑定项目、配置文件权限及钥匙串状态。', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
