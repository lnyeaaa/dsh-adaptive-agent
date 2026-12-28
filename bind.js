import { provider, proxyModelId, selectedRoute } from './route.js'

// Keep each session's selected underlying provider/model stably wrapped in the Adaptive route
// across multi-step tool loops and mid-session model picker changes.
export function apply(ctx) {
  const remembered = new WeakMap()

  function wrapSelection(agent, selection) {
    if (!selection) return undefined
    if (selection.provider === provider) {
      const decoded = selectedRoute(selection.model)
      if (!decoded) {
        const fallback = remembered.get(agent)
        if (!fallback) throw Error('Adaptive Agent 当前模型路由已损坏。请在新会话中重新选择模型。')
        const fixed = {
          provider,
          model: proxyModelId(fallback),
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
        }
        agent.model?.select(fixed)
        return fixed
      }
      remembered.set(agent, decoded)
      return selection
    }
    const route = { provider: selection.provider, model: selection.model }
    remembered.set(agent, route)
    const wrapped = {
      provider,
      model: proxyModelId(route),
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    }
    agent.model?.select(wrapped)
    return wrapped
  }

  ctx.on('agent/inbox/claimed', ({ agent }) => {
    const current = agent.model.current()
    if (!current) throw Error('Adaptive Agent 需要先选择一个可用模型。')
    wrapSelection(agent, current)
  })

  ctx.on('agent/pre-step', ({ agent, modelSelection }, next) => {
    wrapSelection(agent, modelSelection ?? agent?.model?.current())
    return next()
  })
}
