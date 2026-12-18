import {execFileSync} from 'node:child_process';
import {writeFileSync,readFileSync} from 'node:fs';
import {parseModel} from './parse-proposal.mjs';
import {behavior} from '../src/bot-behavior.mjs';
import {answerFromCatalog} from '../src/models.mjs';
import {compileBehavior,safeTask,validateProposal} from '../src/policy.mjs';
const git=(args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
try{
 const root=git(['rev-parse','--show-toplevel']);
 const ref=git(['branch','--show-current']);
 if(!/^agent\/improve-[A-Za-z0-9-]{1,64}$/.test(ref)||git(['status','--porcelain']))throw new Error('requires_clean_agent_branch');
 const task=safeTask(process.env.IMPROVEMENT_TASK);
 const scheduled=process.env.AUTO_REVIEW==='true';
 const ownSource=readFileSync(root+'/src/bot-behavior.mjs','utf8');
 if(ownSource.trim()!==compileBehavior(behavior).trim()||ownSource.length>3000)throw new Error('behavior_source_unverified');
 const fixture=process.argv[2]==='--fixture'?process.argv[3]:null;
 if(fixture&&process.env.GITHUB_ACTIONS==='true')throw new Error('fixture_not_allowed_in_ci');
 const answer=async(clarify=false)=>fixture?{model:'test-fixture',text:readFileSync(fixture,'utf8')}:await answerFromCatalog({
   key:process.env.FREEMODEL_API_KEY,task:'coding',
   messages:[
    {role:'system',content:'Propose a change only to this bot’s user-facing behavior. Return JSON only: {"summary":"short description","changes":{}}. Allowed keys: welcome and help (Persian strings without URLs), language (fa/en/auto), style (concise/balanced/detailed), maxVisibleChars (integer 400–3900). Do not propose secrets, deployments, shell commands, network calls, or changes to authorization. Only change fields needed for the request. If it is out of scope, return an empty changes object.'+(clarify?' The previous response could not be parsed. Emit one valid JSON object without commentary or Markdown.':'')},
    {role:'user',content:JSON.stringify({request:task,sourceFile:'src/bot-behavior.mjs',currentSource:ownSource,editable:behavior})},
   ],
 });
 let result=await answer();
 let parsed;
 try {parsed=parseModel(result.text);} catch (e) {if(fixture||e.message!=='model_invalid_json')throw e;result=await answer(true);parsed=parseModel(result.text);}
 if(scheduled&&parsed&&Object.keys(parsed).length===2&&typeof parsed.summary==='string'&&parsed.changes&&typeof parsed.changes==='object'&&!Array.isArray(parsed.changes)&&Object.keys(parsed.changes).length===0){
   console.log('Scheduled review: no worthwhile change.');
   process.exit(0);
 }
 const proposal=validateProposal(parsed,behavior);
 const allowed=process.env.PUBLIC_ALLOWED_FIELDS;
 if(scheduled&&proposal.changed.length>2)throw new Error('scheduled_proposal_too_large');
 if(allowed){
   const fields=allowed.split(',');
   const partial=process.env.PUBLIC_ALLOW_PARTIAL==='true';
   if(fields.some(k=>!(scheduled||partial?['welcome','help','style','language','maxVisibleChars']:['welcome','help','style']).includes(k))||new Set(fields).size!==fields.length||proposal.changed.some(k=>!fields.includes(k)||Object.is(proposal.next[k],behavior[k]))||!scheduled&&!partial&&proposal.changed.length!==fields.length)throw new Error('public_preset_out_of_scope');
 }
 const path=root+'/src/bot-behavior.mjs';
 const original=readFileSync(path,'utf8');
 try {
   writeFileSync(path,compileBehavior(proposal.next));
   const changed=git(['diff','--name-only']);
   if(changed!=='src/bot-behavior.mjs')throw new Error('unexpected_changed_file');
   execFileSync(process.execPath,['--test','test/stage.test.mjs','test/worker.test.mjs','test/ensemble.test.mjs'],{cwd:root,stdio:'inherit',timeout:20000,
      env:{PATH:process.env.PATH??'',LANG:'C.UTF-8'}});
 } catch(error) {
   writeFileSync(path,original);
   throw error;
 }
 const resultLine=JSON.stringify({model:result.model,summary:proposal.summary,changed:proposal.changed,branch:ref});
 if(process.env.GITHUB_STEP_SUMMARY)writeFileSync(process.env.GITHUB_STEP_SUMMARY,'Validated code change in `'+ref+'`.\n\nTests passed. Only `src/bot-behavior.mjs` changed. Awaiting human review.\n',{flag:'a'});
 console.log(process.env.PUBLIC_ALLOWED_FIELDS?JSON.stringify({model:result.model,changed:proposal.changed,branch:ref}):resultLine);
}catch(e){
 const safe=typeof e.message==='string'&&/^[a-z0-9_]{1,80}$/.test(e.message)?e.message:'proposal_rejected_or_tests_failed';
 console.error(safe);process.exitCode=1;
}
