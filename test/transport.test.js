import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {stream} from '../transport.js'

async function serve(t, reply) {
  const server = createServer(async (req,res) => {
    let data = ''
    for await (const chunk of req.setEncoding('utf8')) data += chunk
    reply(req.headers, JSON.parse(data), res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  return {url:'http://127.0.0.1:'+server.address().port}
}
const event = (delta, finish_reason) => 'data: '+JSON.stringify({choices:[{delta,finish_reason}]})+'\r\n\r\n'
const done = 'data: [DONE]\n\n'
const collect = (body, options) => Array.fromAsync(stream(body,options))

test('SSE handles Unicode split across bytes, usage and private diagnostics',async t=>{
  const metrics = []
  const opts = await serve(t,(headers,body,res)=>{
    assert.equal(headers.authorization,'Bearer private')
    assert.equal(headers['x-test'],'ok')
    assert.equal(body.stream,true)
    const bytes = Buffer.from(': heartbeat\n\n'+event({reasoning_content:'secret'})+event({content:'你好'},'stop'))
    const offset = bytes.indexOf('你')+1
    res.write(bytes.subarray(0,offset))
    res.write(bytes.subarray(offset))
    res.end('data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":4,"prompt_cache_hit_tokens":8,"completion_tokens_details":{"reasoning_tokens":2}}}\n\n'+done)
  })
  const result = await collect({}, {...opts,key:'private',headers:{'x-test':'ok'},report:m=>metrics.push(m)})
  assert.deepEqual(result.filter(c=>c.type==='block-end').map(c=>c.block.text),['secret','你好'])
  assert.deepEqual(result.at(-2).usage,{inputTokens:4,cacheReadTokens:8,outputTokens:4,totalTokens:16})
  assert.equal(result.at(-1).reason.kind,'stop')
  assert.equal(metrics[0].reasoningTokens,2)
  assert.ok(metrics[0].firstTextMs >= metrics[0].firstReasoningMs)
  assert.doesNotMatch(JSON.stringify(metrics), /private|secret|你好/)
})
const tool = (index,id,name,args)=>({index,id,function:{name,arguments:args}})
const tools = [{type:'function',function:{name:'read'}}]
test('interleaved tools use stable IDs and complete JSON',async t=>{
  const opts = await serve(t,(_,body,res)=>res.end(
    event({tool_calls:[tool(0,'a','re','{'),tool(1,'b','read','{}')]})+
    event({tool_calls:[tool(0,undefined,'ad','"x":1}')]},'tool_calls')+done))
  const result = await collect({tools},opts)
  assert.deepEqual(result.filter(c=>c.type==='block-end').map(c=>c.block.arguments),['{"x":1}','{}'])
  assert.equal(result.at(-1).reason.kind,'tool-calls')
})
for(const [title,raw] of [
  ['truncated',event({content:'hello'})+done],
  ['malformed', 'data: invalid\n\n'],
  ['missing tool',event({tool_calls:[tool(0,'a','other','{}')]},'tool_calls')+done],
  ['invalid arguments',event({tool_calls:[tool(0,'a','read','{')]},'tool_calls')+done],
]) test('reject '+title,async t=>{
  const opts = await serve(t,(_,body,res)=>res.end(raw))
  await assert.rejects(collect({tools},opts))
})
test('redacts HTTP errors and honors cancellation',async t=>{
  const opts = await serve(t,(_,body,res)=>res.writeHead(401).end('private'))
  await assert.rejects(collect({},opts),e=>/401/.test(e.message)&&!e.message.includes('private'))
  await assert.rejects(collect({},{...opts,signal:AbortSignal.abort()}),{name:'AbortError'})
})
test('timeout stops stalled streams',async t=>{
  const opts = await serve(t,(_,body,res)=>res.write(':wait\n\n'))
  await assert.rejects(collect({},{...opts,timeoutMs:40}),{name:'TimeoutError'})
})
