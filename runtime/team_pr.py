"""Read-only team reviews of one immutable PR. No workspace writes or native handoff."""
from pathlib import Path
import json
import re
import sys
import uuid
from tempfile import TemporaryDirectory

from execute import check, choice_args, emit
from github_context import _origin, resolve_pr, snapshot
from gitops import api, SHA
from pr_review import analyze
from workspace import directory, shareable


def _pin(repo, number, identity):
    head, base, _, count = identity
    return dict(ok=True, repo=repo, number=number, head=head, base=base, count=count)


def inspect_pr(q, cwd):
    number = q['number']
    check(number is None or type(number) is int and 0 < number <= 2147483647, 'github_number')
    repo = _origin(cwd)
    preview = q['op'] == 'review-pin' and q.get('preflight') is True
    if q['op'] == 'review-pin' and not preview:
        _, number, _, identity = resolve_pr(repo, number, api)
        check(directory(q) == cwd and _origin(cwd) == repo, 'github_project_changed')
        return _pin(repo, number, identity)

    expected = q['expected']
    pi = q['op'] == 'review-local' and q.get('role') == q.get('developer') == 'qwen'
    if pi:
        role = 'qwen'
    elif not preview:
        role, choice = q['role'], q.get('choice')
        check(q['op'] == 'review-local' and role in ('codex', 'antigravity'), 'review_scope')
        if choice is None or choice == {}:
            choice = (dict(model='gpt-6.3-astra', effort='medium') if role == 'codex' else
                      dict(model='gemini-4-neon', effort='xhigh'))
        check(isinstance(choice, dict), 'invalid_model')
        choice_args(role, choice)
    check(isinstance(expected, dict) and expected.get('repo') == repo and
          type(expected.get('number')) is int and 0 < expected['number'] <= 2147483647 and
          (number is None or number == expected['number']) and
          type(expected.get('count')) is int and expected['count'] > 0 and
          all(isinstance(expected.get(k), str) and SHA.fullmatch(expected[k]) for k in ('head','base')),
          'github_pr_changed')

    # After latest has been resolved, never let another PR take its place.
    def progress(text):
        emit(role=role, text=text)
    if not preview:
        progress(f"PR #{expected['number']} · 核验提交并提取完整差异和仓库上下文")
    snap = snapshot(cwd, expected['number'], context=True, **({'budget': 17500} if pi else {}))
    pin = _pin(snap.repo, snap.number, snap.identity)
    check(all(expected.get(k) == pin[k] for k in ('repo','number','head','base','count')), 'github_pr_changed')
    # Every file, including binary and withheld files, must be represented.
    # The snapshot header separately records material unavailable for review.
    ids = set(range(1, pin['count']+1))
    seen = {int(n) for part in snap.parts for n in re.findall(r'(?m)^--- F([1-9][0-9]*) ', part)}
    check(len(snap.files) == pin['count'] and {x['id'] for x in snap.files} == ids == seen,
          'github_incomplete_diff')

    withheld = sum(f['kind'] != 'text' or f['redacted'] > 0 for f in snap.files)
    if preview:
        # The advisory pass is optional. Never sample a large PR or persist
        # its source in the discussion ledger. Keep review-pin IPC under 64K.
        check(directory(q) == cwd, 'github_project_changed')
        if len(snap.header) + sum(map(len, snap.parts)) < 33000:
            body = snap.header + '\n' + ''.join(snap.parts)
            if len(json.dumps(body, ensure_ascii=False).encode('utf-16-le')) < 120000:
                return dict(pin, preview=body, withheld=withheld)
        return dict(pin, oversized=True)

    if role == 'codex':
        from codex_native import run
    elif role == 'antigravity':
        from agy_native import run

    def ask(prompt):
        check(directory(q) == cwd, 'github_project_changed')
        if pi:
            # The same detached child that verifies this snapshot issues all
            # requests in sequence. A late or mismatched answer fails closed.
            sid = uuid.uuid4().hex
            emit(role=role, review=dict(id=sid, prompt=prompt))
            result = json.loads(sys.stdin.readline(128000))
            body = result.get('answer')
            check(result.get('id') == sid and isinstance(body, str) and body.strip()
                  and len(body) <= 8000 and shareable(body, cwd) == body.strip(), 'github_unsafe_response')
            return sid, body
        # Only the checked snapshot goes to the native model, never an
        # uncommitted checkout, a previous project conversation or a peer reply.
        with TemporaryDirectory(prefix='team-review-') as temp:
            scratch = Path(temp).resolve()
            session, body = run(scratch, prompt, choice, None, lambda _: None, read_only=True,
                                **({'ephemeral': True} if role == 'codex' else {}))
            check(shareable(body, scratch) == body.strip() and str(scratch) not in body and
                  shareable(body, cwd) == body.strip(), 'github_unsafe_response')
            return session, body

    _, report = analyze(snap, ask, progress, workers=3 if role == 'codex' else 1,
                        **({'summary_budget': 17500} if pi else {}))
    check(directory(q) == cwd, 'github_project_changed')
    check(shareable(report, cwd) == report.strip(), 'github_unsafe_response')
    return dict(pin, answer=report, withheld=withheld)
