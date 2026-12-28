const textOf = m => (m?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n')
const isRealUser = m =>
  m?.role === 'user' && (!m.source || ['user', 'user-question-reply'].includes(m.source.kind))

const READ_TOOLS = ['read', 'glob', 'grep']
const WRITE_TOOLS = ['apply_patch', 'edit', 'write']
const SHELL_TOOLS = ['pwsh', 'bash']

// Explicit deep analysis / debugging / architecture keywords
const DEEP_RE = /重构|并发|死锁|根因|架构|深入|深度|复杂|竞态|性能瓶颈|内存泄漏|排查|为什么.{0,12}(报错|失败|慢|异常|不对|飞了)|refactor|deadlock|race\s*condition|root\s*cause|architect/i

// Code / UI / SVG / animation / script generation from scratch (e.g. pelican riding a bicycle, LRU cache, HTML page)
const CREATE_RE = /写一个|写个|实现一个|实现个|生成一个|生成个|画一个|画一只|画个|做一个|做个|创建一个|创建个|新建一个|开发一个|编写|手写|动画|单页|组件|脚本|算法|svg|canvas|html|demo|pelican|鹈鹕|自行车|游戏|可视化/i

// Repository / local project references
const REPO_RE = /项目|仓库|代码库|我们(的)?(系统|代码|服务|接口|模块|工程)|当前(类|文件|方法|代码|目录|工程)|这个(类|方法|接口|实现|文件|模块|函数|bug)|本地(代码|文件)|看.{0,6}(代码|源码|实现)|源码|调用链|报错|异常栈|堆栈|编译|运行测试|跑.{0,4}测试|[\\/][\w.-]+\.[a-z]{1,6}\b|\b[\w-]+\.(java|vue|js|mjs|cjs|ts|tsx|jsx|py|go|rs|xml|yml|yaml|sql|properties|pom)\b|repository|codebase/i

// Code modification / implementation intents
const EDIT_RE = /帮我改|修改|改一下|改成|新增|重构|修复|修一下|优化|实现|开发|加一个|加上|添加|删除|移除|替换|升级|迁移|接入|补.{0,6}(测试|逻辑|校验)|fix\b|implement|refactor|edit\b|update\b|patch\b/i

// Pure command execution intents
const EXEC_RE = /^(帮我)?(编译|构建|打包|运行测试|跑一下测试|执行测试|跑测试|mvn\b|gradle\b|npm\b|pnpm\b|node\b|pytest\b|cargo\b|git\s+status)/i

// User correction / challenge ("wrong, check the actual code again")
const CORRECT_RE = /不对|错了|看错|搞错|你确定|再看|再查|重新(看|查|读|检查)|没改对|还是有问题|链子飞了|飞了|偏了|漏了/i

// Conversational follow-up / continuation markers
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

    const execute = EXEC_RE.test(q) && !EDIT_RE.test(q)
    const explicitRepo = !shift && REPO_RE.test(q)
    const explicitCreate = !shift && CREATE_RE.test(q) && !explicitRepo && !parent?.project
    const explicitEdit = !shift && EDIT_RE.test(q)

    const create = explicitCreate || (!!parent?.create && !explicitRepo)
    const project = !create && (explicitRepo || (explicitEdit && !explicitCreate && !!parent?.project) || execute || !!parent?.project)
    // A standalone "帮我写/优化一段代码" without repo context is still coding (`create`), never downgraded to dumb chat!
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
    root: 0,
  }
}

function collectEvidence(messages) {
  const toolNames = new Map()
  let attempts = 0
  let errors = 0
  let hasRead = false
  let hasSearch = false
  let hasWrite = false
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
    if (WRITE_TOOLS.includes(name)) {
      hasWrite = true
      unverifiedWrite = true
    }
    if (SHELL_TOOLS.includes(name)) {
      unverifiedWrite = false
      if (/\b(FAIL|FAILED|ERROR|Exception|Traceback|编译失败|测试失败)\b/.test(out)) {
        failureOutput = true
      }
    }
  }
  return { attempts, errors, hasRead, hasSearch, hasWrite, unverifiedWrite, shellChecks, failureOutput }
}

export function classifyRequest(options) {
  const messages = options.messages ?? []
  const turn = analyzeTurns(messages)
  const turnSlice = messages.slice(turn.i)
  const rootSlice = messages.slice(turn.root)
  const currentEv = collectEvidence(turnSlice)
  const chainEv = collectEvidence(rootSlice)

  // Grounding check:
  // - If user explicitly corrected the agent ("不对，再看看"), require fresh read/search in THIS turn.
  // - Otherwise, for repo questions/edits, reuse evidence read within the active root chain,
  //   only nudging on Step 1 when nothing in the chain has been inspected yet.
  const grounded = turn.isCorrection
    ? (currentEv.hasRead || currentEv.hasSearch)
    : (chainEv.hasRead || chainEv.hasSearch)
  const guard = !!turn.project && !turn.execute && !turn.create && !grounded && currentEv.attempts < 3

  // Dynamic reasoning decision:
  // - ALWAYS deep (`high`/`xhigh`/`max`) for code generation (`create`, e.g. pelican animation),
  //   code editing (`edit`), explicit deep analysis/debugging, user corrections, or tool/build errors.
  // - Fast (`off`) ONLY for pure conceptual `chat`, `execute` (until a command fails),
  //   and straightforward `project` lookups (Step 1 tool dispatch & simple factual summary).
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

/**
 * Shape DSH `GenerateOptions` in-place for the underlying provider adapter
 * without mutating durable session history or breaking Prefix KV Cache mid-turn.
 */
export function shapeOptions(options, cfg = {}) {
  const policy = classifyRequest(options)
  const messages = options.messages ?? []
  const temperature = options.temperature ?? cfg.temperature

  // 1. Fast conceptual Q&A / greeting: strip all tool schemas, runtime snapshots,
  //    and heavy historical repo tool transcripts so TTFT is near-instant.
  if (policy.kind === 'chat' && !policy.deep) {
    const cleanHistory = []
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      if (m.role === 'developer' || m.role === 'tool') continue
      if (m.source?.kind === 'runtime-context' || m.source?.kind === 'model-selection') continue
      if (m.role === 'system') continue
      const txt = textOf(m).trim()
      if (!txt) continue
      if (i < policy.turnIndex) {
        // Keep only lightweight conversational context, skipping huge code dumps
        cleanHistory.push(cloneTextMessage(m, clipMiddle(txt, 600, 300, '历史长回复已折叠')))
      } else {
        cleanHistory.push(m.content.every(b => b.type === 'text') ? m : cloneTextMessage(m, txt))
      }
    }
    const recentChat = cleanHistory.length > 7
      ? [...cleanHistory.slice(-7)]
      : cleanHistory
    const sysMessages = messages
      .filter(m => m.role === 'system' || m.source?.kind === 'agent-instructions')
      .map(m => textOf(m).trim())
      .filter(Boolean)
    // Preserve short custom rules while replacing verbose tool manuals
    const customRuleHint = sysMessages.find(s => s.length > 0 && s.length <= 600 && !s.includes('You are a coding agent'))
    const systemText = customRuleHint ? `${FAST_CHAT_SYSTEM}\n${customRuleHint}` : FAST_CHAT_SYSTEM

    const forwarded = {
      ...options,
      tools: undefined,
      ...(temperature === undefined ? {} : { temperature }),
      maxTokens: Math.min(options.maxTokens ?? 2048, 2048),
      messages: [
        { role: 'system', content: [{ type: 'text', text: systemText }] },
        ...recentChat,
      ],
    }
    return { policy, forwarded }
  }

  // 2. Coding / Generation / Repo Lookup / Execution:
  //    Keep system prompt and tool list stable across all steps of the turn for 100% KV Cache hit!
  const filteredTools = options.tools
    ? options.tools.filter(t => !(cfg.textOnly !== false && t.name === 'read_image'))
    : undefined

  // Fold oversized tool outputs from OLD completed root tasks (`i < policy.rootIndex`)
  // while leaving the active task chain untouched for prefix-cache stability.
  const shapedMessages = messages.map((m, idx) => {
    if (m.role === 'tool' && idx < policy.rootIndex) {
      const raw = textOf(m)
      if (raw.length > 1800) {
        return cloneTextMessage(m, clipMiddle(raw, 1000, 400, '旧轮次工具结果已折叠，需最新内容请重新 read'))
      }
    }
    return m
  })

  // Append non-destructive grounding cue ONLY to the current user message when needed
  // (never silently censor assistant output!).
  if (policy.guard || policy.isCorrection) {
    const targetIdx = policy.turnIndex
    const target = shapedMessages[targetIdx]
    if (target && target.role === 'user') {
      const cue = policy.isCorrection
        ? '\n\n[Adaptive 校验提示：用户指出上文结论有误，请勿依赖历史回答，先重新调用 grep/read 核对真实源码与调用链。]'
        : '\n\n[Adaptive 校验提示：此问题涉及本地项目实现，请先调用 glob/grep/read 查阅实际源码确认事实，勿凭空猜测。]'
      const blocks = [...(target.content ?? [])]
      const lastBlock = blocks.at(-1)
      if (lastBlock?.type === 'text' && !lastBlock.text.includes('[Adaptive 校验提示')) {
        blocks[blocks.length - 1] = { ...lastBlock, text: lastBlock.text + cue }
        shapedMessages[targetIdx] = { ...target, content: blocks }
      }
    }
  }

  // 3. Hard 40K context window safety valve: if total payload still exceeds `cfg.maxChars`,
  //    progressively fold the oldest oversized tool results so the 40K gateway never HTTP-400s.
  const maxChars = cfg.maxChars ?? 98304
  let approxChars = JSON.stringify({ messages: shapedMessages, tools: filteredTools }).length
  if (approxChars > maxChars) {
    for (let i = 0; i < shapedMessages.length && approxChars > maxChars; i++) {
      const m = shapedMessages[i]
      if (m.role !== 'tool') continue
      const raw = textOf(m)
      if (raw.length <= 900) continue
      const trimmed = clipMiddle(raw, 500, 260, '受 40K 上下文预算限制已裁剪中段，请按需指定 offset/limit 精读')
      approxChars -= raw.length - trimmed.length
      shapedMessages[i] = cloneTextMessage(m, trimmed)
    }
  }

  const maxCompletionCap = Math.max(4096, Math.floor((cfg.window ?? 40960) * 0.4))
  const effectiveMaxTokens = options.maxTokens !== undefined
    ? Math.min(options.maxTokens, maxCompletionCap)
    : undefined

  const forwarded = {
    ...options,
    tools: filteredTools,
    messages: shapedMessages,
    ...(temperature === undefined ? {} : { temperature }),
    ...(effectiveMaxTokens === undefined ? {} : { maxTokens: effectiveMaxTokens }),
  }
  return { policy, forwarded }
}

// Keep `buildRequest` for standalone protocol unit tests & diagnostics (`probe.js` / offline verification).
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
  const windowSize = cfg.window ?? 40960
  const maxTokens = Math.min(
    forwarded.maxTokens ?? Infinity,
    policy.deep ? 8192 : policy.task === 'project' ? 4096 : 2048,
    Math.floor(windowSize / 2),
  )
  const body = {
    model: options.model,
    stream: true,
    temperature: forwarded.temperature ?? 0.6,
    top_p: cfg.topP ?? 0.95,
    max_tokens: maxTokens,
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
  const budget = cfg.maxChars ?? (windowSize - body.max_tokens)
  let excess = JSON.stringify(body).length - budget
  for (const m of body.messages) {
    if (excess <= 0) break
    if (m.role !== 'tool' || m.content.length <= 600) continue
    const cut = Math.min(m.content.length - 500, excess + 48)
    m.content = m.content.slice(0, -cut - 200) + '\n[中间内容已裁剪，请按行重读]\n' + m.content.slice(-200)
    excess -= cut - 30
  }
  if (JSON.stringify(body).length > budget) {
    throw Error('请求超过字符预算，请压缩会话、缩小输入或调整 maxChars。')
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
