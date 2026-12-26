import {test} from 'node:test'
import assert from 'node:assert/strict'
import {questionCards} from './questions.mjs'

function setup(){
 const sent=[],edited=[]
 const cards=questionCards({
  async postMessage(_,t,payload){sent.push(payload);return {id:'card'}},
  async editMessage(_,t,id,payload){edited.push(payload)},
  async respondToInteraction(){}
 })
 let valid=true
 const context={owner:'owner',guild:'guild',thread:'channel',valid:()=>valid}
 const ix={userId:'owner',guildId:'guild',channelId:'channel',messageId:'card',receivedByBot:'paperclip'}
 const signal=new AbortController()
 async function start(opts={}){
  const result=cards.ask(context,{body:'Choose',labels:['a','b'],free:true,...opts},signal.signal)
  await new Promise(resolve=>setImmediate(resolve))
  return {result}
 }
 return {cards,sent,edited,start,ix,signal,revoke:()=>{valid=false}}
}
test('Codex choice is bound to owner, bot, thread, card and active turn',async()=>{
 const {cards,sent,edited,start,ix}=setup()
 const {result}=await start()
 ix.customId=sent[0].components[0].components[0].custom_id
 for(const patch of [{userId:'other'},{channelId:'other'},{guildId:'other'},{messageId:'old'},{receivedByBot:'codex'}])
  await cards.handle({...ix,...patch})
 assert.equal(edited.length,0)
 await cards.handle(ix)
 await cards.handle(ix)
 assert.equal(await result,0)
 assert.equal(edited.length,1)
})
test('Native answers require an explicit reply and never echo free text',async()=>{
 const {cards,edited,start}=setup()
 const {result}=await start()
 const m={type:19,channelId:'channel',guildId:'guild',author:{id:'owner'},referencedMessage:{id:'card'},content:'回答 one'}
 assert.equal(await cards.reply({...m,content:'stop'},'paperclip'),false)
 await cards.reply({...m,content:'回答 password=1234'},'paperclip')
 await cards.reply({...m,author:{id:'other'}},'paperclip')
 assert.equal(edited.length,0)
 await cards.reply(m,'paperclip')
 assert.equal(await result,'one')
 assert.equal(edited[0].content.includes('one'),false)
})
test('Stop and revocation invalidate native questions and filter sensitive content',async()=>{
 for(const stop of [true,false]){
  const {cards,signal,start,sent,ix,revoke}=setup()
  assert.equal(await (await start({body:'Password'})).result,null)
  assert.equal(sent.length,0)
  const {result}=await start()
  if(stop)signal.abort()
  else{
   revoke()
   await cards.handle({...ix,customId:sent[0].components[0].components[0].custom_id})
  }
  assert.equal(await result,null)
 }
})
