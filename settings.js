import { createRequire } from 'node:module'
import { join } from 'node:path'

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

// Live GUI Settings schema recognized by `@deepseek-ai/dsh-settings` when running inside DSH.
export const Config = z
  ? z.object({
      autoReasoningEffort: z.boolean().default(true).description('按任务自动切换推理档位（闲聊切 off，编码/生成使用高档位；关闭后始终保持界面所选档位）'),
      stripChatTools: z.boolean().default(true).description('纯闲聊/概念问答时自动剥离工具定义，减少首包输入耗时'),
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

/**
 * Resolve effective settings by combining live DSH Settings / `cordis.patch.yml` config,
 * runtime `/adaptive` overrides, and optional `DSH_ADAPTIVE_*` environment variables.
 * Nothing is hardcoded against the model: `window`, `temperature`, and `maxChars` all
 * default to deferring 100% to the user's selected DSH model configuration.
 */
export function settings(env = process.env, pluginConfig = {}, overrides = {}) {
  const rawCfg = readPlain(pluginConfig) ?? {}

  // Temperature: default `undefined` (follow selected model's own default, NOT hardcoded 0.6)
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

  // Max input chars: default `0` (disabled — NO aggressive character clipping unless explicitly set)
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

  // Optional window override for offline buildRequest diagnostics only; runtime trusts model's own contextWindow!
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
    autoReasoningEffort,
    stripChatTools,
    metrics,
  }
}
