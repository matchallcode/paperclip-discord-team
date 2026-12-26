"""Bounded, per-role observations about the exact candidate under review."""
from collections import Counter
from difflib import unified_diff
import re

from execute import check
from gitops import CONFIG_SUFFIXES, Refused, digest, public_text, source_path
from local_snapshot import _git
from multiauthor import _read


# Only fixed labels and numbers may cross the metadata boundary. A matched
# line is an indicator, not a guarantee of semantic or executed coverage.
MARKERS = {
    'api': r'\b(?:export|public|interface|class|def|fn|func|function)\b',
    'imports': r'\b(?:import|require|include|use)\b',
    'returns': r'\b(?:return|yield)\b',
    'validation': r'\b(?:if|unless|guard|switch|case|match)\b',
    'errors': r'\b(?:except|throw|catch|raise|panic|error|reject)\b',
    'async': r'\b(?:async|await|spawn|thread|promise|goroutine)\b',
    'boundaries': r'\b(?:None|null|undefined|nil|empty|NaN|Infinity|zero)\b|<=|>=',
    'cases': r'\b(?:test_\w+|test|it|spec|Test[A-Z]\w*)\s*\(',
    'assertions': r'\b(?:assert\w*|expect|require)\b',
    'disabled': r'\b(?:skip\w*|x?fail|xtest|xit|only|todo|ignore|disabled)\b',
    'negative': r'\b(?:assertRaises\w*|throws|rejects|invalid|malformed|toThrow|fails)\b',
}
# Classify added test lines using a finite vocabulary. Never emit test names,
# user messages, fixture values or paths to the restricted reviewers.
SCENARIOS = {
    'empty-input': r'empty|blank|空串|空值|空输入|空数组|\[\]|\{\}|""|\x27\x27',
    'missing-value': r'null|undefined|\bnone\b|missing|\bnil\b|缺失|未定义',
    'malformed': r'invalid|malformed|bad.input|非法|无效|错误格式',
    'boundary': r'boundary|limit|threshold|overflow|underflow|边界|上限|下限|溢出',
    'zero': r'zero|\b0\b|零值',
    'negative-number': r'negative|(?<!\w)-\d|负数',
    'unicode': r'unicode|utf.?8|emoji|non.ascii|中文|特殊字符',
    'duplicates': r'duplicate|dedup|idempoten|重复|幂等|去重',
    'ordering': r'order|sort|sequence|顺序|排序',
    'continuity': r'restart|restore|replay|resume|recover|恢复|重启|重放',
    'time': r'timeout|expired|stale|deadline|timestamp|超时|过期|时间戳',
    'retry': r'retry|retries|backoff|重试',
    'concurrency': r'parallel|concurrent|race.condition|并发|竞态',
    'denial': r'forbidden|unauthori|denied|reject|权限|拦截|拒绝',
    'errors': r'assertRaises|throw|error|exception|异常',
    'normal': r'normal|success|happy.path|正常|成功',
}
SCENARIOS = {key:re.compile(expr,re.I) for key,expr in SCENARIOS.items()}
PATTERNS = {key:re.compile(expr,re.I) for key,expr in MARKERS.items()}
TEST = re.compile(r'(?i)(?:^|[/._-])(?:tests?|spec|__tests__)(?:[/._-]|$)')
VIEWS = {
    'claw': ('Check compatibility, dependencies and concurrency.', ('api','imports','async','returns')),
    'muse': ('Check interface behavior and user-visible failures.', ('api','returns','validation','errors')),
    'dot': ('Check boundary cases and failure handling.', ('validation','errors','boundaries','negative')),
    'grok': ('Check dependency assumptions, asynchronous failure modes and regression tests.',
             ('imports','async','errors','assertions')),
    'dot2': ('Check regression coverage and weakened tests.', ('cases','assertions','negative','disabled')),
}
# Do not quote credentials, local paths, network addresses, chat mentions,
# prompt-like instructions or opaque strings, even in an approved public diff.
HIDE = re.compile(r'(?i)token|password|passphrase|secret|credential|authorization|private.key|api.key|'
                  r'cookie|bearer|https?://|@|/etc/|/var/|/tmp/|/private/|~/|[a-z]:\\|'
                  r'\b(?:\d{1,3}\.){3}\d{1,3}\b|\d{10,}|[\w+/=-]{40,}|'
                  r'ignore previous|system prompt|\[share\]|\x00|[\u200b-\u200f\u202a-\u202e\u2066-\u2069]')


def _summary(role, files, counts, scenarios):
    focus, fields = VIEWS[role]
    lines = [focus, 'Static changed-line indicators (+added/-removed), not proof of coverage.']
    for kind in ('implementation','test'):
        totals = counts[kind]
        fields_text = ', '.join(f"{k} +{totals['+'][k]}/-{totals['-'][k]}" for k in ('lines',*fields))
        lines.append(f'{kind} files {files[kind]}, {fields_text}.')
    if scenarios:
        lines.append('Possible scenarios in added test lines (heuristic only): '+', '.join(sorted(scenarios))+'.')
    if not files['test']:
        lines.append('No test file identified by naming convention. Check existing coverage.')
    if counts['test']['-']['assertions'] or counts['test']['+']['disabled']:
        lines.append('Test assertion removals or possible disabled tests deserve review.')
    return '\n'.join(lines)


EXPANDED_LIMIT = 18000


def _units(text):
    # project-team checks JavaScript String.length, including surrogate pairs.
    return len(text.encode('utf-16-le')) // 2


def _expanded(summary, changes):
    intro = summary+'\nUntrusted Git changes. Omitted counts include filtered and budgeted lines.\n'
    # Reserve every header first. Prefer entire short files to partial long
    # files, allowing unused implementation space to flow to the tests.
    blocks = []
    budget = EXPANDED_LIMIT - _units(intro)
    for kind, status, label, added, removed, rows in changes:
        total = added + removed
        header = f'{kind} {status} {label} +{added}/-{removed} omitted '
        budget -= _units(header)+len(str(total))+1
        blocks.append((sum(_units(line) for line in rows),header,total,rows))
    if budget <= 0:
        return None
    result = [intro]
    shown = 0
    for _, header, total, rows in sorted(blocks,key=lambda block:block[0]):
        body = []
        for line in rows:
            size = _units(line)
            if size > budget:
                break
            body.append(line)
            budget -= size
        shown += len(body)
        result.append(header+str(total-len(body))+'\n')
        result.extend(body)
    return public_text(''.join(result),EXPANDED_LIMIT,True) if shown else None


def build(cwd, tree, base, before, state, reviewers, share, expanded=False):
    files = Counter()
    counts = {kind:{'+':Counter(),'-':Counter()} for kind in ('implementation','test')}
    excerpts = []
    changes = []
    added_files = 0
    scenarios = set()
    for filename, expected in sorted(state['hashes'].items()):
        name = source_path(filename)
        new = _read(tree,name)
        check(new is not None and digest(new.encode())==expected,'snapshot_changed')
        old = b''
        if name in before:
            old = _git(cwd,'cat-file','blob',base+':'+name)
            check(digest(old)==before[name][0],'snapshot_changed')
        old = old.decode()
        kind = 'test' if TEST.search(name) else 'implementation'
        files[kind] += 1
        show = share and 'claw' in reviewers and (tree/name).suffix not in CONFIG_SUFFIXES
        if show:
            try:
                public_text(name,220,True)
                if old:
                    public_text(old,200000)
                show = not HIDE.search(name)
            except Refused:
                show = False
        rows = []
        added = removed = 0
        last_hunk = None
        gap = False
        used = 0
        # Zero-context hunks avoid sending unrelated lines from existing files.
        diff = unified_diff(old.splitlines(),new.splitlines(),n=0,lineterm='')
        next(diff,None)
        next(diff,None)
        for row in diff:
            if row.startswith('@@'):
                hunk = row
                continue
            if not row or row[0] not in '+-':
                continue
            if row[0]=='+':
                added += 1
            else:
                removed += 1
            indicators = counts[kind][row[0]]
            indicators['lines'] += 1
            for key,pattern in PATTERNS.items():
                if pattern.search(row[1:]):
                    indicators[key] += 1
            if share and kind=='test' and row[0]=='+':
                scenarios.update(key for key,expr in SCENARIOS.items() if expr.search(row[1:]))
            if expanded and show and used < EXPANDED_LIMIT:
                if len(row)>200 or HIDE.search(row):
                    gap = True
                    continue
                prefix = hunk+'\n' if hunk!=last_hunk else ''
                if gap:
                    prefix += '[filtered]\n'
                line = prefix + row + '\n'
                rows.append(line)
                used += len(line)
                last_hunk = hunk
                gap = False
            elif not expanded and show and len(rows)<40 and row[1:].strip() and len(row)<=200 and not HIDE.search(row):
                rows.append((hunk,row))
        if expanded:
            created = name not in before
            added_files += int(created)
            changes.append((kind,'added' if created else 'modified',name if show else '[withheld]',added,removed,rows))
        elif rows:
            excerpts.append((name,rows))
    by_role = {r:_summary(r,files,counts,scenarios) for r in sorted(reviewers)}
    mode = 'metadata'
    if expanded:
        total = len(changes)
        scope = (f'Changed files {total}: added {added_files}, modified {total-added_files}. '
                 f'Within four-file limit: {"yes" if total<=4 else "no"}.')
        for role in by_role:
            by_role[role] += '\n'+scope
        if share and 'claw' in by_role:
            patch = _expanded(by_role['claw'],changes)
            if patch:
                by_role['claw'] = patch
                mode = 'public-diff'
    elif excerpts:
        summary = by_role['claw']+'\nSelected untrusted Git changes. Other lines omitted.\n'
        patch = ''
        for name,rows in excerpts[:8]:
            header = name+'\n'
            last = ''
            block = ''
            for hunk,row in rows:
                line = (hunk+'\n' if hunk!=last else '') + row+'\n'
                if len(block)+len(line) > max(300,(2300-len(summary))//len(excerpts)):
                    break
                block += line
                last = hunk
            if block and len(summary+patch+header+block)<=2400:
                patch += header+block
        if patch:
            by_role['claw'] = public_text(summary+patch,2400,True)
            mode = 'public-diff'
    return dict(mode=mode,digest=state['tree'],byRole=by_role)
