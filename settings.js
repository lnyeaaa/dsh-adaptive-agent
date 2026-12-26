export const provider='dsh-adaptive'
export function settings(env=process.env){
  const window=Number(env.DSH_ADAPTIVE_WINDOW||32768)
  const maxChars=env.DSH_ADAPTIVE_CHARS?Number(env.DSH_ADAPTIVE_CHARS):undefined
  const protocol=env.DSH_ADAPTIVE_PROTOCOL||'both'
  if(!['both','effort','thinking'].includes(protocol))throw Error('Invalid DSH_ADAPTIVE_PROTOCOL')
  if(!Number.isSafeInteger(window)||window<2048||maxChars!==undefined&&(!Number.isSafeInteger(maxChars)||maxChars<1024))
    throw Error('Invalid adaptive context limits')
  return {model:env.DSH_ADAPTIVE_MODEL||'deepseek-v4.1-flash-1017',window,maxChars,protocol,
    url:env.DSH_ADAPTIVE_URL,key:env.DSH_ADAPTIVE_KEY,required:env.DSH_ADAPTIVE_REQUIRED!=='0',
    usage:env.DSH_ADAPTIVE_USAGE!=='0',replay:env.DSH_ADAPTIVE_REPLAY!=='0',
    sampling:env.DSH_ADAPTIVE_SAMPLING!=='0',metrics:env.DSH_ADAPTIVE_METRICS!=='0'}
}
