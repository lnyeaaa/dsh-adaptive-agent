import { shapeOptions } from './policy.js'
import { Config, settings } from './settings.js'
import {
  adaptiveSessions,
  getEffectiveConfig,
  modelCacheKey,
  modelInfoCache,
  provider,
  runtimeOverrides,
  setConfigReader,
} from './route.js'

export { Config }
export const name = 'adaptive-provider'
export const inject = ['llm']

const WEAK_EFFORTS = new Set(['off', 'none', 'disabled', 'minimal', 'low'])
const bypassedRequests = new WeakSet()

export function effortFor(model, policy, fallback) {
  const efforts = model?.reasoning?.efforts ?? []
  if (!efforts.length) return fallback

  const byId = id => efforts.find(e => e.id.toLowerCase() === id)
  const matching = words =>
    efforts.find(e => words.some(w => `${e.id} ${e.name ?? ''}`.toLowerCase().includes(w)))

  const deep = typeof policy === 'boolean' ? policy : !!policy?.deep
  const isChat = typeof policy === 'object' && policy?.kind === 'chat'

  if (deep) {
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

async function* observeAndForward(sourceStream, options, policy, cfg, log) {
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  let firstChunkMs
  let firstTextMs
  let firstToolMs
  let usage

  for await (const chunk of sourceStream) {
    firstChunkMs ??= elapsed()
    if (chunk.type === 'text-delta' && firstTextMs === undefined) firstTextMs = elapsed()
    if (chunk.type === 'tool-call-delta' && firstToolMs === undefined) firstToolMs = elapsed()
    if (chunk.type === 'usage') usage = chunk.usage
    yield chunk
  }

  if (cfg.metrics && log) {
    const cacheRead = usage?.cacheReadTokens ?? 0
    const input = usage?.inputTokens ?? 0
    const promptTotal = input + cacheRead
    const cacheHitPct = promptTotal > 0 ? Math.round((cacheRead / promptTotal) * 100) : undefined
    log(JSON.stringify({
      task: policy.task,
      kind: policy.kind,
      deep: policy.deep,
      effort: options.reasoningEffort ?? 'model-default',
      temperature: options.temperature ?? 'model-default',
      firstChunkMs,
      firstTextMs,
      firstToolMs,
      totalMs: elapsed(),
      toolCount: options.tools?.length ?? 0,
      msgCount: options.messages?.length ?? 0,
      ...(usage ? { inputTokens: input, cacheReadTokens: cacheRead, outputTokens: usage.outputTokens, cacheHitPct } : {}),
    }))
  }
}

/**
 * Intercept a streaming call on `LlmRuntime`:
 * - Standard Mode sessions (not in `adaptiveSessions`) pass straight through `next()` untouched.
 * - Adaptive coding/project turns with `modified === false` ALSO pass straight through `next()`
 *   on the original prepared call — preserving 100% of `replayState` (`reasoning_content`) and
 *   hitting Prefix KV Cache starting on Step 2!
 * - Fast Q&A turns (`chat` with `stripChatTools`) dispatch a lean tool-free request via `llm.stream`.
 */
export function interceptStream(options, next, cfg, llm, log, requireTrackedSession = false) {
  if (bypassedRequests.has(options)) return next()
  if (options.purpose !== undefined) return next()
  if (requireTrackedSession) {
    if (!options.sessionId || !adaptiveSessions.has(options.sessionId)) return next()
  } else if (options.sessionId !== undefined && !adaptiveSessions.has(options.sessionId)) {
    return next()
  }

  const { policy, forwarded, modified } = shapeOptions(options, cfg)
  if (!modified) {
    return observeAndForward(next(), options, policy, cfg, log)
  }

  // Re-dispatch modified request (e.g. tool-free fast chat) through `llm.stream`
  // with bypass flag so we do not recurse and we keep the real provider adapter.
  const slimRequest = { ...forwarded }
  bypassedRequests.add(slimRequest)
  return observeAndForward(llm.stream(slimRequest), slimRequest, policy, cfg, log)
}

async function warmAllModels(llm) {
  try {
    const providers = llm.listProviders?.() ?? []
    await Promise.all(providers.map(async p => {
      if (p.id === provider) return
      try {
        const models = await llm.listModels(p.id)
        await Promise.all(models.map(async m => {
          try {
            const info = await llm.resolveModelInfo(p.id, m.id)
            modelInfoCache.set(modelCacheKey(p.id, m.id), info)
          } catch { /* ignore unresolvable model */ }
        }))
      } catch { /* ignore unavailable provider */ }
    }))
  } catch { /* ignore startup race */ }
}

function formatStatus(cfg) {
  return [
    '当前 Adaptive Agent 实时配置：',
    `- temperature（采样温度）: ${cfg.temperature === undefined ? '跟随所选模型默认（未写死）' : cfg.temperature}`,
    `- contextWindow（上下文窗口）: 跟随所选模型自身声明（如 409600，不硬限）`,
    `- autoReasoningEffort（自动切换推理档位）: ${cfg.autoReasoningEffort ? '开启（闲聊 off / 编码高档位）' : '关闭（固定使用界面所选档位）'}`,
    `- stripChatTools（闲聊剥离工具加速）: ${cfg.stripChatTools ? '开启' : '关闭'}`,
    `- maxChars（字符数强制裁剪）: ${cfg.maxChars > 0 ? cfg.maxChars : '关闭（0，不主动截断）'}`,
    `- chatMaxTokens（闲聊输出上限）: ${cfg.chatMaxTokens > 0 ? cfg.chatMaxTokens : '跟随所选模型默认'}`,
    `- metrics（耗时与缓存命中日志）: ${cfg.metrics ? '开启' : '关闭'}`,
    '',
    '可用命令：',
    '  /adaptive                       查看当前配置',
    '  /adaptive temp <0..2|default>   设置采样温度（如 /adaptive temp 0.6 或 /adaptive temp default）',
    '  /adaptive effort <auto|manual>  开启或关闭自动推理档位切换',
    '  /adaptive chat-tools <on|off>   开启或关闭纯闲聊剥离工具',
    '  /adaptive max-chars <0|整数>    设置字符裁剪阈值（0 为关闭不裁剪）',
    '  /adaptive reset                 恢复全部默认（跟随模型）',
  ].join('\n')
}

async function persistIfPossible(ctx, patch) {
  const settingsSvc = ctx.get?.('settings')
  if (!settingsSvc?.update) return
  try {
    await settingsSvc.update('adaptive-provider', patch)
  } catch { /* live in-memory override still applies immediately */ }
}

async function handleAdaptiveCommand(ctx, rawInput) {
  const tokens = rawInput.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) {
    return { kind: 'success', text: formatStatus(getEffectiveConfig()) }
  }
  const [sub, arg] = [tokens[0].toLowerCase(), tokens[1]?.toLowerCase()]
  if (sub === 'reset') {
    for (const k of Object.keys(runtimeOverrides)) delete runtimeOverrides[k]
    await persistIfPossible(ctx, {
      temperature: null,
      autoReasoningEffort: true,
      stripChatTools: true,
      maxInputChars: 0,
      chatMaxTokens: 0,
    })
    return { kind: 'success', text: '已恢复默认配置（全部参数跟随所选模型）。\n\n' + formatStatus(getEffectiveConfig()) }
  }
  if (sub === 'temp' || sub === 'temperature') {
    if (!arg || ['default', 'off', 'none', 'null', 'auto'].includes(arg)) {
      runtimeOverrides.temperature = null
      await persistIfPossible(ctx, { temperature: null })
      return { kind: 'success', text: '已将 temperature 设为跟随模型默认。\n\n' + formatStatus(getEffectiveConfig()) }
    }
    const val = Number(arg)
    if (!Number.isFinite(val) || val < 0 || val > 2) {
      return { kind: 'error', text: '温度范围应为 0 ~ 2，或输入 `/adaptive temp default` 跟随模型默认。' }
    }
    runtimeOverrides.temperature = val
    await persistIfPossible(ctx, { temperature: val })
    return { kind: 'success', text: `已将 temperature 设为 ${val}。\n\n` + formatStatus(getEffectiveConfig()) }
  }
  if (sub === 'effort') {
    if (!['auto', 'on', 'manual', 'off'].includes(arg ?? '')) {
      return { kind: 'error', text: '用法：`/adaptive effort auto` 或 `/adaptive effort manual`' }
    }
    const enabled = arg === 'auto' || arg === 'on'
    runtimeOverrides.autoReasoningEffort = enabled
    await persistIfPossible(ctx, { autoReasoningEffort: enabled })
    return { kind: 'success', text: `已${enabled ? '开启' : '关闭'}自动推理档位切换。\n\n` + formatStatus(getEffectiveConfig()) }
  }
  if (sub === 'chat-tools' || sub === 'chattools') {
    if (!['on', 'off'].includes(arg ?? '')) {
      return { kind: 'error', text: '用法：`/adaptive chat-tools on` 或 `/adaptive chat-tools off`' }
    }
    const enabled = arg === 'on'
    runtimeOverrides.stripChatTools = enabled
    await persistIfPossible(ctx, { stripChatTools: enabled })
    return { kind: 'success', text: `已${enabled ? '开启' : '关闭'}纯闲聊工具剥离。\n\n` + formatStatus(getEffectiveConfig()) }
  }
  if (sub === 'max-chars' || sub === 'maxchars') {
    const val = Number(arg)
    if (!Number.isSafeInteger(val) || (val !== 0 && val < 2048)) {
      return { kind: 'error', text: '用法：`/adaptive max-chars 0`（关闭裁剪）或 `>= 2048` 的整数。' }
    }
    runtimeOverrides.maxChars = val
    await persistIfPossible(ctx, { maxInputChars: val })
    return { kind: 'success', text: `已更新 maxChars = ${val}。\n\n` + formatStatus(getEffectiveConfig()) }
  }
  return { kind: 'error', text: '未知子命令。\n\n' + formatStatus(getEffectiveConfig()) }
}

export function apply(ctx, pluginConfig = {}) {
  setConfigReader(() => settings(process.env, pluginConfig, runtimeOverrides))
  const log = line => ctx.logger?.info?.('adaptive ' + line)

  void warmAllModels(ctx.llm)
  const offAdapters = ctx.on('llm/adapters-updated', () => {
    void warmAllModels(ctx.llm)
  })

  const offStream = ctx.on('llm/stream', function (options, next) {
    return interceptStream(options, next, getEffectiveConfig(), ctx.llm, log, true)
  })

  let offCommand
  const registerCmd = commandsSvc => {
    offCommand?.()
    offCommand = commandsSvc.register({
      name: 'adaptive',
      description: '查看或实时修改 Adaptive Agent 参数（温度、自动档位、闲聊剥离、字符裁剪）',
      input: { hint: '[temp 0.6|default] [effort auto|manual] [chat-tools on|off] [max-chars 0]' },
      handler: invocation => handleAdaptiveCommand(ctx, invocation.rawInput ?? ''),
    })
  }
  if (ctx.get?.('commands')) {
    registerCmd(ctx.get('commands'))
  } else if (ctx.inject) {
    ctx.inject(['commands'], innerCtx => registerCmd(innerCtx.commands))
  }

  ctx.on('dispose', () => {
    offAdapters?.()
    offStream?.()
    offCommand?.()
  })
}
