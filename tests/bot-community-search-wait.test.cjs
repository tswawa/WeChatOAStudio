const {test}=require('node:test')
const assert=require('node:assert/strict')
const {createNativeSearch}=require('../electron/ops/native-search.cjs')
const {createSearchRouter}=require('../electron/ops/search.cjs')
const formats=['chat-completions','responses','anthropic','gemini']
const source={title:'Synthetic search result',url:'https://fixtures.example/search'}
function clientFor(format,invoke){
 const result=()=>format==='anthropic'?{stop_reason:'end_turn',content:[{type:'server_tool_use',name:'web_search'},{type:'web_search_tool_result',content:[{type:'web_search_result',...source}]}]}:format==='gemini'?{candidates:[{finishReason:'STOP',content:{parts:[{text:'Actual fixture search.'}]},groundingMetadata:{webSearchQueries:['fixture'],groundingChunks:[{web:{title:source.title,uri:source.url}}]}}]}:null
 if(format==='anthropic')return{messages:{create:async(_input,options)=>{await invoke(options.signal);return result()}}}
 if(format==='gemini')return{models:{generateContent:async input=>{await invoke(input.config.abortSignal);return result()}}}
 const stream=async function*(signal){await invoke(signal);if(format==='responses')yield{type:'response.completed',response:{status:'completed',output:[{type:'web_search_call',action:{sources:[source]}},{type:'message',content:[{type:'output_text',text:'Actual fixture search.'}]}]}};else yield{choices:[{index:0,delta:{content:'Actual fixture search.',annotations:[{type:'url_citation',url_citation:source}]},finish_reason:'stop'}]}}
 return format==='responses'?{responses:{create:async(_input,options)=>stream(options.signal)}}:{chat:{completions:{create:async(_input,options)=>stream(options.signal)}}}
}
function fixture(format,invoke){let calls=0;const settings={private:()=>({model:{apiFormat:format,baseUrl:'https://model.invalid/v1',apiKey:'fixture-only',name:'fixture-search',contextWindow:32768}})},native=createNativeSearch({settings,clientFactory:async()=>clientFor(format,async signal=>{calls++;return invoke(signal)})});return{settings,native,calls:()=>calls}}
for(const format of formats){
 test(`community ${format} native search may run past 45 seconds without a host deadline`,async t=>{
  const deadline=t.mock.method(AbortSignal,'timeout',()=>{throw new Error('A search-only timeout must not be installed')});t.mock.timers.enable({apis:['setTimeout','Date'],now:0});let release,started=false
  const f=fixture(format,async()=>{started=true;await new Promise(resolve=>{release=resolve})}),controller=new AbortController(),pending=f.native.search('fixture',{signal:controller.signal});for(let i=0;i<5;i++)await Promise.resolve();assert.equal(started,true);t.mock.timers.tick(120000);assert.equal(controller.signal.aborted,false);release();const result=await pending;assert.equal(result.supported,true);assert.equal(result.results[0].url,source.url);assert.equal(f.calls(),1);assert.equal(deadline.mock.callCount(),0)
 })
 test(`community ${format} manual stop keeps its reason and discards a late successful search`,async()=>{
  let release,ready;const begun=new Promise(resolve=>{ready=resolve}),f=fixture(format,async()=>{ready();await new Promise(resolve=>{release=resolve})}),controller=new AbortController(),reason=new Error('Author stopped this fixture'),pending=f.native.search('fixture',{signal:controller.signal});await begun;controller.abort(reason);release();await assert.rejects(pending,error=>error===reason);assert.equal(f.calls(),1)
 })
 test(`community ${format} already cancelled search never constructs a client`,async()=>{
  const controller=new AbortController(),reason=new Error('Cancelled before dispatch');controller.abort(reason);const f=fixture(format,async()=>{throw new Error('Must not dispatch')});await assert.rejects(f.native.search('fixture',{signal:controller.signal}),error=>error===reason);assert.equal(f.calls(),0)
 })
}

test('community native transport timeout stays a failure, never unsupported or engine fallback',async()=>{
 const f=fixture('responses',async()=>{throw Object.assign(new Error('SDK transport timeout'),{name:'APIConnectionTimeoutError'})});let fallback=0;const router=createSearchRouter({settings:f.settings,native:f.native,network:{},engineWeb:{search:async()=>{fallback++;return{results:[]}}}})
 await assert.rejects(router.web('a',{query:'fixture'}),error=>error.code==='NATIVE_SEARCH_TRANSPORT_TIMEOUT');assert.equal(fallback,0);assert.equal(f.calls(),1)
})
