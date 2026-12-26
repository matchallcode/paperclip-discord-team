"""Preserve first-seen hashes, never restore old paths, messages or missing turns."""
import hashlib
import json
import os
import re
import stat


def _key(item):
    if 'path' in item:
        return hashlib.sha256(item['path'].encode()).hexdigest()
    return item.get('pathKey')


def _previous(path):
    try:
        fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    except FileNotFoundError:
        return {}
    hashes={}
    with os.fdopen(fd,encoding='utf-8') as f:
        st=os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid!=os.getuid() or st.st_mode&0o077 or st.st_nlink!=1:
            raise PermissionError('private_snapshot')
        for line in f:
            record=json.loads(line)
            for item in record.get('attachments',[]):
                digest=item.get('firstSha256',item.get('sha256'))
                if re.fullmatch('[a-f0-9]{64}',digest or ''):
                    hashes[record['source'],_key(item)]=digest
    return hashes


def merge(previous_path,body):
    if '"attachments":' not in body:
        return body
    previous=_previous(previous_path)
    if not previous:
        return body
    merged=[]
    for line in body.split('\n'):
        if not line:continue
        row=json.loads(line)
        for item in row.get('attachments',[]):
            first=previous.get((row['source'],_key(item)))
            if first and first!=item.get('sha256'):
                item['firstSha256']=first
                if 'sha256' in item:
                    item['status']='changed'
        merged.append(json.dumps(row,ensure_ascii=False,separators=(',',':'))+'\n')
    return ''.join(merged)
