const reviewers=['muse','claw','dot','dot2']
function vector(answer){
 try{
  const v=JSON.parse(answer.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1'))
  const scalar=x=>x===null||typeof x==='boolean'||typeof x==='string'&&x.length<=256||
    typeof x==='number'&&Math.abs(x)<=Number.MAX_SAFE_INTEGER
  if(Object.keys(v).length===2&&Array.isArray(v.args)&&v.args.length<=16&&v.args.every(scalar)&&scalar(v.expected))
   return {args:v.args,expected:v.expected}
 }catch{}
}
export async function accept({d,r,ops,ask,post,session,stopped,save,message,before=false}){
 const input={...d.repo,...r,session:message}
 const {exportName,assignments}=d.plan
 if(stopped()||!exportName)return false
 const evidence=before?null:await ops({...input,op:'evidence'},{stopped})
 if(stopped()||!before&&(!evidence.ok||!evidence.sourceText))return false
 const state=before?(d.preflight??={cases:{}}):(d.acceptance??={head:r.head,cases:{}})
 if(!before&&state.head!==r.head)return false
 const key=before?'before:':'case:'
 await Promise.all(reviewers.map(async role=>{
  let v=state.cases[role]
  const attempt=state.retries?.[role]||0
  const prompt=(before?'开发已获批准。提交发布前用例，尚无源码。':'候选已发布并完成互审，独立复核。')+'请为 '+exportName+' 独立设计一组验收输入和期望值。你的职责为 '+assignments[role]+'。只给一个严格 JSON 对象，键为 args（位置参数数组）和 expected（返回值），仅用 JSON 标量，不加解释。'+
    (role==='claw'&&!before?'先使用 read 工具读取已提供的公开候选文件。':'')+'原需求如下。\n'+d.text
  for(let i=0;!v&&i<2&&!stopped();i++){
   const res=await ask(role,prompt+(i?'请修正格式。':''),session(key+role+':'+attempt+':'+i),role==='claw'?evidence?.sourceText:undefined)
   if(!res?.answer)break
   v=vector(res.answer)
  }
  if(stopped())return
  if(!v){(state.retries??={})[role]=attempt+1;save();return}
  state.cases[role]=v
  save()
  await post(role,key+role+':'+attempt,(before?'发布前验收用例':'独立验收 · '+r.head.slice(0,10))+'\n'+JSON.stringify(v))
 }))
 if(stopped())return false
 const seen=new Set()
 for(const role of reviewers){
  if(!state.cases[role])continue
  const args=JSON.stringify(state.cases[role].args)
  if(seen.has(args)){
   delete state.cases[role]
   const retries=state.retries??={}
   retries[role]=(retries[role]||0)+1
   save()
  }else seen.add(args)
 }
 if(seen.size!==4)return false
 if(before)return true
 const result=await ops({...input,op:'cases',exportName,cases:state.cases},{stopped})
 if(stopped()||result.ok!==true||result.tests!==4)return false
 state.tests=4
 save()
 return true
}
