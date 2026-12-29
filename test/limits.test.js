import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRequest, shapeOptions } from '../policy.js'
import { settings } from '../settings.js'

const msg = (role, text) => ({ role, content: [{ type: 'text', text }] })
const tools = ['read', 'grep', 'edit', 'pwsh'].map(name => ({ name, parameters: { type: 'object' } }))

test('默认不写死任何模型参数（不硬限 40960 窗口、不强制 0.6 温度、默认不裁剪字符）', () => {
  const def = settings({})
  assert.equal(def.window, undefined)
  assert.equal(def.temperature, undefined)
  assert.equal(def.maxChars, 0)
  assert.equal(def.autoReasoningEffort, true)
  assert.equal(def.stripChatTools, true)
  assert.equal(def.metrics, true)

  // Unconfigured maxChars (0) does NOT clip large tool outputs
  const bigTool = 'HEAD_' + 'A'.repeat(50000) + '_TAIL'
  const messages = [
    msg('user', '排查我们项目的 OrderService.java'),
    { role: 'assistant', content: [{ type: 'tool-call', name: 'read', arguments: '{}', id: 'call-1' }] },
    { ...msg('tool', bigTool), toolCallId: 'call-1' },
  ]
  const untouched = shapeOptions({ messages, tools }, def)
  assert.equal(untouched.modified, false)
  assert.equal(untouched.forwarded.messages[2].content[0].text.length, bigTool.length)
})

test('当用户显式设置 maxChars / temperature 时按用户配置生效', () => {
  const custom = settings({
    DSH_ADAPTIVE_TEMPERATURE: '0.6',
    DSH_ADAPTIVE_CHARS: '2400',
    DSH_ADAPTIVE_AUTO_EFFORT: '0',
  })
  assert.equal(custom.temperature, 0.6)
  assert.equal(custom.maxChars, 2400)
  assert.equal(custom.autoReasoningEffort, false)

  const messages = [
    msg('user', '排查我们项目的 OrderService.java'),
    { role: 'assistant', content: [{ type: 'tool-call', name: 'read', arguments: '{}', id: 'call-1' }] },
    { ...msg('tool', 'HEAD_' + 'A'.repeat(12000) + '_TAIL'), toolCallId: 'call-1' },
  ]
  const { forwarded, modified } = shapeOptions({ messages, tools }, custom)
  assert.equal(modified, true)
  assert.equal(forwarded.temperature, 0.6)
  assert.ok(forwarded.messages.at(-1).content[0].text.length < 2000)
  assert.match(forwarded.messages.at(-1).content[0].text, /^HEAD_/)
  assert.match(forwarded.messages.at(-1).content[0].text, /_TAIL$/)
})

test('离线协议构建器兼容测试', () => {
  const chatReq = buildRequest({ messages: [msg('user', '我们聊聊 Redis')], tools })
  assert.equal(chatReq.body.tools, undefined)
  assert.equal(chatReq.body.thinking.type, 'disabled')
  assert.equal(chatReq.body.temperature, undefined)

  const pelicanReq = buildRequest({ messages: [msg('user', '帮我写一个鹈鹕骑自行车动画')], tools }, { temperature: 0.6 })
  assert.equal(pelicanReq.guard, false)
  assert.equal(pelicanReq.deep, true)
  assert.equal(pelicanReq.body.reasoning_effort, 'high')
  assert.equal(pelicanReq.body.temperature, 0.6)
})
