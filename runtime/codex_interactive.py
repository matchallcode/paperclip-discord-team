"""App Server v2 turn steering and owner responses to native questions."""
import json
import queue
import re
import threading
import time


def messages(proc, sid, turn, send, event, steer):
    """Keep a single JSON writer. No replays after a missing steer receipt."""
    if steer is None:
        for line in proc.stdout:
            yield json.loads(line)
        return
    # The previous thread/start & turn/start reads may have buffered data,
    # so polling the raw descriptor here can leave the final item unread.
    inbox = queue.Queue(maxsize=64)
    closed = threading.Event()

    def put(value):
        while not closed.is_set():
            try:
                inbox.put(value, timeout=.25)
                return
            except queue.Full:
                continue

    def reader():
        try:
            for line in proc.stdout:
                if closed.is_set():
                    return
                obj = json.loads(line)
                put(obj)
                p = obj.get('params', {})
                if (obj.get('method') == 'turn/completed' and p.get('threadId') == sid
                        and p.get('turn', {}).get('id') == turn):
                    return
        except (OSError, ValueError, TypeError, AttributeError):
            pass
        finally:
            put(None)

    threading.Thread(target=reader, daemon=True).start()
    outstanding = None
    next_check = 0
    try:
        while True:
            if outstanding is None and time.monotonic() >= next_check:
                next_check = time.monotonic() + .4
                note = steer.peek()
                if note:
                    outstanding = note['id']
                    send(id='steer-'+outstanding, method='turn/steer',
                         params=dict(threadId=sid, expectedTurnId=turn, clientUserMessageId=outstanding,
                                     input=[dict(type='text', text=note['text'])]))
            try:
                obj = inbox.get(timeout=.4)
            except queue.Empty:
                continue
            if obj is None:
                return
            if 'method' not in obj:
                if outstanding is not None and obj.get('id') == 'steer-'+outstanding:
                    if obj.get('result') == {'turnId':turn} and 'error' not in obj:
                        steer.ack(outstanding,'sent')
                        event('steered')
                        outstanding = None
                    elif isinstance(obj.get('error'),dict) and 'result' not in obj:
                        steer.ack(outstanding,'rejected')
                        # A rejected delivery goes back to the durable queue.
                        # Do not let a subsequent instruction overtake it.
                        next_check = float("inf")
                        outstanding = None
                continue
            yield obj
    finally:
        closed.set()


_PRIVATE = re.compile(r'(?i)password|passphrase|token|secret|auth(?:entication|orization)?\s*code|'
                      r'api[_ -]?key|private[_ -]?key|\botp\b|密码|口令|验证码|密钥|令牌|https?://')


def _ask(ask, body, labels, free):
    if (not isinstance(body,str) or not body.strip() or len(body)>1100
            or len(labels)>10 or not (free or labels)
            or any(not isinstance(x,str) or len(x)>80 or not x.strip() for x in labels)
            or len(set(labels))!=len(labels) or _PRIVATE.search(body+' '.join(labels))):
        return None
    choice=ask(dict(body=body,labels=labels,free=free))
    if type(choice) is int and 0<=choice<len(labels):
        return labels[choice]
    if free and isinstance(choice,str) and choice.strip() and len(choice)<=1024 and not _PRIVATE.search(choice):
        return choice
    return None


def _user(p,ask):
    questions=p['questions']
    if not isinstance(questions,list) or not 1<=len(questions)<=6:
        return {}
    answers={}
    for q in questions:
        key=q['id']
        if (q.get('isSecret') is not False or not isinstance(key,str) or not key or key in answers):
            return {}
        options=q.get('options') or []
        labels=[o['label'] for o in options]
        body=q['header']+'\n'+q['question']
        for i,o in enumerate(options):
            if o.get('description'):
                body+='\n'+str(i+1)+'. '+o['label']+' — '+o['description']
        answer=_ask(ask,body,labels,not labels or q.get('isOther') is True)
        if answer is None:
            return {}
        answers[key]=dict(answers=[answer])
    return answers


def _form(p,ask):
    if p.get('mode')!='form':
        return None
    schema=p['requestedSchema']
    fields=schema['properties']
    if (schema['type']!='object' or not isinstance(fields,dict) or len(fields)>6
            or any(key not in fields for key in schema.get('required',[]))):
        return None
    head='MCP · '+p['serverName']+'\n'+p['message']
    if not fields:
        return {} if _ask(ask,head,['确认'],False)=='确认' else None
    result={}
    for k,f in fields.items():
        if not re.fullmatch('[a-zA-Z][a-zA-Z0-9_-]{0,80}',k):
            return None
        body=head+'\n'+k+' '+f.get('title','')+' '+f.get('description','')
        if f['type']=='boolean':
            answer=_ask(ask,body,['是','否'],False)
            if answer is None:return None
            result[k]=answer=='是'
        elif f['type']=='string' and 'format' not in f:
            labels=f.get('enum',[])
            if 'oneOf' in f:
                labels=[x['const'] for x in f['oneOf']]
            if not isinstance(labels,list):return None
            answer=_ask(ask,body,labels,not labels and 'enum' not in f and 'oneOf' not in f)
            if answer is None or not f.get('minLength',0)<=len(answer)<=f.get('maxLength',1024):
                return None
            result[k]=answer
        else:
            return None
    return result


def respond(method,p,sid,turn,ask):
    valid=callable(ask) and p.get('threadId')==sid and p.get('turnId')==turn
    if method=='item/tool/requestUserInput':
        try:
            return dict(answers=_user(p,ask) if valid else {})
        except (AttributeError,IndexError,KeyError,TypeError,ValueError):
            return dict(answers={})
    try:
        content=_form(p,ask) if valid else None
    except (AttributeError,IndexError,KeyError,TypeError,ValueError):
        content=None
    return dict(action='cancel' if content is None else 'accept',content=content,_meta=None)
