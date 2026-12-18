export function parseModel(text){
 if(typeof text!=='string'||text.length>16000)throw new Error('model_invalid_json');
 const raw=text.trim();
 try{return JSON.parse(raw);}catch{}
 const block=raw.match(/(?:^|\n)```(?:json)?\s*\n([\s\S]*?)```/i);
 if(block){try{return JSON.parse(block[1].trim());}catch{}}
 const objects=[];let start=-1,depth=0,inString=false,escaped=false;
 for(let i=0;i<raw.length;i++){
  const c=raw[i];
  if(depth&&inString){ if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')inString=false;continue; }
  if(depth&&c==='"'){inString=true;continue;}
  if(c==='{'){if(!depth)start=i;depth++;}
  else if(c==='}'&&depth&&!--depth){try{objects.push(JSON.parse(raw.slice(start,i+1)));}catch{}}
 }
 if(objects.length===1)return objects[0];
 throw new Error('model_invalid_json');
}
