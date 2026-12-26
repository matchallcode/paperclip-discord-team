import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {redactText} from './build/redaction.js'

const run=promisify(execFile)
const hidden=/(?:^|\/)(?:\.|id_rsa|id_ed25519)|(?:credentials?|secret|password|passwd|private[-_]?key|access[-_]?token|api[-_]?key)|\.(?:p12|pfx|pem|key|jks|kdbx|sqlite3?|db|der|keystore|env)$|[\x00-\x1f\\]/i
const pathSchema={type:'string',maxLength:512}
function tool(name,description,properties,required,fn){
 return {name,label:name,description,parameters:{type:'object',properties,required,additionalProperties:false},
  async execute(_id,args,signal){
   try{
    signal?.throwIfAborted()
    const output=redactText(await fn(args,signal)).text
    const text=output.length>6000?output.slice(0,6000)+'\n[truncated]':output||'[empty]'
    return {content:[{type:'text',text}],details:{}}
   }catch{
    return {content:[{type:'text',text:'Unavailable in this snapshot or over limit.'}],details:{},isError:true}
   }
  }}
}

// Resolve once and only open regular blobs by object ID. No model-controlled
// revision, pathspec, external text converter, worktree read or shell.
export async function repoTools(cwd){
 async function git(args,signal,maxBuffer=8*1024*1024){
  return (await run('/usr/bin/git',['--no-replace-objects','--no-lazy-fetch',...args],{
   cwd,signal,timeout:10000,maxBuffer,encoding:'buffer',
   env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'}
  })).stdout
 }
 if((await git(['rev-parse','--show-prefix'])).toString()!=='\n')throw Error('project_root')
 const sha=(await git(['rev-parse','--verify','HEAD^{commit}'])).toString().trim()
 const files=new Map()
 for(const item of (await git(['ls-tree','-rz',sha])).toString().split('\0')){
  const match=/^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/u.exec(item)
  if(match&&!hidden.test(match[2])&&!match[2].includes('\ufffd'))files.set(match[2],match[1])
 }
 return {sha,tools:[
  tool('list_files','List one repository directory. Omit path for root.',{path:pathSchema},[],({path=''})=>{
   const prefix=!path||path==='.'?'':path.replace(/\/$/,'')+'/'
   const entries=new Set()
   for(const name of files.keys())if(name.startsWith(prefix))entries.add(name.slice(prefix.length).replace(/\/.*/, '/'))
   return [...entries].join('\n')
  }),
  tool('search_code','Find file names containing literal text. Read matches with read_file.',
   {query:{type:'string',minLength:1,maxLength:160}},['query'],async({query},signal)=>{
    if(typeof query!=='string'||!query||query.length>160||/[\r\n\0]/.test(query))throw Error()
    try{
     const hits=await git(['grep','--no-textconv','-IlzF','-e',query,sha,'--'],signal)
     return hits.toString().split('\0').map(row=>row.slice(sha.length+1)).filter(path=>files.has(path)).join('\n')
    }catch(e){if(e.code===1)return '';throw e}
   }),
  tool('read_file','Read numbered lines from an exact repository-relative path. Lines start at 1.',
   {path:pathSchema,startLine:{type:'integer',minimum:1}},['path'],async({path,startLine=1},signal)=>{
    if(!files.has(path)||!Number.isSafeInteger(startLine)||startLine<1)throw Error()
    const bytes=await git(['show','--no-textconv',files.get(path)],signal,512*1024)
    if(bytes.includes(0))throw Error()
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
    if(/PRIVATE KEY-----/i.test(text))throw Error()
    return text.split('\n').slice(startLine-1,startLine+119).map((s,i)=>
     (startLine+i)+' '+(/(?:password|passwd|token|secret|api[-_]?key|authorization)["']?\s*[:=]/i.test(s)?'[redacted]':s)).join('\n')
   })
 ]}
}
