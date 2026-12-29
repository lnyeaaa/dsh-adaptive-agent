import { classifyRequest } from './policy.js'
import { effortFor } from './index.js'
import {
  adaptiveSessions,
  getEffectiveConfig,
  modelCacheKey,
  modelInfoCache,
  provider,
  selectedRoute,
} from './route.js'

/**
 * Preset-scoped binding for Adaptive Agent (v0.4.0):
 * - Keeps the user's REAL selected provider & model on `agent.model` (never switches
 *   to a synthetic `dsh-adaptive` provider, eliminating INVALID_CATALOG, "未配置",
 *   model-switch compaction errors, and replayState/reasoning_content loss!).
 * - Adjusts `reasoningEffort` synchronously on the real model before Step 1 (and
 *   escalates on tool failure), then restores the user's chosen baseline effort
 *   when the turn returns to `idle`.
 * - Applies optional user-configured `temperature` via `agent/request` only when set.
 */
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
    // If user manually changed effort in the UI picker while idle, adopt their new choice!
    if (st.autoAppliedEffort === undefined || current.reasoningEffort !== st.autoAppliedEffort) {
      st.baselineEffort = current.reasoningEffort
      st.autoAppliedEffort = undefined
    }
  }

  function deriveHistory(agent, extraMessages = []) {
    const history = agent?.session?.deriveMessages?.() ?? []
    return extraMessages.length ? [...history, ...extraMessages] : history
  }

  // 0. Pre-warm model metadata as soon as a message enters the queue
  ctx.on('agent/inbox/inserted', ({ agent }) => {
    trackSession(agent)
    const current = unwrapLegacySelection(agent, agent?.model?.current?.())
    void warmModel(current)
  })

  // 1. Synchronously select optimal `reasoningEffort` on the REAL model right before
  //    `ReactLoopAgent.preStep()` captures `const selection = this.model.current()`!
  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    trackSession(agent)
    const rawCurrent = agent?.model?.current?.()
    if (!rawCurrent) throw Error('Adaptive Agent 需要先选择一个可用模型。')
    const current = unwrapLegacySelection(agent, rawCurrent)
    const st = stateFor(agent)
    syncBaseline(st, current)

    const cfg = getEffectiveConfig()
    if (!cfg.autoReasoningEffort) return

    const modelInfo = modelInfoCache.get(modelCacheKey(current.provider, current.model))
    if (!modelInfo) {
      void warmModel(current)
      return
    }

    const messages = deriveHistory(agent, message ? [message] : [])
    const policy = classifyRequest({ messages })
    const desiredEffort = effortFor(modelInfo, policy, st.baselineEffort)
    if (desiredEffort !== undefined && desiredEffort !== current.reasoningEffort) {
      st.autoAppliedEffort = desiredEffort
      agent.model.select({
        provider: current.provider,
        model: current.model,
        reasoningEffort: desiredEffort,
      })
    }
  })

  // 2. Ensure session is tracked & legacy routes unwrapped even on resumed / steered steps
  ctx.on('agent/pre-step', async ({ agent, modelSelection }, next) => {
    trackSession(agent)
    const current = unwrapLegacySelection(agent, modelSelection ?? agent?.model?.current?.())
    await warmModel(current)
    return next()
  })

  // 3. Apply optional user-configured `temperature` (ONLY when explicitly configured!)
  ctx.on('agent/request', async ({ agent }, next) => {
    trackSession(agent)
    const proposed = await next()
    const cfg = getEffectiveConfig()
    if (cfg.temperature === undefined || proposed.temperature !== undefined) {
      return proposed
    }
    return { ...proposed, temperature: cfg.temperature }
  })

  // 4. Escalate reasoning effort before the next step if a tool/build step failed while at `off`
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
    const desiredEffort = effortFor(modelInfo, policy, st.baselineEffort)
    if (desiredEffort !== undefined && desiredEffort !== current.reasoningEffort) {
      st.autoAppliedEffort = desiredEffort
      agent.model.select({
        provider: current.provider,
        model: current.model,
        reasoningEffort: desiredEffort,
      })
    }
  })

  // 5. Restore user's baseline reasoning effort in the UI as soon as the turn finishes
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
