import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { apply, effortFor, interceptStream } from '../index.js'
import { apply as bind } from '../bind.js'
import {
  adaptiveSessions,
  modelCacheKey,
  modelInfoCache,
  proxyModelId,
  provider,
  runtimeOverrides,
  selectedRoute,
} from '../route.js'
import { probe } from '../probe.js'
import { settings } from '../settings.js'

const text = value => [{ type: 'text', text: value }]
const tools = ['read', 'grep', 'edit', 'todo_write'].map(name => ({
  name,
  description: name,
  parameters: { type: 'object' },
}))

async function fixture(t) {
  const requests = []
  const server = createServer(async (req, res) => {
    let data = ''
    for await (const part of req) data += part
    const body = JSON.parse(data)
    assert.match(req.headers['user-agent'], /^deepseek-harness\//)
    requests.push(body)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (delta, finish_reason = null) =>
      res.write('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n')
    send({ content: '模拟回答' }, 'stop')
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return { url: 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions', requests }
}

test('诊断脚本六组参数，轮次交错', async t => {
  const { url, requests } = await fixture(t)
  const rows = []
  await probe({ url, model: '1017', usage: true, sampling: true }, 2, line => rows.push(JSON.parse(line)))
  assert.equal(requests.length, 12)
  assert.equal(requests[3].reasoning_effort, 'low')
  assert.equal(requests[4].reasoning_effort, 'high')
  assert.equal(requests[5].thinking, undefined)
  assert.equal(rows[6].variant, 'off')
  assert.ok(rows.every(r => r.status === 'stop'))
})

test('effortFor 推理档位选择：编码保留用户高档位且绝不降到 off/low，闲聊优先切 off', () => {
  const luckgModel = {
    reasoning: {
      efforts: [
        { id: 'off', name: 'Off' },
        { id: 'medium', name: 'Medium' },
        { id: 'xhigh', name: 'XHigh' },
        { id: 'max', name: 'Max' },
      ],
    },
  }
  assert.equal(effortFor(luckgModel, { deep: false, kind: 'chat' }, 'max'), 'off')
  assert.equal(effortFor(luckgModel, { deep: true, kind: 'create' }, 'max'), 'max')
  assert.equal(effortFor(luckgModel, { deep: true, kind: 'edit' }, 'off'), 'xhigh')
})

test('零代理原生架构：不注册假 Provider（无 INVALID_CATALOG / 未配置 / 40960 压缩错误）', async () => {
  for (const k of Object.keys(runtimeOverrides)) delete runtimeOverrides[k]
  const events = {}
  let registeredAdapter = false
  let registeredCommand
  const fakeLlm = {
    registerAdapter: () => {
      registeredAdapter = true
      return () => {}
    },
    listProviders: () => [{ id: 'internal-proxy', name: 'Internal Proxy' }],
    listModels: async () => [{ id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek 1017' }],
    resolveModelInfo: async (p, m) => ({
      provider: p,
      id: m,
      name: 'DeepSeek 1017',
      context: { contextWindow: 409600 },
      reasoning: {
        efforts: [
          { id: 'off', name: 'Off' },
          { id: 'high', name: 'High' },
        ],
      },
    }),
    stream: options => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'text-delta', index: 0, text: `slim:${options.tools === undefined}` }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  }
  const registeredCommands = []
  const fakeCommands = {
    register: spec => {
      registeredCommands.push(spec)
      return () => {}
    },
  }
  const ctx = {
    llm: fakeLlm,
    get: name => (name === 'commands' ? fakeCommands : name === 'llm' ? fakeLlm : undefined),
    logger: { info() {} },
    on: (key, fn) => {
      events[key] = fn
      return () => delete events[key]
    },
  }

  apply(ctx, {})
  await new Promise(r => setTimeout(r, 10))

  // Must NEVER register a synthetic proxy provider!
  assert.equal(registeredAdapter, false)
  assert.equal(modelInfoCache.get(modelCacheKey('internal-proxy', 'deepseek-v4.1-flash-1017')).context.contextWindow, 409600)
  assert.deepEqual(registeredCommands.map(c => c.name), ['artisan'])

  // Test live `/artisan temp 0.6` and `/artisan reset` slash commands
  const resSet = await registeredCommands[0].handler({ rawInput: 'temp 0.6' })
  assert.equal(resSet.kind, 'success')
  assert.equal(runtimeOverrides.temperature, 0.6)

  const resReset = await registeredCommands[0].handler({ rawInput: 'reset' })
  assert.equal(resReset.kind, 'success')
  assert.equal(runtimeOverrides.temperature, undefined)

  events.dispose()
})

test('原生会话绑定：保持真实 provider/model，闲聊临时切 off 并在回合结束后自动恢复高档位，兼容旧会话迁移', async () => {
  for (const k of Object.keys(runtimeOverrides)) delete runtimeOverrides[k]
  adaptiveSessions.clear()
  modelInfoCache.set(modelCacheKey('internal', '1017'), {
    provider: 'internal',
    id: '1017',
    name: '1017',
    context: { contextWindow: 409600 },
    reasoning: {
      efforts: [
        { id: 'off', name: 'Off' },
        { id: 'high', name: 'High' },
      ],
    },
  })

  const listeners = {}
  // Start with a legacy 0.2/0.3 `dsh-adaptive` route to verify automatic seamless unwrapping!
  const state = {
    provider,
    model: proxyModelId({ provider: 'internal', model: '1017' }),
    reasoningEffort: 'high',
  }
  const history = []
  const agent = {
    id: 'sess-1',
    session: { id: 'sess-1', deriveMessages: () => [...history] },
    model: {
      current: () => ({ ...state }),
      select: next => {
        state.provider = next.provider
        state.model = next.model
        state.reasoningEffort = next.reasoningEffort
      },
    },
  }

  bind({
    on: (k, fn) => (listeners[k] = fn),
    get: name => (name === 'agents' ? new Map([['sess-1', agent]]) : undefined),
  })

  // 1. User sends a simple greeting -> legacy route unwraps to `internal/1017` and effort drops to `off`
  const chatMsg = { role: 'user', source: { kind: 'user' }, content: text('你好') }
  listeners['agent/inbox/claimed']({ agent, message: chatMsg })
  assert.equal(state.provider, 'internal')
  assert.equal(state.model, '1017')
  assert.equal(state.reasoningEffort, 'off')
  assert.equal(adaptiveSessions.has('sess-1'), true)

  // 2. When turn finishes (`idle`), user's baseline `high` is automatically restored in UI!
  listeners['agent/status']({ agent, status: 'idle' })
  assert.equal(state.provider, 'internal')
  assert.equal(state.model, '1017')
  assert.equal(state.reasoningEffort, 'high')

  // 3. User sends a coding / pelican task -> stays `internal/1017` at `high`!
  const codeMsg = { role: 'user', source: { kind: 'user' }, content: text('写一个鹈鹕骑自行车 HTML 动画') }
  listeners['agent/inbox/claimed']({ agent, message: codeMsg })
  assert.equal(state.provider, 'internal')
  assert.equal(state.model, '1017')
  assert.equal(state.reasoningEffort, 'high')

  // 4. `agent/request` leaves temperature undefined by default, and injects it only when configured
  const defaultReq = await listeners['agent/request']({ agent }, async () => ({ provider: 'internal', model: '1017' }))
  assert.equal(defaultReq.temperature, undefined)

  runtimeOverrides.temperature = 0.6
  const customReq = await listeners['agent/request']({ agent }, async () => ({ provider: 'internal', model: '1017' }))
  assert.equal(customReq.temperature, 0.6)
  delete runtimeOverrides.temperature
})

test('llm/stream 拦截：标准模式完全旁路；Artisan 编码直通 next() 保缓存；闲聊自动走无工具流', async () => {
  adaptiveSessions.clear()
  adaptiveSessions.add('artisan-sess')
  const cfg = settings({ DSH_ARTISAN_METRICS: '0' })

  let nextCalls = 0
  let slimCalls = 0
  const next = () => ({
    async *[Symbol.asyncIterator]() {
      nextCalls++
      yield { type: 'text-delta', index: 0, text: 'direct-next' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const fakeLlm = {
    stream: opts => ({
      async *[Symbol.asyncIterator]() {
        slimCalls++
        assert.equal(opts.tools, undefined)
        yield { type: 'text-delta', index: 0, text: 'slim-chat' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  }

  // Standard session -> passes straight to next() even on chat
  await Array.fromAsync(interceptStream({
    sessionId: 'standard-sess',
    provider: 'internal',
    model: '1017',
    messages: [{ role: 'user', source: { kind: 'user' }, content: text('你好') }],
    tools,
  }, next, cfg, fakeLlm, null, true))
  assert.equal(nextCalls, 1)
  assert.equal(slimCalls, 0)

  // Artisan session coding turn -> passes straight to next() (100% KV cache & replayState intact!)
  await Array.fromAsync(interceptStream({
    sessionId: 'artisan-sess',
    provider: 'internal',
    model: '1017',
    messages: [{ role: 'user', source: { kind: 'user' }, content: text('帮我修改 OrderService.java') }],
    tools,
  }, next, cfg, fakeLlm, null, true))
  assert.equal(nextCalls, 2)
  assert.equal(slimCalls, 0)

  // Artisan session simple chat turn -> dispatches slim tool-free request
  await Array.fromAsync(interceptStream({
    sessionId: 'artisan-sess',
    provider: 'internal',
    model: '1017',
    messages: [{ role: 'user', source: { kind: 'user' }, content: text('你好') }],
    tools,
  }, next, cfg, fakeLlm, null, true))
  assert.equal(nextCalls, 2)
  assert.equal(slimCalls, 1)
})
