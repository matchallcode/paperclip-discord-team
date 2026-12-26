import sys,json
from execute import ask,check,Stop
try:
    q=json.load(sys.stdin)
    check(q['role'] in ('codex','antigravity') and q.get('choice'),'selection_required')
    text='You are '+q['role']+' in a read-only Discord discussion. No tools, file access, delegation outside the reply, network, or actions. Return the requested final answer only. No private reasoning or secrets. Follow the specified response format.\n'+q['text']
    answer=ask(q['role'],text,q['choice'])
    print(json.dumps(dict(answer=answer,confirmed=q['choice'])))
except Stop as exc:
    print(json.dumps(dict(error=str(exc))))
except Exception:
    print(json.dumps(dict(error='selection_failed')))
