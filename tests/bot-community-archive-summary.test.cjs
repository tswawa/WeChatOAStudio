const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {createOpsStore}=require('../electron/ops/store.cjs'),{createSessions}=require('../electron/bot/sessions.cjs'),{createContext,summaryRecord,signature}=require('../electron/bot/context.cjs'),{readStoredResult}=require('../electron/bot/tool-records.cjs')

for(const legacy of [false,true])test(`community large ${legacy?'legacy complete API':'current tool'} archive summarizes scoped receipts once instead of raw source fragments`,async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'community-archive-summary-')),store=createOpsStore(path.join(directory,'fixture.sqlite3')),sessions=createSessions(store),session=sessions.active('a'),model={apiFormat:'chat-completions',baseUrl:'https://model.invalid',name:'synthetic',apiKey:'fixture',contextWindow:32768},settings={private:()=>({model,bot:{memoryEnabled:false}})}
 t.after(()=>{store.close();fs.rmSync(directory,{recursive:true,force:true})})
 const args={kind:'source_content',urls:['https://fixtures.example/large.md']},body='Complete archived source, not repeatedly summarized. '.repeat(7000)+'EXACT-TAIL',result={items:[{url:args.urls[0],content:body,images:[]}],failures:[]},raw=JSON.stringify(result),id='source-call',author=store.message('a',{role:'user',sessionId:session.id,text:'Keep my current request and use the archived source.'})
 const exchange={requestId:id,name:'read_workspace',arguments:args,rawArguments:JSON.stringify(args),result:raw,state:'done'}
 const archived=store.message('a',{role:'bot',state:'done',protocol:signature(model),sessionId:session.id,activity:[{id,name:'read_workspace',state:'done',arguments:exchange.rawArguments,result:raw.slice(0,4000)}],...(legacy?{}:{toolExchanges:[exchange]}),apiMessages:[{role:'assistant',content:null,tool_calls:[{id,type:'function',function:{name:'read_workspace',arguments:exchange.rawArguments}}]},{role:'tool',tool_call_id:id,content:raw}]})
 let calls=0,summaryInput=''
 const context=createContext({sessions,memory:{},settings,complete:async(_settings,messages)=>{calls++;summaryInput+=messages[1].content;assert.ok(messages[1].content.length<12000);return{content:`Current task preserved. Source is saved in ${archived.id}, call ${id}; read stored_result /items/0/content as needed.`}}})
 const projected=summaryRecord(archived);assert.ok(JSON.stringify(projected).length<7000);const ref=JSON.parse(projected.tools[0].result).storedResult;assert.equal(ref.messageId,archived.id);assert.equal(ref.requestId,id)
 const prepared=await context.prepare('a',session.id,{system:'System rules.',tools:[],currentMessageId:author.id})
 assert.equal(calls,1);assert.ok(!summaryInput.includes('recordFragment'));assert.equal(prepared.messages.find(message=>message.role==='user').content,author.text);assert.equal(store.get('messages','a',archived.id).apiMessages[1].content,raw);if(!legacy)assert.equal(store.get('messages','a',archived.id).toolExchanges[0].result,raw)
 assert.equal(readStoredResult(store,'a',session.id,{...ref,pointer:'/items/0/content',offset:body.length-10,length:20}).text,'EXACT-TAIL')
})

test('community large saved tool arguments retain their own full wire reference during summarization',t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'community-summary-args-')),store=createOpsStore(path.join(directory,'fixture.sqlite3'));t.after(()=>{store.close();fs.rmSync(directory,{recursive:true,force:true})})
 const args={payload:'Complete article parameter. '.repeat(5000)},rawArguments=JSON.stringify(args),message=store.message('a',{role:'bot',state:'done',sessionId:'s',toolExchanges:[{requestId:'proposal',name:'propose_action',arguments:args,rawArguments,result:'{"pendingConfirmation":true,"messageId":"card-actual"}',state:'done'}]})
 const tool=summaryRecord(message).tools[0];assert.ok(JSON.stringify(tool).length<9000);assert.equal(tool.arguments.storedResult.part,'arguments');assert.equal(readStoredResult(store,'a','s',tool.arguments.storedResult).text,rawArguments.slice(0,12000));assert.equal(tool.result,'{"pendingConfirmation":true,"messageId":"card-actual"}')
})
