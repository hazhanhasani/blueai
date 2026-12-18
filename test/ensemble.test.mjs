import test from 'node:test';
import assert from 'node:assert/strict';
import {ensemble,acceptPublic,enqueue,consume,isReservedAction,PUBLIC_CONSENT_LABEL} from '../src/ensemble.mjs';
const rows=['a','b','c','d','e','f','g'].map(id=>({id,type:'chat',pricing:{input_per_1k:.01,output_per_1k:.02}})).concat({id:'embed',type:'embedding'});
test('all text models receive the prompt in bounded waves; successful results are synthesized',async()=>{
 let inflight=0,peak=0;const seen=[];
 const answer=await ensemble('key','سلام',{catalog:async()=>rows,complete:async(_k,model,messages)=>{
   if(messages[0].content.startsWith('SYNTHESIZE'))return {ok:true,text:'جمع بندی'};
   seen.push(model);peak=Math.max(peak,++inflight);await new Promise(r=>setTimeout(r,2));inflight--;
   return {ok:true,text:'پاسخ '+model};
 }});
 assert.deepEqual(new Set(seen),new Set(['a','b','c','d','e','f','g']));assert.ok(peak<=4);assert.ok(peak>1);assert.match(answer,/جمع بندی/);assert.match(answer,/۷|7/);
});
test('quota errors stop later waves and never substitute the admin key',async()=>{
 const seen=[];const r=await ensemble('public-key','سلام',{catalog:async()=>rows,complete:async(k,id)=>{seen.push(id);assert.equal(k,'public-key');return {ok:false,status:402};}});
 assert.equal(seen.length,4);assert.match(r,/سقف مصرف/);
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
 const hooks={ensemble:async(key)=>{assert.equal(key,'pub');return 'پاسخ';},send:async()=>{sent++;}};
 await consume({messages:jobs},base,hooks);assert.equal(sent,1);
 await consume({messages:jobs},{...base,MODEL_DB:sql([],{'INSERT OR IGNORE INTO model_seen':0})},hooks);assert.equal(sent,1);
});
import {makeWorker} from '../worker.mjs';
test('worker public private-DM route never shows controls or uses admin key',async()=>{
 const jobs=[],calls=[],env={OWNER_ID:'7',WEBHOOK_SECRET:'k'.repeat(43),FREEMODEL_API_KEY:'owner',PUBLIC_FREEMODEL_API_KEY:'public',MODEL_DB:sql(calls),MODEL_QUEUE:{send:async x=>jobs.push(x)}};
 const worker=makeWorker(async()=>{throw Error('public request must be queued, not sent to model');});
 const send=async(text,{id=8,chatType='private',idNum=123}={})=>{
  const req=new Request('https://example.test/telegram',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':env.WEBHOOK_SECRET},body:JSON.stringify({update_id:idNum,message:{from:{id},chat:{id,type:chatType},text}})});
  const r=await worker.fetch(req,env);return r.headers.get('content-type')?.includes('application/json')?r.json():r.text();
 };
 const started=await send('/start');assert.match(started.text,/گفت‌وگوی عمومی/);assert.doesNotMatch(JSON.stringify(started),/درخواست ارتقا|کد ربات/);
 const denied=await send('خودتو ریدیزاین کن');assert.match(denied.text,/مدیر/);assert.equal(jobs.length,0);
 assert.equal(await send('گروه',{chatType:'group'}),'OK');
 const u=await send('چه خبر؟');assert.match(u.text,/پرسش ثبت شد/);
 const owner=await send('سلام',{id:7,idNum:124});assert.match(owner.text,/پرسش ثبت شد/);
 assert.deepEqual(jobs.map(x=>x.actor),['public','admin']);
});
