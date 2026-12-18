const BASE='https://freemodel.in/v1';
const priorities={
 chat:['gpt-6.2-astra','deepseek-v4.1-flash-1017','deepseek-v4.1-flash','gpt-6.2-sol','gpt-6-luna'],
 coding:['claude-sonnet-5-5','claude-opus-5-5','gpt-6.2-astra','gpt-6.2-sol','deepseek-v4.1-flash-1017','gpt-6-luna'],
};
const limits=Object.freeze({inputPer1K:0.15,outputPer1K:0.65});
const blocked=new Set(['api_key_invalid','insufficient_scope','tokens_exhausted','upgrade_required','telegram_verification_required']);
export function selectModels(entries,task='chat'){
 const order=priorities[task]??priorities.chat;
 const rank=id=>{const i=order.indexOf(id);return i===-1?100:i;};
 return [...new Set((Array.isArray(entries)?entries:[]).filter(x=>x?.type==='chat'&&/^[A-Za-z0-9._-]{1,100}$/.test(x.id??'')&&
  Number.isFinite(x.pricing?.input_per_1k)&&x.pricing.input_per_1k>=0&&x.pricing.input_per_1k<=limits.inputPer1K&&
  Number.isFinite(x.pricing?.output_per_1k)&&x.pricing.output_per_1k>=0&&x.pricing.output_per_1k<=limits.outputPer1K)
 .sort((a,b)=>(task==='coding'?(+(b.capabilities?.includes('json_mode')??false)-+(a.capabilities?.includes('json_mode')??false)):0)||rank(a.id)-rank(b.id)||a.pricing.output_per_1k-b.pricing.output_per_1k||a.id.localeCompare(b.id)).map(x=>x.id))];
}
export async function getModelCatalog({key,http=(...x)=>fetch(...x)}){
 if(!key)throw new Error('model_key_missing');
 const r=await http(BASE+'/models',{method:'GET',headers:{Authorization:'Bearer '+key,Accept:'application/json','Content-Type':'application/json'},redirect:'manual',signal:AbortSignal.timeout(7000)});
 if(!r.ok)throw new Error('catalog_http_'+r.status);
 const data=(await r.json())?.data;
 if(!Array.isArray(data))throw new Error('catalog_malformed');
 return data.filter(x=>/^[A-Za-z0-9._-]{1,100}$/.test(x?.id??'')).slice(0,150);
}
export async function answerFromCatalog({key,messages,task='chat',http=(...x)=>fetch(...x)}){
 if(!key)throw new Error('model_key_missing');
 if(!Array.isArray(messages)||messages.length<1||messages.length>3||messages.some(x=>typeof x?.content!=='string')||messages.reduce((s,x)=>s+x.content.length,0)>11000)throw new Error('model_input_limit');
 const headers={Authorization:'Bearer '+key,Accept:'application/json','Content-Type':'application/json'};
 const ids=selectModels(await getModelCatalog({key,http}),task);
 if(!ids.length)throw new Error('no_compatible_model_under_cap');
 const signal=AbortSignal.timeout(32000);
 for(const model of ids.slice(0,2)){
  const res=await http(BASE+'/chat/completions',{method:'POST',headers,redirect:'manual',signal,
   body:JSON.stringify({model,messages,stream:false,max_tokens:2048})});
  const body=await res.json().catch(()=>null);
  if(res.ok){
   const text=body?.choices?.[0]?.message?.content;
   if(typeof text!=='string'||!text.trim()||text.length>14000)throw new Error('model_invalid_reply');
   return {model,text:text.trim()};
  }
  if(blocked.has(body?.error?.code)||![404,503].includes(res.status))throw new Error('model_http_'+res.status);
 }
 throw new Error('eligible_models_unavailable');
}

