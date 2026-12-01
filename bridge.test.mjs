import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { decodeCredential, textPrompt } from './bridge.mjs';
function fixture(exp = Math.floor(Date.now()/1000)+600) {
 const token=[Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url'),Buffer.from(JSON.stringify({exp})).toString('base64url'),'test-signature'].join('.');
 const password='test-password',key=crypto.pbkdf2Sync(password,'saltysalt',1003,16,'sha1');
 const cipher=crypto.createCipheriv('aes-128-cbc',key,Buffer.alloc(16,32));
 return {token,password,encrypted:Buffer.concat([Buffer.from('v10'),cipher.update('tenant:'+token),cipher.final()]).toString('base64')};
}
test('Chromium decryption preserves full JWT after tenant prefix',()=>{const f=fixture();assert.equal(decodeCredential(f.encrypted,f.password),f.token);});
test('reject expired token',()=>{const f=fixture(1);assert.throws(()=>decodeCredential(f.encrypted,f.password),/expired/);});
test('wrong key and unsupported encryption fail closed',()=>{const f=fixture();assert.throws(()=>decodeCredential(f.encrypted,'wrong'));assert.throws(()=>decodeCredential(Buffer.from('v20bad').toString('base64'),f.password),/Unsupported/);});
test('text-only transcript preserves roles and content',()=>{const p=textPrompt([{role:'system',content:'Be concise'},{role:'user',content:[{type:'text',text:'hello'}]}]);assert.match(p,/\[system\]\nBe concise/);assert.match(p,/\[user\]\nhello/);});
test('reject tool and image messages rather than silently stripping them',()=>{assert.throws(()=>textPrompt([{role:'tool',content:'x'}]));assert.throws(()=>textPrompt([{role:'assistant',content:'',tool_calls:[{}]}]));assert.throws(()=>textPrompt([{role:'user',content:[{type:'image_url',image_url:{url:'x'}}]}]));assert.throws(()=>textPrompt([]));});
