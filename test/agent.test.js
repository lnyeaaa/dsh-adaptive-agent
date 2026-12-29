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
const tools = ['read', 'grep', 'edit', 'pwsh', 'todo_write'].map(name => ({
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
  // Temperature and maxTokens are NOT hardcoded when user did not configure them
  assert.equal(forwarded.temperature, undefined)
  assert.equal(forwarded.maxTokens, undefined)
  const serialized = JSON.stringify(forwarded.messages)
  assert.doesNotMatch(serialized, /git status dirty secret/)
  assert.doesNotMatch(serialized, /public class OrderService/)
})

test('第 2 步 KV Cache 前缀稳定性：编码与项目多步工具循环中绝不改写历史或首轮用户消息', () => {
  const cfg = settings({})
  const sys = msg('system', 'Claude Code engineering rules')
  const q1 = user('我们项目的订单接口调用了哪个 Service？帮我加上幂等校验')

  // Step 1 (before reading code)
  const step1Input = { messages: [sys, q1], tools }
  const step1 = shapeOptions(step1Input, cfg)
  assert.equal(step1.modified, false)
  assert.equal(step1.forwarded, step1Input)

  // Step 2 (after tool read completed)
  const step2Input = {
    messages: [sys, q1, call('read', 'r1'), result('r1', 'class OrderController {}')],
    tools,
  }
  const step2 = shapeOptions(step2Input, cfg)
  assert.equal(step2.modified, false)
  assert.equal(step2.forwarded, step2Input)

  // Prefix [sys, q1] and `tools` are 100% identical references & bytes across Step 1 and Step 2!
  assert.deepEqual(step1.forwarded.messages[0], step2.forwarded.messages[0])
  assert.deepEqual(step1.forwarded.messages[1], step2.forwarded.messages[1])
  assert.deepEqual(step1.forwarded.tools, step2.forwarded.tools)
})

test('代码与动画创建（如鹈鹕骑自行车）：自动判定为深度编码任务且不阻塞输出', () => {
  const cfg = settings({})
  const { policy, modified } = shapeOptions({
    messages: [user('帮我用 HTML 和 SVG 画一个鹈鹕骑自行车的动画')],
    tools,
  }, cfg)

  assert.equal(policy.kind, 'create')
  assert.equal(policy.deep, true)
  assert.equal(policy.guard, false)
  assert.equal(modified, false)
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
