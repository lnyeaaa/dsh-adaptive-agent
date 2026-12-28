import { shapeOptions } from './policy.js'
import { settings } from './settings.js'
import { provider, proxyModelId, selectedRoute } from './route.js'

export const inject = ['llm']

const WEAK_EFFORTS = new Set(['off', 'none', 'disabled', 'minimal', 'low'])

function* notice(text, index = 0) {
  yield { type: 'block-start', index, blockType: 'text' }
  yield { type: 'text-delta', index, text }
  yield { type: 'block-end', index, block: { type: 'text', text } }
}

/**
 * Select the optimal reasoning effort for this exact step:
 * - When `policy.deep` is true (all coding, creation like pelican animations, bugfixes,
 *   architecture analysis, user corrections, and error recovery):
 *   1. If the user already selected a strong effort in DSH (e.g. `high`, `xhigh`, `max`, `medium`),
 *      preserve their exact chosen strong level.
 *   2. Otherwise upgrade automatically to `high` -> `xhigh` -> `max` -> `medium` (NEVER `low` or `off`).
 * - When `policy.deep` is false (simple chat Q&A, pure command execution, initial repo lookup):
 *   1. Prefer true disable (`off` / `none` / `disabled`) so `<think>` is skipped completely.
 *   2. On `chat` (no tools), allow `low`/`minimal` if `off` is absent; on tool-using `project` steps,
 *      avoid `low` (which has same latency as `high` on 1017 with degraded accuracy) and fall back to `medium` or user choice.
 */
export function effortFor(model, policy, fallback) {
  const efforts = model.reasoning?.efforts ?? []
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

  // Fast path: look for a genuine thinking-off switch first
  const off = byId('off') ?? byId('none') ?? matching(['off', 'none', 'disable'])
  if (off) return off.id

  if (isChat) {
    return (byId('minimal') ?? byId('low') ?? matching(['minimal', 'low']) ?? efforts[0]).id
  }

  // Tool-calling lookup without `off`: avoid `low` trap on 1017
  return (
    byId('medium') ??
    (fallback && efforts.some(e => e.id === fallback) ? { id: fallback } : undefined) ??
    efforts.at(-1)
  ).id
}

export async function* run(options, cfg, llm, log) {
  options.signal?.throwIfAborted()
  const route = selectedRoute(options.model)
  if (options.provider !== provider || !route) {
    throw Error('Adaptive Agent 的原模型路由丢失，请新建会话并重新选择模型。')
  }

  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const { policy, forwarded: shaped } = shapeOptions(options, cfg)
  const model = await llm.resolveModelInfo(route.provider, route.model, options.signal)
  const reasoningEffort = effortFor(model, policy, options.reasoningEffort)

  const config = {
    provider: route.provider,
    model: route.model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(shaped.temperature === undefined ? {} : { temperature: shaped.temperature }),
    ...(shaped.maxTokens === undefined ? {} : { maxTokens: shaped.maxTokens }),
    ...(options.stop === undefined ? {} : { stop: options.stop }),
  }

  const prepared = await llm.prepareCall(config, options.signal)
  const forwarded = { ...shaped, ...prepared.config }
  const prepMs = elapsed()

  let next = 0
  let firstChunkMs
  let firstTextMs
  let firstToolMs

  for await (const chunk of prepared.stream(forwarded)) {
    firstChunkMs ??= elapsed()
    if (chunk.type === 'text-delta' && firstTextMs === undefined) firstTextMs = elapsed()
    if (chunk.type === 'tool-call-delta' && firstToolMs === undefined) firstToolMs = elapsed()
    if (chunk.index != null) next = Math.max(next, chunk.index + 1)

    if (chunk.type === 'finish' && chunk.reason?.kind === 'stop' && policy.verify) {
      yield* notice('\n\n> 提示：本轮代码变更尚未观察到终端编译或测试执行，请按需验证。', next)
    }
    yield chunk
  }

  if (cfg.metrics) {
    log(JSON.stringify({
      task: policy.task,
      kind: policy.kind,
      deep: policy.deep,
      effort: reasoningEffort ?? 'default',
      guard: policy.guard,
      verify: policy.verify,
      prepMs,
      firstChunkMs,
      firstTextMs,
      firstToolMs,
      totalMs: elapsed(),
      toolCount: forwarded.tools?.length ?? 0,
      msgCount: forwarded.messages?.length ?? 0,
      chars: JSON.stringify({ messages: forwarded.messages, tools: forwarded.tools }).length,
    }))
  }
}

export function apply(ctx) {
  const cfg = settings()
  const adapter = {
    providerInfo: id => ({ id, name: 'DSH Adaptive' }),
    providerRetryPolicy(p) {
      return undefined
    },
    imageRequestPricing(_p, m) {
      const route = selectedRoute(m)
      if (!route || cfg.textOnly) return undefined
      return ctx.llm.imageRequestPricing?.(route.provider, route.model)
    },
    imageRequestTarget(_p, m, image) {
      const route = selectedRoute(m)
      if (route && !cfg.textOnly && ctx.llm.imageRequestTarget) {
        try {
          return ctx.llm.imageRequestTarget(route.provider, route.model, image)
        } catch { /* fall through */ }
      }
      return {
        width: image.width,
        height: image.height,
        maxImageBytes: image.bytes,
        imageTargetBytes: image.bytes,
      }
    },
    async listModels() {
      const providers = ctx.llm.listProviders().filter(item => item.id !== provider)
      const groups = await Promise.all(providers.map(async item => {
        try {
          const models = await ctx.llm.listModels(item.id)
          return models.map(model => ({
            ...model,
            ...(cfg.textOnly ? { inputModalities: ['text'] } : {}),
            id: proxyModelId({ provider: item.id, model: model.id }),
            name: providers.length > 1 ? `${item.name} / ${model.name}` : model.name,
          }))
        } catch (error) {
          ctx.logger.warn?.(`adaptive catalog unavailable for ${item.id}: ${error?.message ?? error}`)
          return []
        }
      }))
      return groups.flat()
    },
    async resolveModel(p, m, signal) {
      if (p !== provider) throw Error('Adaptive provider mismatch')
      const route = selectedRoute(m)
      if (!route) throw Error('Adaptive model does not include the selected DSH model route')
      const original = await ctx.llm.resolveModelInfo(route.provider, route.model, signal)
      // Cap default 1M contextWindow to the real ~40K deployment limit so DSH's
      // token-meter and compaction-basic trigger before context overflow.
      const rawWindow = original.context?.contextWindow
      const contextWindow = rawWindow && rawWindow > 0
        ? Math.min(rawWindow, cfg.window)
        : cfg.window
      const maxDefaultCap = Math.max(4096, Math.floor(contextWindow / 4))
      const defaultMaxTokens = original.defaultMaxTokens !== undefined
        ? Math.min(original.defaultMaxTokens, maxDefaultCap)
        : undefined
      return {
        ...original,
        provider: p,
        id: m,
        ...(cfg.textOnly ? { inputModalities: ['text'] } : {}),
        context: { ...original.context, contextWindow },
        ...(defaultMaxTokens === undefined ? {} : { defaultMaxTokens }),
      }
    },
    async prepareCall(p, m, signal) {
      const model = await adapter.resolveModel(p, m, signal)
      return {
        model,
        stream: options => run(options, cfg, ctx.llm, line => ctx.logger.info('adaptive ' + line)),
      }
    },
    stream: options => run(options, cfg, ctx.llm, line => ctx.logger.info('adaptive ' + line)),
  }
  const unregister = ctx.llm.registerAdapter([provider], adapter)
  ctx.on('dispose', () => unregister())
}
