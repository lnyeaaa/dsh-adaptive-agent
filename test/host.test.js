import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { apply, effortFor, run } from '../index.js'
import { apply as bind } from '../bind.js'
import { proxyModelId, provider, selectedRoute } from '../route.js'
import { probe } from '../probe.js'
import { classifyRequest } from '../policy.js'
import { settings } from '../settings.js'

const text = value => [{ type: 'text', text: value }]
const tools = ['read', 'read_image', 'grep', 'edit', 'todo_write'].map(name => ({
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

test('proxy model id round-trips the exact selected provider and model', () => {
  const selected = { provider: 'internal:provider', model: 'deepseek-v4.1-flash-1017' }
  assert.deepEqual(selectedRoute(proxyModelId(selected)), selected)
  assert.throws(() => proxyModelId(undefined), /先在模型选择器/)
})

test('effortFor 推理档位选择：编码绝不降级到 off/low，保留用户高档位，闲聊优先切 off', () => {
  // Model like `luckg` configured with off / medium / xhigh / max (no `low` or `high`)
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

  // Model with low / high / max (no `off`): chat picks low, project lookup avoids `low` trap
  const noOffModel = {
    reasoning: {
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High' },
        { id: 'max', name: 'Max' },
      ],
    },
  }
  assert.equal(effortFor(noOffModel, { deep: false, kind: 'chat' }, 'high'), 'low')
  assert.equal(effortFor(noOffModel, { deep: false, kind: 'project' }, 'high'), 'high')
  assert.equal(effortFor(noOffModel, { deep: true, kind: 'create' }, 'low'), 'high')
})

test('Adaptive 运行时：简单问答剥离工具并关推理；鹈鹕/编码任务满血推理+0.6温度且绝不吞正文', async () => {
  const seen = []
  const llm = {
    async resolveModelInfo(p, m) {
      assert.equal(p, 'selected-provider')
      assert.equal(m, 'deepseek-v4.1-flash-1017')
      return {
        provider: p,
        model: m,
        id: m,
        name: m,
        reasoning: {
          efforts: [
            { id: 'off', name: 'Off' },
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
          ],
        },
      }
    },
    async prepareCall(config) {
      return {
        config,
        stream: options => ({
          async *[Symbol.asyncIterator]() {
            seen.push({ config, options })
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text: '生成结果正文' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: '生成结果正文' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      }
    },
  }

  const cfg = settings({ DSH_ADAPTIVE_METRICS: '0' })
  const route = proxyModelId({ provider: 'selected-provider', model: 'deepseek-v4.1-flash-1017' })
  const makeOptions = query => ({
    provider,
    model: route,
    messages: [{ role: 'user', source: { kind: 'user' }, content: text(query) }],
    tools,
  })

  const chatChunks = await Array.fromAsync(run(makeOptions('你好'), cfg, llm, () => {}))
  const pelicanChunks = await Array.fromAsync(run(makeOptions('画一只骑自行车的鹈鹕 SVG 动画'), cfg, llm, () => {}))
  const repoChunks = await Array.fromAsync(run(makeOptions('我们项目的权限校验怎么做的'), cfg, llm, () => {}))

  // 1. Chat: reasoning off, 0 tools
  assert.equal(seen[0].config.reasoningEffort, 'off')
  assert.equal(seen[0].options.tools, undefined)
  assert.equal(seen[0].config.temperature, 0.6)
  assert.match(JSON.stringify(chatChunks), /生成结果正文/)

  // 2. Pelican / code generation: reasoning high (never downgraded!), tools present (minus read_image)
  assert.equal(seen[1].config.reasoningEffort, 'high')
  assert.equal(seen[1].config.temperature, 0.6)
  assert.ok(seen[1].options.tools.some(t => t.name === 'todo_write'))
  assert.ok(!seen[1].options.tools.some(t => t.name === 'read_image'))
  assert.match(JSON.stringify(pelicanChunks), /生成结果正文/)

  // 3. Repo question: never swallows assistant prose even if model answered directly
  assert.match(JSON.stringify(repoChunks), /生成结果正文/)
})

test('mode captures model selection and recovers cleanly across multi-step turns', () => {
  const listeners = {}
  const state = { provider: 'selected-provider', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = { model: { current: () => state, select: value => Object.assign(state, value) } }
  bind({ on: (key, fn) => (listeners[key] = fn) })
  listeners['agent/inbox/claimed']({ agent })
  assert.equal(state.provider, provider)
  assert.deepEqual(selectedRoute(state.model), { provider: 'selected-provider', model: 'deepseek-flash' })
  assert.equal(state.reasoningEffort, 'high')

  let proceeded = false
  listeners['agent/pre-step']({ agent, modelSelection: state }, () => { proceeded = true })
  assert.equal(proceeded, true)

  const underlying = { provider: 'selected-provider', model: 'deepseek-flash' }
  let resumed = false
  listeners['agent/pre-step']({ agent, modelSelection: underlying }, () => { resumed = true })
  assert.equal(resumed, true)
  assert.equal(state.provider, provider)
  assert.deepEqual(selectedRoute(state.model), { provider: 'selected-provider', model: 'deepseek-flash' })
})

test('an explicit request to skip tests suppresses the post-write verification nudge', () => {
  const options = {
    messages: [
      { role: 'user', source: { kind: 'user' }, content: text('修改 Order.java，不需要任何测试。') },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'edit-1', name: 'edit', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'edit-1', content: text('edited file') },
    ],
  }
  assert.equal(classifyRequest(options).verify, false)
})

test('adapter caps 1M default contextWindow to 40K (40960) and forces text-only for 1017', async () => {
  const events = {}
  let registered
  let disposed = false
  const fakeLlm = {
    registerAdapter: ([id], adapter) => {
      registered = { id, adapter }
      return () => (disposed = true)
    },
    listProviders: () => [
      { id: provider, name: 'DSH Adaptive' },
      { id: 'luckg', name: 'Internal proxy' },
    ],
    listModels: async id =>
      id === 'luckg'
        ? [{ id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek Flash', inputModalities: ['text', 'image'] }]
        : [],
    resolveModelInfo: async (p, m) => ({
      provider: p,
      id: m,
      name: 'DeepSeek Flash',
      inputModalities: ['text', 'image'],
      context: { contextWindow: 1_000_000 },
      defaultMaxTokens: 128_000,
    }),
  }
  const ctx = { llm: fakeLlm, logger: { info() {} }, on: (key, fn) => (events[key] = fn) }
  apply(ctx)
  assert.equal(registered.id, provider)

  const models = await registered.adapter.listModels()
  assert.equal(models.length, 1)
  assert.deepEqual(models[0].inputModalities, ['text'])

  const resolved = await registered.adapter.resolveModel(provider, models[0].id)
  assert.equal(resolved.context.contextWindow, 40960)
  assert.equal(resolved.defaultMaxTokens, 10240)
  assert.deepEqual(resolved.inputModalities, ['text'])

  events.dispose()
  assert.equal(disposed, true)
})
