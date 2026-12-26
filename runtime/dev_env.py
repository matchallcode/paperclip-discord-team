"""Resolve installed development tools without importing a login shell or its credentials."""
import os
from pathlib import Path
import re
import stat


_BREW = Path('/opt/homebrew')
_CHAT = Path('/Applications/ChatGPT.app/Contents/Resources/codex-cli')
_AGY = Path(__file__).resolve().parents[1] / 'agy/standalone/agy'


def _version(root, marker, minor=False):
    """A project can select an installed version, never supply a search path."""
    try:
        fd = os.open(root/marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_size > 64:
                return
            value = os.read(fd, 65).decode('ascii').strip()
        finally:
            os.close(fd)
    except (OSError, UnicodeError):
        return
    m = re.fullmatch(r'v?(\d{1,3})(?:\.(\d{1,3})(?:\.\d{1,5})?)?', value)
    if m and (not minor or m[2]):
        return m[1]+('.'+m[2] if minor else '')


def environment(root=None, *, owner=True):
    """Only return known SDK variables and PATH. No writes or network access."""
    home = Path.home()
    opt = _BREW/'opt'
    env = {}
    paths = []

    def versioned(name, normal, markers, exe, minor=False):
        versions = [_version(root,m,minor) for m in markers] if owner and root else []
        for version in [*versions,normal]:
            if not version:
                continue
            directory = opt/(name+'@'+version)
            if (directory/exe).is_file():
                return directory
        return opt/name

    java = versioned('openjdk','21',['.java-version'],'libexec/openjdk.jdk/Contents/Home/bin/java')
    jdk = java/'libexec/openjdk.jdk/Contents/Home'
    node = versioned('node','24',['.node-version','.nvmrc'],'bin/node')
    python = versioned('python','3.13',['.python-version'],'libexec/bin/python3',True)
    go = versioned('go','1.26',['.go-version'],'bin/go',True)
    android = home/'Library/Android/sdk'
    flutter = home/'Developer/flutter'
    if owner:
        for key, folder in [('JAVA_HOME',jdk),('ANDROID_HOME',android),
                            ('ANDROID_SDK_ROOT',android),('FLUTTER_ROOT',flutter),
                            ('CARGO_HOME',home/'.cargo'),('RUSTUP_HOME',home/'.rustup'),
                            ('GOPATH',home/'go')]:
            if folder.is_dir():
                env[key] = str(folder)
        # xcrun and xcodebuild use the system xcode-select setting by default.
        agy = Path(os.getenv('PDT_AGY_BIN') or _AGY)
        codex = Path(os.getenv('PDT_CODEX_BIN') or _CHAT/'CodexCLI.app/Contents/MacOS/codex')
        for binary,name in [(codex,'codex'),(agy,'agy')]:
            if binary.is_absolute() and binary.name==name and binary.is_file():
                paths.append(binary.parent)
        paths.append(_CHAT/'codex-path')
    # Versioned SDKs must precede both Homebrew's other releases and macOS shims.
    paths.extend([jdk/'bin',node/'bin',python/'libexec/bin',go/'bin',
                  home/'.local/bin', home/'.cargo/bin', home/'go/bin',home/'.elan/bin',
                  flutter/'bin',home/'.pub-cache/bin',android/'cmdline-tools/latest/bin',
                  android/'platform-tools',_BREW/'share/google-cloud-sdk/bin',
                  _BREW/'bin',_BREW/'sbin',home/'.orbstack/bin',home/'bin',
                  Path('/usr/local/bin'),Path('/usr/bin'),Path('/bin'),Path('/usr/sbin'),Path('/sbin')])
    env['PATH'] = os.pathsep.join(str(p) for p in dict.fromkeys(paths)
                                if p.is_absolute() and os.pathsep not in str(p) and p.is_dir())
    return env
