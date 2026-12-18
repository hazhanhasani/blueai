import test from 'node:test';
import assert from 'node:assert/strict';
import {makeWorker} from '../worker.mjs';
const env={OWNER_ID:'1234567890',WEBHOOK_SECRET:'s'.repeat(43),FREEMODEL_API_KEY:'fm_fake',STAGING_ENABLED:'true',STAGING_GITHUB_REPO:'owner/bllueai-staging',STAGING_GITHUB_TOKEN:'stage-fake'};
async function run(text,{id=1234567890,secret=env.WEBHOOK_SECRET,settings=env,privateRepo=true,workflow='active',previous,modelReply='سلام، در خدمتم.'}={}){
 const peer=[];
 const w=makeWorker(async(url,init)=>{
  peer.push({url,init});
  if(url.includes('/contents/'))return new Response('export const behavior = {welcome: "سلام"};',{status:200});
  if(url.endsWith('/models'))return Response.json({data:[{id:'gpt-6.2-astra',type:'chat',pricing:{input_per_1k:.02,output_per_1k:.04}}]});
  if(url.endsWith('/chat/completions'))return Response.json({choices:[{message:{content:modelReply}}]});
  if(url.endsWith('/dispatches'))return new Response(null,{status:204});
  if(url.endsWith('/actions/workflows/propose.yml'))return workflow==='missing'?Response.json({}, {status:404}):Response.json({path:'.github/workflows/propose.yml',state:workflow});
  return Response.json({private:privateRepo,default_branch:'main',full_name:(settings.STAGING_GITHUB_REPO??'').replace(/^https:\/\/github\.com\//,'').replace(/\.git$/,'')});
 });
 const req=new Request('https://example.test/telegram',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':secret},body:JSON.stringify({message:{from:{id},chat:{type:'private',id},text,reply_to_message:previous}})});
 const res=await w.fetch(req,settings);
 const body=res.headers.get('content-type')?.includes('application/json')?await res.json():await res.text();
 return {body,peer,status:res.status};
}
test('start uses generated behavior; text routes through compatible catalog',async()=>{
 const a=await run('/start');assert.equal(a.body.method,'sendMessage');assert.equal(a.peer.length,0);
 const b=await run('سلام');assert.match(b.body.text,/در خدمتم/);assert.equal(b.peer.length,2);
});
test('non-owner and bogus webhook cannot create a job',async()=>{
 for(const options of [{id:7},{secret:'wrong'}])assert.equal((await run('/improve متن سلام تغییر کند',options)).peer.length,0);
});
test('only private configured repo gets dispatch; no chat history or provider key forwarded',async()=>{
 const a=await run('پیام خوش‌آمد ربات رو کوتاه‌تر کن');
 assert.equal(a.peer.length,3);assert.match(a.peer[2].url,/\/propose.yml\/dispatches$/);
 const data=JSON.parse(a.peer[2].init.body);
 assert.deepEqual(Object.keys(data.inputs),['task']);
 assert.equal(data.ref,'main');
 assert.doesNotMatch(a.peer[2].init.body,/fm_fake|stage-fake/);
 const b=await run('پیام خوش‌آمد ربات رو کوتاه‌تر کن',{privateRepo:false});
 assert.equal(b.peer.length,1);assert.match(b.body.text,/خصوصی/);
});
test('sensitive command payload does not leave Worker',async()=>{
 const a=await run('کلید Bearer secret ربات رو عوض کن');
 assert.equal(a.peer.length,0);
});
test('main bot stays safe when GitHub is not configured',async()=>{
 const r=await run('پیام خوش‌آمد ربات رو کوتاه‌تر کن',{settings:{...env,STAGING_GITHUB_TOKEN:undefined}});
 assert.equal(r.peer.length,0);assert.match(r.body.text,/هنوز تنظیم نشده/);
});
test('admin is confirmed from Telegram identity, without consulting FreeModel',async()=>{
 for(const text of ['تأیید مدیر','تایید مدیر','من مدیر این ربات هستم تایید کن']){
   const r=await run(text);assert.equal(r.peer.length,0);assert.match(r.body.text,/تأیید شد/);
 }
 const r=await run('من مدیر این ربات هستم تایید کن',{id:7});
 assert.equal(r.peer.length,0);assert.equal(r.body,'OK');
});
test('catalog questions use FreeModel listing, not a completion',async()=>{
 for(const text of ['فهرست مدل‌ها','لیست مدل های قابل انتخاب چیه؟','which models are available?']){
   const r=await run(text);assert.equal(r.peer.length,1);assert.match(r.peer[0].url,/\/v1\/models$/);assert.match(r.body.text,/gpt-6.2-astra/);
 }
});
test('Cloudflare command only reports own version binding, no account API access',async()=>{
 const r=await run('وضعیت ربات',{settings:{...env,CF_VERSION_METADATA:{id:'1234abcd-2345-3456-4567-123456789abc',tag:'secret_label'}}});
 assert.equal(r.peer.length,0);assert.match(r.body.text,/1234abcd/);assert.doesNotMatch(r.body.text,/secret_label/);
});
test('exact Persian upgrade request with “all models” is never a catalog request',async()=>{
 const message='میخواهم متن ها و دیزاین ربات رو اپدیت کنی و مدل های قوی تری رو در خودت ادغام کنی برای ارتقا هم از همه مدل ها کمک بگیر';
 const configured=await run(message);
 assert.equal(configured.peer.length,3);assert.match(configured.peer[2].url,/\/dispatches$/);
 assert.equal(JSON.parse(configured.peer[2].init.body).inputs.task,message);
 const unconfigured=await run(message,{settings:{...env,STAGING_GITHUB_TOKEN:undefined}});
 assert.equal(unconfigured.peer.length,0);assert.match(unconfigured.body.text,/هیچ درخواستی ارسال نشد/);
 const denied=await run(message,{id:42});assert.equal(denied.peer.length,0);
});
test('start offers a menu; requesting its upgrade button does not dispatch an empty task',async()=>{
 const r=await run('/start');assert.ok(r.body.reply_markup.keyboard.flat().some(x=>x.text==='درخواست ارتقا'));
 const b=await run('درخواست ارتقا');assert.equal(b.peer.length,0);assert.match(b.body.text,/بازطراحی Bllue AI/);
});
test('coding requests prefer the coding profile when Sonnet is available',async()=>{
 const calls=[];
 const model=(id)=>({id,type:'chat',capabilities:['json_mode'],pricing:{input_per_1k:.02,output_per_1k:.04}});
 const w=makeWorker(async(url,init)=>{
  if(url.endsWith('/models'))return Response.json({data:[model('gpt-6.2-astra'),model('claude-sonnet-5-5')]});
  calls.push(JSON.parse(init.body).model);
  return Response.json({choices:[{message:{content:'جواب'}}]});
 });
 const id=1234567890;
 const req=(text,previous)=>new Request('https://example.test/telegram',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':env.WEBHOOK_SECRET},body:JSON.stringify({message:{from:{id},chat:{type:'private',id},text,reply_to_message:previous}})});
 await w.fetch(req('چطور کدنویسی را یاد بگیرم؟'),env);
 await w.fetch(req('سلام، خودت را معرفی کن'),env);
 assert.deepEqual(calls,['claude-sonnet-5-5','gpt-6.2-astra']);
});
test('automatic readiness needs no enable flag and accepts the official GitHub URL',async()=>{
 const settings={...env,STAGING_GITHUB_REPO:'https://github.com/owner/bllueai-staging.git'};
 delete settings.STAGING_ENABLED;
 const r=await run('وضعیت ارتقا',{settings});assert.equal(r.peer.length,2);assert.match(r.body.text,/روند تست آماده/);
 const d=await run('متن خوش آمد ربات رو عوض کن',{settings});assert.equal(d.peer.length,3);assert.match(d.peer[2].url,/dispatches$/);
 const unsafe=await run('متن خوش آمد ربات رو عوض کن',{settings:{...settings,STAGING_GITHUB_REPO:'https://github.com.attacker.example/owner/repo'}});
 assert.equal(unsafe.peer.length,0);
});
test('missing or disabled workflow never gets a dispatch',async()=>{
 for(const workflow of ['missing','disabled_manually']){
   const r=await run('متن خوش آمد ربات رو عوض کن',{workflow});assert.equal(r.peer.length,2);assert.match(r.body.text,/هیچ درخواستی ارسال نشد/);
 }
});
test('approved public repo only gets preset enums, never Telegram text',async()=>{
 const settings={...env,STAGING_GITHUB_REPO:'hazhanhasani/blueai'};
 const a=await run('بهبود خوش‌آمد',{settings,privateRepo:false});
 assert.equal(a.peer.length,3);
 assert.deepEqual(JSON.parse(a.peer[2].init.body),{ref:'main',inputs:{preset:'welcome'}});
 const b=await run('متن خوش آمد ربات را طبق اطلاعات شخصی من عوض کن',{settings,privateRepo:false});
 assert.equal(b.peer.length,0);assert.match(b.body.text,/بیرون از محدوده/);
 const wrong=await run('بهبود خوش‌آمد',{privateRepo:false});assert.equal(wrong.peer.length,1);
});
test('redesign directives directly dispatch the public preset; menu alone stays read-only',async()=>{
 const settings={...env,STAGING_GITHUB_REPO:'hazhanhasani/blueai'};
 for(const words of ['خودتو ریدیزاین کن','کامل ریدیزاین','بازطراحی کامل']){
   const r=await run(words,{settings,privateRepo:false});assert.equal(r.peer.length,3);assert.deepEqual(JSON.parse(r.peer[2].init.body).inputs,{preset:'redesign'});
 }
 const menu=await run('درخواست ارتقا',{settings,privateRepo:false});assert.equal(menu.peer.length,0);assert.ok(menu.body.reply_markup.keyboard.flat().some(x=>x.text==='بازطراحی کامل'));
});
test('“all” triggers the combined public preset only as reply to the recent bot menu',async()=>{
 const settings={...env,STAGING_GITHUB_REPO:'hazhanhasani/blueai'};
 const menu=await run('درخواست ارتقا',{settings,privateRepo:false});
 const recent={text:menu.body.text,chat:{id:1234567890},from:{is_bot:true,username:'bllueaibot'},date:Math.floor(Date.now()/1000)};
 const r=await run('همه',{settings,privateRepo:false,previous:recent});
 assert.deepEqual(JSON.parse(r.peer[2].init.body),{ref:'main',inputs:{preset:'redesign'}});
 for(const previous of [undefined,{...recent,date:recent.date-1000},{...recent,from:{is_bot:false}},{...recent,text:'دیگر'}]){
   const b=await run('همه',{settings,privateRepo:false,previous});assert.equal(b.peer.length,0);assert.match(b.body.text,/بازطراحی کامل/);
 }
});
test('chat output removes raw bold markers but keeps fenced code',async()=>{
 const a=await run('سلام',{modelReply:'**سلام**\n```js\nconst s = "**keep**";\n```'});
 assert.match(a.body.text,/(?:^|\n)سلام\n/);assert.match(a.body.text,/\*\*keep\*\*/);
});
test('owner can read only fixed public source file paths, without a model call',async()=>{
 const r=await run('کد ورکر');assert.equal(r.peer.length,1);assert.match(r.peer[0].url,/\/repos\/hazhanhasani\/blueai\/contents\/worker.mjs\?ref=main$/);assert.match(r.body.text,/export const behavior/);
 const no=await run('کد ../.env');assert.ok(no.peer.every(x=>!x.url.includes('/contents/')));
 const unauthorized=await run('کد ورکر',{id:7});assert.equal(unauthorized.peer.length,0);
});
test('mapped natural owner directives send presets, never raw request',async()=>{
 const settings={...env,STAGING_GITHUB_REPO:'hazhanhasani/blueai'};
 const a=await run('متن خوش آمد ربات رو کوتاه‌تر کن',{settings,privateRepo:false});
 assert.equal(a.peer.length,3);assert.deepEqual(JSON.parse(a.peer[2].init.body).inputs,{preset:'welcome'});
 const b=await run('به ربات دسترسی کامل بده و کلیدها رو عوض کن',{settings,privateRepo:false});
 assert.equal(b.peer.length,0);
});
test('only start remains a slash command, legacy commands show menu without side effects',async()=>{
 for(const cmd of ['/models','/admin','/source','/improve redesign','/cloudflare','/help']){
  const r=await run(cmd);assert.equal(r.peer.length,0);assert.match(r.body.text,/\/start/);assert.doesNotMatch(r.body.text,/\/(?!start\b)[a-z_-]+/i);
 }
});
test('exact quoted “شروع کن” and “شروع به آپدیت خودت کن” both dispatch one public redesign',async()=>{
 const settings={...env,STAGING_GITHUB_REPO:'hazhanhasani/blueai'};
 const menu=await run('درخواست ارتقا',{settings,privateRepo:false});
 const previous={text:menu.body.text,from:{is_bot:true,username:'bllueaibot'},chat:{id:1234567890},date:Math.floor(Date.now()/1000)};
 for(const [prompt,reply] of [['شروع کن',previous],['شروع به آپدیت خودت کن',undefined]]){
  const r=await run(prompt,{settings,privateRepo:false,previous:reply});
  assert.deepEqual(JSON.parse(r.peer[2].init.body).inputs,{preset:'redesign'});
 }
});


const base='https://api.github.com/repos/hazhanhasani/blueai';
const time=1800000000000;
const event={cron:'* * * * *',scheduledTime:time};
function fixture(){
  let claim;
  let status=204;
  let head='a'.repeat(40);
  const calls=[];
  const db={prepare(sql){return {bind(...values){return {async run(){
    if(sql.startsWith('INSERT')){
      const [sha,stamp]=values;
      if(claim&&(claim.sha===sha||stamp-claim.stamp<3600))return {meta:{changes:0}};
      claim={sha,stamp};return {meta:{changes:1}};
    }
    assert.match(sql,/UPDATE blue_auto_review/);
    claim.result=values[0];return {meta:{changes:1}};
  }}}}}};
  const worker=makeWorker(async(url,init)=>{
    calls.push([url,init]);
    assert.equal(init.redirect,'manual');
    if(url===base+'/git/ref/heads/main')return Response.json({ref:'refs/heads/main',object:{type:'commit',sha:head}});
    assert.equal(url,base+'/actions/workflows/proactive.yml/dispatches');
    assert.deepEqual(JSON.parse(init.body),{ref:'main',inputs:{review:'true'}});
    return new Response(null,{status});
  });
  return {worker,calls,env:{MODEL_DB:db,STAGING_GITHUB_TOKEN:'fake-test-credential'},get claim(){return claim;},set head(v){head=v;},set status(v){status=v;}};
}
test('does not act on a different cron or missing GitHub credential',async()=>{
  const f=fixture();
  await f.worker.scheduled({ ...event,cron:'0 * * * *' },f.env);
  await f.worker.scheduled(event,{MODEL_DB:f.env.MODEL_DB});
  assert.deepEqual(f.calls,[]);
});
test('minutely check dispatches a changed main head once with a cooldown',async()=>{
  const f=fixture();
  await f.worker.scheduled(event,f.env);
  assert.equal(f.claim.result,204);
  await f.worker.scheduled({...event,scheduledTime:time+3660000},f.env);
  assert.equal(f.calls.filter(([,x])=>x.method==='POST').length,1);
  f.head='b'.repeat(40);
  await f.worker.scheduled({...event,scheduledTime:time+60000},f.env);
  assert.equal(f.calls.filter(([,x])=>x.method==='POST').length,1);
  await f.worker.scheduled({...event,scheduledTime:time+3720000},f.env);
  assert.equal(f.calls.filter(([,x])=>x.method==='POST').length,2);
});
test('a failed dispatch is recorded and is not retried every minute',async()=>{
  const f=fixture();f.status=403;
  await assert.rejects(f.worker.scheduled(event,f.env),/upgrade_dispatch_http_403/);
  await f.worker.scheduled({...event,scheduledTime:time+60000},f.env);
  assert.equal(f.claim.result,403);
  assert.equal(f.calls.filter(([,x])=>x.method==='POST').length,1);
});

{
const origin='https://example.test';
const route=(path,options)=>new Request(origin+path,options);
const headers={'Origin':origin,'Content-Type':'application/json'};
const env={OWNER_ID:'7',WEBHOOK_SECRET:'s'.repeat(40),STAGING_GITHUB_REPO:'hazhanhasani/blueai',STAGING_GITHUB_TOKEN:'test-gh',FREEMODEL_API_KEY:'test-ai'};
function harness({candidate=null,upgrade=null}={}){
 const entries=new Map(), activity=new Map(), active=new Map(), calls=[];
 const w=makeWorker(async (url,options)=>{
  calls.push([url,options]);
  if(url.endsWith('/models'))return Response.json({data:['claude-sonnet-5-5','deepseek-v4.1-flash-1017','gpt-5.6-terra'].map(id=>({id,type:'chat',pricing:{input_per_1k:.01,output_per_1k:.01}}))});
  if(url.endsWith('/chat/completions')){
   const {model,messages}=JSON.parse(options.body);
   const context=JSON.parse(messages[1].content);
   const content=(candidate||upgrade)&&context.role==='جمع‌بندی شورا'?JSON.stringify({summary:'پیشنهاد شورا',feature:candidate,upgrade}):'پیشنهاد '+model;
   return Response.json({model,choices:[{message:{content}}]});
  }
  if(url.endsWith('/actions/workflows/propose.yml/dispatches'))return new Response(null,{status:204});
  if(url.endsWith('/actions/workflows/propose.yml'))return Response.json({path:'.github/workflows/propose.yml',state:'active'});
  if(url.endsWith('/git/ref/heads/main'))return Response.json({});
  if(url.endsWith('/repos/hazhanhasani/blueai'))return Response.json({full_name:'hazhanhasani/blueai',private:false,default_branch:'main'});
  throw Error('unexpected URL');
 });
 const MODEL_DB={prepare(sql){return {bind(...args){const [key,a,b,c]=args;return {
  async first(){
   if(sql.startsWith('SELECT spec FROM panel_features'))return active.get(key)??null;
   if(sql.startsWith('SELECT enabled,last_status'))return {enabled:1};
   const e=entries.get(key); if(!e||e.kind!==a||e.owner!==b||e.until<=c)return null;
   if(sql.startsWith('DELETE'))entries.delete(key);
   return {ok:1};
  },
  async all(){return {results:[...active].map(([key,value])=>({key,...value}))};},
  async run(){
   if(sql.startsWith('INSERT INTO panel_features'))active.set(key,{spec:a});
   if(sql.startsWith('UPDATE panel_features SET enabled=0'))active.delete(key);
   if(sql.startsWith('INSERT INTO panel_auth'))entries.set(key,{kind:a,owner:b,until:c});
   if(sql.startsWith('DELETE FROM panel_auth WHERE token='))entries.delete(key);
   if(sql.startsWith('INSERT INTO panel_limits')){
    if((activity.get(key)??0)>b)return {meta:{changes:0}};
    activity.set(key,a);
   }
   return {meta:{changes:1}};
  }
 };}}}};
 const request=(path,options)=>w.fetch(route(path,options),{...env,MODEL_DB});
 return {request,calls,entries,active, scheduled:evt=>w.scheduled(evt,{...env,MODEL_DB}), telegram:(id,text='پنل وب')=>request('/telegram',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':env.WEBHOOK_SECRET},body:JSON.stringify({message:{from:{id},chat:{id,type:'private'},text}})})};
}
async function login(h){
 const msg=await (await h.telegram(7)).json();
 const code=msg.text.match(/\b[a-f\d]{40}\b/)?.[0];
 assert.ok(code);
 const login=await h.request('/panel/login',{method:'POST',headers,body:JSON.stringify({code})});
 assert.equal(login.status,200);
 const cookie=login.headers.get('Set-Cookie');
 assert.match(cookie,/HttpOnly/); assert.match(cookie,/SameSite=Strict/);assert.match(cookie,/Secure/);
 return {code,cookie:cookie.split(';')[0]};
}
test('panel exposes no private calls without the owner session',async()=>{
 const h=harness();
 const page=await h.request('/panel');
 assert.equal(page.status,200);assert.match(await page.text(),/ورود مدیر/);
 const bad=await h.request('/panel/discuss',{method:'POST',headers,body:'{"topic":"welcome"}'});
 assert.equal(bad.status,401);assert.equal(h.calls.length,0);
 await h.telegram(8);
 assert.equal(h.entries.size,0);
});
test('owner code is one-time, cross-origin writes fail, and discussion uses three real model results',async()=>{
 const h=harness(),{code,cookie}=await login(h);
 const again=await h.request('/panel/login',{method:'POST',headers,body:JSON.stringify({code})});
 assert.equal(again.status,401);
 const remote=await h.request('/panel/discuss',{method:'POST',headers:{...headers,Cookie:cookie,Origin:'https://other.test'},body:'{"topic":"welcome"}'});
 assert.equal(remote.status,403);
 const r=await h.request('/panel/discuss',{method:'POST',headers:{...headers,Cookie:cookie},body:'{"topic":"welcome"}'});
 assert.equal(r.status,200);
 const j=await r.json();assert.equal(j.messages.length,3);assert.ok(j.messages.every(x=>x.model&&x.text));
 const spoke=h.calls.filter(([url])=>url.endsWith('/chat/completions'));
 assert.equal(spoke.length,3);
 const review=JSON.parse(JSON.parse(spoke[2][1].body).messages[1].content);
 assert.equal(review.comments.length,2);
 assert.ok(review.comments.every(x=>x.model&&x.text));
});
test('apply only dispatches a fixed improvement scope without model prose',async()=>{
 const h=harness(),{cookie}=await login(h);
 assert.equal((await h.request('/panel/apply',{method:'POST',headers:{...headers,Cookie:cookie},body:'{"topic":"deploy"}'})).status,400);
 const result=await h.request('/panel/apply',{method:'POST',headers:{...headers,Cookie:cookie},body:'{"topic":"welcome","prompt":"private text"}'});
 assert.equal(result.status,400);
 const ok=await h.request('/panel/apply',{method:'POST',headers:{...headers,Cookie:cookie},body:'{"topic":"welcome"}'});
 assert.equal(ok.status,200);
 const dispatch=h.calls.find(([url])=>url.endsWith('/dispatches'));
 assert.deepEqual(JSON.parse(dispatch[1].body),{ref:'main',inputs:{preset:'welcome'}});
});
test('logging out revokes the server-side session rather than only clearing the cookie',async()=>{
 const h=harness(),{cookie}=await login(h);
 const r=await h.request('/panel/logout',{method:'POST',headers:{...headers,Cookie:cookie},body:'{}'});
 assert.equal(r.status,200);assert.match(r.headers.get('Set-Cookie'),/Max-Age=0/);
 const page=await h.request('/panel',{headers:{Cookie:cookie}});
 assert.match(await page.text(),/ورود مدیر/);
 const blocked=await h.request('/panel/apply',{method:'POST',headers:{...headers,Cookie:cookie},body:'{"topic":"welcome"}'});
 assert.equal(blocked.status,401);
});
test('free-topic council can build, test and activate a real Telegram feature',async()=>{
 const h=harness({candidate:{kind:'word_count',label:'شمارش کلمات'}});
 const {cookie}=await login(h);
 const send=(path,body)=>h.request('/panel/'+path,{method:'POST',headers:{...headers,Cookie:cookie},body:JSON.stringify(body)});
 const prompt='یه قابلیت برای بررسی تعداد کلمات فارسی می‌خوام';
 const result=await (await send('discuss',{topic:prompt,mode:'feature',auto:true})).json();
 assert.equal(result.active,true);
 assert.ok(result.tests.length>2&&result.tests.every(x=>x.ok));
 assert.equal(h.active.size,1);
 assert.ok(h.calls.every(([url])=>!url.includes('github.com')));
 assert.match((await (await h.telegram(7,'شمارش کلمات: سلام دنیا')).json()).text,/تعداد کلمات: 2/);
 const list=await (await send('features',{})).json();
 assert.equal(list.features[0].label,'شمارش کلمات');
 await send('disable',{key:list.features[0].key});
 assert.equal(h.active.size,0);
});
test('unbuildable proposals never turn into live features',async()=>{
 const h=harness({candidate:{kind:'run_js',label:'ابزار تازه',code:'throw Error()'}});
 const {cookie}=await login(h);
 const r=await h.request('/panel/discuss',{method:'POST',headers:{...headers,Cookie:cookie},body:'{"topic":"یه پیشنهاد تازه","mode":"feature","auto":true}'});
 const result=await r.json();
 assert.equal(result.active,false);
 assert.equal(result.feature,null);
 assert.equal(h.active.size,0);
});

test('default core council compiles via GitHub without adding a menu entry or sharing the topic',async()=>{
 const h=harness({upgrade:'conversation'});
 const {cookie}=await login(h);
 const topic='جمله‌های معمولی کوتاه‌تر و به زبان خود مخاطب باشند';
 const res=await h.request('/panel/discuss',{method:'POST',headers:{...headers,Cookie:cookie},body:JSON.stringify({topic,auto:true})});
 const j=await res.json();
 assert.equal(j.upgrade,'conversation');
 assert.equal(j.queued,true);
 assert.equal(h.active.size,0);
 const job=h.calls.find(([url])=>url.endsWith('/dispatches'));
 assert.deepEqual(JSON.parse(job[1].body),{ref:'main',inputs:{preset:'conversation'}});
 assert.doesNotMatch(job[1].body,/مخاطب/);
});
test('daily unattended council requests a tested version, without adding menu features',async()=>{
 const h=harness({upgrade:'style'});
 const evt={cron:'* * * * *',scheduledTime:Date.parse('2026-12-19T09:45:00.000Z')};
 await h.scheduled(evt);await h.scheduled(evt);
 assert.equal(h.active.size,0);
 assert.equal(h.calls.filter(([url])=>url.endsWith('/dispatches')).length,1);
});

}

test('new feature definitions are data only and produce usable test output',async()=>{
 const {validateFeature,previewFeature,featureChecks}=await import('../worker.mjs');
 const counter={kind:'word_count',label:'تعداد کلمات'};
 assert.deepEqual(validateFeature(counter),counter);
 assert.match(previewFeature(counter,'سلام دنیا'),/2/);
 assert.equal(validateFeature({...counter,code:'fetch("/")'}),null);
 assert.equal(validateFeature({kind:'reply',label:'وضعیت ربات',response:'no'}),null);
 assert.equal(validateFeature({kind:'reply',label:'خبرها',response:'https://example.test/path'}),null);
 const list={kind:'checklist',label:'کارهای امروز',items:['مرور تقویم','خواندن پیام‌ها']};
 assert.match(previewFeature(list,''),/مرور تقویم/);
 assert.ok(featureChecks(list).every(x=>x.ok));
});
