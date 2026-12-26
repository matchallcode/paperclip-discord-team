import {readFileSync} from 'node:fs'
import {setupUI,effortLabel} from './modelui.mjs'
export const catalog=JSON.parse(readFileSync(new URL('./model-catalog.json',import.meta.url),'utf8'))
const label={codex:'Codex',antigravity:'Antigravity'}
const aliases={codex:'codex',agy:'antigravity',antigravity:'antigravity','反重力':'antigravity'}
const valid=(r,p)=>Object.hasOwn(catalog,r)&&typeof p?.model==='string'&&Object.hasOwn(catalog[r],p.model)&&catalog[r][p.model].includes(p.effort)
export function describe(prefs){
 return Object.keys(label).filter(r=>prefs?.[r]).map(r=>label[r]+' · '+prefs[r].model+' / '+prefs[r].effort).join('　')
}
export function parseChoice(input,base){
 const prefs=structuredClone(base),seen=new Set()
 for(const pair of input.toLowerCase().trim().split(/[\s,，]+/)){
  const m=pair.match(/^([a-z反重力]+)[=＝]([a-z0-9._-]+)(?:[:：/]([a-z\p{Script=Han}]+))?$/u)
  const r=m&&Object.hasOwn(aliases,m[1])&&aliases[m[1]]
  if(!r||seen.has(r))throw Error('syntax')
  seen.add(r)
  if(m[2]==='default'&&!m[3]){delete prefs[r];continue}
  const suffix=r==='antigravity'&&m[2].match(/-(low|medium|high|xhigh)$/)
  const model=suffix?m[2].slice(0,-suffix[0].length):m[2]
  if(!Object.hasOwn(catalog[r],model))throw Error('invalid')
  const tiers=catalog[r][model]
  let effort=m[3]==='超高'?'xhigh':tiers.find(e=>effortLabel(r,e,tiers)===m[3])||m[3]
  if(suffix){
    if(effort&&effort!==suffix[1])throw Error('conflict')
    effort=suffix[1]
  }
  effort??=tiers.includes('medium')?'medium':'auto'
  if(!valid(r,{model,effort}))throw Error('invalid')
  prefs[r]={model,effort}
 }
 return prefs
}
export function preferences({db,discord,guildId,parent,owners}){
 db.exec('CREATE TABLE IF NOT EXISTS team_models(owner TEXT PRIMARY KEY, payload TEXT NOT NULL, last_event TEXT NOT NULL)')
 const getDefaults=u=>JSON.parse(db.prepare('select payload from team_models where owner=?').get(u)?.payload||'{}')
 const setDefaults=(u,prefs,event)=>{
  if(!owners.includes(u)||!/^\d{17,20}$/.test(event)||!Object.entries(prefs).every(([r,p])=>valid(r,p)))return false
  return db.prepare('insert into team_models values(?,?,?) on conflict(owner) do update set payload=excluded.payload,last_event=excluded.last_event where cast(excluded.last_event as integer)>cast(team_models.last_event as integer)').run(u,JSON.stringify(prefs),event).changes===1
 }
 const panel=setupUI({db,discord,guildId,parent,owners,catalog,getDefaults,setDefaults})
 return {panel,getDefaults,
  select(text,base){
    const m=text.match(/^[\[【]([^\]】]+)[\]】]\s*([\s\S]*)$/)
    if(!/^[\[【]\s*(?:codex|agy|antigravity|反重力)\s*[=＝]/i.test(text))return {text,models:base}
    if(!m||!m[2])throw Error('syntax')
    return {text:m[2],models:parseChoice(m[1],base)}
  }}
}
