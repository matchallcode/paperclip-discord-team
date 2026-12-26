import {createHash} from 'node:crypto'
import {mkdir,open,lstat} from 'node:fs/promises'
import {resolve} from 'node:path'
import {homedir} from 'node:os'

// Pi assigns new call IDs after restarting inference. Key only the operation,
// not the call ID, timeout, argument order, or command's potentially private output.
export function operation(name,args,cwd){
 let value
 if(name==='bash'&&typeof args?.command==='string')value=args.command.trim()
 else if((name==='edit'||name==='write')&&typeof args?.path==='string'){
  const path=resolve(cwd,args.path.replace(/^~(?=\/|$)/,()=>homedir()))
  value=[path,name==='write'?args.content:args.edits?.map?.(e=>[e?.oldText,e?.newText])??[args.oldText,args.newText]]
 }else return
 return createHash('sha256').update(JSON.stringify([name,value])).digest('base64url')
}

export function noOverwrite(prompt){
 return /(?:禁止|不要|不得|不能|不允许|不许|不准|避免|切勿|请勿|不可|别|严禁|勿|不)\s*(?:直接|重复|再次|再|意外|随意|自动|强制)?\s*覆盖|已?存在.{0,6}跳过|\b(?:no|do not|don't|don’t|never|without|avoid)[ -]+(?:overwrit(?:e|ing)|clobber(?:ing)?)\b/iu.test(prompt.normalize('NFKC'))
}

// Keep Pi's argument handling, cancellation and per-file queue. Let the
// filesystem arbitrate concurrent creators atomically, including symlinks.
export function codingTools(create,cwd,exclusive,conflict){
 if(!exclusive)return create(cwd)
 const operations={
  mkdir:async dir=>{await mkdir(dir,{recursive:true})},
  async writeFile(path,content){
   const file=await open(path,'wx',0o600).catch(e=>{
    if(e.code==='EEXIST')conflict?.()
    throw e
   })
   try{
    await file.writeFile(content)
    const fd=await file.stat(),entry=await lstat(path)
    if(fd.ino!==entry.ino||fd.dev!==entry.dev||fd.size!==Buffer.byteLength(content))throw Error('无法核实新文件，停止并核对，不得重复写入')
   }finally{await file.close()}
  }
 }
 const tools=create(cwd,{write:{operations}}).filter(t=>t.name==='read'||t.name==='write')
 tools.find(t=>t.name==='write').description='仅独占创建新文件。目标存在则失败，保留原件，不得绕过或擅自改名。'
 return tools
}
