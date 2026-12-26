import {createRequire} from 'node:module'
import {join} from 'node:path'
import {buildRequest} from './policy.js'
import {settings,provider} from './settings.js'
import {stream} from './transport.js'

export const inject=['llm']

export function hostHeaders(){
  const req=createRequire(import.meta.url)
  const path=process.resourcesPath
  const roots=path?[join(path,'app.asar','dsh')]:[]
  const id='@deepseek-ai/dsh-llm'
  try{
    return req(req.resolve(id,{paths:roots})).attributionHeaders()
  }catch(e){
    if(e.code!=='MODULE_NOT_FOUND')throw e
    // Desktop may run the host in a separate Node process without resourcesPath.
    const suffix=process.env.DSH_USER_AGENT_SUFFIX
    return {'user-agent':'deepseek-harness/0.3.0-rc.5 (+https://github.com/deepseek-ai/deepseek-harness)'+(suffix?' '+suffix:'')}
  }
}

function* notice(text,index=0){
  yield {type:'block-start',index,blockType:'text'}
  yield {type:'text-delta',index,text}
  yield {type:'block-end',index,block:{type:'text',text}}
}

export async function* run(options,cfg,log){
  options.signal?.throwIfAborted()
  if(!cfg.url)throw Error('请设置 DSH_ADAPTIVE_URL 为内网完整 chat/completions 地址。')
  const url=new URL(cfg.url)
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('Invalid DSH_ADAPTIVE_URL')
  const started=performance.now()
  const {body,guard,blocked,verify,task,deep}=buildRequest(options,cfg)
  if(!cfg.sampling){delete body.temperature;delete body.top_p}
  const missing='本轮没有取得可用的源码内容，无法确认项目实现。请提供目标文件或方法名。'
  if(blocked){
    yield* notice(missing)
    yield {type:'finish',reason:{kind:'stop'}}
    return
  }
  const prepMs=Math.round(performance.now()-started)
  const report=metrics=>{if(cfg.metrics)log(JSON.stringify({task,deep,guard,verify,prepMs,
    toolCount:body.tools?.length??0,chars:JSON.stringify(body).length,...metrics}))}
  let next=0,hidden=false
  for await(const chunk of stream(body,{url,key:cfg.key,headers:hostHeaders(),signal:options.signal,report})){
    // Suppress ungrounded prose until a real tool read has succeeded.
    if(guard&&chunk.index!=null){
      if(chunk.type==='block-start')hidden=chunk.blockType==='text'
      if(hidden)continue
      yield {...chunk,index:next}
      if(chunk.type==='block-end')next++
      continue
    }
    if(chunk.index!=null)next=Math.max(next,chunk.index+1)
    if(chunk.type==='finish'&&chunk.reason.kind==='stop'){
      if(guard)yield* notice(missing,next)
      else if(verify)yield* notice('\n尚未观察到对应的成功终端调用，请核实验证结果。',next)
    }
    yield chunk
  }
}

export function apply(ctx){
  const cfg=settings()
  const info={id:cfg.model,provider,name:'Adaptive · '+cfg.model,
    inputModalities:['text'],context:{contextWindow:cfg.window}}
  const adapter={
    providerInfo:id=>({id,name:'DSH Adaptive'}),
    providerRetryPolicy:()=>undefined,
    imageRequestPricing:()=>undefined,
    imageRequestTarget:(_p,_m,image)=>({width:image.width,height:image.height,maxImageBytes:image.bytes,imageTargetBytes:image.bytes}),
    listModels:async()=>[info],
    async resolveModel(p,m){
      if(p!==provider||m!==cfg.model)throw Error('Adaptive model mismatch')
      return info
    },
    async prepareCall(p,m){
      return {model:await adapter.resolveModel(p,m),stream:adapter.stream}
    },
    stream:options=>run(options,cfg,line=>ctx.logger.info('adaptive '+line))
  }
  const unregister=ctx.llm.registerAdapter([provider],adapter)
  ctx.on('dispose',()=>unregister())
}
