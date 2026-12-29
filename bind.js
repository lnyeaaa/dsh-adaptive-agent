// Import exclusively from `./core.js` so hot-reloading inside a running DSH process
// never collides with Node's stale ESM cache of older modules.
import {
  adaptiveSessions,
  classifyRequest,
  effortFor,
  getEffectiveConfig,
  modelCacheKey,
  modelInfoCache,
  provider,
  selectedRoute,
} from './core.js'

export function apply(ctx) {
  const agentStates = new WeakMap()

  function stateFor(agent) {
    let st = agentStates.get(agent)
    if (!st) {
      st = { routeKey: undefined, baselineEffort: undefined, autoAppliedEffort: undefined }
      agentStates.set(agent, st)
    }
    return st
  }

  function trackSession(agent) {
    const sid = agent?.session?.id ?? agent?.id
    if (sid) adaptiveSessions.add(sid)
  }

  function unwrapLegacySelection(agent, selection) {
    if (!selection) return undefined
    if (selection.provider !== provider) return selection
    const orig = selectedRoute(selection.model)
    if (!orig) return selection
    const restored = {
      provider: orig.provider,
      model: orig.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    }
    agent.model?.select(restored)
    return restored
  }

  async function warmModel(selection) {
    if (!selection || selection.provider === provider) return
    const key = modelCacheKey(selection.provider, selection.model)
    if (modelInfoCache.has(key)) return
    const llm = ctx.get?.('llm') ?? ctx.llm
    if (!llm?.resolveModelInfo) return
    try {
      const info = await llm.resolveModelInfo(selection.provider, selection.model)
      modelInfoCache.set(key, info)
    } catch { /* ignore */ }
  }

  function syncBaseline(st, current) {
    const rk = modelCacheKey(current.provider, current.model)
    if (st.routeKey !== rk) {
      st.routeKey = rk
      st.baselineEffort = current.reasoningEffort
      st.autoAppliedEffort = undefined
      return
    }
    if (st.autoAppliedEffort === undefined || current.reasoningEffort !== st.autoAppliedEffort) {
      st.baselineEffort = current.reasoningEffort
      st.autoAppliedEffort = undefined
    }
  }

  function deriveHistory(agent, extraMessages = []) {
    const history = agent?.session?.deriveMessages?.() ?? []
    return extraMessages.length ? [...history, ...extraMessages] : history
  }

  ctx.on('agent/inbox/inserted', ({ agent }) => {
    trackSession(agent)
    const current = unwrapLegacySelection(agent, agent?.model?.current?.())
    void warmModel(current)
  })

  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    trackSession(agent)
    const rawCurrent = agent?.model?.current?.()
    if (!rawCurrent) throw Error('Adaptive Agent 需要先选择一个可用模型。')
    const current = unwrapLegacySelection(agent, rawCurrent)
    const st = stateFor(agent)
    syncBaseline(st, current)

    const cfg = getEffectiveConfig()
    if (!cfg.autoReasoningEffort && !cfg.codingEffort) return

    const modelInfo = modelInfoCache.get(modelCacheKey(current.provider, current.model))
    if (!modelInfo) {
      void warmModel(current)
      return
    }

    const messages = deriveHistory(agent, message ? [message] : [])
    const policy = classifyRequest({ messages })
    const desiredEffort = cfg.autoReasoningEffort
      ? effortFor(modelInfo, policy, st.baselineEffort, cfg.codingEffort)
      : (policy.deep && cfg.codingEffort
          ? effortFor(modelInfo, policy, st.baselineEffort, cfg.codingEffort)
          : st.baselineEffort)

    if (desiredEffort !== undefined && desiredEffort !== current.reasoningEffort) {
      st.autoAppliedEffort = desiredEffort
      agent.model.select({
        provider: current.provider,
        model: current.model,
        reasoningEffort: desiredEffort,
      })
    }
  })

  ctx.on('agent/pre-step', async ({ agent, modelSelection }, next) => {
    trackSession(agent)
    const current = unwrapLegacySelection(agent, modelSelection ?? agent?.model?.current?.())
    await warmModel(current)
    return next()
  })

  ctx.on('agent/request', async ({ agent }, next) => {
    trackSession(agent)
    const proposed = await next()
    const cfg = getEffectiveConfig()
    if (cfg.temperature === undefined || proposed.temperature !== undefined) {
      return proposed
    }
    return { ...proposed, temperature: cfg.temperature }
  })

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'step/end') return
    const agents = ctx.get?.('agents')
    const agent = agents?.get?.(session.id)
    if (!agent || !adaptiveSessions.has(session.id)) return
    const cfg = getEffectiveConfig()
    if (!cfg.autoReasoningEffort) return
    const current = agent.model?.current?.()
    if (!current) return
    const modelInfo = modelInfoCache.get(modelCacheKey(current.provider, current.model))
    if (!modelInfo) return
    const policy = classifyRequest({ messages: deriveHistory(agent) })
    if (!policy.deep) return
    const st = stateFor(agent)
    const desiredEffort = effortFor(modelInfo, policy, st.baselineEffort, cfg.codingEffort)
    if (desiredEffort !== undefined && desiredEffort !== current.reasoningEffort) {
      st.autoAppliedEffort = desiredEffort
      agent.model.select({
        provider: current.provider,
        model: current.model,
        reasoningEffort: desiredEffort,
      })
    }
  })

  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return
    const st = agentStates.get(agent)
    if (!st || st.autoAppliedEffort === undefined) return
    const current = agent?.model?.current?.()
    st.autoAppliedEffort = undefined
    if (!current) return
    if (current.reasoningEffort !== st.baselineEffort) {
      agent.model.select({
        provider: current.provider,
        model: current.model,
        ...(st.baselineEffort === undefined ? {} : { reasoningEffort: st.baselineEffort }),
      })
    }
  })
}
