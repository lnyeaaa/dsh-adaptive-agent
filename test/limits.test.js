import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRequest, shapeOptions } from '../policy.js'
import { settings } from '../settings.js'

const msg = (role, text) => ({ role, content: [{ type: 'text', text }] })
const tools = ['read', 'grep', 'edit', 'pwsh'].map(name => ({ name, parameters: { type: 'object' } }))

test('40K 默认配置与环境变量覆盖校验', () => {
  const def = settings({})
  assert.equal(def.window, 40960)
  assert.equal(def.temperature, 0.6)
  assert.equal(def.textOnly, true)
  assert.equal(def.metrics, true)

  const upgraded = settings({
    DSH_ADAPTIVE_WINDOW: '131072',
    DSH_ADAPTIVE_VISION: '1',
    DSH_ADAPTIVE_TEMPERATURE: 'off',
    DSH_ADAPTIVE_METRICS: '0',
  })
  assert.equal(upgraded.window, 131072)
  assert.equal(upgraded.textOnly, false)
  assert.equal(upgraded.temperature, undefined)
  assert.equal(upgraded.metrics, false)

  assert.throws(() => settings({ DSH_ADAPTIVE_WINDOW: '1024' }), /DSH_ADAPTIVE_WINDOW/)
})

test('40K 预算保护阀：自动折叠超长工具输出并保留完整调用配对，不中断会话', () => {
  const messages = [
    msg('user', '排查我们项目的 OrderService.java'),
    { role: 'assistant', content: [{ type: 'tool-call', name: 'read', arguments: '{}', id: 'call-1' }] },
    { ...msg('tool', 'HEAD_' + 'A'.repeat(12000) + '_TAIL'), toolCallId: 'call-1' },
  ]
  const { forwarded } = shapeOptions({ messages, tools }, { window: 40960, maxChars: 2400 })
  const payloadSize = JSON.stringify({ messages: forwarded.messages, tools: forwarded.tools }).length
  assert.ok(payloadSize <= 2400, `expected payload <= 2400, got ${payloadSize}`)
  assert.equal(forwarded.messages.at(-1).toolCallId, 'call-1')
  assert.match(forwarded.messages.at(-1).content[0].text, /^HEAD_/)
  assert.match(forwarded.messages.at(-1).content[0].text, /_TAIL$/)
})

test('离线协议构建器兼容测试', () => {
  const chatReq = buildRequest({ messages: [msg('user', '我们聊聊 Redis')], tools })
  assert.equal(chatReq.body.tools, undefined)
  assert.equal(chatReq.body.thinking.type, 'disabled')

  const pelicanReq = buildRequest({ messages: [msg('user', '帮我写一个鹈鹕骑自行车动画')], tools })
  assert.equal(pelicanReq.guard, false)
  assert.equal(pelicanReq.deep, true)
  assert.equal(pelicanReq.body.reasoning_effort, 'high')
})
