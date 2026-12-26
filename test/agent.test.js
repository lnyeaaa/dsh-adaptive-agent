import test from 'node:test'
import assert from 'node:assert/strict'
import {buildRequest} from '../policy.js'

const msg=(role,text)=>({role,source:{kind:role},content:[{type:'text',text}]})
const user=text=>msg('user',text)
const tools=['read','grep','edit','pwsh'].map(name=>({name,parameters:{type:'object'}}))
const request=(...messages)=>buildRequest({messages,tools,model:'1017'})
const project=user('我们项目的订单怎么实现的？')
const topic=user('Redis 为什么这么快？')
test('同一会话独立问答、代码、切题、恢复',()=>{
  assert.equal(request(topic).body.tools,undefined)
  const {body}=request(topic,project)
  assert.equal(body.thinking.type,'disabled')
  assert.deepEqual(body.tools.map(t=>t.function.name),['read','grep'])
  assert.equal(body.tool_choice,'required')
  assert.ok(request(project,user('为什么？')).body.tools)
  assert.ok(!JSON.stringify(request(project,topic).body).includes('订单'))
  assert.match(JSON.stringify(request(project,topic,user('回到刚才的问题，继续')).body),/订单/)
})
test('复杂任务、纠错、修改要求先读',()=>{
  assert.equal(request(user('帮我重构订单模块')).body.reasoning_effort,'high')
  assert.equal(request(project,user('不对，你再看看')).body.tool_choice,'required')
  assert.equal(request(user('帮我修改 Order.java')).body.tool_choice,'required')
})
const call=(name,id='1')=>({role:'assistant',content:[{type:'tool-call',name,id,arguments:'{}'}]})
const result=(id='1')=>({...msg('tool','src/Order.java line 32'),toolCallId:id})
test('搜索后读取，修改后要求验证，错误结果不当证据',()=>{
  const edit=user('帮我修改 Order.java')
  const history=[edit,call('grep'),result()]
  assert.equal(request(...history).body.tools[0].function.name,'read')
  history.push(call('read','2'),result('2'))
  assert.ok(request(...history).body.tools.some(t=>t.function.name==='edit'))
  assert.ok(request(...history,call('edit','3'),result('3')).verify)
  assert.ok(request(edit,call('read'),{...result(),isError:true}).guard)
})
test('连续失败升级，不能无限强制调用',()=>{
  const run=[project]
  for(let i=0;i<4;i++)run.push(call('grep',String(i)),{...result(String(i)),isError:true})
  const {body}=request(...run)
  assert.equal(body.reasoning_effort,'high')
  assert.notEqual(body.tool_choice,'required')
})
test('普通问答保留系统要求，忽略运行环境噪音',()=>{
  const context={...user('workspace secret'),source:{kind:'runtime-context'}}
  const {body}=request(msg('system','规则'),user('你好'),context)
  assert.match(JSON.stringify(body),/规则/)
  assert.doesNotMatch(JSON.stringify(body),/workspace secret/)
})
