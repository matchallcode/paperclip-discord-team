// Only structured Discord mentions can bind a role. Text names are display
// context, never authority. Preserve the order the owner actually typed.
const members = new Set(['codex','antigravity','muse','claw','dot','dot2','grok','qwen'])
const coders = new Set(['codex','antigravity'])

export function parse(msg,bots) {
  const mentioned = new Set((msg.mentions || []).map(user => user.id))
  const known = new Map(Object.entries(bots).filter(([,bot]) => mentioned.has(bot.botUserId))
    .map(([role,bot]) => [bot.botUserId,{role,enabled:bot.enabled!==false}]))
  const roles = new Set(), fixedRoles = {}
  const text = (msg.content || '').replace(/<@!?([0-9]+)>/g,(token,id,offset,input) => {
    const bot = known.get(id)
    if (!bot) return token
    const role = bot.role
    if (role==='paperclip') return ' '
    if (!members.has(role) || !bot.enabled) return token
    roles.add(role)
    if(role==='qwen')return ' '
    const tail = input.slice(offset+token.length).trimStart()
    // A bare "开发一个..." addresses a lead and leaves recruitment open.
    const job = tail.match(/^(?:[：:]\s*)?(?:请\s*)?(?:你\s*)?(?:负责|来做|负责做|来|主导|承担|做)\s*(编写测试|写测试|单元测试|单测|测试|验证|实现|开发|编码|编程|写代码|代码实现)/)
    if (!job) return ' '
    const key = /测试|单测|验证/.test(job[1])?'tester':'developer'
    if (!coders.has(role) || (fixedRoles[key] && fixedRoles[key]!==role)) fixedRoles.conflict=true
    fixedRoles[key]=role
    if (fixedRoles.developer===fixedRoles.tester) fixedRoles.conflict=true
    return ' '+role+' '
  }).trim()
  return {roles:[...roles],text,...(Object.keys(fixedRoles).length?{fixedRoles}:{})}
}

export function instruction(fixed) {
  if (!fixed) return ''
  return '发起人已指定，不可更改：'+Object.entries(fixed).map(([k,v])=>k+'='+v).join('，')+'。'
}

export function respects(team,fixed) {
  return !fixed || (!fixed.conflict && ['developer','tester'].every(k=>!fixed[k]||fixed[k]===team[k]))
}

export function noDelegation(text) {
  return /(?:无需|不需(?:要)?|不用|不要|禁止|不允许|不得|别|不必|不准|不再|不|勿|免)\s*(?:再|互相|相互|自动|继续|进行|任何|另行|向其他人)*\s*(?:委派|派单|分派|转派|转交|分配任务|邀请)|\b(?:no|do not|don't)\s+delegat(?:e|ion|ing)\b/i.test(text.normalize('NFKC'))
}
