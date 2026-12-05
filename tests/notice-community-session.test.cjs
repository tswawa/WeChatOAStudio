const {test}=require('node:test')
const assert=require('node:assert/strict')
const path=require('node:path')
const {spawnSync}=require('node:child_process')
const {pathToFileURL}=require('node:url')
for(const failure of ['denied','corrupt'])test(`community browser session remains usable when storage is ${failure}`,()=>{
 const entry=pathToFileURL(path.resolve(__dirname,'../src/store/session.js')).href
 const script=`import assert from 'node:assert/strict';globalThis.window={};globalThis.fetch=()=>{throw Error('Network forbidden')};globalThis.localStorage={getItem(){${failure==='denied'?"throw new Error('Storage denied')":"return '{invalid'"}},setItem(){throw new Error('Storage full')}};const {session,loginAs,logoutCurrent}=await import(${JSON.stringify(entry)});assert.equal(session.loggedIn,false);loginAs('a1','qr');assert.equal(session.loggedIn,true);assert.equal(session.accountId,'a1');await logoutCurrent();assert.equal(session.loggedIn,false);console.log('session-memory-fallback-ok')`
 const result=spawnSync(process.execPath,['--input-type=module','--eval',script],{encoding:'utf8',env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,timeout:10000})
 assert.equal(result.status,0,result.stderr||result.stdout);assert.match(result.stdout,/session-memory-fallback-ok/)
})
