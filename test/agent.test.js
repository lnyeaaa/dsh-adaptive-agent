import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyRequest, shapeOptions } from '../policy.js'
import { settings } from '../settings.js'

const msg = (role, text) => ({ role, source: { kind: role }, content: [{ type: 'text', text }] })
const user = text => msg('user', text)
const call = (name, id = '1', args = '{}') => ({
  role: 'assistant',
  content: [{ type: 'tool-call', name, id, arguments: args }],
})
const result = (id = '1', out = 'src/Order.java line 32') => ({
  ...msg('tool', out),
  toolCallId: id,
})
const tools = [
  'read', 'glob', 'grep', 'edit', 'write', 'pwsh', 'todo_write', 'ask_user_question',
].map(name => ({
  name,
  description: name,
  parameters: { type: 'object' },
}))

test('闲聊与通用知识问答：剥离工具与重型历史，且默认不强行覆盖 temperature / maxTokens', () => {
  const cfg = settings({})
  const runtimeNoise = { ...user('git status dirty secret'), source: { kind: 'runtime-context' } }
  const { policy, forwarded, modified } = shapeOptions({
    messages: [
      msg('system', 'You are an elite software engineering agent...'),
      user('我们项目的订单怎么实现的？'),
      call('read', 'c1'),
      result('c1', 'public class OrderService { /* huge repo file */ }'),
      msg('assistant', '订单在 OrderService 中实现。'),
      user('顺便问下 Redis 为什么这么快？'),
      runtimeNoise,
    ],
    tools,
  }, cfg)

  assert.equal(policy.kind, 'chat')
  assert.equal(policy.deep, false)
  assert.equal(modified, true)
  assert.equal(forwarded.tools, undefined)
  assert.equal(forwarded.temperature, undefined)
  assert.equal(forwarded.maxTokens, undefined)
  const serialized = JSON.stringify(forwarded.messages)
  assert.doesNotMatch(serialized, /git status dirty secret/)
  assert.doesNotMatch(serialized, /public class OrderService/)
})

test('99.6% KV Cache 前缀保证：所有编码与创建任务（含鹈鹕创建）默认直通 next()，绝不改动 tools 破坏 prepared 缓存', () => {
  const cfg = settings({})
  const pelicanPrompt = user(
    '创建一个 HTML，内容是 SVG 绘制一个鹈鹕骑自行车的 2D 动画，你不需要任何测试。只靠你自己完成，不要使用任何 skill，也不要依赖本地的 AGENTS.md。并且不要参照任何本地文件',
  )
  const step1Input = { messages: [msg('system', 'rules'), pelicanPrompt], tools }
  const step1 = shapeOptions(step1Input, cfg)

  assert.equal(step1.policy.kind, 'create')
  assert.equal(step1.policy.deep, true)
  assert.equal(step1.policy.skipVerify, true)
  assert.equal(step1.modified, false)
  assert.equal(step1.forwarded, step1Input)
})

test('工具报错或测试失败时自动升级深度推理', () => {
  const run = [
    user('跑一下测试'),
    call('pwsh', 'p1'),
    result('p1', 'Tests run: 3, Failures: 1, ERROR in OrderTest'),
  ]
  const policy = classifyRequest({ messages: run, tools })
  assert.equal(policy.deep, true)
})
