import test from 'node:test';
import assert from 'node:assert/strict';
import {makeWorker} from '../worker.mjs';
const env={OWNER_ID:'1234567890',WEBHOOK_SECRET:'s'.repeat(43),FREEMODEL_API_KEY:'fm_fake',STAGING_ENABLED:'true',STAGING_GITHUB_REPO:'owner/bllueai-staging',STAGING_GITHUB_TOKEN:'stage-fake'};
async function run(text,{id=1234567890,secret=env.WEBHOOK_SECRET,settings=env,privateRepo=true,workflow='active'}={}){
 const peer=[];
 const w=makeWorker(async(url,init)=>{
  peer.push({url,init});
  if(url.endsWith('/models'))return Response.json({data:[{id:'gpt-6.2-astra',type:'chat',pricing:{input_per_1k:.02,output_per_1k:.04}}]});
  if(url.endsWith('/chat/completions'))return Response.json({choices:[{message:{content:'سلام، در خدمتم.'}}]});
  if(url.endsWith('/dispatches'))return new Response(null,{status:204});
  if(url.endsWith('/actions/workflows/propose.yml'))return workflow==='missing'?Response.json({}, {status:404}):Response.json({path:'.github/workflows/propose.yml',state:workflow});
  return Response.json({private:privateRepo,default_branch:'main',full_name:(settings.STAGING_GITHUB_REPO??'').replace(/^https:\/\/github\.com\//,'').replace(/\.git$/,'')});
 });
 const req=new Request('https://example.test/telegram',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':secret},body:JSON.stringify({message:{from:{id},chat:{type:'private',id},text}})});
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
 const a=await run('/improve پیام خوش‌آمد کوتاه‌تر شود');
 assert.equal(a.peer.length,3);assert.match(a.peer[2].url,/\/propose.yml\/dispatches$/);
 const data=JSON.parse(a.peer[2].init.body);
 assert.deepEqual(Object.keys(data.inputs),['task']);
 assert.equal(data.ref,'main');
 assert.doesNotMatch(a.peer[2].init.body,/fm_fake|stage-fake/);
 const b=await run('/improve پیام خوش‌آمد کوتاه‌تر شود',{privateRepo:false});
 assert.equal(b.peer.length,1);assert.match(b.body.text,/خصوصی/);
});
test('sensitive command payload does not leave Worker',async()=>{
 const a=await run('/improve use Bearer secret');
 assert.equal(a.peer.length,0);
});
test('main bot stays safe when GitHub is not configured',async()=>{
 const r=await run('/improve پیام خوش‌آمد کوتاه‌تر شود',{settings:{...env,STAGING_GITHUB_TOKEN:undefined}});
 assert.equal(r.peer.length,0);assert.match(r.body.text,/هنوز تنظیم نشده/);
});
test('admin is confirmed from Telegram identity, without consulting FreeModel',async()=>{
 for(const text of ['/admin','/whoami','من مدیر این ربات هستم تایید کن']){
   const r=await run(text);assert.equal(r.peer.length,0);assert.match(r.body.text,/تأیید شد/);
 }
 const r=await run('من مدیر این ربات هستم تایید کن',{id:7});
 assert.equal(r.peer.length,0);assert.equal(r.body,'OK');
});
test('catalog questions use FreeModel listing, not a completion',async()=>{
 for(const text of ['/models','لیست مدل های قابل انتخاب چیه؟','which models are available?']){
   const r=await run(text);assert.equal(r.peer.length,1);assert.match(r.peer[0].url,/\/v1\/models$/);assert.match(r.body.text,/gpt-6.2-astra/);
 }
});
test('Cloudflare command only reports own version binding, no account API access',async()=>{
 const r=await run('/cloudflare',{settings:{...env,CF_VERSION_METADATA:{id:'1234abcd-2345-3456-4567-123456789abc',tag:'secret_label'}}});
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
 const b=await run('درخواست ارتقا');assert.equal(b.peer.length,0);assert.match(b.body.text,/چه چیزی/);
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
 const req=(text)=>new Request('https://example.test/telegram',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':env.WEBHOOK_SECRET},body:JSON.stringify({message:{from:{id},chat:{type:'private',id},text}})});
 await w.fetch(req('چطور کدنویسی را یاد بگیرم؟'),env);
 await w.fetch(req('سلام، خودت را معرفی کن'),env);
 assert.deepEqual(calls,['claude-sonnet-5-5','gpt-6.2-astra']);
});
test('automatic readiness needs no enable flag and accepts the official GitHub URL',async()=>{
 const settings={...env,STAGING_GITHUB_REPO:'https://github.com/owner/bllueai-staging.git'};
 delete settings.STAGING_ENABLED;
 const r=await run('/upgrade_status',{settings});assert.equal(r.peer.length,2);assert.match(r.body.text,/workflow فعال پیدا شدند/);
 const d=await run('/improve متن سلام عوض شود',{settings});assert.equal(d.peer.length,3);assert.match(d.peer[2].url,/dispatches$/);
 const unsafe=await run('/improve متن سلام عوض شود',{settings:{...settings,STAGING_GITHUB_REPO:'https://github.com.attacker.example/owner/repo'}});
 assert.equal(unsafe.peer.length,0);
});
test('missing or disabled workflow never gets a dispatch',async()=>{
 for(const workflow of ['missing','disabled_manually']){
   const r=await run('/improve متن سلام عوض شود',{workflow});assert.equal(r.peer.length,2);assert.match(r.body.text,/هیچ درخواستی ارسال نشد/);
 }
});
test('approved public repo only gets preset enums, never Telegram text',async()=>{
 const settings={...env,STAGING_GITHUB_REPO:'hazhanhasani/blueai'};
 const a=await run('/improve welcome',{settings,privateRepo:false});
 assert.equal(a.peer.length,3);
 assert.deepEqual(JSON.parse(a.peer[2].init.body),{ref:'main',inputs:{preset:'welcome'}});
 const b=await run('/improve متن خوش آمد را طبق اطلاعات شخصی من عوض کن',{settings,privateRepo:false});
 assert.equal(b.peer.length,2);assert.match(b.body.text,/متن آزادی/);
 const wrong=await run('/improve welcome',{privateRepo:false});assert.equal(wrong.peer.length,1);
});
