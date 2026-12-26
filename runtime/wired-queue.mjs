// A disposable semaphore shared by the bridge and short-lived Pi workers.
// SQLite elects a single caller atomically. No prompts, keys or task data,
// no transaction across an await, and no timer when nobody is waiting.
import {DatabaseSync} from 'node:sqlite'
import {mkdirSync,lstatSync} from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

// launchd and a minimal-env child don't necessarily agree about TMPDIR.
const root=join(process.platform==='win32'?tmpdir():'/tmp','pdt-wired-'+(process.getuid?.()??'user'))
function open(dir){
 mkdirSync(dir,{mode:0o700,recursive:true})
 const stat=lstatSync(dir)
 if(!stat.isDirectory()||process.getuid&&(stat.uid!==process.getuid()||stat.mode&0o077))throw Error('wire_scope')
 const db=new DatabaseSync(join(dir,'slots.sqlite'),{timeout:500})
 try{
  db.exec('CREATE TABLE IF NOT EXISTS slots(id INTEGER PRIMARY KEY AUTOINCREMENT,pid INTEGER,priority INTEGER,active INTEGER DEFAULT 0)')
  return db
 }catch(e){db.close();throw e}
}

export async function withWired(priority,fn,signal,dir=root){
 if(!Number.isInteger(priority)||priority<0||priority>4)throw Error('wire_priority')
 signal?.throwIfAborted()
 const db=open(dir)
 let id
 try{
  id=db.prepare('INSERT INTO slots(pid,priority) VALUES(?,?)').run(process.pid,priority).lastInsertRowid
  const head='SELECT id,pid FROM slots ORDER BY active DESC,priority ASC,id ASC LIMIT 1'
  const next=db.prepare(head)
  const claim=db.prepare('UPDATE slots SET active=1 WHERE id=? AND id=(SELECT id FROM ('+head+'))')
  const reap=db.prepare('DELETE FROM slots WHERE id=? AND pid=?')
  for(;;){
   signal?.throwIfAborted()
   const first=next.get()
   if(!first)throw Error('wire_lost')
   if(first.id===id){
    // Recheck order in the atomic update if a higher priority ticket raced us.
    if(claim.run(id).changes)return await fn()
    continue
   }
   try{process.kill(first.pid,0)}catch(e){
    if(e.code==='ESRCH'){reap.run(first.id,first.pid);continue}
    throw e
   }
   await delay(75,undefined,{signal})
  }
 }finally{
  try{if(id)db.prepare('DELETE FROM slots WHERE id=?').run(id)}finally{db.close()}
 }
}
