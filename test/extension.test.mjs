import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
const background = await readFile(new URL('../extension/background.js',import.meta.url),'utf8');
const content = await readFile(new URL('../extension/content.js',import.meta.url),'utf8');
const flush = async () => { for(let i=0;i<80;i++) await Promise.resolve(); };
const popup = {id:'fixture',url:'safari-web-extension://fixture/popup.html'};
function deferred() { let resolve; const promise=new Promise(r=>resolve=r); return {promise,resolve}; }
async function harness(options={}) {
 let listener, removed, updated, interval, nativeMessage, nativeDisconnected; const sent = [], requests = [], nativeCalls = [], injections = [], permissionChecks = [];
 const stored = options.stored || {};
 const tab = {id:7,url:'https://example.test/form',title:'Synthetic fixture',incognito:false,status:'complete'};
 const tabs = options.tabs || [tab];
 let commands=[], documentId='doc-1', holdFetch=null, holdResult=null, now=1000000, readyState=options.ready || 'complete', pageURL=null;
 const eventListeners={}, counts={queries:0};
 const events = name => ({addListener(fn){if(name)eventListeners[name]=fn;}});
 const browser = {
  runtime:{id:'fixture',getURL:path=>'safari-web-extension://fixture/'+path,onMessage:{addListener:f=>listener=f},onStartup:events(),onInstalled:events(),connectNative:()=>({onMessage:{addListener:f=>nativeMessage=f},onDisconnect:{addListener:f=>nativeDisconnected=f},disconnect:()=>nativeDisconnected?.()}),sendNativeMessage:async(app,msg)=>{nativeCalls.push({app,msg});return options.nativeReply || {ok:true,version:1,token:'a'.repeat(64),port:19447};}},
  storage:{local:{get:async defaults=>({...defaults,...stored}),set:async value=>Object.assign(stored,value)}},
  permissions:{contains:async({origins})=>{permissionChecks.push(...origins);return options.permissionCheck ? options.permissionCheck(origins) : !origins.some(origin=>origin.startsWith('https://denied.test'));},onRemoved:events(),onAdded:events()},
  tabs:{onCreated:events('created'),onActivated:events(),onRemoved:{addListener:f=>removed=f},onUpdated:{addListener:f=>updated=f},get:async id=>({...tabs.find(t=>t.id===id)}),query:async()=>{counts.queries++;return tabs.map(t=>({...t}));},update:async(id,{url})=>{tab.url=url;tab.status='loading';updated(id,{url,status:'loading'});},sendMessage:async(id,msg)=>{sent.push(msg);if(msg.kind==='identify')return documentId;if(msg.kind==='state')return {url:pageURL ?? tabs.find(t=>t.id===id).url,ready:readyState}; if(holdResult){const gate=holdResult;holdResult=null;await gate.promise;}return {text:'Fixture'};}},
  scripting:{executeScript:async options=>{injections.push(options);}}
 };
 class Clock extends Date {static now(){return now;}}
 vm.runInNewContext(background,{browser,URL,AbortController,Date:Clock,crypto:{randomUUID},setTimeout,clearTimeout,setInterval:f=>interval=f,btoa,Uint8Array,fetch:async(url,init)=>{
  if(options.fetchOverride){const overridden=await options.fetchOverride(url,init);if(overridden)return overridden;}
  requests.push({url,...JSON.parse(init.body)});const batch=commands;commands=[];
  if(holdFetch){const gate=holdFetch;holdFetch=null;await gate.promise;}
  return {ok:true,json:async()=>({commands:batch})};
 }});
 await flush();
 return {tab,tabs,sent,requests,stored,nativeCalls,injections,counts,permissionChecks,
  advance:ms=>{now+=ms;},
  updated:(id,change)=>updated(id,change),
  create:async newTab=>{tabs.push(newTab);eventListeners.created(newTab);await flush();},
  send:(msg,sender=popup)=>listener(msg,sender),
  tick:async()=>{interval();await flush();},
  load:async({document,url,ready})=>{tab.status='loading';updated(7,{status:'loading',...(url?{url}:{})});if(url)tab.url=url;pageURL=null;await flush();if(document)documentId=document;readyState=ready;await flush();},
  page:({document,url,ready})=>{if(document)documentId=document;if(url!==undefined)pageURL=url;if(ready)readyState=ready;},
  complete:async()=>{tab.status='complete';readyState='complete';pageURL=null;updated(7,{status:'complete'});await flush();},
  navigate:async()=>{tab.status='loading';updated(7,{status:'loading'});await flush();documentId='doc-2';tab.status='complete';updated(7,{status:'complete'});await flush();},
  commands:c=>{commands=c.map(command=>({...command,grantId:command.grantId ?? requests.at(-1)?.tabs.find(t=>t.id===command.args.tabId)?.grantId}));},
  holdFetch:()=>{const gate=deferred();holdFetch=gate;return gate;},
  holdResult:()=>{const gate=deferred();holdResult=gate;return gate;},
  wake:async message=>{nativeMessage?.(message);await flush();}
 };
}
test('normal permitted tabs appear automatically; no page can pair or change access',async()=>{
 const h=await harness();
 assert.equal(h.requests.at(-1).tabs[0].id,7);
 assert.deepEqual(JSON.parse(JSON.stringify(h.nativeCalls[0])),{app:'app.stonehub.safari-agent',msg:{kind:'connection',version:1}});
 assert.equal((await h.send({kind:'status'})).available,1);
 await assert.rejects(h.send({kind:'stop'},{...popup,tab:{id:7}}),/Popup/);
 await assert.rejects(h.send({kind:'resume'},{id:'other',url:popup.url}),/Popup/);
 await assert.rejects(h.send({kind:'pair',token:'bad',port:1234}),/Unsupported/);
 assert.ok(h.requests.every(r=>r.url==='http://127.0.0.1:19447/sync'));
 assert.ok(!JSON.stringify(h.stored).includes('aaaa'), 'never persist native credentials');
});
test('custom-port tabs use Safari-compatible host patterns without changing their document URL',async()=>{
 const url='http://127.0.0.1:19448/form.html';
 const h=await harness({tabs:[{id:7,url,incognito:false,status:'complete'}],permissionCheck:origins=>origins.every(pattern=>pattern==='http://127.0.0.1/*')});
 assert.equal(h.requests.at(-1).tabs[0].url,url);
 assert.ok(h.permissionChecks.length>0);
 assert.ok(h.permissionChecks.every(pattern=>pattern==='http://127.0.0.1/*'));
});
test('idle syncs reuse discovery for five seconds but new tabs and navigation refresh immediately',async()=>{
 const h=await harness();
 const initialQueries=h.counts.queries;
 const initialIdentify=h.sent.filter(message=>message.kind==='identify').length;
 for(let i=0;i<5;i++){h.advance(700);await h.tick();}
 assert.equal(h.counts.queries,initialQueries,'idle polling does not repeatedly enumerate tabs');
 assert.equal(h.sent.filter(message=>message.kind==='identify').length,initialIdentify,'idle polling avoids per-tab IPC');
 h.advance(1500);await h.tick();
 assert.equal(h.counts.queries,initialQueries+1,'cache expires at five seconds');
 const afterExpiry=h.counts.queries;
 await h.create({id:8,url:'https://example.test/new',title:'New fictional tab',incognito:false,status:'complete'});
 assert.ok(h.counts.queries>afterExpiry,'tab lifecycle invalidates the fresh cache');
 assert.deepEqual(h.requests.at(-1).tabs.map(tab=>tab.id),[7,8]);
 const old=h.requests.at(-1).tabs.find(tab=>tab.id===7).grantId;
 await h.navigate();
 assert.notEqual(h.requests.at(-1).tabs.find(tab=>tab.id===7).grantId,old,'navigation refreshes nonce without a clock advance');
});
test('private, denied-host and non-HTTP tabs never appear or receive injection; loading tabs wait for their document',async()=>{
 const tabs=[
  {id:1,url:'https://allowed.test/',incognito:false},
  {id:2,url:'https://private.test/',incognito:true},
  {id:3,url:'https://denied.test/',incognito:false},
  {id:4,url:'file:///private/fixture',incognito:false},
  {id:5,url:'https://unknown-window.test/'},
  {id:6,url:'https://loading.test/',incognito:false,status:'loading'}
 ];
 const h=await harness({tabs,ready:'loading'});
 h.advance(6000);await h.tick();
 assert.deepEqual(h.requests.at(-1).tabs.map(t=>t.id),[1]);
 assert.deepEqual([...new Set(h.injections.map(x=>x.target.tabId))],[1,6]);
 // Each exclusion is counted by reason, and no URL or title travels with the counts.
 assert.deepEqual(h.requests.at(-1).diagnostics,{open:6,private:1,unknownWindow:1,notWeb:1,noAccess:1,unreadable:0,loading:1,available:1});
});
test('a navigating tab returns as soon as its new document has parsed, not at the load event',async()=>{
 const h=await harness();const old=h.requests.at(-1).tabs[0].grantId;
 await h.load({url:'https://example.test/next',ready:'loading'});
 assert.deepEqual(h.requests.at(-1).tabs,[],'outgoing or unparsed documents are not granted');
 h.page({url:'https://example.test/form',ready:'complete'});await h.tick();
 assert.deepEqual(h.requests.at(-1).tabs,[],'the old document never binds to the new URL');
 h.page({document:'doc-2',url:null,ready:'interactive'});await h.tick();
 const fresh=h.requests.at(-1).tabs[0];
 assert.equal(fresh?.url,'https://example.test/next');assert.notEqual(fresh.grantId,old);
 h.commands([{id:'early',name:'read_page',args:{tabId:7}}]);await h.tick();
 assert.equal(h.sent.at(-1).document,'doc-2','commands work while the page is still loading');
 await h.complete();
 assert.equal(h.requests.at(-1).tabs[0].grantId,fresh.grantId,'load completion keeps the same document grant');
});
test('a history-API URL change while loading keeps the new document granted',async()=>{
 const h=await harness();
 await h.load({url:'https://example.test/next',document:'doc-2',ready:'interactive'});await h.tick();
 const granted=h.requests.at(-1).tabs[0];assert.equal(granted?.url,'https://example.test/next');
 h.tab.url='https://example.test/next?x=1';h.page({url:'https://example.test/next?x=1'});
 h.updated(7,{url:h.tab.url});await h.tick();
 assert.equal(h.requests.at(-1).tabs[0]?.url,'https://example.test/next?x=1');
});
test('reloading the same URL never re-grants the outgoing document',async()=>{
 const h=await harness();
 await h.load({ready:'complete'});
 for(let i=0;i<3;i++){await h.tick();}
 assert.deepEqual(h.requests.at(-1).tabs,[],'old document still answering during reload');
 h.page({document:'doc-2',ready:'interactive'});await h.tick();
 assert.equal(h.requests.at(-1).tabs[0]?.id,7);
 h.commands([{id:'fresh',name:'read_page',args:{tabId:7}}]);await h.tick();
 assert.equal(h.sent.at(-1).document,'doc-2');
});
test('navigation automatically discovers fresh document access and rejects old commands',async()=>{
 const h=await harness(); const old=h.requests.at(-1).tabs[0].grantId;
 await h.navigate();const fresh=h.requests.at(-1).tabs[0].grantId;
 assert.notEqual(fresh,old);
 h.commands([{id:'stale',name:'click',grantId:old,args:{tabId:7,handle:'old'}}]);await h.tick();
 assert.equal(h.sent.filter(m=>m.kind==='agent-command').length,0);
 h.commands([{id:'fresh',name:'read_page',args:{tabId:7}}]);await h.tick();
 assert.equal(h.sent.at(-1).document,'doc-2');
 const seq=h.requests.map(r=>r.sequence);assert.equal(new Set(seq).size,seq.length);
 assert.ok(seq.every((n,i)=>i===0 || n>seq[i-1]));
 assert.equal(new Set(h.requests.map(r=>r.connectionId)).size,1);
});
test('Stop persists, sends empty access and requires explicit Resume after restart',async()=>{
 const h=await harness();await h.send({kind:'stop'});
 assert.equal(h.stored.agentStopped,true);
 assert.equal((await h.send({kind:'status'})).available,0);
 assert.deepEqual(h.requests.at(-1).tabs,[]);
 await h.tick();assert.deepEqual(h.requests.at(-1).tabs,[]);
 const restarted=await harness({stored:h.stored});
 assert.equal(restarted.nativeCalls.length,0);
 assert.equal((await restarted.send({kind:'status'})).stopped,true);
 await restarted.send({kind:'resume'});
 assert.equal((await restarted.send({kind:'status'})).available,1);
 assert.equal(restarted.stored.agentStopped,false);
});
test('Stop supersedes an in-flight bridge response before command dispatch',async()=>{
 const h=await harness();const gate=h.holdFetch();
 h.commands([{id:'pending',name:'click',args:{tabId:7,handle:'fixture'}}]);
 const tick=h.tick();await flush();
 await h.send({kind:'stop'});gate.resolve();await tick;await flush();
 assert.equal(h.sent.filter(m=>m.kind==='agent-command').length,0);
 assert.deepEqual(h.requests.at(-1).tabs,[]);
});
test('Stop discards an already-dispatched result and Resume rotates access',async()=>{
 const h=await harness();const old=h.requests.at(-1).tabs[0].grantId;const gate=h.holdResult();
 h.commands([{id:'pending',name:'read_page',args:{tabId:7}}]);const tick=h.tick();await flush();
 await h.send({kind:'stop'});gate.resolve();await tick;await flush();
 assert.ok(h.requests.every(r=>!r.results.some(result=>result.id==='pending')));
 await h.send({kind:'resume'});assert.notEqual(h.requests.at(-1).tabs[0].grantId,old);
 h.commands([{id:'old',name:'click',grantId:old,args:{tabId:7,handle:'fixture'}}]);await h.tick();
 assert.equal(h.sent.filter(m=>m.kind==='agent-command').length,1,'no second dispatch under stopped session');
});
test('bad native descriptor never chooses an arbitrary bridge origin or exposes tabs',async()=>{
 const h=await harness({nativeReply:{ok:true,version:1,host:'https://evil.test',port:80,token:'a'.repeat(64)}});
 assert.equal(h.requests.length,0);assert.equal(h.injections.length,0);
 assert.equal((await h.send({kind:'status'})).available,0);
});
test('native wake reconnects through private bootstrap; messages cannot supply credentials or resume Stop',async()=>{
 const h=await harness(); const calls=h.nativeCalls.length;
 await h.wake({name:'bridge-wake',userInfo:{kind:'wake',version:1}});
 assert.equal(h.nativeCalls.length,calls+1);
 await h.wake({kind:'pair',version:1,token:'b'.repeat(64),port:9999});
 assert.ok(h.requests.every(r=>r.url==='http://127.0.0.1:19447/sync'));
 await h.send({kind:'stop'}); const stoppedCalls=h.nativeCalls.length;
 await h.wake({kind:'wake',version:1});
 assert.equal(h.nativeCalls.length,stoppedCalls);
 assert.equal((await h.send({kind:'status'})).stopped,true);
});
test('navigation refuses unsafe schemes and hosts without browser permission',async()=>{
 const h=await harness();
 for(const url of ['javascript:alert(1)','https://denied.test/next']){
  h.commands([{id:'bad',name:'navigate',args:{tabId:7,url}}]);await h.tick();
  assert.equal(h.tab.url,'https://example.test/form');
 }
});
test('content uses document-bound actual DOM nodes; stale documents/nodes and password edits rejected', async () => {
 let listener; const node={tagName:'INPUT',type:'text',isConnected:true,disabled:false,innerText:'',getClientRects:()=>[{}],getAttribute:()=>null};
 const doc={title:'Fixture',body:{innerText:'Synthetic page'},querySelectorAll:()=>[node]};
 const context={crypto:{randomUUID},browser:{runtime:{onMessage:{addListener:f=>listener=f}}},document:doc,location:{href:'https://example.test'},getComputedStyle:()=>({visibility:'visible'})};
 vm.runInNewContext(content,context);
 const id=await listener({kind:'identify'});
 const command=(name,args,document=id)=>listener({kind:'agent-command',document,command:{name,args}});
 await assert.rejects(command('read_page',{},'old-document'),/Document changed/);
 const page=await command('read_page',{});const handle=page.elements[0].handle;
 assert.equal((await command('read_page',{})).elements[0].handle,handle);
 node.type='password';await assert.rejects(command('type',{handle,text:'secret'}),/cannot be edited/);
 node.isConnected=false;await assert.rejects(command('click',{handle}),/Stale/);
});

test('content lists contenteditable roots and hidden file inputs, handles rich paste and plain fallbacks', async () => {
 let listener;
 const events = [];
 const makeNode = (props) => ({
  isConnected:true, disabled:false, innerText:'', textContent:'',
  getClientRects:()=>[{}],
  getAttribute(k){return this.attrs?.[k] ?? null;},
  focus(){this.focused=true;},
  scrollIntoView(){},
  dispatchEvent(ev){events.push({node:this,ev}); if(this.onEvent) this.onEvent(ev); return !ev.defaultPrevented;},
  ...props
 });
 const rich = makeNode({
  tagName:'DIV', isContentEditable:true, attrs:{role:'textbox','aria-label':'Post text','data-placeholder':'What is happening?'},
  onEvent(ev){
   if(ev.type==='paste'){
    ev.preventDefault();
    const t = ev.clipboardData.getData('text/plain');
    this.pasted = t;
    if (this.rejectPaste) { this.innerHTML = `<div class="rejected">${this.innerHTML || ''}</div>`; return; }
    const next = lastRange?.collapsed ? (this.innerText || this.textContent || '') + t : t;
    // Mirror block-rendering editors (Draft.js/Lexical/composer fixture) where
    // divs concatenate in textContent while innerText preserves newlines.
    this.innerText = next;
    this.textContent = next.replace(/\n/g, '');
    this.innerHTML = next.split('\n').map(line => `<div>${line}</div>`).join('');
   }
   if(ev.type==='beforeinput' && ev.inputType==='deleteContentBackward'){
    ev.preventDefault();
    if (!this.rejectClear) { this.textContent = ''; this.innerText = ''; this.innerHTML = ''; }
   }
  }
 });
 const richChild = makeNode({ tagName:'DIV', isContentEditable:true, parentElement:rich, attrs:{} });
 const plain = makeNode({ tagName:'DIV', isContentEditable:true, attrs:{'data-placeholder':'Notes'} });
 const readonlyEditable = makeNode({ tagName:'DIV', isContentEditable:true, attrs:{'aria-readonly':'true','aria-label':'Locked'} });
 const hiddenFile = makeNode({
  tagName:'INPUT', type:'file', accept:'video/mp4,image/png', multiple:true,
  getClientRects:()=>[], attrs:{}
 });
 const singleFile = makeNode({
  tagName:'INPUT', type:'file', accept:'.txt', multiple:false, attrs:{}
 });
  const secret = makeNode({ tagName:'INPUT', type:'password', isContentEditable:true, attrs:{'aria-label':'Password'} });
  const textInput = makeNode({ tagName:'INPUT', type:'text', value:'Draft', attrs:{'aria-label':'Title'} });
  const selectEl = makeNode({ tagName:'SELECT', options:[{text:'One',value:'1',disabled:false}], attrs:{'aria-label':'Pick'} });
  const nodes = [rich, richChild, plain, readonlyEditable, hiddenFile, singleFile, secret, textInput, selectEl];

  class MockDataTransfer {
   #data = new Map();
   items = { list:[], add(f){ this.list.push(f); } };
   setData(k,v){ this.#data.set(k,v); }
   getData(k){ return this.#data.get(k) || ''; }
   get files(){ return this.items.list; }
  }
  class MockClipboardEvent extends Event {
   constructor(type, init={}){ super(type, init); this.clipboardData = init.clipboardData || null; }
  }
  class MockInputEvent extends Event {
   constructor(type, init={}){ super(type, init); this.inputType = init.inputType; this.data = init.data; }
  }
  let execInsertCalls = [], lastRange = null;
  const doc = {
   title:'Composer', body:{innerText:'Composer page'},
   createRange: () => ({
    collapsed: false,
    selectNodeContents(node){ this.node = node; this.collapsed = false; },
    collapse(toStart){ this.collapsed = true; this.toStart = toStart; }
   }),
   dispatchEvent(){},
   querySelectorAll: selector => {
    if (selector === '#media-upload') return [hiddenFile];
    if (selector === '#single-upload') return [singleFile];
    if (selector === '#secret') return [secret];
    return nodes;
   },
   execCommand: (cmd, _, val) => {
    if (cmd === 'insertText' && plain.focused) {
     execInsertCalls.push({val, collapsed: lastRange?.collapsed});
     plain.textContent = lastRange?.collapsed ? (plain.textContent || '') + val : val;
     return true;
    }
    return false;
   }
  };
  class MockHTMLInputElement { set value(v){ this._v = v; } get value(){ return this._v ?? ''; } }
  Object.defineProperty(textInput, 'value', { get(){ return this._v ?? 'Draft'; }, set(v){ this._v = v; }, configurable:true });
  const context = {
   crypto:{randomUUID}, atob, Uint8Array, File, Event, HTMLInputElement: MockHTMLInputElement,
   DataTransfer: MockDataTransfer, ClipboardEvent: MockClipboardEvent, InputEvent: MockInputEvent,
   getSelection: () => ({ removeAllRanges(){}, addRange(r){ lastRange = r; } }),
   setTimeout, clearTimeout,
   browser:{runtime:{onMessage:{addListener:f=>listener=f}}},
   document:doc, location:{href:'https://x.test/compose'},
   getComputedStyle:()=>({visibility:'visible'})
  };
  vm.runInNewContext(content,context);
  const id = await listener({kind:'identify'});
  const command = (name,args,document=id) => listener({kind:'agent-command',document,command:{name,args}});

  const page = await command('read_page',{});
  assert.equal(page.elements.filter(e => e.contentEditable).length, 3);
  const richEntry = page.elements.find(e => e.label === 'Post text');
  const plainEntry = page.elements.find(e => e.label === 'Notes');
  const readonlyEntry = page.elements.find(e => e.label === 'Locked');
  const hiddenFileEntry = page.elements.find(e => e.type === 'file' && e.multiple);
  const singleFileEntry = page.elements.find(e => e.type === 'file' && !e.multiple);
  const secretEntry = page.elements.find(e => e.type === 'password');
  const titleEntry = page.elements.find(e => e.label === 'Title');
  const pickEntry = page.elements.find(e => e.label === 'Pick');
  assert.ok(richEntry?.contentEditable);
  assert.ok(plainEntry?.contentEditable);
  assert.equal(hiddenFileEntry?.hidden, true);
  assert.equal(hiddenFileEntry?.accept, 'video/mp4,image/png');

  await command('type',{handle:richEntry.handle,text:'AB'});
  assert.equal(rich.innerText, 'AB');
  // Replacing "AB" with "A\nB" keeps textContent === "AB" in block-rendering editors,
  // but innerText and innerHTML change so the edit must succeed.
  await command('type',{handle:richEntry.handle,text:'A\nB'});
  assert.equal(rich.innerText, 'A\nB');
  assert.equal(rich.textContent, 'AB');
  assert.equal(lastRange.collapsed, false);
  assert.equal(execInsertCalls.length, 0);

  await command('append_text',{handle:richEntry.handle,text:' #launch'});
  assert.equal(lastRange.collapsed, true);
  assert.equal(lastRange.toStart, false);
  assert.equal(rich.innerText, 'A\nB #launch');

  // Paste rejection by editor must fail even if markup changes (e.g. CSS class)
  // or flattened textContent happens to match the requested text ("A\nB" -> "AB").
  rich.rejectPaste = true;
  await assert.rejects(command('type',{handle:richEntry.handle,text:'XYZ'}),/did not accept/);
  rich.rejectPaste = false;
  await command('type',{handle:richEntry.handle,text:'A\nB'});
  rich.rejectPaste = true;
  await assert.rejects(command('type',{handle:richEntry.handle,text:'AB'}),/did not accept/);
  rich.rejectPaste = false;

  // Managed clear via beforeinput clears state; ignored clear fails.
  rich.rejectClear = true;
  await assert.rejects(command('type',{handle:richEntry.handle,text:''}),/did not accept/);
  rich.rejectClear = false;
  await command('type',{handle:richEntry.handle,text:''});
  assert.equal(rich.textContent, '');
  await command('append_text',{handle:richEntry.handle,text:'Fresh draft'});
  assert.equal(rich.textContent, 'Fresh draft');

  await command('type',{handle:plainEntry.handle,text:'Plain note'});
  assert.equal(plain.textContent, 'Plain note');
  await command('append_text',{handle:plainEntry.handle,text:' + extra'});
  assert.equal(plain.textContent, 'Plain note + extra');

  await command('append_text',{handle:titleEntry.handle,text:' v2'});
  assert.equal(textInput.value, 'Draft v2');
  await assert.rejects(command('append_text',{handle:pickEntry.handle,text:'One'}),/not supported on <select>/);

 await assert.rejects(command('type',{handle:readonlyEntry.handle,text:'nope'}),/cannot be edited/);
 await assert.rejects(command('type',{handle:secretEntry.handle,text:'nope'}),/cannot be edited/);
 await assert.rejects(command('type',{handle:singleFileEntry.handle,text:'/etc/passwd'}),/cannot be edited/);

 assert.deepEqual(JSON.parse(JSON.stringify(await command('inspect_file_input',{handle:hiddenFileEntry.handle,fileCount:2}))),{ok:true,multiple:true,accept:'video/mp4,image/png'});
 assert.equal((await command('inspect_file_input',{handle:singleFileEntry.handle,fileCount:2})).ok,false);
 assert.equal((await command('inspect_file_input',{handle:secretEntry.handle,fileCount:1})).ok,false);

 const payload = Buffer.from('0123456789abcdef'.repeat(40));
 const part1 = payload.subarray(0, 300).toString('base64');
 const part2 = payload.subarray(300).toString('base64');
 await listener({kind:'agent-upload-begin',document:id,transferId:'t1',target:{handle:hiddenFileEntry.handle},files:[{name:'clip.mp4',mimeType:'video/mp4',size:payload.length,lastModified:1700000000000,totalChunks:2}]});
 await listener({kind:'agent-upload-chunk',document:id,transferId:'t1',fileIndex:0,chunkIndex:0,data:part1});
 await listener({kind:'agent-upload-chunk',document:id,transferId:'t1',fileIndex:0,chunkIndex:1,data:part2});
 const commit = await listener({kind:'agent-upload-commit',document:id,transferId:'t1'});
 assert.deepEqual(JSON.parse(JSON.stringify(commit)),{uploaded:true,files:[{name:'clip.mp4',size:payload.length,mimeType:'video/mp4'}]});
 assert.equal(hiddenFile.files.length, 1);
 assert.equal(hiddenFile.files[0].name, 'clip.mp4');
 assert.equal(hiddenFile.files[0].type, 'video/mp4');
 assert.deepEqual(Buffer.from(await hiddenFile.files[0].arrayBuffer()), payload);
 const fileEvents = events.filter(x => x.node === hiddenFile).map(x => x.ev.type);
 assert.deepEqual(fileEvents, ['input', 'change']);
});

test('background chunks large approved uploads from /upload to content script and aborts on Stop', async () => {
 const large = Buffer.alloc(600 * 1024, 0x42);
 let uploadFetches = 0;
 const h = await harness({
  fetchOverride: async (url, init) => {
   if (url.endsWith('/upload')) {
    uploadFetches++;
    assert.equal(JSON.parse(init.body).uploadId, 'f'.repeat(64));
    return { ok: true, arrayBuffer: async () => large.buffer.slice(large.byteOffset, large.byteOffset + large.byteLength) };
   }
   return null;
  }
 });
 h.commands([{
  id: 'up-1',
  name: 'upload_file',
  args: {
   tabId: 7,
   selector: '#media-upload',
   files: [{ uploadId: 'f'.repeat(64), name: 'clip.mp4', mimeType: 'video/mp4', size: large.length, lastModified: 1700000000000 }]
  }
 }]);
 await h.tick();
 assert.equal(uploadFetches, 1);
 const kinds = h.sent.filter(m => m.kind.startsWith('agent-upload-')).map(m => m.kind);
 assert.deepEqual(kinds, ['agent-upload-begin', 'agent-upload-chunk', 'agent-upload-chunk', 'agent-upload-commit']);
 const chunks = h.sent.filter(m => m.kind === 'agent-upload-chunk').map(m => Buffer.from(m.data, 'base64'));
 assert.deepEqual(Buffer.concat(chunks), large);

 // Pressing Stop during body consumption (arrayBuffer) aborts the upload signal and sends agent-upload-abort.
 const gate = deferred();
 let uploadSignal = null;
 const h2 = await harness({
  fetchOverride: async (url, init) => {
   if (url.endsWith('/upload')) {
    uploadSignal = init.signal;
    return { ok: true, arrayBuffer: async () => { await gate.promise; return large.buffer.slice(large.byteOffset, large.byteOffset + large.byteLength); } };
   }
   return null;
  }
 });
 h2.commands([{
  id: 'up-2',
  name: 'upload_file',
  args: {
   tabId: 7,
   selector: '#media-upload',
   files: [{ uploadId: 'e'.repeat(64), name: 'clip.mp4', mimeType: 'video/mp4', size: large.length, lastModified: 1700000000000 }]
  }
 }]);
 const running = h2.tick();
 await flush();
 await h2.send({ kind: 'stop' });
 assert.equal(uploadSignal?.aborted, true, 'Stop aborts the in-flight upload body read');
 gate.resolve();
 await running;
 await flush();
 assert.ok(h2.sent.some(m => m.kind === 'agent-upload-abort'));
 assert.equal(h2.sent.filter(m => m.kind === 'agent-upload-commit').length, 0);
});
