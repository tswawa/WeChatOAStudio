const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {renderArticle}=require('../electron/ops/content.cjs'),{createChat}=require('../electron/ops/chat.cjs'),{createOpsStore}=require('../electron/ops/store.cjs'),{documentFor,references}=require('../electron/images/article.cjs')
const id='img_11111111-1111-4111-8111-111111111111',asset={id,state:'approved',width:160,height:90,review:{approved:true,description:'Synthetic approved pixels'}}
function resolve(reference){assert.equal(reference,'oa-image:'+id);return asset}
const mixed='## Fixture heading\n\nFirst **actual emphasis** paragraph.\n\n![Approved fixture](oa-image:'+id+')\n<p style="font-size:12px;color:#888">图源：隔离测试夹具</p>\n\nLast paragraph.'

test('community Markdown image plus HTML caption keeps image, heading, emphasis and ordering',async()=>{
 const html=await renderArticle(mixed,[],{resolveImage:resolve}),body=documentFor(html).body;assert.deepEqual(references(html),[id]);assert.equal(body.querySelector('h2').textContent,'Fixture heading');assert.equal(body.querySelector('strong').textContent,'actual emphasis');assert.equal(body.querySelectorAll('img').length,1);assert.ok(body.textContent.includes('图源：隔离测试夹具'));assert.ok(!body.textContent.includes('](oa-image:'));assert.ok(html.indexOf('<img')<html.indexOf('图源：隔离测试夹具'));assert.match(html,/font-size: 12px|font-size:12px/)
})
test('community mixed Markdown keeps tables lists and literal code whitespace',async()=>{
 const html=await renderArticle('| A | B |\n|---|---|\n| one | two |\n\n- First\n- Second\n\n```js\n  const x = 1;\n```\n\n<p>HTML caption</p>'),body=documentFor(html).body;assert.equal(body.querySelectorAll('td').length,2);assert.equal(body.querySelectorAll('li').length,2);assert.equal(body.querySelector('code').textContent,'  const x = 1;\n');assert.ok(body.textContent.includes('HTML caption'))
})
test('community mixed renderer sanitizes executable HTML and style but never guesses image references',async()=>{
 const html=await renderArticle('<p onclick="alert(1)" style="position:fixed;color:#333;background-image:url(https://evil.invalid/image)">Safe</p><script>throw Error("hidden")</script><iframe src="https://evil.invalid/"></iframe>');assert.doesNotMatch(html,/onclick|position:|background-image|<script|<iframe|evil\.invalid|throw Error/);assert.ok(documentFor(html).body.textContent.includes('Safe'));await assert.rejects(renderArticle('![Unknown](https://evil.invalid/image.png)\n<p>Caption</p>',[],{resolveImage:resolve}));await assert.rejects(renderArticle('<img src="https://evil.invalid/image.png">',[],{resolveImage:resolve}))
})
test('community actual Chat proposal preserves approved image with mixed HTML caption without saving',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'community-mixed-chat-')),store=createOpsStore(path.join(directory,'fixture.sqlite3')),settings={private:()=>({model:{baseUrl:'https://model.invalid',apiKey:'fixture-only',name:'synthetic',contextWindow:32768},bot:{memoryEnabled:false}})};let writes=0
 const chat=createChat({store,settings,mp:{},notify(){},getAccount:()=>({name:'Synthetic'}),act:async()=>{writes++;throw new Error('No business write allowed')},images:{resolve:(_account,reference)=>resolve(reference),manifest:(_account,html)=>references(html).map(value=>({id:value})),cover:()=>({assetId:id,url:'mp-ops://app/images/'+id+'.png'})},complete:async()=>({role:'assistant',content:null,tool_calls:[{id:'proposal',type:'function',function:{name:'propose_action',arguments:JSON.stringify({action:'draft.create',title:'Synthetic pending preview',detail:'No persistence to WeChat',payload:JSON.stringify({title:'Fixture article',markdown:mixed,coverImageId:id})})}}]})})
 t.after(async()=>{await chat.close();store.close();fs.rmSync(directory,{recursive:true,force:true})});const result=await chat.send('a',{text:'Create a pending preview only.'}),card=result.messages.find(message=>message.card)?.card;assert.ok(card);assert.equal(card.state,'open');assert.equal(card.payload.title,'Fixture article');assert.deepEqual(references(card.payload.html),[id]);assert.equal(card.payload.cover.assetId,id);assert.equal(card.payload.images.length,1);assert.equal(writes,0)
})
