// Shared live state between the host `adaptive-provider` plugin (`index.js`)
// and the preset-scoped `adaptive-bind` plugin (`bind.js`).
//
// In v0.4.0, Adaptive Agent NO LONGER switches sessions onto a synthetic
// `dsh-adaptive` provider ID. Sessions keep their real DSH provider/model
// (eliminating INVALID_CATALOG, "未配置", model-switch compaction failures,
// and replayState/reasoning_content stripping), while `bind.js` registers
// active Adaptive session IDs here.

export const provider = 'dsh-adaptive'
const prefix = 'adaptive:'

export const adaptiveSessions = new Set()
export const modelInfoCache = new Map()
export const runtimeOverrides = {}

let configReader = () => ({
  maxChars: 0,
  chatMaxTokens: 0,
  temperature: undefined,
  autoReasoningEffort: true,
  stripChatTools: true,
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

// Legacy v0.2/v0.3 proxy ID helpers kept solely so existing sessions saved
// under `dsh-adaptive` automatically unwrap back to their real provider/model.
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
