import {pathToFileURL} from 'node:url'
import {stream} from './transport.js'

function probeHeaders(){
  const suffix=process.env.DSH_USER_AGENT_SUFFIX
  return {'user-agent':'deepseek-harness/0.3.0-rc.5 (+https://github.com/deepseek-ai/deepseek-harness)'+(suffix?' '+suffix:'')}
}

// Deliberately independent of conversation state. Sends one constant question.
export async function probe(cfg,rounds=1,print=console.log){
  if(!cfg.url||!Number.isInteger(rounds)||rounds<1||rounds>5)throw Error('Set DSH_ADAPTIVE_URL and use 1–5 rounds')
  const variants=[
    ['default',{}],
    ['off',{thinking:{type:'disabled'}}],
    ['on',{thinking:{type:'enabled'}}],
    ['low',{thinking:{type:'enabled'},reasoning_effort:'low'}],
    ['high',{thinking:{type:'enabled'},reasoning_effort:'high'}],
    ['effort',{reasoning_effort:'high'}]
  ]
  for(let n=0;n<rounds;n++){
    for(let i=0;i<variants.length;i++){
      const [variant,fields]=variants[(i+n)%variants.length]
      const body={model:cfg.model,max_tokens:1024,messages:[{role:'user',content:'只回答 1+1 的结果。'}],
        ...(cfg.sampling?{temperature:0.6,top_p:0.95}:{}),
        ...(cfg.usage?{stream_options:{include_usage:true}}:{}),...fields}
      const record={round:n+1,variant}
      try{
        let answer=''
        for await(const chunk of stream(body,{url:cfg.url,key:cfg.key,headers:probeHeaders(),report:m=>Object.assign(record,m)}))
          if(chunk.type==='text-delta')answer+=chunk.text
        record.exact=answer.trim()==='2'
      }catch(e){record.error=/^Model HTTP \d{3}$/.test(e.message)?e.message:'request failed'}
      print(JSON.stringify(record))
    }
  }
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  if(process.argv[2]!=='--run')throw Error('Use node probe.js --run 1 to send six requests')
  await probe({url:process.env.DSH_ADAPTIVE_URL,key:process.env.DSH_ADAPTIVE_KEY,
    model:process.env.DSH_ADAPTIVE_MODEL||'deepseek-v4.1-flash-1017',
    sampling:process.env.DSH_ADAPTIVE_SAMPLING!=='0',usage:process.env.DSH_ADAPTIVE_USAGE!=='0'},Number(process.argv[3]??1))
}
