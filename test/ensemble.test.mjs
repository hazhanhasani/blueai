import test from 'node:test';
import assert from 'node:assert/strict';
import {ensemble,acceptPublic,enqueue,consume,isReservedAction,PUBLIC_CONSENT_LABEL,PUBLIC_NOTICE} from '../src/ensemble.mjs';
const rows=['a','b','c','d','e','f','g'].map(id=>({id,type:'chat',pricing:{input_per_1k:.01,output_per_1k:.02}})).concat({id:'embed',type:'embedding'});
test('first usable reply is sent once before the other models finish',async()=>{
 let releaseSlow;
 const slow=new Promise(resolve=>{releaseSlow=resolve;});
 let firstReply;
 const delivered=new Promise(resolve=>{firstReply=resolve;});
 let inflight=0,peak=0;
 const seen=[], sent=[];
 const pending=ensemble('key','سلام',{catalog:async()=>rows,complete:async(_k,model)=>{
   seen.push(model);peak=Math.max(peak,++inflight);
   if(model!=='a')await slow;
   inflight--;
   return {ok:true,text:'پاسخ '+model,actualModel:model+'-actual'};
 },deliver:async text=>{sent.push(text);firstReply();}});
 try{
  const first=await Promise.race([delivered.then(()=>true),pending.then(()=>false),new Promise(r=>setTimeout(()=>r(false),1000).unref())]);
  assert.equal(first,true);
  assert.equal(sent[0],'پاسخ a\n\nمدل پاسخ‌گو: a-actual');
  assert.doesNotMatch(sent[0],/تلاش|جمع‌بندی|FreeModel/);
 }finally{releaseSlow();await pending;}
 assert.deepEqual(new Set(seen),new Set(['a','b','c','d','e','f','g']));
 assert.ok(peak<=4&&peak>1);assert.equal(sent.length,1);
});
test('uses the requested label when actual model is missing and strips backend branding',async()=>{
 const r=await ensemble('k','سلام',{catalog:async()=>[{id:'safe-model',type:'chat'}],complete:async()=>({ok:true,text:'در FreeModel.in کار می‌کنم',actualModel:'invalid model'})});
 assert.match(r,/مدل انتخاب‌شده: safe-model/);
 assert.doesNotMatch(r,/freemodel/i);
});
test('public notice is transparent about external model processing without provider branding',()=>{
 assert.match(PUBLIC_NOTICE,/بیرونی/);
 assert.doesNotMatch(PUBLIC_NOTICE,/free.?model|فری.?مدل/i);
});
test('quota errors stop later waves and never substitute the admin key',async()=>{
 const seen=[];const r=await ensemble('public-key','سلام',{catalog:async()=>rows,complete:async(k,id)=>{seen.push(id);assert.equal(k,'public-key');return {ok:false,status:402};}});
 assert.equal(seen.length,4);assert.match(r,/سقف مصرف/);assert.doesNotMatch(r,/freemodel/i);
});
test('admin-style instructions are not accepted via public route',()=>{
 for(const phrase of ['درخواست ارتقا','تأیید مدیر','کد ربات','وضعیت ارتقا','خودتو ریدیزاین کن','مدل های ربات رو عوض کن','/admin'])assert.equal(isReservedAction(phrase),true,phrase);
 assert.equal(isReservedAction('چطور یک داستان بنویسم؟'),false);
});
const sql=(calls,answers={})=>({prepare(q){return{bind(...a){return{run:async()=>{calls.push([q,a]);return {meta:{changes:Object.entries(answers).find(([k])=>q.includes(k))?.[1]??1}};},first:async()=>({consent_at:Math.floor(Date.now()/1000)})}}}}});
test('public queue requires independent key and rate/admission state',async()=>{
 const calls=[], jobs=[], db=sql(calls);
 const base={OWNER_ID:'7',FREEMODEL_API_KEY:'owner',MODEL_DB:db,MODEL_QUEUE:{send:async j=>jobs.push(j)}};
 assert.equal((await enqueue(base,{actor:'public',id:8,updateId:1,text:'سلام'})).queued,false);
 assert.equal((await acceptPublic({...base,PUBLIC_FREEMODEL_API_KEY:'public'},8)).ok,true);
 assert.equal((await enqueue({...base,PUBLIC_FREEMODEL_API_KEY:'public'},{actor:'public',id:8,updateId:2,text:'سلام'})).queued,true);
 assert.equal(jobs[0].actor,'public');assert.ok(!JSON.stringify(jobs).includes('public-key'));assert.ok(PUBLIC_CONSENT_LABEL);
});
test('queue consumer removes duplicate updates and keeps public and admin keys separate',async()=>{
 let sent=0;
 const jobs=[{body:{actor:'public',id:8,updateId:4,text:'سلام',queuedAt:Date.now()},ack(){}}];
 const base={OWNER_ID:'7',FREEMODEL_API_KEY:'owner',PUBLIC_FREEMODEL_API_KEY:'pub',MODEL_DB:sql([])};
 const hooks={ensemble:async(key,_text,{deliver})=>{assert.equal(key,'pub');await deliver('پاسخ');return 'پاسخ';},send:async()=>{sent++;}};
 await consume({messages:jobs},base,hooks);assert.equal(sent,1);
 await consume({messages:jobs},{...base,MODEL_DB:sql([],{'INSERT OR IGNORE INTO model_seen':0})},hooks);assert.equal(sent,1);
});
import {makeWorker} from '../worker.mjs';
test('worker public private-DM route never shows controls or uses admin key',async()=>{
 const jobs=[],calls=[];
 let activated=false;
 const base=sql(calls);
 const state={prepare(q){return {bind(...args){const orig=base.prepare(q).bind(...args);return {
  first:async()=>activated?orig.first():null,run:async()=>{
   if(q.startsWith('INSERT INTO model_public'))activated=true;
   if(q.startsWith('DELETE FROM model_public'))activated=false;
   if(q.startsWith('UPDATE model_public'))return {meta:{changes:activated?1:0}};
   return orig.run();
  }
 };}};}};
 const env={OWNER_ID:'7',WEBHOOK_SECRET:'k'.repeat(43),FREEMODEL_API_KEY:'owner',PUBLIC_FREEMODEL_API_KEY:'public',MODEL_DB:state,MODEL_QUEUE:{send:async x=>jobs.push(x)}};
 const worker=makeWorker(async()=>{throw Error('public request must be queued, not sent to model');});
 const send=async(text,{id=8,chatType='private',idNum=123}={})=>{
  const req=new Request('https://example.test/telegram',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':env.WEBHOOK_SECRET},body:JSON.stringify({update_id:idNum,message:{from:{id},chat:{id,type:chatType},text}})});
  const r=await worker.fetch(req,env);return r.headers.get('content-type')?.includes('application/json')?r.json():r.text();
 };
 const prior=await send('سلام');
 assert.match(prior.text,/\/start/);assert.equal(jobs.length,0);
 const started=await send('/start');assert.match(started.text,/برای ابزارهای ربات/);assert.match(started.text,/بیرونی/);
 assert.deepEqual(started.reply_markup,{remove_keyboard:true});
 assert.doesNotMatch(JSON.stringify(started),/پذیرش و شروع|درخواست ارتقا|کد ربات/);
 const denied=await send('خودتو ریدیزاین کن');assert.match(denied.text,/مدیر/);assert.equal(jobs.length,0);
 assert.equal(await send('گروه',{chatType:'group'}),'OK');
 const u=await send('چه خبر؟');assert.equal(u,'OK');
 const owner=await send('سلام',{id:7,idNum:124});assert.equal(owner,'OK');
 assert.deepEqual(jobs.map(x=>x.actor),['public','admin']);
 await send('توقف گفتگو');assert.match((await send('سلام')).text,/\/start/);assert.equal(jobs.length,2);
});

test('the next model can start before a slow initial model completes',async()=>{
 let release;
 const held=new Promise(r=>{release=r;});
 let laterStarted;
 const late=new Promise(r=>{laterStarted=r;});
 const p=ensemble('key','سلام',{catalog:async()=>rows,complete:async(_key,model)=>{
  if(model==='a')await held;
  if(model==='e')laterStarted();
  return {ok:true,text:'test'};
 }});
 try{
  assert.equal(await Promise.race([late.then(()=>true),new Promise(r=>setTimeout(()=>r(false),200))]),true);
 }finally{release();await p;}
});

test('known quick responders are tried before name-based speed guesses',async()=>{
 const ids=['deepseek-v4-flash','qwen3.8-flash','other-flash','glm-5.3-flash','claude-sonnet-5-5','deepseek-v4.1-flash-1017'];
 const seen=[];
 await ensemble('key','سلام',{catalog:async()=>ids.map(id=>({id,type:'chat'})),complete:async(_key,model)=>{seen.push(model);return {ok:true,text:'پاسخ'};}});
 assert.ok(seen.indexOf('deepseek-v4.1-flash-1017')<seen.indexOf('qwen3.8-flash'));
 assert.ok(seen.indexOf('claude-sonnet-5-5')<seen.indexOf('qwen3.8-flash'));
});

test('normal model replies use core language, style and size configuration',async()=>{
 let prompt;
 const r=await ensemble('key','سلام',{config:{language:'auto',style:'detailed',maxVisibleChars:420},catalog:async()=>[{id:'a',type:'chat'}],complete:async(_key,_id,msgs)=>{prompt=msgs[0].content;return {ok:true,text:'الف'.repeat(300)};}});
 assert.match(prompt,/Match the user/);assert.match(prompt,/useful detail/);assert.ok([...r].length<=420);
});
