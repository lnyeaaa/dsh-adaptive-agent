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
const tools = ['read', 'read_image', 'grep', 'edit', 'pwsh', 'todo_write'].map(name => ({
  name,
  description: name,
  parameters: { type: 'object' },
}))

test('闲聊与通用知识问答：清空工具、剥离运行时噪音、切题隔离重型代码记录', () => {
  const cfg = settings({})
  const runtimeNoise = { ...user('git status dirty secret'), source: { kind: 'runtime-context' } }
  const { policy, forwarded } = shapeOptions({
    messages: [
      msg('system', 'You are a coding agent...'),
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
  assert.equal(forwarded.tools, undefined)
  assert.equal(forwarded.temperature, 0.6)
  assert.equal(forwarded.maxTokens, 2048)
  const serialized = JSON.stringify(forwarded.messages)
  assert.doesNotMatch(serialized, /git status dirty secret/)
  assert.doesNotMatch(serialized, /public class OrderService/)
})

test('代码与动画创建（如鹈鹕骑自行车）：开启深度推理、不误触发源码拦截、过滤视觉工具', () => {
  const cfg = settings({})
  const { policy, forwarded } = shapeOptions({
    messages: [user('帮我用 HTML 和 SVG 画一个鹈鹕骑自行车的动画')],
    tools,
  }, cfg)

  assert.equal(policy.kind, 'create')
  assert.equal(policy.deep, true)
  assert.equal(policy.guard, false)
  assert.equal(forwarded.temperature, 0.6)
  assert.ok(forwarded.tools.some(t => t.name === 'todo_write'))
  assert.ok(!forwarded.tools.some(t => t.name === 'read_image'))
})

test('项目查询与代码修改：首轮轻量源码核对提示、跨轮复用已读证据、用户纠错强制重查', () => {
  const cfg = settings({})
  const q1 = user('我们项目的订单接口调用了哪个 Service？')
  // Step 1 of simple repo lookup: fast dispatch (`deep=false`), grounding cue present
  const step1 = shapeOptions({ messages: [q1], tools }, cfg)
  assert.equal(step1.policy.kind, 'project')
  assert.equal(step1.policy.deep, false)
  assert.equal(step1.policy.guard, true)
  assert.match(JSON.stringify(step1.forwarded.messages), /Adaptive 校验提示/)

  // Follow-up edit after reading code: reuses chain evidence (`guard=false`), upgrades to `deep=true`
  const afterRead = [q1, call('read', 'r1'), result('r1', 'OrderController -> OrderService'), msg('assistant', '调用了 OrderService'), user('帮我改一下这里的超时逻辑')]
  const stepEdit = shapeOptions({ messages: afterRead, tools }, cfg)
  assert.equal(stepEdit.policy.kind, 'edit')
  assert.equal(stepEdit.policy.deep, true)
  assert.equal(stepEdit.policy.guard, false)

  // User correction ("不对，你再看看"): requires fresh read in current turn + deep reasoning
  const corrected = [...afterRead, msg('assistant', '已修改'), user('不对，你再看看')]
  const stepCorrect = classifyRequest({ messages: corrected, tools })
  assert.equal(stepCorrect.deep, true)
  assert.equal(stepCorrect.isCorrection, true)
  assert.equal(stepCorrect.guard, true)
})

test('工具报错或测试失败时自动升级深度推理，且保持工具目录前缀稳定以命中 KV Cache', () => {
  const cfg = settings({})
  const run = [
    user('跑一下测试'),
    call('pwsh', 'p1'),
    result('p1', 'Tests run: 3, Failures: 1, ERROR in OrderTest'),
  ]
  const { policy, forwarded } = shapeOptions({ messages: run, tools }, cfg)
  assert.equal(policy.deep, true)
  assert.deepEqual(
    forwarded.tools.map(t => t.name),
    ['read', 'grep', 'edit', 'pwsh', 'todo_write'],
  )
})
