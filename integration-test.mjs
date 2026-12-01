import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { startBridge } from './bridge.mjs';
// Explicit test-only existing token path; never logs or bundles its contents.
const tokenPath=process.env.TELEAGENT_TEST_TOKEN_FILE;
if(!tokenPath)throw new Error('Set TELEAGENT_TEST_TOKEN_FILE to a private own-account token for this opt-in live test');
const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-teleagent-test-'));
const bridge=await startBridge({dataDir,tokenProvider:()=>fs.readFile(tokenPath,'utf8').then(x=>x.trim())});
try{
 const bad=await fetch(bridge.url+'/models');assert.equal(bad.status,401);
 const headers={Authorization:'Bearer '+bridge.apiKey,'Content-Type':'application/json'};
 const models=await fetch(bridge.url+'/models',{headers});assert.equal(models.status,200);console.log('Models:',(await models.json()).data.map(x=>x.id).join(', '));
 const reject=await fetch(bridge.url+'/chat/completions',{method:'POST',headers,body:JSON.stringify({model:'chat-pro',messages:[{role:'user',content:'hi'}],tools:[{}]})});assert.equal(reject.status,502);console.log('Unsupported tools rejected');
 const reply=await fetch(bridge.url+'/chat/completions',{method:'POST',headers,body:JSON.stringify({model:'chat-pro',messages:[{role:'user',content:'只回复两个汉字：收到'}],stream:false}),signal:AbortSignal.timeout(190000)});
 const result=await reply.json();assert.equal(reply.status,200,JSON.stringify(result));assert.match(result.choices[0].message.content,/收到/);console.log('Verified bridge reply:',result.choices[0].message.content);
}finally{await bridge.close();console.log('Isolated test runtime and gateway stopped');}
