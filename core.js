import { createRequire } from 'node:module'
import { join } from 'node:path'

// ── Shared Live State (singleton across index.js and bind.js) ──────────────
export const provider = 'dsh-adaptive'
const prefix = 'adaptive:'

export const adaptiveSessions = new Set()
export const modelInfoCache = new Map()
export const runtimeOverrides = {}

let configReader = () => ({
  maxChars: 0,
  chatMaxTokens: 0,
  temperature: undefined,
  codingEffort: undefined,
  autoReasoningEffort: true,
  stripChatTools: true,
  guardSkipVerify: true,
  metrics: true,
})

export function setConfigReader(fn) {
  configReader = fn
}

export function getEffectiveConfig() {
  return configReader()
}

export function modelCacheKey(providerId, modelId) {
  return `${providerId}\0${modelId}`
}

export function proxyModelId(selected) {
  if (!selected || typeof selected.provider !== 'string' || !selected.provider || typeof selected.model !== 'string' || !selected.model) {
    throw Error('Adaptive Agent 未能读取当前选中的模型。请先在模型选择器中选好模型。')
  }
  return prefix + encodeURIComponent(selected.provider) + ':' + encodeURIComponent(selected.model)
}

export function selectedRoute(model) {
  if (typeof model !== 'string' || !model.startsWith(prefix)) return undefined
  const parts = model.slice(prefix.length).split(':')
  if (parts.length !== 2) return undefined
  try {
    const [origProvider, selectedModel] = parts.map(decodeURIComponent)
    return origProvider && selectedModel ? { provider: origProvider, model: selectedModel } : undefined
  } catch {
    return undefined
  }
}

// ── Dynamic Settings & Optional DSH Schemastery GUI Form ───────────────────
function tryLoadSchemastery() {
  const roots = []
  if (process.resourcesPath) {
    roots.push(join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'))
  }
  roots.push(import.meta.url)
  for (const root of roots) {
    try {
      const req = createRequire(root)
      const mod = req('@deepseek-ai/schemastery')
      return mod?.default ?? mod
    } catch { /* standalone node --test outside Electron */ }
  }
  return undefined
}

const z = tryLoadSchemastery()

export const Config = z
  ? z.object({
      autoReasoningEffort: z.boolean().default(true).description('按任务自动切换推理档位（闲聊切 off，编码/生成使用高档位；关闭后始终保持界面所选档位）'),
      codingEffort: z.union([
        z.const(null).description('自动（保持界面所选高档位或 high）'),
        z.const('low').description('low（最快推理）'),
        z.const('medium').description('medium（均衡推理，减少长耗时演算）'),
        z.const('high').description('high（深度推理）'),
        z.const('xhigh').description('xhigh'),
        z.const('max').description('max'),
      ]).default(null).description('编码任务指定推理档位（默认留空跟随界面所选高档位）'),
      stripChatTools: z.boolean().default(true).description('纯闲聊/概念问答时自动剥离工具定义，减少首包输入耗时'),
      guardSkipVerify: z.boolean().default(true).description('当用户声明“不需要测试”或未要求桌面操控时，自动拦截 CUA 桌面接管与无头浏览器截图循环'),
      temperature: z.union([
        z.const(null).description('跟随模型/服务端默认'),
        z.number().min(0).max(2).step(0.05).description('自定义采样温度（例如 0.6）'),
      ]).default(null).description('采样温度（默认留空跟随所选模型，不强制写死）'),
      chatMaxTokens: z.number().step(1).min(0).default(0).description('纯闲聊最大输出 Token（0 表示不限制，完全跟随模型设置）'),
      maxInputChars: z.number().step(1).min(0).default(0).description('单次请求最大字符裁剪阈值（默认 0 不裁剪；仅在显式设置正整数时折叠旧工具输出）'),
      metrics: z.boolean().default(true).description('在 Host 日志输出每步耗时、档位与缓存命中率指标'),
    }).volatile()
  : undefined

function readPlain(val) {
  return val && typeof val === 'object' && typeof val.get === 'function' ? val.get() : val
}

export function settings(env = process.env, pluginConfig = {}, overrides = {}) {
  const rawCfg = readPlain(pluginConfig) ?? {}

  let temperature
  if (overrides.temperature !== undefined) {
    temperature = overrides.temperature === null ? undefined : overrides.temperature
  } else if (rawCfg.temperature !== undefined && rawCfg.temperature !== null) {
    temperature = Number(rawCfg.temperature)
  } else if (env.DSH_ADAPTIVE_TEMPERATURE !== undefined && env.DSH_ADAPTIVE_TEMPERATURE !== '') {
    const lower = String(env.DSH_ADAPTIVE_TEMPERATURE).trim().toLowerCase()
    if (['off', 'none', 'default', 'null'].includes(lower)) {
      temperature = undefined
    } else {
      const parsed = Number(env.DSH_ADAPTIVE_TEMPERATURE)
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2) {
        throw Error('Invalid DSH_ADAPTIVE_TEMPERATURE: expected 0..2 or "default"')
      }
      temperature = parsed
    }
  }

  let codingEffort
  if (overrides.codingEffort !== undefined) {
    codingEffort = overrides.codingEffort === null ? undefined : overrides.codingEffort
  } else if (rawCfg.codingEffort !== undefined && rawCfg.codingEffort !== null) {
    codingEffort = String(rawCfg.codingEffort).trim().toLowerCase() || undefined
  } else if (env.DSH_ADAPTIVE_CODING_EFFORT) {
    const lower = String(env.DSH_ADAPTIVE_CODING_EFFORT).trim().toLowerCase()
    codingEffort = ['auto', 'default', 'null'].includes(lower) ? undefined : lower
  }

  let maxChars = 0
  if (overrides.maxChars !== undefined) {
    maxChars = overrides.maxChars
  } else if (rawCfg.maxInputChars !== undefined && rawCfg.maxInputChars > 0) {
    maxChars = Number(rawCfg.maxInputChars)
  } else if (env.DSH_ADAPTIVE_CHARS !== undefined && env.DSH_ADAPTIVE_CHARS !== '') {
    const parsed = Number(env.DSH_ADAPTIVE_CHARS)
    if (!Number.isSafeInteger(parsed) || parsed < 0 || (parsed > 0 && parsed < 2048)) {
      throw Error('Invalid DSH_ADAPTIVE_CHARS: expected 0 (disabled) or an integer >= 2048')
    }
    maxChars = parsed
  }

  let windowOverride
  if (env.DSH_ADAPTIVE_WINDOW !== undefined && env.DSH_ADAPTIVE_WINDOW !== '') {
    const parsed = Number(env.DSH_ADAPTIVE_WINDOW)
    if (!Number.isSafeInteger(parsed) || parsed < 4096) {
      throw Error('Invalid DSH_ADAPTIVE_WINDOW: expected an integer >= 4096')
    }
    windowOverride = parsed
  }

  const chatMaxTokens = overrides.chatMaxTokens !== undefined
    ? overrides.chatMaxTokens
    : rawCfg.chatMaxTokens !== undefined
      ? Number(rawCfg.chatMaxTokens)
      : env.DSH_ADAPTIVE_CHAT_MAX_TOKENS
        ? Number(env.DSH_ADAPTIVE_CHAT_MAX_TOKENS)
        : 0

  const autoReasoningEffort = overrides.autoReasoningEffort !== undefined
    ? overrides.autoReasoningEffort
    : rawCfg.autoReasoningEffort !== undefined
      ? Boolean(rawCfg.autoReasoningEffort)
      : env.DSH_ADAPTIVE_AUTO_EFFORT !== '0'

  const stripChatTools = overrides.stripChatTools !== undefined
    ? overrides.stripChatTools
    : rawCfg.stripChatTools !== undefined
      ? Boolean(rawCfg.stripChatTools)
      : env.DSH_ADAPTIVE_STRIP_CHAT_TOOLS !== '0'

  const guardSkipVerify = overrides.guardSkipVerify !== undefined
    ? overrides.guardSkipVerify
    : rawCfg.guardSkipVerify !== undefined
      ? Boolean(rawCfg.guardSkipVerify)
      : env.DSH_ADAPTIVE_GUARD_SKIP_VERIFY !== '0'

  const metrics = overrides.metrics !== undefined
    ? overrides.metrics
    : rawCfg.metrics !== undefined
      ? Boolean(rawCfg.metrics)
      : env.DSH_ADAPTIVE_METRICS !== '0'

  return {
    window: windowOverride,
    maxChars,
    chatMaxTokens: Number.isSafeInteger(chatMaxTokens) && chatMaxTokens > 0 ? chatMaxTokens : 0,
    temperature,
    codingEffort,
    autoReasoningEffort,
    stripChatTools,
    guardSkipVerify,
    metrics,
  }
}

// ── Task Classification & KV-Cache-Preserving Request Shaping ──────────────
const textOf = m => (m?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n')
const isRealUser = m =>
  m?.role === 'user' && (!m.source || ['user', 'user-question-reply'].includes(m.source.kind))

const READ_TOOLS = ['read', 'glob', 'grep']
const WRITE_TOOLS = ['apply_patch', 'edit', 'write']
const SHELL_TOOLS = ['pwsh', 'bash']
const GUI_VERIFY_TOOLS = new Set(['cua_run_code', 'pwsh', 'bash', 'read_image', 'load_workspace_dependencies'])

const DEEP_RE = /重构|并发|死锁|根因|架构|深入|深度|复杂|竞态|性能瓶颈|内存泄漏|排查|为什么.{0,12}(报错|失败|慢|异常|不对|飞了)|refactor|deadlock|race\s*condition|root\s*cause|architect/i
const CREATE_RE = /写一个|写个|实现一个|实现个|生成一个|生成个|画一个|画一只|画个|做一个|做个|创建一个|创建个|新建一个|开发一个|编写|手写|动画|单页|组件|脚本|算法|svg|canvas|html|demo|pelican|鹈鹕|自行车|游戏|可视化/i
const REPO_RE = /项目|仓库|代码库|我们(的)?(系统|代码|服务|接口|模块|工程)|当前(类|文件|方法|代码|目录|工程)|这个(类|方法|接口|实现|文件|模块|函数|bug)|本地(代码|文件)|看.{0,6}(代码|源码|实现)|源码|调用链|报错|异常栈|堆栈|编译|运行测试|跑.{0,4}测试|[\\/][\w.-]+\.[a-z]{1,6}\b|\b[\w-]+\.(java|vue|js|mjs|cjs|ts|tsx|jsx|py|go|rs|xml|yml|yaml|sql|properties|pom)\b|repository|codebase/i
const NO_LOCAL_RE = /不要参照任何本地文件|不参照.{0,4}本地|不要读取本地|不依赖本地|只靠你自己/i
const WANTS_GUI_RE = /桌面操控|操作桌面|打开浏览器.{0,6}(看|截|测)|截图检查|浏览器渲染截图|cua_run_code|\bcua\b/i
const EDIT_RE = /帮我改|修改|改一下|改成|新增|重构|修复|修一下|优化|实现|开发|加一个|加上|添加|删除|移除|替换|升级|迁移|接入|补.{0,6}(测试|逻辑|校验)|fix\b|implement|refactor|edit\b|update\b|patch\b/i
const EXEC_RE = /^(帮我)?(编译|构建|打包|运行测试|跑一下测试|执行测试|跑测试|mvn\b|gradle\b|npm\b|pnpm\b|node\b|pytest\b|cargo\b|git\s+status)/i
const CORRECT_RE = /不对|错了|看错|搞错|你确定|再看|再查|重新(看|查|读|检查)|没改对|还是有问题|链子飞了|飞了|偏了|漏了/i
const FOLLOW_RE = /^(为什么[？?。!！]*$|继续|接着|然后呢|那(么|个|这里|如果)?|这个|这里|刚才|改一下|它|怎么(改|修|解决)|上面|还有呢|回到|再试|帮我改|能否继续|详细说|顺便改|why[? ]*$|continue\b)/i
const RESUME_RE = /回到|之前的|刚才的(项目|问题|代码)|继续刚才|接着刚才/i
const TOPIC_SHIFT_RE = /^(顺便问|另外问|题外话|换个话题|不看项目|普通问题|问个概念)/i
const SKIP_VERIFY_RE = /不需要.{0,6}(测试|验证|编译)|无需.{0,6}(测试|验证|编译)|不用.{0,6}(测试|验证|编译)|不要.{0,6}(测试|验证|编译)|不运行.{0,6}测试|don't.{0,12}(test|verify)|no tests?|skip.{0,12}tests?/i

const FAST_CHAT_SYSTEM =
  '你是一个专业、高效的软件工程助手。请直接、准确、简洁地回答用户的技术概念或日常问题；无需调用本地文件工具，不要输出多余寒暄或冗长铺垫。'

function analyzeTurns(messages) {
  const turns = []
  for (const [i, m] of messages.entries()) {
    if (!isRealUser(m)) continue
    const q = textOf(m).trim()
    const shift = TOPIC_SHIFT_RE.test(q)
    const resumeTarget = RESUME_RE.test(q) ? turns.findLast(t => t.project || t.create) : turns.at(-1)
    const isCorrection = CORRECT_RE.test(q)
    const isFollow = !shift && (
      FOLLOW_RE.test(q) ||
      isCorrection ||
      RESUME_RE.test(q) ||
      (q.length <= 24 && /怎么|如何|哪里|哪个|改|修|慢|错|吗|呢/.test(q) && !!turns.at(-1)?.coding)
    )
    const parent = isFollow ? resumeTarget : undefined

    const noLocal = NO_LOCAL_RE.test(q)
    const wantsGui = WANTS_GUI_RE.test(q) || !!parent?.wantsGui
    const execute = EXEC_RE.test(q) && !EDIT_RE.test(q)
    const explicitRepo = !shift && !noLocal && REPO_RE.test(q)
    const explicitCreate = !shift && (noLocal || (CREATE_RE.test(q) && !explicitRepo && !parent?.project))
    const explicitEdit = !shift && EDIT_RE.test(q)

    const create = explicitCreate || (!!parent?.create && !explicitRepo)
    const project = !create && (explicitRepo || (explicitEdit && !explicitCreate && !!parent?.project) || execute || !!parent?.project)
    const codeWrite = create || explicitEdit || CREATE_RE.test(q) || !!parent?.codeWrite
    const coding = project || codeWrite
    const deep = codeWrite || DEEP_RE.test(q) || isCorrection || !!parent?.deep
    const skipVerify = SKIP_VERIFY_RE.test(q) || !!parent?.skipVerify

    const kind = execute
      ? 'execute'
      : create
        ? 'create'
        : project && (explicitEdit || parent?.kind === 'edit')
          ? 'edit'
          : project
            ? 'project'
            : codeWrite
              ? 'create'
              : 'chat'

    turns.push({
      i,
      q,
      kind,
      project,
      create,
      codeWrite,
      coding,
      execute,
      deep,
      isCorrection,
      skipVerify,
      noLocal,
      wantsGui,
      parent,
      root: parent?.root ?? i,
    })
  }
  return turns.at(-1) ?? {
    i: 0,
    q: '',
    kind: 'chat',
    project: false,
    create: false,
    codeWrite: false,
    coding: false,
    execute: false,
    deep: false,
    isCorrection: false,
    skipVerify: false,
    noLocal: false,
    wantsGui: false,
    root: 0,
  }
}

function collectEvidence(messages) {
  const toolNames = new Map()
  let attempts = 0
  let errors = 0
  let hasRead = false
  let hasSearch = false
  let unverifiedWrite = false
  let shellChecks = 0
  let failureOutput = false

  for (const m of messages) {
    if (m.role === 'assistant') {
      for (const b of m.content ?? []) {
        if (b.type === 'tool-call') toolNames.set(b.id, b.name)
      }
    }
    if (m.role !== 'tool') continue
    const name = toolNames.get(m.toolCallId)
    const out = textOf(m)
    if (READ_TOOLS.includes(name)) attempts++
    if (SHELL_TOOLS.includes(name)) shellChecks++
    if (m.isError) {
      errors++
      failureOutput = true
      continue
    }
    if (name === 'read' && out.trim()) hasRead = true
    if ((name === 'grep' || name === 'glob') && out.trim()) hasSearch = true
    if (WRITE_TOOLS.includes(name)) unverifiedWrite = true
    if (SHELL_TOOLS.includes(name)) {
      unverifiedWrite = false
      if (/\b(FAIL|FAILED|ERROR|Exception|Traceback|编译失败|测试失败)\b/.test(out)) {
        failureOutput = true
      }
    }
  }
  return { attempts, errors, hasRead, hasSearch, unverifiedWrite, shellChecks, failureOutput }
}

export function classifyRequest(options) {
  const messages = options.messages ?? []
  const turn = analyzeTurns(messages)
  const turnSlice = messages.slice(turn.i)
  const rootSlice = messages.slice(turn.root)
  const currentEv = collectEvidence(turnSlice)
  const chainEv = collectEvidence(rootSlice)

  const grounded = turn.isCorrection
    ? (currentEv.hasRead || currentEv.hasSearch)
    : (chainEv.hasRead || chainEv.hasSearch)
  const guard = !!turn.project && !turn.execute && !turn.create && !grounded && currentEv.attempts < 3

  const hasTrouble = currentEv.errors >= 1 || currentEv.failureOutput
  const deep = Boolean(
    turn.deep ||
    turn.kind === 'create' ||
    turn.kind === 'edit' ||
    hasTrouble
  )

  const verify = Boolean(
    !turn.skipVerify &&
    !turn.create &&
    (currentEv.unverifiedWrite || (turn.execute && currentEv.shellChecks === 0))
  )

  return {
    task: turn.kind === 'edit' || turn.kind === 'create'
      ? 'edit'
      : turn.project
        ? 'project'
        : 'chat',
    kind: turn.kind,
    deep,
    guard,
    skipVerify: turn.skipVerify,
    noLocal: turn.noLocal,
    wantsGui: turn.wantsGui,
    isCorrection: turn.isCorrection && !currentEv.hasRead,
    verify,
    rootIndex: turn.root,
    turnIndex: turn.i,
    attempts: currentEv.attempts,
    errors: currentEv.errors,
  }
}

function clipMiddle(str, headChars, tailChars, label) {
  if (str.length <= headChars + tailChars + 80) return str
  return `${str.slice(0, headChars)}\n[${label}，已省略 ${str.length - headChars - tailChars} 字符]\n${str.slice(-tailChars)}`
}

function cloneTextMessage(m, newText) {
  return { ...m, content: [{ type: 'text', text: newText }] }
}

export function shapeOptions(options, cfg = {}) {
  const policy = classifyRequest(options)
  const messages = options.messages ?? []
  const temperature = options.temperature ?? cfg.temperature

  // 1. Fast conceptual Q&A / greeting (strip tool schemas)
  if (policy.kind === 'chat' && !policy.deep && cfg.stripChatTools !== false) {
    const cleanHistory = []
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      if (m.role === 'developer' || m.role === 'tool') continue
      if (m.source?.kind === 'runtime-context' || m.source?.kind === 'model-selection') continue
      if (m.role === 'system') continue
      const txt = textOf(m).trim()
      if (!txt) continue
      if (i < policy.turnIndex) {
        cleanHistory.push(cloneTextMessage(m, clipMiddle(txt, 800, 400, '历史长回复已折叠')))
      } else {
        cleanHistory.push(m.content.every(b => b.type === 'text') ? m : cloneTextMessage(m, txt))
      }
    }
    const recentChat = cleanHistory.length > 7 ? cleanHistory.slice(-7) : cleanHistory
    const sysMessages = messages
      .filter(m => m.role === 'system' || m.source?.kind === 'agent-instructions')
      .map(m => textOf(m).trim())
      .filter(Boolean)
    const customRuleHint = sysMessages.find(s => s.length > 0 && s.length <= 600 && !s.includes('You are'))
    const systemText = customRuleHint ? `${FAST_CHAT_SYSTEM}\n${customRuleHint}` : FAST_CHAT_SYSTEM

    const chatMax = cfg.chatMaxTokens && cfg.chatMaxTokens > 0
      ? Math.min(options.maxTokens ?? cfg.chatMaxTokens, cfg.chatMaxTokens)
      : options.maxTokens

    const forwarded = {
      ...options,
      tools: undefined,
      toolHistory: undefined,
      ...(temperature === undefined ? {} : { temperature }),
      ...(chatMax === undefined ? {} : { maxTokens: chatMax }),
      messages: [
        { role: 'system', content: [{ type: 'text', text: systemText }] },
        ...recentChat,
      ],
    }
    return { policy, forwarded, modified: true }
  }

  // 2. Coding / Creation / Repo Lookup / Execution:
  //    Keep turn-level tool catalog and messages prefix 100% deterministic across
  //    all steps of the turn so Step 2+ hits Prefix KV Cache at >99%!
  let shapedMessages = messages
  let shapedTools = options.tools
  let modified = false

  // Programmatically block unsolicited 30-step headless-browser/CUA screenshot loops:
  // - Never expose `cua_run_code` unless the user explicitly asked for GUI/desktop control.
  // - When the user explicitly said "不需要测试 / 不用验证" on a standalone creation (`create`),
  //   strip shell/screenshot/todo verification tools consistently across the turn so it writes the
  //   file in Step 1 and finishes immediately instead of running 35 screenshot/todo steps!
  if (cfg.guardSkipVerify !== false && Array.isArray(shapedTools) && shapedTools.length > 0) {
    let nextTools = shapedTools
    if (policy.skipVerify && policy.kind === 'create') {
      nextTools = shapedTools.filter(t => {
        if (GUI_VERIFY_TOOLS.has(t.name)) return false
        if (t.name === 'todo_write') return false
        if (policy.noLocal && READ_TOOLS.includes(t.name)) return false
        return true
      })
    } else if (!policy.wantsGui) {
      nextTools = shapedTools.filter(t => t.name !== 'cua_run_code')
    }
    if (nextTools.length !== shapedTools.length) {
      shapedTools = nextTools
      modified = true
    }
  }

  if (cfg.maxChars && cfg.maxChars > 0) {
    let approxChars = JSON.stringify({ messages: shapedMessages, tools: shapedTools }).length
    if (approxChars > cfg.maxChars) {
      shapedMessages = [...messages]
      for (let i = 0; i < shapedMessages.length && approxChars > cfg.maxChars; i++) {
        const m = shapedMessages[i]
        if (m.role !== 'tool') continue
        const raw = textOf(m)
        if (raw.length <= 1200) continue
        const trimmed = clipMiddle(raw, 700, 350, '超出自定义 maxChars 阈值已折叠中段')
        approxChars -= raw.length - trimmed.length
        shapedMessages[i] = cloneTextMessage(m, trimmed)
        modified = true
      }
    }
  }

  if (temperature !== undefined && options.temperature === undefined) {
    modified = true
  }

  const forwarded = modified
    ? {
        ...options,
        tools: shapedTools,
        ...(shapedTools !== options.tools ? { toolHistory: undefined } : {}),
        messages: shapedMessages,
        ...(temperature === undefined ? {} : { temperature }),
      }
    : options

  return { policy, forwarded, modified }
}

function wire(m, replay) {
  const out = { role: m.role === 'developer' ? 'system' : m.role, content: textOf(m) }
  if (m.isError) out.content = '[工具执行失败]\n' + out.content
  if (m.role === 'tool') out.tool_call_id = m.toolCallId
  if (m.role === 'assistant') {
    const calls = (m.content ?? []).filter(b => b.type === 'tool-call')
    if (calls.length) {
      out.tool_calls = calls.map(b => ({ id: b.id, type: 'function', function: { name: b.name, arguments: b.arguments } }))
      const reasoning = (m.content ?? []).filter(b => b.type === 'reasoning').map(b => b.text).join('')
      if (replay && reasoning) out.reasoning_content = reasoning
    }
  }
  return out
}

export function buildRequest(options, cfg = {}) {
  const { policy, forwarded } = shapeOptions(options, cfg)
  const body = {
    model: options.model,
    stream: true,
    ...(forwarded.temperature === undefined ? {} : { temperature: forwarded.temperature }),
    ...(cfg.topP === undefined ? {} : { top_p: cfg.topP }),
    ...(forwarded.maxTokens === undefined ? {} : { max_tokens: forwarded.maxTokens }),
    messages: [
      ...(options.system ? [{ role: 'system', content: options.system }] : []),
      ...forwarded.messages.map(m => wire(m, cfg.replay !== false)),
    ],
  }
  if (cfg.usage !== false) body.stream_options = { include_usage: true }
  if (cfg.protocol !== 'effort') body.thinking = { type: policy.deep ? 'enabled' : 'disabled' }
  if (cfg.protocol !== 'thinking' && policy.deep) body.reasoning_effort = 'high'
  if (forwarded.tools?.length) {
    body.tools = forwarded.tools.map(({ name, description, parameters }) => ({
      type: 'function',
      function: { name, description, parameters },
    }))
    body.tool_choice = 'auto'
  }
  if (cfg.maxChars && cfg.maxChars > 0) {
    let excess = JSON.stringify(body).length - cfg.maxChars
    for (const m of body.messages) {
      if (excess <= 0) break
      if (m.role !== 'tool' || m.content.length <= 600) continue
      const cut = Math.min(m.content.length - 500, excess + 48)
      m.content = m.content.slice(0, -cut - 200) + '\n[中间内容已裁剪，请按行重读]\n' + m.content.slice(-200)
      excess -= cut - 30
    }
  }
  return {
    body,
    guard: policy.guard,
    verify: policy.verify,
    deep: policy.deep,
    blocked: false,
    task: policy.task,
  }
}

const WEAK_EFFORTS = new Set(['off', 'none', 'disabled', 'minimal', 'low'])

export function effortFor(model, policy, fallback, preferredCodingEffort) {
  const efforts = model?.reasoning?.efforts ?? []
  if (!efforts.length) return fallback

  const byId = id => efforts.find(e => e.id.toLowerCase() === id)
  const matching = words =>
    efforts.find(e => words.some(w => `${e.id} ${e.name ?? ''}`.toLowerCase().includes(w)))

  const deep = typeof policy === 'boolean' ? policy : !!policy?.deep
  const isChat = typeof policy === 'object' && policy?.kind === 'chat'

  if (deep) {
    if (preferredCodingEffort) {
      const exact = byId(preferredCodingEffort.toLowerCase())
      if (exact) return exact.id
    }
    if (fallback && !WEAK_EFFORTS.has(String(fallback).toLowerCase()) && efforts.some(e => e.id === fallback)) {
      return fallback
    }
    return (
      byId('high') ??
      byId('xhigh') ??
      byId('max') ??
      matching(['high', 'max', 'strong']) ??
      byId('medium') ??
      efforts.find(e => !WEAK_EFFORTS.has(e.id.toLowerCase())) ??
      efforts.at(-1)
    ).id
  }

  const off = byId('off') ?? byId('none') ?? matching(['off', 'none', 'disable'])
  if (off) return off.id

  if (isChat) {
    return (byId('minimal') ?? byId('low') ?? matching(['minimal', 'low']) ?? efforts[0]).id
  }

  return (
    byId('medium') ??
    (fallback && efforts.some(e => e.id === fallback) ? { id: fallback } : undefined) ??
    efforts.at(-1)
  ).id
}
