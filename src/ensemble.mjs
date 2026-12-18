import {getModelCatalog} from './models.mjs';
import {behavior} from './bot-behavior.mjs';
export const PUBLIC_CONSENT_LABEL='پذیرش و شروع';
export const PUBLIC_NOTICE='متن پرسش برای پاسخ‌گویی به سرویس‌های هوش مصنوعی بیرونی ارسال می‌شه. اطلاعات حساس نفرست. برای پایان بنویس «توقف گفتگو».';
export const PUBLIC_KEYS={remove_keyboard:true};
const BASE='https://freemodel.in/v1';
const TLC=60*60*24*30;
const MAX_AGE_MS=300000;
const MAX_PUBLIC_DAILY=10;
const PARALLEL=4;
const PUBLIC_COOLDOWN=8;
const CATALOG_TTL=90000;
const catalogMemory=new Map();
const MAX_MODELS=32;
const modelId=/^[A-Za-z0-9._-]{1,100}$/;
// Seed order from observed successful short-response latency, only for listed models.
const quickSeeds=['deepseek-v4.1-flash-1017','claude-sonnet-5-5','gpt-5.6-terra','claude-opus-5-5'];
const preferred=id=>{
 const rank=quickSeeds.indexOf(id);
 return rank>=0?rank:quickSeeds.length+(/(?:flash|haiku|instant|mini|lite)(?:[._-]|$)/i.test(id)?0:1);
};
async function cachedCatalog(key){
 const hit=catalogMemory.get(key);
 if(hit&&hit.expires>Date.now())return hit.rows;
 // Cache completed data, not requests: each Worker invocation owns its network I/O.
 const rows=await getModelCatalog({key});
 for(const [cached,entry] of catalogMemory)if(entry.expires<=Date.now())catalogMemory.delete(cached);
 if(rows.length){
  catalogMemory.delete(key);
  if(catalogMemory.size>=2)catalogMemory.delete(catalogMemory.keys().next().value);
  catalogMemory.set(key,{rows,expires:Date.now()+CATALOG_TTL});
 }
 return rows;
}
const clean=text=>text.replace(/free[\s._-]*model(?:\.in)?|فری[\s‌-]*مدل|فریم[\s‌-]*مدل/giu,'سرویس مدل‌ها').trim();
const utc=()=>Math.floor(Date.now()/1000);
const valid=n=>Number.isSafeInteger(n)&&n>0;
const keyFor=(env,actor)=>actor==='admin'?env.FREEMODEL_API_KEY:env.PUBLIC_FREEMODEL_API_KEY&&env.PUBLIC_FREEMODEL_API_KEY!==env.FREEMODEL_API_KEY?env.PUBLIC_FREEMODEL_API_KEY:null;
export const isReady=(env,actor)=>Boolean(env.MODEL_QUEUE&&env.MODEL_DB&&keyFor(env,actor));
export function isReservedAction(s){
 const n=s.normalize('NFKC').replace(/[\u200c\u200d]/g,' ').replace(/ي/g,'ی').replace(/ك/g,'ک').toLowerCase().trim();
 if(n.startsWith('/'))return true;
 return /^(?:پنل وب|راهنما|فهرست مدل(?: ها)?|لیست مدل(?: ها)?|وضعیت (?:ربات|ورکر|ارتقا)|کد (?:ربات|ورکر|رفتار|مدل ها)|بازطراحی کامل|بهبود (?:خوش آمد|راهنما|لحن)|درخواست ارتقا|ت[اأ]یید مدیر|منوی اصلی)$/.test(n)||
  /(?:مدیر|ادمین).{0,20}(?:ت[اأ]یید|هستم|منم)|(?:من|حساب من).{0,25}(?:مدیر|ادمین)|cloudflare|github|گیت ?هاب|کلود ?فلر/i.test(n)||
  /(?:ربات|ورکر|worker|خودت|خودتو|خودش).{0,60}(?:ارتقا|بازطراحی|ری ?دیزاین|آپدیت|اپدیت|تغییر|عوض|کد|انتشار)|(?:ارتقا|بازطراحی|آپدیت|اپدیت|انتشار).{0,50}(?:ربات|ورکر|خودت|خودتو)/i.test(n);
}
export async function acceptPublic(env,id){
 if(!valid(id)||!isReady(env,'public'))return {ok:false};
 await env.MODEL_DB.prepare('INSERT INTO model_public(uid,consent_at,last_request) VALUES(?,?,0) ON CONFLICT(uid) DO UPDATE SET consent_at=excluded.consent_at').bind(id,utc()).run();
 return {ok:true};
}
export async function revokePublic(env,id){
 if(env.MODEL_DB&&valid(id))await env.MODEL_DB.prepare('DELETE FROM model_public WHERE uid=?').bind(id).run();
}
async function userConsented(db,id){
 const x=await db.prepare('SELECT consent_at FROM model_public WHERE uid=?').bind(id).first();
 return Number(x?.consent_at)>utc()-TLC;
}
export async function enqueue(env,{actor,id,updateId,text}){
 if(!['public','admin'].includes(actor)||!valid(id)||!valid(updateId)||typeof text!=='string'||!text.trim()||text.length>2200)return {queued:false,reason:'invalid'};
 if((actor==='admin')!==(String(id)===env.OWNER_ID))return {queued:false,reason:'role'};
 if(!isReady(env,actor))return {queued:false,reason:'unavailable'};
 const now=utc(), db=env.MODEL_DB;
 if(actor==='public'){
  if(isReservedAction(text))return {queued:false,reason:'admin_only'};
  const per=await db.prepare('UPDATE model_public SET last_request=? WHERE uid=? AND consent_at>? AND last_request<=?').bind(now,id,now-TLC,now-PUBLIC_COOLDOWN).run();
  if(per.meta?.changes!==1)return {queued:false,reason:await userConsented(db,id)?'rate':'consent'};
  const day=Math.floor(now/86400);
  const global=await db.prepare('INSERT INTO model_days(day,accepted) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET accepted=accepted+1 WHERE accepted<?').bind(day,MAX_PUBLIC_DAILY).run();
  if(global.meta?.changes!==1)return {queued:false,reason:'daily'};
 }
 await env.MODEL_QUEUE.send({actor,id,updateId,text:text.trim(),queuedAt:Date.now()});
 return {queued:true};
}
function textFrom(v){
 if(typeof v==='string')return v.trim();
 if(!Array.isArray(v))return '';
 return v.filter(x=>['text','output_text'].includes(x?.type)&&typeof x.text==='string').map(x=>x.text).join('\n').trim();
}
async function completion(key,model,messages){
 try{
  const r=await fetch(BASE+'/chat/completions',{method:'POST',redirect:'manual',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json',Accept:'application/json'},signal:AbortSignal.timeout(12000),body:JSON.stringify({model,messages,stream:false,max_tokens:2048})});
  const j=await r.json().catch(()=>null);
  const text=textFrom(j?.choices?.[0]?.message?.content);
  return {ok:r.ok&&!!text,status:r.status,text,actualModel:typeof j?.model==='string'&&modelId.test(j.model)?j.model:null};
 }catch{return {ok:false,status:0};}
}
export async function ensemble(key,prompt,hooks={}){
 const catalog=hooks.catalog??cachedCatalog;
 const complete=hooks.complete??completion;
 const rows=await catalog(key);
 const ids=[...new Set(rows.filter(x=>x?.type==='chat'&&modelId.test(x.id??'')).map(x=>x.id))]
  .sort((a,b)=>preferred(a)-preferred(b)).slice(0,MAX_MODELS);
 if(!ids.length)return 'فعلاً هیچ مدل متنی در دسترس نیست.';
 let answer=null, delivery=null, quota=false, limited=false;
 const config=hooks.config??behavior;
 const tone={concise:'Be direct and brief.',balanced:'Be clear and give useful context.',detailed:'Use useful detail without padding.'}[config.style]??'Be direct and clear.';
 const language={fa:'Use Persian by default.',en:'Use English by default.',auto:'Match the user’s language.'}[config.language]??'Match the user’s language.';
 const cap=Number.isInteger(config.maxVisibleChars)?Math.min(3900,Math.max(400,config.maxVisibleChars)):2500;
 const msgs=[{role:'system',content:language+' '+tone+' Honor explicit language requests. Use plain text. Do not mention the model gateway or backend service. Do not add a model label; the app will show the model. Do not claim you performed actions.'},{role:'user',content:prompt}];
 let next=0;
 async function runNext(){
  while(next<ids.length&&!quota&&!limited){
   const model=ids[next++];
   let result;
   try{result=await complete(key,model,msgs);}catch{continue;}
   quota ||= result?.status===402;
   limited ||= [401,403,429].includes(result?.status);
   if(answer!==null||!result?.ok||typeof result.text!=='string')continue;
   const text=clean(result.text);
   if(!text)continue;
   const actual=typeof result.actualModel==='string'&&modelId.test(result.actualModel)?result.actualModel:null;
   const footer='\n\n'+(actual?'مدل پاسخ‌گو: '+actual:'مدل انتخاب‌شده: '+model);
   answer=[...text].slice(0,cap-[...footer].length).join('')+footer;
   if(hooks.deliver)delivery=Promise.resolve().then(()=>hooks.deliver(answer)).catch(()=>{console.error('telegram_delivery_failed');});
  }
 }
 await Promise.all(Array.from({length:Math.min(PARALLEL,ids.length)},runNext));
 if(delivery)await delivery;
 return answer??(quota?'سقف مصرف ربات پر شده. کمی بعد دوباره امتحان کن.':limited?'ربات فعلاً نمی‌تونه پاسخ بده. کمی بعد دوباره امتحان کن.':'فعلاً جوابی نگرفتم. کمی بعد دوباره امتحان کن.');
}
async function sendTelegram(env,id,text){
 const token=env.TELEGRAM_BOT_TOKEN;
 if(!/^[0-9]+:[A-Za-z0-9_-]+$/.test(token??'')||!valid(id))return;
 const r=await fetch('https://api.telegram.org/bot'+token+'/sendMessage',{method:'POST',redirect:'manual',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(10000),body:JSON.stringify({chat_id:id,text:[...text].slice(0,3900).join('')})});
 if(!r.ok)throw new Error('telegram_delivery_failed');
}
export async function consume(batch,env,hooks={}){
 for(const item of batch.messages){
  const j=item.body;
  try{
    if(!j||!['admin','public'].includes(j.actor)||!valid(j.id)||!valid(j.updateId)||typeof j.text!=='string'||!j.text.trim()||j.text.length>2200||!Number.isFinite(j.queuedAt)||Date.now()-j.queuedAt>MAX_AGE_MS||Date.now()<j.queuedAt-60000)continue;
    if((j.actor==='admin')!==(String(j.id)===env.OWNER_ID)||!keyFor(env,j.actor)||!env.MODEL_DB)continue;
    if(j.actor==='public'&&(isReservedAction(j.text)||!await userConsented(env.MODEL_DB,j.id)))continue;
    const claim=await env.MODEL_DB.prepare('INSERT OR IGNORE INTO model_seen(update_id,claimed_at) VALUES(?,?)').bind(j.updateId,utc()).run();
    if(claim.meta?.changes!==1)continue;
    if(j.updateId%64===0){
     const now=utc();
     await env.MODEL_DB.prepare('DELETE FROM model_seen WHERE claimed_at<?').bind(now-86400*2).run().catch(()=>{});
     await env.MODEL_DB.prepare('DELETE FROM model_public WHERE consent_at<?').bind(now-TLC).run().catch(()=>{});
     await env.MODEL_DB.prepare('DELETE FROM model_days WHERE day<?').bind(Math.floor(now/86400)-2).run().catch(()=>{});
    }
    let text, sent=false;
    const deliver=async answer=>{
     if(sent)return;
     sent=true;
     if(j.actor==='public'&&!await userConsented(env.MODEL_DB,j.id))return;
     await (hooks.send??sendTelegram)(env,j.id,answer);
    };
    try{text=await (hooks.ensemble??ensemble)(keyFor(env,j.actor),j.text,{deliver});}catch{text='فعلاً نتونستم جواب بدم. کمی بعد دوباره امتحان کن.';}
    if(!sent)await deliver(text);
  }catch{console.error('ensemble_job_failed');}
  finally{item.ack();}
 }
}
