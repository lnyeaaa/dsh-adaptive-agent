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
  'read', 'read_image', 'glob', 'grep', 'edit', 'write',
  'pwsh', 'cua_run_code', 'load_workspace_dependencies', 'todo_write', 'ask_user_question',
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

test('第 2 步 KV Cache 前缀稳定性：编码与项目多步工具循环中绝不改写历史或首轮用户消息', () => {
  const cfg = settings({})
  const repoTools = ['read', 'grep', 'edit', 'pwsh', 'todo_write'].map(name => ({
    name,
    description: name,
    parameters: { type: 'object' },
  }))
  const sys = msg('system', 'Claude Code engineering rules')
  const q1 = user('我们项目的订单接口调用了哪个 Service？帮我加上幂等校验')

  const step1Input = { messages: [sys, q1], tools: repoTools }
  const step1 = shapeOptions(step1Input, cfg)
  assert.equal(step1.modified, false)
  assert.equal(step1.forwarded, step1Input)

  const step2Input = {
    messages: [sys, q1, call('read', 'r1'), result('r1', 'class OrderController {}')],
    tools: repoTools,
  }
  const step2 = shapeOptions(step2Input, cfg)
  assert.equal(step2.modified, false)
  assert.equal(step2.forwarded, step2Input)

  assert.deepEqual(step1.forwarded.messages[0], step2.forwarded.messages[0])
  assert.deepEqual(step1.forwarded.messages[1], step2.forwarded.messages[1])
  assert.deepEqual(step1.forwarded.tools, step2.forwarded.tools)
})

test('用户明确“不需要任何测试 + 不参照本地文件”（鹈鹕实测用例）：拦截 todo_write 空转与 34 步浏览器/CUA 截图循环', () => {
  const cfg = settings({})
  const pelicanPrompt = user(
    '创建一个 HTML，内容是 SVG 绘制一个鹈鹕骑自行车的 2D 动画，你不需要任何测试。只靠你自己完成，不要使用任何 skill，也不要依赖本地的 AGENTS.md。并且不要参照任何本地文件',
  )
  const { policy, forwarded, modified } = shapeOptions({
    messages: [pelicanPrompt],
    tools,
  }, cfg)

  assert.equal(policy.kind, 'create')
  assert.equal(policy.deep, true)
  assert.equal(policy.skipVerify, true)
  assert.equal(policy.noLocal, true)
  assert.equal(modified, true)
  assert.deepEqual(
    forwarded.tools.map(t => t.name),
    ['edit', 'write', 'ask_user_question'],
  )
})

test('常规代码任务默认屏蔽未授权的 cua_run_code 桌面接管，防止 60s 审批超时失败', () => {
  const cfg = settings({})
  const { forwarded } = shapeOptions({
    messages: [user('帮我修改 OrderService.java 的并发锁')],
    tools,
  }, cfg)
  assert.ok(!forwarded.tools.some(t => t.name === 'cua_run_code'))
  assert.ok(forwarded.tools.some(t => t.name === 'pwsh'))
  assert.ok(forwarded.tools.some(t => t.name === 'edit'))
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
