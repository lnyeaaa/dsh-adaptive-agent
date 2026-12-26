import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {join} from 'node:path'
import {apply,run} from '../index.js'
import {apply as bind} from '../bind.js'
import {probe} from '../probe.js'

const text=value=>[{type:'text',text:value}]
const tools=['read','grep','edit'].map(name=>({name,description:name,parameters:{type:'object'}}))
async function fixture(t){
  const requests=[]
  const server=createServer(async(req,res)=>{
    let data=''
    for await(const part of req)data+=part
    const body=JSON.parse(data)
    assert.match(req.headers['user-agent'],/^deepseek-harness\//)
    requests.push(body)
    const guard=body.tool_choice==='required'
    const call=guard&&body.messages.some(m=>m.content.includes('订单'))
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    const send=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({choices:[{delta,finish_reason}]})+'\n\n')
    if(call){
      send({reasoning_content:'mock trace'})
      send({tool_calls:[{index:0,id:'id1',function:{name:'read',arguments:'{"path":"Order.java"}'}}]},'tool_calls')
    }else send({content:guard?'无证据的猜测':'模拟回答'},'stop')
    res.end('data: [DONE]\n\n')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  return {url:'http://127.0.0.1:'+server.address().port+'/v1/chat/completions',requests}
}
test('诊断脚本六组参数，轮次交错',async t=>{
  const {url,requests}=await fixture(t)
  const rows=[]
  await probe({url,model:'1017',usage:true,sampling:true},2,line=>rows.push(JSON.parse(line)))
  assert.equal(requests.length,12)
  assert.equal(requests[3].reasoning_effort,'low')
  assert.equal(requests[4].reasoning_effort,'high')
  assert.equal(requests[5].thinking,undefined)
  assert.equal(rows[6].variant,'off')
  assert.ok(rows.every(r=>r.status==='stop'))
})
test('拒绝无证据结论，诊断不含正文或密钥',async t=>{
  const {url}=await fixture(t)
  const logs=[]
  const chunks=await Array.fromAsync(run({model:'1017',messages:[{role:'user',content:text('我们项目的权限校验')}],tools},
    {url,metrics:true,key:'test-only'},m=>logs.push(m)))
  assert.match(JSON.stringify(chunks),/无法确认/)
  assert.doesNotMatch(JSON.stringify(chunks),/无证据的猜测/)
  assert.equal(logs.length,1)
  assert.doesNotMatch(logs[0],/权限校验|test-only/)
})
test('不支持的路由不发送请求',()=>{
  const listeners={}
  bind({on:(k,f)=>listeners[k]=f})
  assert.throws(()=>listeners['agent/pre-step']({modelSelection:{provider:'other'}},()=>{}),/路由/)
})
test('DSH native Context, AgentModel, LlmRuntime, BlockAssembler', {skip:!process.env.DSH_TEST_ROOT},async t=>{
  const {url,requests}=await fixture(t)
  const require=createRequire(join(process.env.DSH_TEST_ROOT,'entry.js'))
  const {Context}=require('@deepseek-ai/cordis')
  const {AgentModel}=require('@deepseek-ai/dsh-agent')
  const llm=require('@deepseek-ai/dsh-llm')
  const patch=require('yaml').parse(readFileSync(new URL('../cordis.patch.yml',import.meta.url),'utf8'),{logLevel:'error'})
  assert.equal(patch[0].insert[1].config.plugins[0].name,'@local/dsh-adaptive-agent/bind')
  const ctx=new Context()
  const service=new llm.LlmRuntime(ctx)
  const state={lastUsed:null,pending:null}
  const agent={model:new AgentModel(()=>state,{append:(_,v)=>state.pending=v},{})}
  const saved=process.env
  process.env={DSH_ADAPTIVE_URL:url,DSH_ADAPTIVE_METRICS:'0'}
  let host,mode
  try{
    host=ctx.plugin({apply,inject:['llm']},{})
    await host.await()
    mode=ctx.plugin({apply:bind},{})
    await mode.await()
  }finally{process.env=saved}
  const messages=[]
  async function step(q){
    if(q){
      const message=llm.createUserMessage({source:{kind:'user'},content:text(q)})
      messages.push(message)
      ctx.emit('agent/inbox/claimed',{agent,message})
    }
    const route=agent.model.current()
    await ctx.waterfall('agent/pre-step',{modelSelection:route},()=>Promise.resolve({kind:'enter'}))
    const signal=new AbortController().signal
    const prepared=await service.prepareCall(route,signal)
    const assembler=new llm.BlockAssembler()
    const options=llm.markAgentLoopRequest({...prepared.config,messages:[...messages],signal,tools,sessionId:'test'})
    for await(const chunk of prepared.stream(options)){
      assert.notEqual(chunk.type,'error',JSON.stringify(chunk))
      assembler.push(chunk)
    }
    messages.push(llm.createAssistantMessage({content:assembler.blocks(),source:route}))
    return assembler.finish.kind
  }
  assert.equal(await step('你好'),'stop')
  assert.equal(await step('重构订单模块'),'tool-calls')
  messages.push(llm.createToolResultMessage({callId:'id1',content:text('class Order {}'),isError:false}))
  assert.equal(await step(),'stop')
  assert.equal(await step('Redis 为什么这么快'),'stop')
  assert.deepEqual(requests.map(r=>r.thinking.type),['disabled','enabled','enabled','disabled'])
  assert.equal(requests[2].messages.at(-2).reasoning_content,'mock trace')
  assert.equal(requests[3].tools,undefined)
  assert.doesNotMatch(JSON.stringify(requests[3]),/订单|Order/)
  await mode.dispose()
  state.pending=null
  ctx.emit('agent/inbox/claimed',{agent})
  assert.equal(state.pending,null)
  await host.dispose()
  assert.deepEqual(service.listProviders(),[])
})
