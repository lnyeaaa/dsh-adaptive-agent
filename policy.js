const text=m=>m.content.filter(b=>b.type==='text').map(b=>b.text).join('\n')
const user=m=>m.role==='user' && (!m.source || ['user','user-question-reply'].includes(m.source.kind))
const reads=['read','glob','grep']
const writes=['apply_patch','edit','write']
const complex=/重构|并发|死锁|根因|架构设计|深入分析|深度推理|复杂|竞态|refactor|deadlock/i
const local=/项目|仓库|代码库|我们(的)?(系统|代码|服务|接口)|当前(类|文件|方法|代码)|这里|这个(类|方法|接口|实现|文件)|本地代码|看.{0,4}代码|源码|模块|调用链|排查|报错|bug|编译|运行测试|[.](java|vue|js|ts|py|go|xml|sql)\b|repository|codebase/i
const edit=/帮我改|修改|新增|重构|修复|优化|实现一个|开发|加一个|添加|创建|删除|fix\b|implement|refactor|edit\b/i
const follow=/^(为什么[？?。]*$|继续|你确定|不对|再看|然后呢|那|这个|刚才|改一下|它|怎么改|上面|还有呢|回到|接着|再试|帮我改一下|能否继续|详细说|why[? ]*$|continue)/i

// Reconstruct from this session only. Old answers are context, never fresh evidence.
function route(messages){
  const turns=[]
  for(const [i,m] of messages.entries()){
    if(!user(m))continue
    const q=text(m).trim()
    const previous=/回到|之前的|刚才的项目/.test(q)?turns.findLast(t=>t.project):turns.at(-1)
    const resume=/回到|继续|接着|刚才|上面|这个|这里|帮我改|优化一下|修复一下|再看|再查|重新检查|你确定|说错|上一|怎么解决|有问题吗|^它/.test(q)
    const parent=follow.test(q)||resume?previous:undefined
    const execute=/编译|运行测试|跑一下测试|run tests/i.test(q)
    const create=/新建|从零|创建一个|写一个|实现一个/.test(q)&&!local.test(q)
    const change=execute||create||edit.test(q)||!!(parent?.change&&/继续|接着|再试/.test(q))
    const project=change||local.test(q)||!!parent?.project
    turns.push({i,project,change,execute,create,deep:complex.test(q)||!!parent?.deep,parent,
      root:parent?.root??i})
  }
  return turns.at(-1)??{i:0}
}

function wire(m,replay){
  const out={role:m.role==='developer'?'system':m.role,content:text(m)}
  if(m.isError)out.content='[工具执行失败]\n'+out.content
  if(m.role==='tool')out.tool_call_id=m.toolCallId
  if(m.role==='assistant'){
    const calls=m.content.filter(b=>b.type==='tool-call')
    if(calls.length){
      out.tool_calls=calls.map(b=>({id:b.id,type:'function',function:{name:b.name,arguments:b.arguments}}))
      const reasoning=m.content.filter(b=>b.type==='reasoning').map(b=>b.text).join('')
      if(replay&&reasoning)out.reasoning_content=reasoning
    }
  }
  return out
}

function evidence(messages){
  const names=new Map()
  let attempts=0,errors=0,read=false,verify=false,checks=0
  for(const m of messages){
    if(m.role==='assistant')for(const b of m.content)if(b.type==='tool-call')names.set(b.id,b.name)
    if(m.role!=='tool')continue
    const name=names.get(m.toolCallId)
    if(reads.includes(name))attempts++
    if(['pwsh','bash'].includes(name))checks++
    if(m.isError){errors++;continue}
    if(name==='read'&&text(m).trim())read=true
    if(writes.includes(name))verify=true
    if(['pwsh','bash'].includes(name))verify=false
  }
  return {attempts,errors,read,verify,checks}
}

export function buildRequest(options,cfg={}){
  const {messages,tools=[],model}=options
  const task=route(messages)
  const current=messages.slice(task.i)
  const {attempts,errors,read,verify,checks}=evidence(current)
  const deep=!!task.deep||errors>=2
  const guard=!!task.project&&!read&&!task.execute&&!task.create
  const exhausted=guard&&attempts>=4
  const allowed=tools.filter(t=>!t.deferLoading&&t.name!=='read_image'&&
    (guard?reads.includes(t.name):task.execute?['bash','pwsh',...reads].includes(t.name):task.change||reads.includes(t.name)))
  if(attempts>=2&&guard)allowed.sort((a,b)=>Number(b.name==='read')-Number(a.name==='read'))
  const selected=task.project&&!exhausted?allowed:[]
  const instructions=['直接回答，保留用户约束。历史回答可能有误，不能作为项目事实。']
  if(guard)instructions.push('先定位并用 read 读取相关实现。不要猜项目事实。找不到时说明缺少的路径。')
  if(read)instructions.push('依据实际读取的代码回答，列出路径和方法。按需追踪调用关系，局部修改后运行相关测试。')
  if(verify)instructions.push('刚修改了代码。请执行相关编译或测试。若无法执行，明确说明未验证。')
  const history=messages.slice(0,task.i)
  const prefix=history.filter(m=>['system','developer'].includes(m.role)||m.source?.kind==='agent-instructions')
  const prior=[]
  for(let t=task.parent;t&&prior.length<6;t=t.parent){
    const start=t.i+1
    const end=messages.findIndex((m,i)=>i>=start&&user(m))
    const last=messages.slice(start,end<0?undefined:end).findLast(m=>m.role==='assistant'&&text(m))
    prior.unshift({role:'user',content:text(messages[t.i])},...(last?[{role:'assistant',content:text(last).slice(0,1600)}]:[]))
  }
  if(task.parent&&task.root<task.parent.i&&!prior.some(m=>m.content===text(messages[task.root])))
    prior.unshift({role:'user',content:text(messages[task.root])})
  if(task.project&&task.parent){
    const paths=new Set()
    for(const m of history.slice(task.parent.i)){
      if(user(m)&&m!==messages[task.parent.i])break
      if(m.role!=='assistant')continue
      for(const b of m.content)if(b.type==='tool-call'&&b.name==='read'){
        try{
          const path=JSON.parse(b.arguments).file_path
          if(typeof path==='string')paths.add(path.slice(0,320))
        }catch{/* Interrupted tool calls supply no reusable location. */}
      }
    }
    if(paths.size)prior.push({role:'user',content:'历史文件定位线索，需重新读取确认。'+JSON.stringify([...paths].slice(-6))})
  }
  const active=current.filter(m=>task.project||m.source?.kind!=='runtime-context')
  const body={model,stream:true,temperature:cfg.temperature??0.6,top_p:cfg.topP??0.95,
    max_tokens:Math.min(options.maxTokens??Infinity,deep?8192:task.project?4096:1536,Math.floor((cfg.window??32768)/2)),
    messages:[{role:'system',content:[options.system,...instructions].filter(Boolean).join('\n')},
      ...prefix.map(m=>wire(m,false)),...prior,...active.map(m=>wire(m,cfg.replay!==false))]}
  if(cfg.usage!==false)body.stream_options={include_usage:true}
  if(cfg.protocol!=='effort')body.thinking={type:deep?'enabled':'disabled'}
  if(cfg.protocol!=='thinking'&&deep)body.reasoning_effort='high'
  if(selected.length){
    body.tools=selected.map(({name,description,parameters})=>({type:'function',function:{name,description,parameters}}))
    const needTool=guard||(task.execute&&checks===0&&selected.some(t=>['pwsh','bash'].includes(t.name)))
    body.tool_choice=needTool&&cfg.required!==false?'required':'auto'
  }
  // Clip large tool payloads only. Keep complete request/result pairs and all instructions.
  const budget=cfg.maxChars??(cfg.window??32768)-body.max_tokens
  let excess=JSON.stringify(body).length-budget
  for(const m of body.messages){
    if(excess<=0)break
    if(m.role!=='tool'||m.content.length<=600)continue
    const cut=Math.min(m.content.length-500,excess+48)
    m.content=m.content.slice(0,-cut-200)+'\n[中间内容已裁剪，请按行重读]\n'+m.content.slice(-200)
    excess-=cut-30
  }
  if(JSON.stringify(body).length>budget)throw Error('请求超过字符预算，请压缩会话、缩小输入或调整 maxChars。')
  return {body,guard,verify:verify||(task.execute&&checks===0),deep,blocked:guard&&!selected.length,
    task:task.change?'edit':task.project?'project':'chat'}
}
