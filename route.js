export const provider='dsh-adaptive'
const prefix='adaptive:'
const routes=new Map()

export function proxyModelId(selected){
  if(!selected||typeof selected.provider!=='string'||!selected.provider||typeof selected.model!=='string'||!selected.model)
    throw Error('Adaptive Agent 未能读取当前选中的模型。请先在模型选择器中选好模型。')
  return prefix+encodeURIComponent(selected.provider)+':'+encodeURIComponent(selected.model)
}

export function selectedRoute(model){
  if(typeof model!=='string'||!model.startsWith(prefix))return undefined
  const parts=model.slice(prefix.length).split(':')
  if(parts.length!==2)return undefined
  try{
    const [provider,selectedModel]=parts.map(decodeURIComponent)
    return provider&&selectedModel?{provider,model:selectedModel}:undefined
  }catch{return undefined}
}

export function rememberRoute(route){
  const id=proxyModelId(route)
  routes.set(id,{provider:route.provider,model:route.model})
  return id
}

export function knownRoutes(){
  return [...routes].map(([id,route])=>({id,...route}))
}
