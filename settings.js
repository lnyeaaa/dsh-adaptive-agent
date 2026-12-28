const DEFAULT_WINDOW = 40960
const DEFAULT_TEMPERATURE = 0.6

export function settings(env = process.env) {
  const rawWindow = env.DSH_ADAPTIVE_WINDOW ? Number(env.DSH_ADAPTIVE_WINDOW) : DEFAULT_WINDOW
  if (!Number.isSafeInteger(rawWindow) || rawWindow < 4096) {
    throw Error('Invalid DSH_ADAPTIVE_WINDOW: expected an integer >= 4096')
  }
  // Reserve ~25% of the 40K token window for reasoning + completion output;
  // estimate ~3.2 chars/token across mixed CJK and code/JSON payloads.
  const defaultMaxChars = Math.floor(rawWindow * 0.75 * 3.2)
  const maxChars = env.DSH_ADAPTIVE_CHARS ? Number(env.DSH_ADAPTIVE_CHARS) : defaultMaxChars
  if (!Number.isSafeInteger(maxChars) || maxChars < 2048) {
    throw Error('Invalid DSH_ADAPTIVE_CHARS: expected an integer >= 2048')
  }

  let temperature = DEFAULT_TEMPERATURE
  if (env.DSH_ADAPTIVE_TEMPERATURE !== undefined && env.DSH_ADAPTIVE_TEMPERATURE !== '') {
    if (['off', 'none', 'default'].includes(env.DSH_ADAPTIVE_TEMPERATURE.toLowerCase())) {
      temperature = undefined
    } else {
      const parsed = Number(env.DSH_ADAPTIVE_TEMPERATURE)
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2) {
        throw Error('Invalid DSH_ADAPTIVE_TEMPERATURE: expected 0..2 or "off"')
      }
      temperature = parsed
    }
  }

  return {
    window: rawWindow,
    maxChars,
    temperature,
    textOnly: env.DSH_ADAPTIVE_VISION !== '1',
    metrics: env.DSH_ADAPTIVE_METRICS !== '0',
  }
}
