import {settings,provider} from './settings.js'

// Only mounted in the Adaptive preset. Claim runs synchronously before model.current().
export function apply(ctx){
  const {model}=settings()
  ctx.on('agent/inbox/claimed',({agent})=>agent.model.select({provider,model}))
  ctx.on('agent/pre-step',({modelSelection},next)=>{
    if(modelSelection.provider!==provider||modelSelection.model!==model)
      throw Error('Adaptive 路由未就绪，已停止发送。请检查插件和模型配置。')
    return next()
  })
}
