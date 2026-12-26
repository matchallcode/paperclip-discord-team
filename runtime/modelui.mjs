import {randomUUID} from 'node:crypto'
const labels={codex:'Codex',antigravity:'反重力'}
const effortLabels={auto:'自动',none:'关闭',low:'低',medium:'中',high:'高',xhigh:'超高',max:'最大',ultra:'极高',persistent:'持续'}
// The display and text command use the same catalog-dependent labels.
// NEON tops out at xhigh. On models with a distinct ultra tier keep both.
export function effortLabel(role,effort,tiers){
  if(role==='antigravity'&&effort==='xhigh'&&!tiers.includes('ultra'))return '极高'
  return effortLabels[effort]||effort
}
const prefix='team:models:'
const ttl=24*60*60*1000
const stale='面板已更新、已过期或无操作权限。请在主频道发送「模型设置」重新打开。'
const summary=p=>Object.entries(labels).map(([role,label])=>{
  const x=p[role]
  return '**'+label+'**　'+(x?'`'+x.model+'` · `'+x.effort+'`':'原有默认设置')
}).join('\n')

export function setupUI({db,discord,guildId,parent,owners,catalog,getDefaults,setDefaults}){
  db.exec(`CREATE TABLE IF NOT EXISTS team_model_panel (
    guild TEXT NOT NULL, parent TEXT NOT NULL, owner TEXT NOT NULL, card TEXT NOT NULL,
    nonce TEXT NOT NULL, expires INTEGER NOT NULL, actions TEXT NOT NULL, defaults TEXT NOT NULL,
    PRIMARY KEY (guild,parent,owner))`)
  const read=db.prepare('SELECT * FROM team_model_panel WHERE guild=? AND parent=? AND owner=?')
  const insert=db.prepare(`INSERT OR REPLACE INTO team_model_panel VALUES(?,?,?,?,?,?,?,?)`)
  const advance=db.prepare(`UPDATE team_model_panel SET nonce=?,actions=?,defaults=?
    WHERE guild=? AND parent=? AND owner=? AND card=? AND nonce=?`)

  function page(prefs,role,model){
    const nonce=randomUUID()
    const actions=[],components=[]
    function button(label,action,style=2){
      const index=actions.push(action)-1
      return {type:2,label,style,custom_id:prefix+nonce+':'+index}
    }
    function rows(buttons){
      for(let i=0;i<buttons.length;i+=5)components.push({type:1,components:buttons.slice(i,i+5)})
    }
    let title,help
    if(!role){
      title='模型与思考程度'
      help='选择成员 → 选择模型 → 点击思考档位保存。只影响你之后发起的新任务。\n只改一单时，在需求前加 `[codex=gpt-6.3-astra:high agy=gemini-4-neon:medium]`。'
      rows(Object.entries(labels).map(([r,label])=>button('设置 '+label,{role:r},1)))
    }else if(!model){
      title=labels[role]+' · 选择模型'
      help='选模型后还要选择思考档位。恢复默认仅清除这位成员的自定义设置。'
      rows(Object.keys(catalog[role]).map(m=>button(m,{role,model:m},prefs[role]?.model===m?3:2)))
      rows([button('返回',{}),button('恢复 '+labels[role]+' 默认',{role,reset:true},4)])
    }else{
      title=labels[role]+' · '+model+' · 思考程度'
      help='点击档位即保存。较高档位可能增加耗时和额度消耗。'
      rows(catalog[role][model].map(e=>button(effortLabel(role,e,catalog[role][model])+' · '+e,{role,model,effort:e},
          prefs[role]?.model===model&&prefs[role]?.effort===e?3:1)))
      rows([button('返回模型列表',{role}),button('返回首页',{})])
    }
    if(components.length>5)throw Error('catalog_exceeds_panel_capacity')
    const content='**'+title+'**\n'+summary(prefs)+'\n\n'+help+'\n仅发起人可操作，24 小时内有效。发送 `!models` 可重开。'
    return {nonce,actions:JSON.stringify(actions),defaults:summary(prefs),payload:{content,components}}
  }
  async function show(userId){
    if(!owners.includes(userId))return
    const next=page(getDefaults(userId))
    const message=await discord.postMessage('paperclip',parent,next.payload)
    const old=read.get(guildId,parent,userId)
    if(!old||BigInt(message.id)>BigInt(old.card))
      insert.run(guildId,parent,userId,message.id,next.nonce,Date.now()+ttl,next.actions,next.defaults)
    return message
  }
  function apply(ix){
    const user=ix.userId
    if(ix.guildId!==guildId||ix.channelId!==parent||!owners.includes(user))return
    const current=read.get(guildId,parent,user)
    if(!current||current.expires<=Date.now()||current.card!==ix.messageId)return
    const action=JSON.parse(current.actions).find((_,i)=>ix.customId===prefix+current.nonce+':'+i)
    if(!action)return
    const {role,model,effort,reset}=action
    if(role&&!Object.hasOwn(labels,role))return
    if(model&&(!Object.hasOwn(catalog[role],model)||(effort&&!catalog[role][model].includes(effort))))return
    const prefs={...getDefaults(user)}
    if(current.defaults!==summary(prefs))return
    const change=!!(effort||reset)
    if(reset)delete prefs[role]
    if(effort)prefs[role]={model,effort}
    const next=change?page(prefs):page(prefs,role,model)
    // Consume this render before applying preferences. Duplicate clicks never write a second time.
    if(!advance.run(next.nonce,next.actions,next.defaults,guildId,parent,user,current.card,current.nonce).changes)return
    if(change&&!setDefaults(user,prefs,ix.interactionId))return
    return {payload:next.payload,ack:reset?labels[role]+' 已恢复默认。':effort?
      '已保存 '+labels[role]+' · '+model+' · '+effort+'。':model?'请选择思考程度。':role?'请选择模型。':'已返回首页。'}
  }
  async function handle(ix){
    if(ix.kind!=='component'||!ix.customId?.startsWith(prefix)||ix.receivedByBot!=='paperclip')return false
    let next
    try{next=apply(ix)}catch{console.error('model panel update failed')}
    const ack=discord.respondToInteraction('paperclip',ix.interactionId,ix.interactionToken,
      {content:next?.ack||stale,ephemeral:true}).catch(()=>console.error('model panel ack failed'))
    if(next)await discord.editMessage('paperclip',parent,ix.messageId,next.payload)
      .catch(()=>console.error('model panel edit failed'))
    await ack
    return true
  }
  return {show,handle}
}
