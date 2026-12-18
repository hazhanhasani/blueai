import {acceptPublic,revokePublic,enqueue,consume,isReady,isReservedAction,PUBLIC_NOTICE,PUBLIC_CONSENT_LABEL,PUBLIC_KEYS} from './src/ensemble.mjs';
import {behavior} from './src/bot-behavior.mjs';
import {safeTask} from './src/policy.mjs';
import {answerFromCatalog,getModelCatalog,selectModels} from './src/models.mjs';
const ok = () => new Response('OK',{headers:{'Cache-Control':'no-store'}});
const secretFormat = /^[A-Za-z0-9_-]{32,256}$/;
const PUBLIC_PROJECT = 'hazhanhasani/blueai';
const PUBLIC_PRESETS = new Set(['welcome','help','style','redesign']);
const READABLE_FILES = new Set(['src/bot-behavior.mjs','worker.mjs','src/models.mjs']);
const REDESIGN_PROMPT = 'بازطراحی Bllue AI\n\n• متن خوش‌آمد\n• راهنما\n• لحن پاسخ‌ها\n\n«شروع کن» را در پاسخ به همین پیام بفرست یا دکمهٔ «بازطراحی کامل» را بزن. تغییرها اول روی شاخهٔ جدا تست می‌شوند.';
const PREVIOUS_REDESIGN_PROMPT = 'بازطراحی Bllue AI\n\nمی‌تونم متن خوش‌آمد، راهنما و لحن جواب‌ها رو بازطراحی کنم. برای هر سه، به همین پیام «همه» جواب بده یا /improve redesign رو بفرست. تغییرها اول روی شاخهٔ جدا تست می‌شن. تم و فونت خود تلگرام و انتشار نسخهٔ اصلی از اینجا تغییر نمی‌کنن.';

function equalSecret(input, expected) {
  if (input.length !== expected.length) return false;
  let diff = 0;
  for (let i=0; i<expected.length; i++) diff |= input.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

class SizeLimitError extends Error {}
async function boundedJson(body, maxBytes) {
  if (!body) throw new SyntaxError('missing_body');
  const input=body.getReader();
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let size=0, text='';
  try {
    for (;;) {
      const {done,value}=await input.read();
      if(done)break;
      size+=value.byteLength;
      if(size>maxBytes)throw new SizeLimitError();
      text+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(text+decoder.decode());
  } catch (error) {
    await input.cancel().catch(()=>{});
    throw error;
  } finally { input.releaseLock(); }
}
function assistantText(content) {
  if(typeof content==='string')return content.trim();
  if(!Array.isArray(content))return '';
  return content.filter(x=>x?.type==='text'||x?.type==='output_text')
    .map(x=>typeof x.text==='string'?x.text:'').join('\n').trim();
}

export function splitMessage(text) {
  const parts = [];
  let part = '';
  for (const cp of text) {
    if (part.length + cp.length > 3900) { parts.push(part); part = ''; }
    part += cp;
  }
  if (part) parts.push(part);
  return parts;
}

export function makeWorker(http = (...args) => fetch(...args)) {
  function reply(chat, text, keyboard) {
    const chunks=splitMessage(text);
    const first=chunks[0]??'پاسخ خالی بود. دوباره تلاش کن.';
    const safe=chunks.length>1?first+'\n[پاسخ کوتاه شد.]':first;
    return Response.json({method:'sendMessage',chat_id:chat,text:safe,...(keyboard?{reply_markup:keyboard}:{})},{headers:{'Cache-Control':'no-store'}});
  }
  async function stagingReadiness(env) {
    const input=(env.STAGING_GITHUB_REPO??'').trim();
    const repo=input.match(/^(?:https:\/\/github\.com\/)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i)?.[1];
    if(!repo||!env.STAGING_GITHUB_TOKEN)
      return {ok:false,message:'اتصال مخزن آزمایشی هنوز تنظیم نشده است.'};
    const token=env.STAGING_GITHUB_TOKEN.trim().replace(/^Bearer\s+/i,'');
    const headers={Authorization:'Bearer '+token,Accept:'application/vnd.github+json','User-Agent':'BlueAI-Worker','X-GitHub-Api-Version':'2022-11-28'};
    const base='https://api.github.com/repos/'+repo;
    const check=await http(base,{method:'GET',redirect:'manual',headers,signal:AbortSignal.timeout(5000)});
    if(!check.ok)return {ok:false,message:check.status===401?'GitHub توکن مخزن را معتبر ندانست (401).':'GitHub دسترسی به مخزن را تأیید نکرد (HTTP '+check.status+').'};
    const details=await check.json().catch(()=>null);
    const approvedPublic=details?.private===false&&repo.toLowerCase()===PUBLIC_PROJECT;
    if((details?.private!==true&&!approvedPublic)||details.default_branch!=='main'||details.full_name?.toLowerCase()!==repo.toLowerCase())
      return {ok:false,message:'این مخزن برای ارتقا مجاز نیست؛ فقط مخزن خصوصی یا پروژهٔ عمومی blueai با شاخهٔ پیش‌فرض main پذیرفته می‌شود.'};
    const workflowURL=base+'/actions/workflows/propose.yml';
    const checkWorkflow=await http(workflowURL,{method:'GET',redirect:'manual',headers,signal:AbortSignal.timeout(5000)});
    if(checkWorkflow.status===404)return {ok:false,message:'فایل workflow به نام propose.yml در GitHub پیدا نشد یا توکن اجازهٔ دیدنش را ندارد.'};
    if(!checkWorkflow.ok)return {ok:false,message:'GitHub دسترسی به workflow را تأیید نکرد.'};
    const workflow=await checkWorkflow.json().catch(()=>null);
    if(workflow?.path!=='.github/workflows/propose.yml'||workflow.state!=='active')
      return {ok:false,message:'workflow مورد انتظار در مخزن فعال نیست.'};
    return {ok:true,repo,headers,workflowURL,public:approvedPublic};
  }
  async function readSource(body){
    if(!body)throw new Error('missing_body');
    const r=body.getReader();const decoder=new TextDecoder();let n=0,txt='';
    try{
      for(;;){const x=await r.read();if(x.done)break;n+=x.value.byteLength;if(n>32768)throw new Error('source_too_large');txt+=decoder.decode(x.value,{stream:true});}
      txt+=decoder.decode();
    }catch(e){await r.cancel().catch(()=>{});throw e;}finally{r.releaseLock();}
    if(/(?:github_pat_|gh[pousr]_|fm_)[A-Za-z0-9_-]{15,}|\b\d{6,}:[A-Za-z0-9_-]{20,}/i.test(txt))throw new Error('possible_secret');
    return txt.length>2400?txt.slice(0,2400)+'\n[بقیه در لینک فایل]':txt;
  }
  function queueResponse(chat,reason){
    if(reason==='consent')return reply(chat,PUBLIC_NOTICE,PUBLIC_KEYS);
    if(reason==='rate')return reply(chat,'این چت عمومی فعلاً در هر دقیقه یک درخواست می‌پذیره.');
    if(reason==='daily')return reply(chat,'سهمیهٔ امروز چت عمومی پر شده. فردا دوباره امتحان کن.');
    if(reason==='admin_only')return reply(chat,'این گزینه برای مدیر ربات است. اینجا می‌تونی سؤال معمولی بپرسی.');
    if(reason==='invalid')return reply(chat,'لطفاً یک پیام متنی حداکثر ۲۲۰۰ نویسه‌ای بفرست.');
    return reply(chat,'صف پاسخ فعلاً آماده نیست. کمی بعد امتحان کن.');
  }
  async function publicChat(env,message,updateId){
    const chat=message.chat.id;
    if(!isReady(env,'public'))return ok();
    const text=typeof message.text==='string'?message.text.trim():'';
    if(/^\/start(?:@\w+)?(?:\s|$)/i.test(text)||text==='راهنما')return reply(chat,PUBLIC_NOTICE,PUBLIC_KEYS);
    try {
      if(text===PUBLIC_CONSENT_LABEL){
        const result=await acceptPublic(env,chat);
        return reply(chat,result.ok?'پذیرش ثبت شد. یک پرسش متنی بفرست تا مدل‌ها با هم بررسی‌اش کنن.':'فعلاً چت عمومی آماده نیست.',PUBLIC_KEYS);
      }
      if(text==='لغو پذیرش'){
        await revokePublic(env,chat);
        return reply(chat,'پذیرش لغو شد. پرسش‌های بعدی به FreeModel فرستاده نمی‌شن.',PUBLIC_KEYS);
      }
      if(isReservedAction(text))return queueResponse(chat,'admin_only');
      const q=await enqueue(env,{actor:'public',id:chat,updateId,text});
      return q.queued?reply(chat,'پرسش ثبت شد. مدل‌ها در چند گروه بررسی‌اش می‌کنن و یک پاسخ می‌فرستم.'):queueResponse(chat,q.reason);
    }catch{return queueResponse(chat,'unavailable');}
  }
  async function respond(env, message, updateId) {
    const chat = message.chat.id;
    const prompt = typeof message.text === 'string' ? message.text.trim() : '';
    const fa=prompt.normalize('NFKC').replace(/ي/g,'ی').replace(/ك/g,'ک').replace(/[\u064b-\u065fـ]/g,'').replace(/[\u200c\u200d]/g,' ').replace(/\s+/g,' ').toLowerCase();
    const keyboard={keyboard:[[{text:'فهرست مدل‌ها'},{text:'درخواست ارتقا'}],[{text:'تأیید مدیر'},{text:'وضعیت ربات'}],[{text:'کد ربات'},{text:'راهنما'}]],resize_keyboard:true,is_persistent:true};
    const upgradeKeys={keyboard:[[{text:'بازطراحی کامل'}],[{text:'بهبود خوش‌آمد'},{text:'بهبود راهنما'},{text:'بهبود لحن'}],[{text:'وضعیت ارتقا'},{text:'منوی اصلی'}]],resize_keyboard:true,is_persistent:true};
    if (/^\/start(?:@\w+)?(?:\s|$)/i.test(prompt)||fa==='منوی اصلی') return reply(chat,'Bllue AI\nدستیار خصوصی\n\n'+behavior.welcome+'\n\nاز منوی پایین می‌تونی مدل‌ها، وضعیت ربات یا گزینه‌های ارتقا رو ببینی.',keyboard);
    if (/^\/(?:setup|pair)(?:\s|$)/i.test(prompt)) return ok();
    if (prompt.startsWith('/')) return reply(chat,'تنها فرمان اسلش‌دار ربات /start است. برای بقیه از منوی پایین استفاده کن یا درخواستت رو عادی بنویس.',keyboard);
    if(fa==='راهنما'||fa==='منو')return reply(chat,behavior.help,keyboard);
    const previous=message.reply_to_message;
    const seconds=typeof previous?.date==='number'?Math.floor(Date.now()/1000)-previous.date:Infinity;
    const repliesToBotMenu=previous?.from?.is_bot===true&&previous.from.username?.toLowerCase()==='bllueaibot'&&previous.chat?.id===chat&&seconds>=0&&seconds<=900&&[REDESIGN_PROMPT,PREVIOUS_REDESIGN_PROMPT].includes(previous.text);
    const allChoice=/^(?:همه(?:\s*ی\s+موارد)?|همگی|all)$/i.test(fa);
    const redesignFollowup=repliesToBotMenu&&(allChoice||/^(?:شروع کن|شروع کن لطفا|بزن بریم|انجام بده|اوکی|باشه)$/i.test(fa));
    const menuPreset={'بازطراحی کامل':'redesign','بهبود خوش آمد':'welcome','بهبود راهنما':'help','بهبود لحن':'style'}[fa];
    const isRedesignRequest=/^شروع به (?:آپدیت|اپدیت|ارتقای?) خودت کن$/.test(fa)||
      /^(?:کامل\s*)?(?:ری\s*دیزاین|بازطراحی)(?:\s*(?:کامل|کن))?$/.test(fa)||
      /(?:خود(?:ت|شو|تو)|ربات).{0,26}(?:ری\s*دیزاین|بازطراحی)/.test(fa);
    if(fa==='درخواست ارتقا')return reply(chat,REDESIGN_PROMPT,upgradeKeys);
    const sourceAlias={'کد ربات':'src/bot-behavior.mjs','کد رفتار':'src/bot-behavior.mjs','کد ورکر':'worker.mjs','کد worker':'worker.mjs','کد مدل ها':'src/models.mjs'}[fa];
    const selfSource=/^(?:کد(?:های)?\s+(?:خودت|خودشو|خودش|ربات)|منبع\s+کد\s+ربات)(?:\s+(?:رو\s+)?(?:بخون|نشون بده|نشان بده|ببین))?$/.test(fa);
    if(sourceAlias||selfSource){
      const file=sourceAlias??'src/bot-behavior.mjs';
      if(!READABLE_FILES.has(file))return reply(chat,'فقط این فایل‌های عمومی خود ربات خواندنی‌اند: src/bot-behavior.mjs، worker.mjs و src/models.mjs.');
      const url='https://github.com/'+PUBLIC_PROJECT+'/blob/main/'+file;
      try {
        const headers={Accept:'application/vnd.github.raw+json','User-Agent':'BlueAI-Worker','X-GitHub-Api-Version':'2022-11-28'};
        if(env.STAGING_GITHUB_TOKEN)headers.Authorization='Bearer '+env.STAGING_GITHUB_TOKEN.trim().replace(/^Bearer\s+/i,'');
        const r=await http('https://api.github.com/repos/'+PUBLIC_PROJECT+'/contents/'+file+'?ref=main',{method:'GET',redirect:'manual',headers,signal:AbortSignal.timeout(6500)});
        if(!r.ok)return reply(chat,'GitHub فعلاً کد را برنگرداند (HTTP '+r.status+').\n'+url);
        const source=await readSource(r.body);
        return reply(chat,'کد عمومی از شاخهٔ main: '+file+'\n'+source+'\n\n'+url);
      }catch{return reply(chat,'بخشی از کد عمومی قابل خواندن نبود. لینک فایل:\n'+url);}
    }
    if(allChoice&&!redesignFollowup)return reply(chat,'برای هر سه بخش، دکمهٔ «بازطراحی کامل» رو بزن. تا اون موقع کاری ثبت نمی‌شه.',upgradeKeys);
    if (/^\/(setup|pair)(?:\s|$)/i.test(prompt)) return ok();
    const isAdmin=fa==='تایید مدیر'||fa==='تأیید مدیر'||
      /(?:من.{0,18}(?:مدیر|ادمین).{0,28}(?:هستم|ام)|(?:مدیر|ادمین).{0,25}(?:بودن|هستم|منم).{0,18}(?:تایید|تأیید))/.test(fa);
    if(isAdmin)return reply(chat,'تأیید شد: این پیام از حساب تلگرامی ثبت‌شده به‌عنوان مدیر Bllue AI آمده است. شناسه را خود ربات بررسی کرد؛ مدل در این تأیید نقشی ندارد.');
    if(fa==='وضعیت ربات'||fa==='وضعیت ورکر'){
      const info=env.CF_VERSION_METADATA;
      const id=typeof info?.id==='string'&&/^[a-f0-9-]{20,50}$/i.test(info.id)?info.id:'نامشخص';
      return reply(chat,'Cloudflare Worker: bllueaibot\nنسخهٔ در حال اجرا: '+id+'\nدسترسی: فقط خواندن اطلاعات نسخهٔ همین Worker. مدیریت حساب، مشاهدهٔ کلیدها و انتشار خودکار فعال نیستند.');
    }
    const advisoryQuery=/^(?:چطور|چگونه|چجوری|آیا میشود|آیا می شود|how (?:do|can|should)|can you explain)/i.test(fa);
    const changeVerb=/(?:اپدیت|آپدیت|به روزرسانی|بروزرسانی|ارتقا|بازنویسی|تغییر|اصلاح|ادغام|بهتر|عوض|طراحی|کوتاه|طولانی|ساده|خلاصه|مختصر)/.test(fa);
    const botTarget=/(?:ربات|ورکر|worker|کد اصلی|خودت|خودش|bllue)/i.test(fa);
    const actionWord=/(?:می\s*خوا|میخوام|کن(?:ی|ید|م)?(?:\s|$)|بده|بگیره|بساز|بگیر|بزن|اضافه)/.test(fa);
    const naturalImprove=!advisoryQuery&&changeVerb&&botTarget&&actionWord;
    const isModels=!naturalImprove&&(
      /^(?:فهرست|لیست)(?:\s+همه(?:\s*ی)?|\s+تمامی)?\s+مدل(?:\s*ها)?(?:\s|$)/.test(fa)||
      /^(?:چه|کدوم|کدام)\s+مدل|^مدل\s*های\s+(?:قابل انتخاب|در دسترس|قابل ارائه)|^چه\s+مدل\s+هایی\s+داری/.test(fa)||
      /^(?:(?:list|show)(?:\s+me)?\s+(?:all\s+)?(?:the\s+)?(?:available\s+)?models|(?:which|what)\b.{0,30}\bmodels\b|models\b.{0,20}\bavailable\b)/i.test(fa));
    if(isModels){
      try{
        const list=await getModelCatalog({key:env.FREEMODEL_API_KEY,http});
        const chatModels=[...new Set(list.filter(x=>x.type==='chat').map(x=>x.id))];
        const others=[...new Set(list.filter(x=>x.type!=='chat').map(x=>x.id))];
        const eligible=selectModels(list,'chat').length;
        const display=chatModels.map(x=>'• '+x).join('\n')||'مدل متنی در فهرست نیست.';
        return reply(chat,'فهرست زندهٔ FreeModel برای کلید فعلی: '+chatModels.length+' مدل متنی\n'+display+'\n\n'+eligible+' مدل متنی با سقف قیمت ربات سازگارند.'+(others.length?'\nغیرمتنی (برای گفت‌وگو استفاده نمی‌شوند): '+others.join('، '):'')+'\nحضور در فهرست به معنی پاسخ‌گویی قطعی نیست.');
      } catch {return reply(chat,'فهرست مدل‌ها از FreeModel دریافت نشد. این پاسخ از مدل زبانی نیامده است.');}
    }

    if(fa==='وضعیت ارتقا'){
      try {
        const state=await stagingReadiness(env);
        return reply(chat,state.ok?(state.public?'مخزن عمومی و روند تست آماده‌اند. از منوی ارتقا یکی از بخش‌ها یا «بازطراحی کامل» را انتخاب کن.':'مخزن و روند تست آماده‌اند. تغییر موردنظرت را عادی بنویس؛ هنوز هیچ کاری اجرا نشده است.'):state.message+' این بررسی هیچ کاری اجرا نکرد.');
      } catch {return reply(chat,'نتوانستم وضعیت GitHub را بررسی کنم. هیچ کاری اجرا نشده است.');}
    }

    const selfChange=naturalImprove||isRedesignRequest;
    const selection=menuPreset??(redesignFollowup||isRedesignRequest?'redesign':null);
    const improve=selection?[selection,selection]:(selfChange?[prompt,prompt]:null);
    const unsupported=/(?:کلید|توکن|دسترسی کامل|حذف حساب|اجرای کد دلخواه|بدون تأیید|بدون تایید|پرداخت|اطلاعات شخصی|بک\s*دور|رمز عبور|production|deploy|api key)/i.test(fa);
    if(unsupported&&(improve||(botTarget&&actionWord)))return reply(chat,'این دستور بیرون از محدودهٔ ارتقای خودکار است. هیچ تغییری در دسترسی‌ها، کلیدها یا نسخهٔ اصلی اعمال نشد.');
    if(improve){
      let task;
      try {task=safeTask(improve[1]);}catch{return reply(chat,'تغییر رو کوتاه و بدون کلید یا نشانی بنویس. مثال: «متن خوش‌آمد ربات رو کوتاه‌تر کن».');}
      try{
        const state=await stagingReadiness(env);
        if(!state.ok)return reply(chat,state.message+' هیچ درخواستی ارسال نشد.');
        const preset=PUBLIC_PRESETS.has(task.toLowerCase())?task.toLowerCase():selfChange?
          (/(?:ری\s*دیزاین|بازطراحی|همه|کامل)/.test(fa)?'redesign':/خوش\s*[اآ]مد|welcome/i.test(fa)?'welcome':/راهنما|help/i.test(fa)?'help':/لحن|سبک|style|tone/i.test(fa)?'style':null):null;
        if(state.public&&!PUBLIC_PRESETS.has(preset))return reply(chat,'متن آزاد چت به مخزن عمومی فرستاده نمی‌شه. از دکمه‌های ارتقا یک بخش یا «بازطراحی کامل» رو انتخاب کن. هنوز کاری ثبت نشده.',upgradeKeys);
        const r=await http(state.workflowURL+'/dispatches',{
          method:'POST',redirect:'manual',signal:AbortSignal.timeout(8000),
          headers:{...state.headers,'Content-Type':'application/json'},
          body:JSON.stringify({ref:'main',inputs:state.public?{preset}:{task}})
        });
        return reply(chat,r.ok?'درخواست '+(state.public?'('+preset+') ':'')+'روی شاخهٔ آزمایشی ثبت شد. نسخهٔ اصلی تغییری نکرده است.\nhttps://github.com/'+state.repo+'/actions/workflows/propose.yml':'GitHub درخواست را نپذیرفت. مجوز Actions: Read and write توکن همین مخزن را بررسی کن.');
      }catch{return reply(chat,'ارتباط با مخزن آزمایشی برقرار نشد. هیچ تغییری منتشر نشده است.');}
    }
    if (!prompt || prompt.length > 4000) return reply(chat,'لطفاً یک پیام متنی حداکثر ۴۰۰۰ نویسه‌ای بفرست.');
    if(isReady(env,'admin')){
      try {
        const q=await enqueue(env,{actor:'admin',id:chat,updateId,text:prompt});
        return q.queued?reply(chat,'پرسش ثبت شد. مدل‌های متنی در چند گروه موازی جواب می‌دن و نتیجه رو جمع‌بندی می‌کنم.'):queueResponse(chat,q.reason);
      }catch{return queueResponse(chat,'unavailable');}
    }
    if (!env.FREEMODEL_API_KEY) return reply(chat,'کلید FreeModel هنوز روی Worker تنظیم نشده است.');
    let answer;
    try {
      const tone={concise:'Be concise.',balanced:'Give a balanced answer.',detailed:'Give a detailed answer.'}[behavior.style];
      const language={fa:'Reply in Persian by default.',en:'Reply in English by default.',auto:'Use the user’s language by default.'}[behavior.language];
      const codingTask=/(?:کد(?:نویسی)?|برنامه نویسی|باگ|دیباگ|طراحی سیستم|javascript|typescript|python|code|debug|refactor)/i.test(fa);
      const result=await answerFromCatalog({key:env.FREEMODEL_API_KEY,http,task:codingTask?'coding':'chat',messages:[{role:'system',content:language+' '+tone+' Honor an explicit language request. Use plain text, not Markdown styling. You answer inside Bllue AI. Do not promise to redesign Telegram or modify production; name the «درخواست ارتقا» button, not slash commands other than /start. Do not infer your identity or account permissions from training; the bot verifies owners and reports model names. For model lists name «فهرست مدل‌ها»; for owner status name «تأیید مدیر».'},{role:'user',content:prompt}]});
      const visible=[...result.text.split(/(```[\s\S]*?```)/g).map((part,i)=>i%2?part:part.replace(/\*\*([^*\n]+)\*\*/g,'$1')).join('')];
      answer=(result.model==='gpt-6.2-astra'?'':'مدل پاسخ‌گو\n\u200e'+result.model+'\u200e\n\n')+visible.slice(0,behavior.maxVisibleChars).join('')+(visible.length>behavior.maxVisibleChars?'\n[پاسخ کوتاه شد.]':'');
    } catch(e) {
      answer=e?.message==='model_http_402'||e?.message==='model_http_429'?'سهمیه یا محدودیت درخواست FreeModel به سقف رسیده است.':/^(catalog|model)_http_(401|403)$/.test(e?.message??'')?'FreeModel دسترسی کلید به کاتالوگ یا مدل را تأیید نکرد.':'مدل مناسب در فهرست FreeModel در دسترس نیست یا پاسخ معتبر نداد.';
    }
    return reply(chat,answer);
  }
  return {
    async scheduled(event, env) {
      const epoch=Math.floor(event.scheduledTime/1000);
      const token=env.STAGING_GITHUB_TOKEN?.trim().replace(/^Bearer\s+/i,'');
      if(event.cron!=='* * * * *'||!Number.isSafeInteger(epoch)||epoch<=0||!token||!env.MODEL_DB)return;
      const db=env.MODEL_DB;
      const headers={Authorization:'Bearer '+token,Accept:'application/vnd.github+json','User-Agent':'BlueAI-Worker','X-GitHub-Api-Version':'2022-11-28'};
      const base='https://api.github.com/repos/'+PUBLIC_PROJECT;
      const httpOptions=()=>({headers,redirect:'manual',signal:AbortSignal.timeout(6500)});
      const head=await http(base+'/git/ref/heads/main',{...httpOptions(),method:'GET'});
      if(!head.ok)throw new Error('upgrade_head_http_'+head.status);
      const data=await head.json();
      const sha=data?.object?.sha;
      if(data?.ref!=='refs/heads/main'||data?.object?.type!=='commit'||!(/^[0-9a-f]{40}$/.test(sha??'')))return;
      // Reserve before dispatch. Never repeat an ambiguous POST on the same revision.
      const claim=await db.prepare(`INSERT INTO blue_auto_review(id,sha,attempt_at,result) VALUES(1,?,?,0)
        ON CONFLICT(id) DO UPDATE SET sha=excluded.sha,attempt_at=excluded.attempt_at,result=0
        WHERE blue_auto_review.sha<>excluded.sha AND excluded.attempt_at-blue_auto_review.attempt_at>=3600`).bind(sha,epoch).run();
      if(claim.meta?.changes!==1)return;
      let status=0;
      try{
        const dispatched=await http(base+'/actions/workflows/proactive.yml/dispatches',{
          ...httpOptions(),method:'POST',headers:{...headers,'Content-Type':'application/json'},
          body:JSON.stringify({ref:'main',inputs:{review:'true'}}),
        });
        status=dispatched.status;
      }finally{
        await db.prepare('UPDATE blue_auto_review SET result=? WHERE id=1 AND sha=? AND attempt_at=?').bind(status,sha,epoch).run();
      }
      if(status<200||status>=300)throw new Error('upgrade_dispatch_http_'+status);
    },
    async fetch(request, env) {
      if (new URL(request.url).pathname !== '/telegram') return new Response('Not found',{status:404});
      if (request.method !== 'POST') return new Response('Method not allowed',{status:405,headers:{Allow:'POST'}});
      if (!secretFormat.test(env.WEBHOOK_SECRET??'') ||
          !/^[1-9]\d{0,15}$/.test(env.OWNER_ID??'')) return new Response('Unavailable',{status:503});
      if (!equalSecret(request.headers.get('X-Telegram-Bot-Api-Secret-Token')??'',env.WEBHOOK_SECRET)) {
        return new Response('Forbidden',{status:403});
      }
      if (Number(request.headers.get('Content-Length')??0) > 32768) return new Response('Too large',{status:413});
      let update;
      try {
        update=await boundedJson(request.body,32768);
      } catch (error) {
        return error instanceof SizeLimitError?new Response('Too large',{status:413}):new Response('Bad request',{status:400});
      }
      const msg=update?.message;
      if (msg?.chat?.type!=='private' || msg?.from?.is_bot ||
          !Number.isSafeInteger(msg?.from?.id) || msg.from.id<=0 ||
          msg.chat.id!==msg.from.id) return ok();
      if(String(msg.from.id)!==env.OWNER_ID)return publicChat(env,msg,update?.update_id);
      return respond(env,msg,update?.update_id);
    },
    async queue(batch,env){await consume(batch,env);},
  };
}

export default makeWorker();


