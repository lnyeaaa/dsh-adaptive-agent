// OpenAI-compatible SSE to DSH 0.3.0-rc.5. Never include a response body in diagnostics.
async function* events(body) {
  let pending = ''
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    pending += chunk
    const records = pending.split(/\r?\n\r?\n/)
    pending = records.pop()
    if (pending.length > 4_194_304) throw Error('SSE event too large')
    for (const record of records) {
      const data = record.split(/\r?\n/).filter(s=>s.startsWith('data:'))
        .map(s=>s.slice(5).trimStart()).join('\n').trim()
      if (!data) continue
      if (data === '[DONE]') return
      let payload
      try { payload = JSON.parse(data) } catch { throw Error('Invalid SSE JSON') }
      if (!payload || payload.error) throw Error('Upstream SSE error')
      yield payload
    }
  }
  if (pending.trim() && pending.trim() !== 'data: [DONE]') throw Error('Truncated SSE event')
}

function count(n) {
  return Number.isSafeInteger(n) && n >= 0 ? n : 0
}

function callsFor(parts, tools) {
  const allowed = new Set(tools?.map(t=>t.function.name))
  const ids = new Set()
  return [...parts.entries()].sort(([i],[j])=>i-j).map(([,call])=>{
    if (!call.id || ids.has(call.id) || !allowed.has(call.name)) throw Error('Invalid tool ID or name')
    ids.add(call.id)
    let args
    try { args = JSON.parse(call.arguments) } catch { throw Error('Invalid tool arguments') }
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Expected tool argument object')
    return call
  })
}

export async function* stream(body, {url,key,headers,signal,report,timeoutMs=300000}) {
  const timeout = AbortSignal.timeout(timeoutMs)
  const stop = signal ? AbortSignal.any([signal,timeout]) : timeout
  const started = performance.now()
  const elapsed = () => Math.round(performance.now()-started)
  const metrics = {status:'incomplete'}
  try {
    const requestHeaders = new Headers(headers)
    requestHeaders.set('Content-Type','application/json')
    requestHeaders.set('Accept','text/event-stream')
    if (key) requestHeaders.set('Authorization','Bearer '+key)
    const response = await fetch(url,{
      method:'POST', headers:requestHeaders, signal:stop, redirect:'error',
      body:JSON.stringify({...body,stream:true})
    })
    metrics.headersMs = elapsed()
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw Error('Model HTTP '+response.status)
    }
    let index = 0, block, reason, usage
    const parts = new Map()
    for await (const payload of events(response.body)) {
      metrics.firstEventMs ??= elapsed()
      if (payload.usage) {
        const u = payload.usage
        const input = count(u.prompt_tokens), output = count(u.completion_tokens)
        const cached = Math.min(input,count(u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens))
        usage = {inputTokens:input-cached, outputTokens:output, totalTokens:input+output,
          ...(cached ? {cacheReadTokens:cached} : {})}
        Object.assign(metrics,usage)
        const reasoning = u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens
        if (reasoning != null) metrics.reasoningTokens = count(reasoning)
      }
      const choice = payload.choices?.[0]
      if (!choice) continue
      if (reason) throw Error('Unexpected data after finish')
      const delta = choice.delta ?? {}
      for (const [type,text] of [['reasoning',delta.reasoning_content ?? delta.reasoning],['text',delta.content]]) {
        if (!text) continue
        if (typeof text !== 'string') throw Error('Expected SSE text')
        metrics[type==='text'?'firstTextMs':'firstReasoningMs'] ??= elapsed()
        if (block?.type !== type) {
          if (block) yield {type:'block-end',index:index++,block}
          block = {type,text:''}
          yield {type:'block-start',index,blockType:type}
        }
        block.text += text
        yield {type:type+'-delta',index,text}
      }
      for (const piece of delta.tool_calls ?? []) {
        metrics.firstToolMs ??= elapsed()
        const i = piece.index ?? 0
        if (!Number.isSafeInteger(i) || i<0) throw Error('Invalid tool index')
        const call = parts.get(i) ?? {type:'tool-call',id:'',name:'',arguments:''}
        if (piece.id) {
          if (typeof piece.id !== 'string' || (call.id && call.id !== piece.id)) throw Error('Invalid tool ID')
          call.id = piece.id
        }
        call.name += piece.function?.name ?? ''
        call.arguments += piece.function?.arguments ?? ''
        parts.set(i,call)
      }
      reason = choice.finish_reason
    }
    stop.throwIfAborted()
    if (!['stop','length','tool_calls'].includes(reason)) throw Error('Missing or unsupported SSE finish reason')
    if (reason === 'tool_calls' && !parts.size) throw Error('Missing tool calls')
    if (reason === 'stop' && !parts.size && metrics.firstTextMs == null) throw Error('Missing answer')
    if (block) yield {type:'block-end',index:index++,block}
    // Validate the entire batch before handing any executable calls to DSH.
    if (reason !== 'length') for (const call of callsFor(parts,body.tools)) {
      yield {type:'block-start',index,blockType:'tool-call'}
      yield {type:'tool-call-delta',index,id:call.id,name:call.name,argumentsDelta:call.arguments}
      yield {type:'block-end',index:index++,block:call}
    }
    if (usage) yield {type:'usage',usage}
    const kind = reason === 'length' ? 'max-tokens' : parts.size ? 'tool-calls' : 'stop'
    metrics.status = kind
    yield {type:'finish',reason:{kind}}
  } catch (error) {
    metrics.status = stop.aborted ? 'aborted' : 'error'
    stop.throwIfAborted()
    throw error
  } finally {
    report?.({...metrics,totalMs:elapsed()})
  }
}
