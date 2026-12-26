import test from 'node:test'
import assert from 'node:assert/strict'
import {buildRequest} from '../policy.js'
import {settings} from '../settings.js'
const msg=(role,text)=>({role,content:[{type:'text',text}]})
const tools=['read','grep','edit','pwsh'].map(name=>({name}))
const request=(text,cfg)=>buildRequest({messages:[msg('user',text)],tools},cfg)
test('独立知识与新建任务无需强制查项目',()=>{
  assert.equal(request('我们聊聊 Redis').body.tools,undefined)
  assert.equal(request('帮我写一个鹈鹕动画').guard,false)
  assert.ok(request('编译一下').body.tools.some(t=>t.function.name==='pwsh'))
})
test('协议开关与实际模型名可配置',()=>{
  const cfg=settings({DSH_ADAPTIVE_MODEL:'1214',DSH_ADAPTIVE_PROTOCOL:'thinking'})
  assert.equal(cfg.model,'1214')
  assert.equal(request('深入分析',cfg).body.reasoning_effort,undefined)
  assert.equal(request('重构',{protocol:'effort'}).body.thinking,undefined)
  assert.throws(()=>settings({DSH_ADAPTIVE_WINDOW:'invalid'}))
})
test('裁剪长工具内容保留调用对，超长用户输入不静默丢弃',()=>{
  const messages=[msg('user','我们项目'),{role:'assistant',content:[{type:'tool-call',name:'read',arguments:'{}',id:'a'}]},
    {...msg('tool','A'.repeat(5000)+'last'),toolCallId:'a'}]
  const {body}=buildRequest({messages,tools},{maxChars:1800})
  assert.ok(JSON.stringify(body).length<=1800)
  assert.equal(body.messages.at(-1).tool_call_id,body.messages.at(-2).tool_calls[0].id)
  assert.match(body.messages.at(-1).content,/last$/)
  assert.throws(()=>request('a'.repeat(5000),{maxChars:1800}),/预算/)
})
