// A maintenance tick runs even on an idle Mac. Avoid decoding the complete
// history (including large PR reviews) every minute. Keep the indexes sparse.
export function indexLedger(db){
 db.exec(`
 CREATE INDEX IF NOT EXISTS team_active ON team_discussion(state,thread)
   WHERE state='running' OR state='pending' OR state='attention';
 CREATE INDEX IF NOT EXISTS team_notice ON team_discussion(message)
   WHERE state='done' AND json_extract(payload,'$.merge.notice') IS NOT NULL
   AND json_extract(payload,'$.merge.notice.sent') IS NULL;
 CREATE INDEX IF NOT EXISTS team_project ON team_discussion(
   coalesce(json_extract(payload,'$.local.alias'),json_extract(payload,'$.target.alias'),json_extract(payload,'$.repo.alias')),at
 ) WHERE coalesce(json_extract(payload,'$.local.alias'),json_extract(payload,'$.target.alias'),json_extract(payload,'$.repo.alias')) IS NOT NULL;
 `)
}

// The local provider admits one summarizer at a time. Queue references only.
// The ledger, never an in-memory prompt, is authoritative when the slot opens.
export function memoryQueue(run){
 const pending=new Map()
 let active=false
 async function drain(){
  active=true
  try{
   while(pending.size){
    const key=pending.keys().next().value
    const row=pending.get(key)
    pending.delete(key)
    try{await run(row)}catch{/* advisory only; original deliveries stay available */}
   }
  }finally{active=false}
 }
 return ({thread,message,state,data})=>{
  if(!thread||state!=='done')return
  const project=data?.local??data?.target
  if(!project?.pin||!project.alias)return
  const key=JSON.stringify([thread,data.guild,data.parent,data.initiator,project.alias,project.pin])
  pending.set(key,{thread,message,state})
  if(pending.size>32)pending.delete(pending.keys().next().value)
  if(!active)return drain()
 }
}
