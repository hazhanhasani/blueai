import test from 'node:test';
import assert from 'node:assert/strict';
import {behavior} from '../src/bot-behavior.mjs';
import {validateProposal,compileBehavior} from '../src/policy.mjs';
import {selectModels,answerFromCatalog} from '../src/models.mjs';
const row=(id,type='chat',capabilities=['json_mode'],cost=0.02)=>({id,type,capabilities,pricing:{input_per_1k:cost,output_per_1k:cost}});
test('only a fixed set of behavior fields can change',()=>{
 for(const x of [{deploy:true}, {style:'require("fs")'}, {maxVisibleChars:9000}, {language:'xx'}, {welcome:'Bearer supersecret'}, {welcome:'https://third.party'}])
   assert.throws(()=>validateProposal({summary:'test',changes:x},behavior));
});
test('compiler serializes text as data and emits importable deterministic JS',async()=>{
 const p=validateProposal({summary:'Change welcome',changes:{welcome:'سلام "دوست"؛ متن تازه!'}},behavior);
 const code=compileBehavior(p.next);
 assert.equal(code,compileBehavior(p.next));
 const module=await import('data:text/javascript,'+encodeURIComponent(code));
 assert.equal(module.behavior.welcome,'سلام "دوست"؛ متن تازه!');
});
test('model ranking filters incompatible and overly expensive entries',()=>{
 const catalog=[row('chat-one'),row('gpt-image','image'),row('gpt-6.2-astra'),row('expensive','chat',[],10),row('assistant/invalid'),row('another')];
 assert.equal(selectModels(catalog,'chat')[0],'gpt-6.2-astra');
 assert.deepEqual(new Set(selectModels(catalog,'coding')),new Set(['chat-one','gpt-6.2-astra','another']));
});
test('switches to a second model only when first is unavailable',async()=>{
 let calls=[];const http=async(url,init)=>{if(url.endsWith('/models'))return Response.json({data:[row('gpt-6.2-astra'),row('deepseek-v4.1-flash')]});const id=JSON.parse(init.body).model;calls.push(id);return calls.length===1?Response.json({error:{code:'model_under_maintenance'}},{status:503}):Response.json({choices:[{message:{content:'گرفتم'}}]});};
 assert.equal((await answerFromCatalog({key:'fake',messages:[{role:'user',content:'سلام'}],http})).text,'گرفتم');
 assert.deepEqual(calls,['gpt-6.2-astra','deepseek-v4.1-flash']);
});
test('does not switch to another model on exhaustion',async()=>{
 let calls=0;const http=async(url)=>url.endsWith('/models')?Response.json({data:[row('gpt-6.2-astra'),row('deepseek-v4.1-flash')]}):(++calls,Response.json({error:{code:'tokens_exhausted'}},{status:402}));
 await assert.rejects(answerFromCatalog({key:'fake',messages:[{role:'user',content:'hi'}],http}),/402/);
 assert.equal(calls,1);
});
import {parseModel} from '../tools/parse-proposal.mjs';
test('proposal parser handles surrounding commentary, not executable or multiple payloads',()=>{
 const obj={summary:'safe',changes:{help:'متن { درست }'}};
 assert.deepEqual(parseModel('نتیجه:\n'+JSON.stringify(obj)+'\nتمام.'),obj);
 assert.throws(()=>parseModel('alert(1)'),/model_invalid_json/);
 assert.throws(()=>parseModel('then '+JSON.stringify(obj)+' and '+JSON.stringify(obj)),/model_invalid_json/);
});
