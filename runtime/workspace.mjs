import {lstatSync,readFileSync,realpathSync,statSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {homedir} from 'node:os'
import {isAbsolute} from 'node:path'
const file=new URL('./projects.json',import.meta.url)
const key=/^[\p{L}\p{N}_.-]{1,64}$/u
export function projects(path=file){
 const st=lstatSync(path)
 if(!st.isFile()||st.uid!==process.getuid()||st.mode&0o077)throw Error('private_config')
 const list=JSON.parse(readFileSync(path,'utf8'))
 if(!list||Array.isArray(list)||typeof list!=='object')throw Error('bad_config')
 return list
}
export function bind(alias,path=file){
 const list=projects(path)
 if(!key.test(alias)||!Object.hasOwn(list,alias))throw Error('unknown_project')
 const dir=list[alias]
 if(!isAbsolute(dir)||dir==='/'||dir===homedir()||dir.startsWith('/Volumes/')||realpathSync(dir)!==dir)throw Error('invalid_path')
 const st=statSync(dir,{bigint:true})
 if(!st.isDirectory())throw Error('not_directory')
 return createHash('sha256').update([dir,st.dev,st.ino].join('\0')).digest('hex')
}
export function workspaceRequest(text,roles,previous,path=file){
 const match=text.match(/^(?:本机|本地项目)(?:[\s：:]+|$)([\s\S]*)$/u)
 if(!match&&!previous)return
 const body=(match?match[1]:text).trim()
 const first=body.split(/[\s：:]+/)[0]
 const explicit=match&&(!previous||Object.hasOwn(projects(path),first))
 const alias=explicit?first:previous?.alias
 const prompt=(explicit?body.slice(first.length).replace(/^[\s:：]+/,''):body).trim()
 const role=roles[0]||previous?.role
 if(!alias||!prompt||prompt.length>1200||roles.length>1||!['codex','antigravity'].includes(role))throw Error('syntax')
 const pin=bind(alias,path)
 if(previous&&(pin!==previous.pin||alias!==previous.alias||role!==previous.role))throw Error('changed')
 const commands=[...prompt.matchAll(/(?:命令|运行|执行)\s*[：:]?\s*`([^`\n]+)`/gu)].map(m=>m[1])
 if(commands.some(x=>x.length>180||!/^[\w./][\w ./:=+-]*$/.test(x))||commands.length>4)throw Error('command')
 return {alias,role,pin,prompt,commands,session:previous?.session||null}
}
export function approvedScope(d){
 return d.local && d.roles.length===1 && d.roles[0]===d.local.role &&
    d.local.prompt===d.text && d.models?.[d.local.role] && !d.repo && !d.gitTarget && !d.merge
}
