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
 let listener, removed, updated, nativeMessage, nativeDisconnected, intervalCalls = 0, nextTimerId = 1, nativeConnectCalls = 0;
 const sent = [], requests = [], pollRequests = [], nativeCalls = [], injections = [], permissionChecks = [];
 const timers = new Map();
 const stored = options.stored || {};
 const tab = {id:7,url:'https://example.test/form',title:'Synthetic fixture',incognito:false,status:'complete'};
 const tabs = options.tabs || [tab];
 let queuedPollPayloads=[], documentId='doc-1', holdSync=null, holdPoll=null, holdResult=null, now=1000000, readyState=options.ready || 'complete', pageURL=null;
 let activePoll = null;
 const eventListeners={}, counts={queries:0};
 const events = name => ({addListener(fn){if(name)eventListeners[name]=fn;}});
 const alarms = { created: [], cleared: [], create(name, info){ this.created.push({name, info}); }, clear: async name => { this.cleared.push(name); }, onAlarm: events('alarm') };
 const scheduleTimer = (fn, ms) => {
  const id = nextTimerId++;
  timers.set(id, {fn, at: now + (Number(ms) || 0), ms: Number(ms) || 0});
  return id;
 };
 const cancelTimer = id => { timers.delete(id); };
 const resolvePollWith = payload => {
  if (activePoll) {
   const waiter = activePoll;
   activePoll = null;
   waiter.resolve(payload);
   return true;
  }
  queuedPollPayloads.push(payload);
  return false;
 };
 const storageGate = options.deferStorage ? deferred() : null;
 const browser = {
  runtime:{
   id:'fixture',
   getURL:path=>'safari-web-extension://fixture/'+path,
   onMessage:{addListener:f=>listener=f},
   onStartup:events('startup'),
   onInstalled:events('installed'),
   connectNative:()=>{nativeConnectCalls++;return {
    onMessage:{addListener:f=>nativeMessage=f},
    onDisconnect:{addListener:f=>nativeDisconnected=f},
    disconnect:()=>nativeDisconnected?.()
   };},
   sendNativeMessage:async(app,msg)=>{
    nativeCalls.push({app,msg});
    return typeof options.nativeReply === 'function'
     ? options.nativeReply(msg)
     : (options.nativeReply || {ok:true,version:1,token:'a'.repeat(64),port:19447});
   }
  },
  storage:{local:{get:async defaults=>{if(storageGate)await storageGate.promise;return {...defaults,...stored};},set:async value=>Object.assign(stored,value)}},
  permissions:{contains:async({origins})=>{permissionChecks.push(...origins);return options.permissionCheck ? options.permissionCheck(origins) : !origins.some(origin=>origin.startsWith('https://denied.test'));},onRemoved:events('permRemoved'),onAdded:events('permAdded')},
  tabs:{onCreated:events('created'),onActivated:events('activated'),onRemoved:{addListener:f=>removed=f},onUpdated:{addListener:f=>updated=f},get:async id=>({...tabs.find(t=>t.id===id)}),query:async()=>{counts.queries++;if(options.onQuery)return options.onQuery(tabs);return tabs.map(t=>({...t}));},update:async(id,{url})=>{const t=tabs.find(x=>x.id===id)||tab;t.url=url;t.status='loading';if(!options.delayUpdateEvent)updated(id,{url,status:'loading'});},sendMessage:async(id,msg)=>{sent.push(msg);if(msg.kind==='identify')return documentId;if(msg.kind==='state')return {url:pageURL ?? tabs.find(t=>t.id===id).url,ready:readyState}; if(holdResult){const gate=holdResult;holdResult=null;await gate.promise;}return {text:'Fixture'};}},
  windows:{onFocusChanged:events('focusChanged')},
  alarms,
  scripting:{executeScript:async opts=>{injections.push(opts);if(options.onExecuteScript)await options.onExecuteScript(opts);}}
 };
 class Clock extends Date {static now(){return now;}}
 vm.runInNewContext(background,{browser,URL,AbortController,Date:Clock,crypto:{randomUUID},setTimeout:scheduleTimer,clearTimeout:cancelTimer,setInterval:()=>{intervalCalls++;return 0;},btoa,Uint8Array,fetch:async(url,init)=>{
  if(options.fetchOverride){const overridden=await options.fetchOverride(url,init);if(overridden)return overridden;}
  const parsed = JSON.parse(init.body);
  if (url.endsWith('/poll')) {
   pollRequests.push({url,...parsed,signal:init.signal});
   if (queuedPollPayloads.length > 0) {
    const payload = queuedPollPayloads.shift();
    if (holdPoll) { const gate = holdPoll; holdPoll = null; await gate.promise; }
    return {ok:true,status:200,json:async()=>payload};
   }
   return await new Promise((resolve, reject) => {
    const onAbort = () => {
     if (activePoll?.reject === fail) activePoll = null;
     reject(new Error('Aborted'));
    };
    const fail = reject;
    if (init.signal?.aborted) { onAbort(); return; }
    init.signal?.addEventListener('abort', onAbort, {once:true});
    activePoll = {
     signal: init.signal,
     reject: fail,
     resolve: async payload => {
      init.signal?.removeEventListener('abort', onAbort);
      if (holdPoll) { const gate = holdPoll; holdPoll = null; await gate.promise; }
      resolve({ok:true,status:200,json:async()=>payload});
     }
    };
   });
  }
  requests.push({url,...parsed});
  if(holdSync){const gate=holdSync;holdSync=null;await gate.promise;}
  return {ok:true,status:200,json:async()=>({ok:true})};
 }});
 await flush();
 const advance = async ms => {
  const target = now + ms;
  while (true) {
   let nextId = null, nextTimer = null;
   for (const [id, t] of timers) {
    if (t.at <= target && (!nextTimer || t.at < nextTimer.at)) { nextId = id; nextTimer = t; }
   }
   if (!nextTimer) break;
   timers.delete(nextId);
   now = nextTimer.at;
   nextTimer.fn();
   await flush();
  }
  now = target;
 };
 const latestTabs = () => {
  for (let i = requests.length - 1; i >= 0; i--) {
   if (Array.isArray(requests[i].tabs)) return requests[i].tabs;
  }
  return [];
 };
 return {tab,tabs,sent,requests,pollRequests,stored,nativeCalls,injections,permissionChecks,counts,alarms,timers,
  get intervalCalls(){return intervalCalls;},
  get nativeConnectCalls(){return nativeConnectCalls;},
  get hasNativeListener(){return typeof nativeMessage === 'function';},
  get activePoll(){return activePoll;},
  latestTabs,
  advance,
  releaseStorage: async () => { storageGate?.resolve(); await flush(); },
  updated:(id,change)=>{updated(id,change);},
  removePermission: async () => { eventListeners.permRemoved?.(); await flush(); },
  activate: async () => { eventListeners.activated?.(); await flush(); },
  create:async newTab=>{tabs.push(newTab);eventListeners.created(newTab);await advance(60);},
  send:(msg,sender=popup)=>listener(msg,sender),
  tick:async()=>{await advance(260);},
  load:async({document,url,ready})=>{tab.status='loading';updated(7,{status:'loading',...(url?{url}:{})});if(url)tab.url=url;pageURL=null;await flush();if(document)documentId=document;readyState=ready;await flush();},
  page:({document,url,ready})=>{if(document)documentId=document;if(url!==undefined)pageURL=url;if(ready)readyState=ready;},
  complete:async()=>{tab.status='complete';readyState='complete';pageURL=null;updated(7,{status:'complete'});await advance(60);},
  navigate:async()=>{tab.status='loading';updated(7,{status:'loading'});await flush();documentId='doc-2';tab.status='complete';updated(7,{status:'complete'});await advance(60);},
  commands:async c=>{
   const mapped=c.map(command=>({...command,grantId:command.grantId ?? latestTabs().find(t=>t.id===command.args.tabId)?.grantId}));
   resolvePollWith({commands:mapped,refresh:false,closing:false});
   await flush();
  },
  refresh:async()=>{resolvePollWith({commands:[],refresh:true,closing:false});await flush();},
  closeDaemon:async()=>{resolvePollWith({commands:[],refresh:false,closing:true});await flush();},
  holdFetch:()=>{const gate=deferred();holdPoll=gate;return gate;},
  holdSync:()=>{const gate=deferred();holdSync=gate;return gate;},
  holdResult:()=>{const gate=deferred();holdResult=gate;return gate;},
  wake:async message=>{nativeMessage?.(message);await flush();}
 };
}
test('normal permitted tabs appear automatically; no page can pair or change access',async()=>{
 const h=await harness();
 assert.equal(h.intervalCalls,0,'background registers no setInterval polling loop');
 assert.equal(h.requests.at(-1).tabs[0].id,7);
 assert.deepEqual(JSON.parse(JSON.stringify(h.nativeCalls[0])),{app:'app.stonehub.safari-agent',msg:{kind:'connection',version:1}});
 assert.equal((await h.send({kind:'status'})).available,1);
 await assert.rejects(h.send({kind:'stop'},{...popup,tab:{id:7}}),/Popup/);
 await assert.rejects(h.send({kind:'resume'},{id:'other',url:popup.url}),/Popup/);
 await assert.rejects(h.send({kind:'pair',token:'bad',port:1234}),/Unsupported/);
 assert.ok(h.requests.every(r=>r.url==='http://127.0.0.1:19447/sync'));
 assert.equal(h.pollRequests.length,1);
 assert.ok(!JSON.stringify(h.stored).includes('aaaa'), 'never persist native credentials');
});
test('custom-port tabs use Safari-compatible host patterns without changing their document URL',async()=>{
 const url='http://127.0.0.1:19448/form.html';
 const h=await harness({tabs:[{id:7,url,incognito:false,status:'complete'}],permissionCheck:origins=>origins.every(pattern=>pattern==='http://127.0.0.1/*')});
 assert.equal(h.requests.at(-1).tabs[0].url,url);
 assert.ok(h.permissionChecks.length>0);
 assert.ok(h.permissionChecks.every(pattern=>pattern==='http://127.0.0.1/*'));
});
test('active connection avoids idle syncs and refreshes on demand, new tabs, and navigation',async()=>{
 const h=await harness();
 const initialQueries=h.counts.queries;
 const initialSyncs=h.requests.length;
 const initialIdentify=h.sent.filter(message=>message.kind==='identify').length;
 await h.advance(10000);
 assert.equal(h.requests.length,initialSyncs,'no periodic /sync POSTs while active and nothing changed');
 assert.equal(h.counts.queries,initialQueries,'active wait does not repeatedly enumerate tabs');
 assert.equal(h.sent.filter(message=>message.kind==='identify').length,initialIdentify,'active wait avoids per-tab IPC');
 // On-demand refresh from daemon forces fresh discovery without polling.
 await h.refresh();
 assert.equal(h.counts.queries,initialQueries+1,'daemon refresh triggers discovery on demand');
 assert.equal(h.requests.length,initialSyncs+1);
 const afterRefresh=h.counts.queries;
 await h.create({id:8,url:'https://example.test/new',title:'New fictional tab',incognito:false,status:'complete'});
 assert.ok(h.counts.queries>afterRefresh,'tab lifecycle invalidates the fresh cache');
 assert.deepEqual(h.latestTabs().map(tab=>tab.id),[7,8]);
 const old=h.latestTabs().find(tab=>tab.id===7).grantId;
 await h.navigate();
 assert.notEqual(h.latestTabs().find(tab=>tab.id===7).grantId,old,'navigation refreshes nonce without a clock advance');
});
test('idle mode stays silent after daemon close or bridge-unavailable until native wake',async()=>{
 const h=await harness();
 const syncsBeforeClose=h.requests.length;
 const nativeBeforeClose=h.nativeCalls.length;
 await h.closeDaemon();
 assert.equal(h.activePoll,null);
 // Tab activity, time passing, and non-probing popup refreshes do zero network/native work while idle.
 await h.create({id:9,url:'https://example.test/idle',title:'Idle tab',incognito:false,status:'complete'});
 await h.activate();
 await h.advance(60000);
 const idleStatus=await h.send({kind:'status'});
 assert.match(idleStatus.status,/Idle/);
 assert.equal(h.requests.length,syncsBeforeClose,'zero /sync calls while idle');
 assert.equal(h.nativeCalls.length,nativeBeforeClose,'zero sendNativeMessage calls while idle');
 assert.equal(h.timers.size,0,'no background timers left running while idle');
 // Native wake reconnects immediately.
 await h.wake({name:'bridge-wake',userInfo:{kind:'wake',version:1}});
 assert.equal(h.nativeCalls.length,nativeBeforeClose+1);
 assert.equal(h.requests.length,syncsBeforeClose+1);
 assert.ok(h.activePoll,'long-poll resumed after wake');

 // Starting with no daemon (bridge-unavailable) also goes straight to silent idle.
 const noDaemon=await harness({nativeReply:{ok:false,version:1,error:'bridge-unavailable'}});
 assert.equal(noDaemon.nativeCalls.length,1);
 assert.equal(noDaemon.requests.length,0);
 assert.equal(noDaemon.timers.size,0);
 await noDaemon.advance(30000);
 assert.equal(noDaemon.nativeCalls.length,1,'no retry storm when bridge is unavailable');
});
test('top-level connectNative captures a bridge-wake arriving before storage initializes',async()=>{
 let ready=false;
 const h=await harness({
  deferStorage:true,
  nativeReply:()=>ready ? {ok:true,version:1,token:'b'.repeat(64),port:19447} : {ok:false,version:1,error:'bridge-unavailable'}
 });
 assert.equal(h.nativeConnectCalls,1,'connectNative registered synchronously at top level before storage resolves');
 assert.equal(h.hasNativeListener,true,'native onMessage listener attached before storage resolves');
 assert.equal(h.nativeCalls.length,0,'storage has not resolved yet');
 ready=true;
 await h.wake({name:'bridge-wake',userInfo:{kind:'wake',version:1}});
 await h.releaseStorage();
 assert.equal(h.nativeCalls.length,1,'buffered pre-init wake connected once storage resolved');
 assert.equal(h.requests.length,1);
 assert.ok(h.activePoll);
});
test('commands deliver results immediately via unchanged /sync without aborting /poll on tab updates',async()=>{
 const h=await harness();
 const initialPollSignal=h.activePoll.signal;
 // Updating a tab while /poll is open pushes /sync without aborting /poll.
 await h.create({id:8,url:'https://example.test/two',title:'Two',incognito:false,status:'complete'});
 assert.equal(initialPollSignal.aborted,false,'tab update does not abort the active /poll');
 assert.deepEqual(h.latestTabs().map(t=>t.id),[7,8]);
 // Executing a command immediately flushes results via {unchanged:true} without re-sending tabs.
 const syncsBeforeCmd=h.requests.length;
 await h.commands([{id:'cmd-1',name:'read_page',args:{tabId:7}}]);
 assert.equal(h.requests.length,syncsBeforeCmd+1,'command result flushed immediately without a timer');
 assert.equal(h.requests.at(-1).unchanged,true);
 assert.equal('tabs' in h.requests.at(-1),false,'results-only sync omits full tabs array');
 assert.deepEqual(h.requests.at(-1).results,[{id:'cmd-1',result:{text:'Fixture'}}]);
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
 await h.tick();
 assert.deepEqual(h.latestTabs().map(t=>t.id),[1]);
 assert.deepEqual([...new Set(h.injections.map(x=>x.target.tabId))],[1,6]);
 // Each exclusion is counted by reason, and no URL or title travels with the counts.
 assert.deepEqual(h.requests.at(-1).diagnostics,{open:6,private:1,unknownWindow:1,notWeb:1,noAccess:1,unreadable:0,loading:1,available:1});
});
test('a navigating tab returns as soon as its new document has parsed, not at the load event',async()=>{
 const h=await harness();const old=h.latestTabs()[0].grantId;
 await h.load({url:'https://example.test/next',ready:'loading'});
 assert.deepEqual(h.latestTabs(),[],'outgoing or unparsed documents are not granted');
 h.page({url:'https://example.test/form',ready:'complete'});await h.tick();
 assert.deepEqual(h.latestTabs(),[],'the old document never binds to the new URL');
 h.page({document:'doc-2',url:null,ready:'interactive'});await h.tick();
 const fresh=h.latestTabs()[0];
 assert.equal(fresh?.url,'https://example.test/next');assert.notEqual(fresh.grantId,old);
 await h.commands([{id:'early',name:'read_page',args:{tabId:7}}]);
 assert.equal(h.sent.at(-1).document,'doc-2','commands work while the page is still loading');
 await h.complete();
 assert.equal(h.latestTabs()[0].grantId,fresh.grantId,'load completion keeps the same document grant');
});
test('a history-API URL change while loading keeps the new document granted',async()=>{
 const h=await harness();
 await h.load({url:'https://example.test/next',document:'doc-2',ready:'interactive'});await h.tick();
 const granted=h.latestTabs()[0];assert.equal(granted?.url,'https://example.test/next');
 h.tab.url='https://example.test/next?x=1';h.page({url:'https://example.test/next?x=1'});
 h.updated(7,{url:h.tab.url});await flush();
 assert.equal(h.latestTabs()[0]?.url,'https://example.test/next?x=1');
});
test('reloading the same URL never re-grants the outgoing document',async()=>{
 const h=await harness();
 await h.load({ready:'complete'});
 for(let i=0;i<3;i++){await h.tick();}
 assert.deepEqual(h.latestTabs(),[],'old document still answering during reload');
 h.page({document:'doc-2',ready:'interactive'});await h.tick();
 assert.equal(h.latestTabs()[0]?.id,7);
 await h.commands([{id:'fresh',name:'read_page',args:{tabId:7}}]);
 assert.equal(h.sent.at(-1).document,'doc-2');
});
test('navigation automatically discovers fresh document access and rejects old commands',async()=>{
 const h=await harness(); const old=h.latestTabs()[0].grantId;
 await h.navigate();const fresh=h.latestTabs()[0].grantId;
 assert.notEqual(fresh,old);
 await h.commands([{id:'stale',name:'click',grantId:old,args:{tabId:7,handle:'old'}}]);
 assert.equal(h.sent.filter(m=>m.kind==='agent-command').length,0);
 await h.commands([{id:'fresh',name:'read_page',args:{tabId:7}}]);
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
 assert.equal(h.requests.at(-1).stopped,true);
 const syncsAfterStop=h.requests.length;
 await h.advance(30000);
 assert.equal(h.requests.length,syncsAfterStop,'zero polling after Stop');
 const restarted=await harness({stored:h.stored});
 assert.equal(restarted.nativeCalls.length,0);
 assert.equal((await restarted.send({kind:'status'})).stopped,true);
 await restarted.send({kind:'resume'});
 assert.equal((await restarted.send({kind:'status'})).available,1);
 assert.equal(restarted.stored.agentStopped,false);
});
test('Stop supersedes an in-flight bridge response before command dispatch',async()=>{
 const h=await harness();const gate=h.holdFetch();
 const cmd=h.commands([{id:'pending',name:'click',args:{tabId:7,handle:'fixture'}}]);
 await flush();
 await h.send({kind:'stop'});gate.resolve();await cmd;await flush();
 assert.equal(h.sent.filter(m=>m.kind==='agent-command').length,0);
 assert.deepEqual(h.requests.at(-1).tabs,[]);
 assert.equal(h.requests.at(-1).stopped,true);
});
test('Stop discards an already-dispatched result and Resume rotates access',async()=>{
 const h=await harness();const old=h.latestTabs()[0].grantId;const gate=h.holdResult();
 const cmd=h.commands([{id:'pending',name:'read_page',args:{tabId:7}}]);
 await flush();
 await h.send({kind:'stop'});gate.resolve();await cmd;await flush();
 assert.ok(h.requests.every(r=>!r.results.some(result=>result.id==='pending')));
 await h.send({kind:'resume'});assert.notEqual(h.latestTabs()[0].grantId,old);
 await h.commands([{id:'old',name:'click',grantId:old,args:{tabId:7,handle:'fixture'}}]);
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
  await h.commands([{id:'bad',name:'navigate',args:{tabId:7,url}}]);
  assert.equal(h.tab.url,'https://example.test/form');
 }
});
test('mid-discovery invalidation never posts empty tabs and navigate delivers its result atomically with tab release',async()=>{
 const tab1={id:7,url:'https://example.test/form',title:'Form',incognito:false,status:'complete'};
 const tab2={id:8,url:'https://example.test/other',title:'Other',incognito:false,status:'complete'};
 const h=await harness({tabs:[tab1,tab2]});
 // Interrupt discovery partway through by firing onUpdated on tab 8 after pushSync starts.
 h.updated(8,{url:'https://example.test/other-1'});
 await Promise.resolve();
 h.updated(8,{url:'https://example.test/other-2'});
 await flush();
 assert.ok(h.requests.every(r=>r.unchanged || r.tabs.length===2),'mid-discovery invalidation never posts bogus tabs:[]');

 // Navigate fires tabs.onUpdated(status:'loading') synchronously inside tabs.update;
 // the first sync delivers the navigate result alongside the retracted tab list immediately.
 const syncsBeforeNav=h.requests.length;
 await h.commands([{id:'nav-1',name:'navigate',args:{tabId:7,url:'https://example.test/next'}}]);
 assert.ok(h.requests.length>=syncsBeforeNav+1);
 const navSync=h.requests[syncsBeforeNav];
 assert.deepEqual(navSync.results,[{id:'nav-1',result:{navigating:true,documentAccessRefreshing:true}}]);
 assert.deepEqual(navSync.tabs.map(t=>t.id),[8],'navigating tab 7 dropped in the exact sync that delivers its result');
});
test('wake during running command or in-flight sync preserves results and reconnects cleanly',async()=>{
 const h=await harness();
 // 1. Wake from same daemon while command is executing keeps pairing and flushes result.
 const gate=h.holdResult();
 const cmd=h.commands([{id:'cmd-wake',name:'read_page',args:{tabId:7}}]);
 await flush();
 await h.wake({name:'bridge-wake',userInfo:{kind:'wake',version:1}});
 gate.resolve();
 await cmd;
 await flush();
 assert.ok(h.requests.some(r=>r.results?.some(item=>item.id==='cmd-wake')),'command result still flushed after same-daemon wake');
 assert.ok(h.activePoll,'poll loop stays active');

 // 2. Wake pointing to a new daemon port during an in-flight /sync reconnects instead of stranding disconnected.
 let port=19447;
 const h2=await harness({nativeReply:()=>({ok:true,version:1,token:'a'.repeat(64),port})});
 const syncGate=h2.holdSync();
 h2.updated(7,{url:'https://example.test/changed'});
 await flush();
 port=19448;
 await h2.wake({name:'bridge-wake',userInfo:{kind:'wake',version:1}});
 syncGate.resolve();
 await flush();
 assert.ok(h2.requests.some(r=>r.url==='http://127.0.0.1:19448/sync'),'reconnected to new daemon port after wake during in-flight sync');
 assert.ok(h2.activePoll,'active poll established on new daemon port');
});
test('Resume and permission removal during an in-flight sync both re-sync on the new generation',async()=>{
 const h=await harness();
 // Stop + Resume while a /sync is in flight.
 const gate1=h.holdSync();
 h.updated(7,{url:'https://example.test/a'});
 await flush();
 const stopPromise=h.send({kind:'stop'});
 await flush();
 const resumePromise=h.send({kind:'resume'});
 gate1.resolve();
 await Promise.all([stopPromise,resumePromise]);
 await flush();
 assert.equal((await h.send({kind:'status'})).available,1);
 assert.ok(h.activePoll,'Resume during in-flight sync establishes active poll');

 // Permission removal while a /sync is in flight must re-sync revoked tabs on the new generation.
 let allowHost=true;
 const h2=await harness({permissionCheck:()=>allowHost});
 const gate2=h2.holdSync();
 h2.updated(7,{url:'https://example.test/b'});
 await flush();
 allowHost=false;
 await h2.removePermission();
 gate2.resolve();
 await flush();
 assert.deepEqual(h2.latestTabs(),[],'revoked tab removed from daemon after permission removal during in-flight sync');
 assert.ok(h2.activePoll,'poll loop resumed after permission removal');
});
test('stale connection descriptor with refused fetch stops after three bounded backoff retries',async()=>{
 let fetchAttempts=0;
 const h=await harness({
  fetchOverride:async()=>{fetchAttempts++;throw new Error('ECONNREFUSED');}
 });
 assert.equal(fetchAttempts,1);
 assert.equal(h.nativeCalls.length,1);
 await h.advance(60000);
 // Initial attempt + 3 bounded backoff retries (400ms, 1200ms, 3000ms), then silent idle.
 assert.equal(fetchAttempts,4,'stops retrying after 3 bounded backoff attempts');
 assert.equal(h.nativeCalls.length,4);
 assert.equal(h.timers.size,0,'zero timers left after backoff exhaustion');
 assert.match((await h.send({kind:'status'})).status,/Idle/);
});
test('loading retry skips unchanged /sync posts while tab stays loading',async()=>{
 const h=await harness({tabs:[{id:1,url:'https://allowed.test/',incognito:false,status:'complete'},{id:6,url:'https://loading.test/',incognito:false,status:'loading'}],ready:'loading'});
 const initialSyncs=h.requests.length;
 await h.advance(1000);
 assert.equal(h.requests.length,initialSyncs,'unchanged loading retries do not spam /sync');
});
test('permission removal and Stop/Resume while both /sync and a command are in flight still re-sync cleanly',async()=>{
 // 1. Permission removal during overlapping /sync + running command.
 let allowHost=true;
 const h=await harness({permissionCheck:()=>allowHost});
 const syncGate=h.holdSync();
 h.updated(7,{url:'https://example.test/overlap'});
 await flush();
 const resGate=h.holdResult();
 const cmd=h.commands([{id:'ov-1',name:'read_page',args:{tabId:7}}]);
 await flush();
 allowHost=false;
 await h.removePermission();
 syncGate.resolve();
 await flush();
 resGate.resolve();
 await cmd;
 await flush();
 assert.deepEqual(h.latestTabs(),[],'revoked tab retracted even when /sync and command overlapped');
 assert.ok(h.activePoll,'poll loop active after overlapping permission removal');

 // 2. Stop then Resume during overlapping /sync + running command.
 const h2=await harness();
 const syncGate2=h2.holdSync();
 h2.updated(7,{url:'https://example.test/overlap-2'});
 await flush();
 const resGate2=h2.holdResult();
 const cmd2=h2.commands([{id:'ov-2',name:'read_page',args:{tabId:7}}]);
 await flush();
 const stopP=h2.send({kind:'stop'});
 await flush();
 const resumeP=h2.send({kind:'resume'});
 syncGate2.resolve();
 await flush();
 resGate2.resolve();
 await Promise.all([cmd2,stopP,resumeP]);
 await flush();
 assert.equal((await h2.send({kind:'status'})).available,1);
 assert.ok(h2.activePoll,'poll loop active after overlapping Stop/Resume');
});
test('/poll 404 after /sync 200 still obeys the three-step backoff limit and stops cleanly',async()=>{
 let syncAttempts=0, pollAttempts=0;
 const h=await harness({
  fetchOverride:async(url)=>{
   if(url.endsWith('/sync')){syncAttempts++;return {ok:true,status:200,json:async()=>({ok:true})};}
   if(url.endsWith('/poll')){pollAttempts++;return {ok:false,status:404,json:async()=>({})};}
   return null;
  }
 });
 assert.equal(syncAttempts,1);
 assert.equal(pollAttempts,1);
 await h.advance(60000);
 assert.equal(syncAttempts,4,'stops after initial + 3 retries when /poll keeps failing');
 assert.equal(pollAttempts,4);
 assert.equal(h.timers.size,0);
 assert.match((await h.send({kind:'status'})).status,/Idle/);
});
test('daemon refresh interrupted mid-discovery preserves forceSend and posts when discovery completes',async()=>{
 const h=await harness();
 const syncsBefore=h.requests.length;
 const refreshPromise=h.refresh();
 // Interrupt discovery mid-flight with an event that leaves the permitted tab list unchanged.
 h.updated(7,{title:'Synthetic fixture'});
 await refreshPromise;
 await h.advance(60);
 assert.ok(h.requests.length>syncsBefore,'interrupted refresh still posts a fresh sync even when tabs are unchanged');
});
test('navigate retracts released grant atomically even when tabs.update resolves before onUpdated or loading tabs exist',async()=>{
 const tab1={id:7,url:'https://example.test/form',title:'Form',incognito:false,status:'complete'};
 const tab2={id:8,url:'https://example.test/other',title:'Other',incognito:false,status:'complete'};
 const h=await harness({tabs:[tab1,tab2],delayUpdateEvent:true});
 const syncsBefore=h.requests.length;
 await h.commands([{id:'nav-delay',name:'navigate',args:{tabId:7,url:'https://example.test/next'}}]);
 assert.ok(h.requests.length>=syncsBefore+1);
 const resultSync=h.requests.find(r=>r.results?.some(item=>item.id==='nav-delay'));
 assert.ok(resultSync,'navigate result delivered immediately');
 assert.equal(resultSync.unchanged,undefined,'released tab must not be posted as unchanged:true');
 assert.deepEqual(resultSync.tabs.map(t=>t.id),[8],'tab 7 retracted in the exact sync delivering the navigate result');

 // Result delivery does not block behind slow loading-tab discovery.
 const h2=await harness({
  tabs:[
   {id:7,url:'https://example.test/form',title:'Form',incognito:false,status:'complete'},
   {id:9,url:'https://loading.test/',title:'Loading',incognito:false,status:'loading'}
  ],
  ready:'loading'
 });
 const queriesBefore=h2.counts.queries;
 await h2.commands([{id:'fast-read',name:'read_page',args:{tabId:7}}]);
 const readSync=h2.requests.find(r=>r.results?.some(item=>item.id==='fast-read'));
 assert.ok(readSync,'read_page result delivered immediately without waiting on loading-tab discovery');
 assert.equal(readSync.unchanged,true);
 assert.equal(h2.counts.queries>=queriesBefore,true);
});
test('daemon switch fences old commands, closing:true fences late sync, and idle preserves reload document guard',async()=>{
 // 1. Switching daemons bumps generation so in-flight command from daemon A never posts to daemon B.
 let port=19447;
 const h=await harness({nativeReply:()=>({ok:true,version:1,token:port===19447?'a'.repeat(64):'b'.repeat(64),port})});
 const resGate=h.holdResult();
 const cmd=h.commands([{id:'old-daemon-cmd',name:'read_page',args:{tabId:7}}]);
 await flush();
 port=19448;
 await h.wake({name:'bridge-wake',userInfo:{kind:'wake',version:1}});
 resGate.resolve();
 await cmd;
 await flush();
 const daemonBSyncs=h.requests.filter(r=>r.url==='http://127.0.0.1:19448/sync');
 assert.ok(daemonBSyncs.length>=1,'connected to daemon B');
 assert.ok(daemonBSyncs.every(r=>!r.results?.some(item=>item.id==='old-daemon-cmd')),'old daemon command result never posted to daemon B');

 // 2. Late /sync completing after /poll returned {closing:true} does not restore Connected status.
 const h2=await harness();
 const syncGate=h2.holdSync();
 h2.updated(7,{url:'https://example.test/late'});
 await flush();
 await h2.closeDaemon();
 syncGate.resolve();
 await flush();
 assert.match((await h2.send({kind:'status'})).status,/Idle/);
 assert.equal(h2.activePoll,null);

 // 3. Closing daemon, starting a same-URL reload while idle, then waking still fences out the old document.
 const h3=await harness();
 await h3.closeDaemon();
 await h3.load({ready:'complete'});
 await h3.wake({name:'bridge-wake',userInfo:{kind:'wake',version:1}});
 assert.deepEqual(h3.latestTabs(),[],'outgoing document from before idle is never re-granted during same-URL reload');
 h3.page({document:'doc-2',ready:'interactive'});
 await h3.tick();
 assert.equal(h3.latestTabs()[0]?.id,7);
});
test('permission removal replaces poll loop cleanly even if old poll exits later',async()=>{
 let allowHost=true;
 const h=await harness({permissionCheck:()=>allowHost});
 const pollGate=h.holdFetch();
 // Trigger the old poll's response so it is actively awaiting pollGate BEFORE permission removal.
 const oldPoll=h.activePoll;
 assert.ok(oldPoll);
 oldPoll.resolve({commands:[],refresh:false,closing:false});
 await flush();
 allowHost=false;
 await h.removePermission();
 const newPoll=h.activePoll;
 assert.ok(newPoll && newPoll !== oldPoll,'new generation opened a fresh poll loop while old poll was still unwinding');
 pollGate.resolve();
 await flush();
 assert.equal(h.activePoll,newPoll,'fresh poll loop stays active after delayed old poll finishes unwinding');
});
test('goIdle advances generation to fence delayed command results and pending native replies',async()=>{
 // 1. Command running on daemon A -> bridge-unavailable wake -> wake on daemon B: old result never reaches daemon B.
 let nativeMode='daemonA';
 const h=await harness({
  nativeReply:()=>{
   if(nativeMode==='daemonA') return {ok:true,version:1,token:'a'.repeat(64),port:19447};
   if(nativeMode==='unavailable') return {ok:false,version:1,error:'bridge-unavailable'};
   return {ok:true,version:1,token:'b'.repeat(64),port:19448};
  }
 });
 const resGate=h.holdResult();
 const cmd=h.commands([{id:'stale-a',name:'read_page',args:{tabId:7}}]);
 await flush();
 nativeMode='unavailable';
 await h.wake({name:'bridge-wake',userInfo:{kind:'wake',version:1}});
 nativeMode='daemonB';
 await h.wake({name:'bridge-wake',userInfo:{kind:'wake',version:1}});
 resGate.resolve();
 await cmd;
 await flush();
 const daemonBSyncs=h.requests.filter(r=>r.url==='http://127.0.0.1:19448/sync');
 assert.ok(daemonBSyncs.length>=1);
 assert.ok(daemonBSyncs.every(r=>!r.results?.some(item=>item.id==='stale-a')),'goIdle fenced delayed daemon A result from reaching daemon B');

 // 2. Pending native reply that resolves after {closing:true} does not restore polling.
 const nativeGate=deferred();
 let holdNextNative=false;
 const h2=await harness({
  nativeReply:async()=>{
   if(holdNextNative){holdNextNative=false;await nativeGate.promise;}
   return {ok:true,version:1,token:'a'.repeat(64),port:19447};
  }
 });
 holdNextNative=true;
 const wakeP=h2.wake({name:'bridge-wake',userInfo:{kind:'wake',version:1}});
 await flush();
 await h2.closeDaemon();
 nativeGate.resolve();
 await wakeP;
 await flush();
 assert.equal(h2.activePoll,null,'pending native reply after {closing:true} never restores polling');
});
test('daemon refresh does not block /poll, wake survives failed startup probe, and tabs.query rejection does not spin',async()=>{
 // 1. Refresh with slow loading tabs still re-opens /poll immediately so commands can run and preempt discovery.
 const stuckLoading=deferred();
 const loadingTabs=Array.from({length:7},(_,i)=>({id:10+i,url:`https://slow-${i}.test/`,title:'Slow',incognito:false,status:'loading'}));
 const h=await harness({
  tabs:[{id:7,url:'https://example.test/form',title:'Form',incognito:false,status:'complete'},...loadingTabs],
  onExecuteScript:async({target})=>{if(target.tabId>=10)await stuckLoading.promise;}
 });
 await h.advance(10501);
 assert.ok(h.activePoll);
 await h.refresh();
 assert.ok(h.activePoll,'poll loop reopened immediately without waiting on slow refresh discovery');
 await h.commands([{id:'after-refresh',name:'read_page',args:{tabId:7}}]);
 assert.ok(h.requests.some(r=>r.results?.some(item=>item.id==='after-refresh')),'command delivered and returned during slow refresh');
 stuckLoading.resolve();

 // 2. Native wake arriving during a failing or stale startup probe retries against the replacement daemon.
 const firstProbe=deferred();
 let probeIndex=0;
 const h2=await harness({
  nativeReply:async()=>{
   probeIndex++;
   if(probeIndex===1){await firstProbe.promise;return {ok:false,version:1,error:'bridge-unavailable'};}
   return {ok:true,version:1,token:'a'.repeat(64),port:19447};
  }
 });
 assert.equal(probeIndex,1);
 await h2.wake({name:'bridge-wake',userInfo:{kind:'wake',version:1}});
 firstProbe.resolve();
 await flush();
 assert.equal(probeIndex,2,'wake during failed startup probe retried once');
 assert.ok(h2.activePoll,'connected after wake during failed startup probe');

 const staleProbe=deferred();
 let staleIndex=0;
 const h2b=await harness({
  nativeReply:async()=>{
   staleIndex++;
   if(staleIndex===1){await staleProbe.promise;return {ok:true,version:1,token:'a'.repeat(64),port:19447};}
   return {ok:true,version:1,token:'b'.repeat(64),port:19448};
  }
 });
 await h2b.wake({name:'bridge-wake',userInfo:{kind:'wake',version:1}});
 staleProbe.resolve();
 await flush();
 assert.ok(h2b.requests.some(r=>r.url==='http://127.0.0.1:19448/sync'),'wake during stale startup probe switched to replacement daemon');

 // 3. Rejected browser.tabs.query() does not spin-loop when connected, and does not open /poll before initial sync succeeds.
 let failQuery=false;
 const h3=await harness({
  onQuery:tabs=>{if(failQuery)throw new Error('Safari busy');return tabs.map(t=>({...t}));}
 });
 const queriesBefore=h3.counts.queries;
 failQuery=true;
 await h3.refresh();
 assert.equal(h3.counts.queries,queriesBefore+1,'rejected tabs.query() does not spin-loop');
 assert.ok(h3.activePoll,'poll loop remains active after transient query failure');

 const h4=await harness({onQuery:()=>{throw new Error('Safari busy');}});
 assert.equal(h4.pollRequests.length,0,'failed initial discovery never opens /poll before initial sync');
 await h4.advance(60000);
 assert.equal(h4.pollRequests.length,0,'bounded backoff retries never open /poll without initial sync');
 assert.equal(h4.counts.queries,4,'initial attempt + 3 bounded backoff retries then idle');

 // 4. Same-daemon wake during initial discovery never opens /poll before the first /sync completes.
 const queryGate=deferred();
 let firstQuery=true;
 const h5=await harness({
  onQuery:async tabs=>{if(firstQuery){firstQuery=false;await queryGate.promise;}return tabs.map(t=>({...t}));}
 });
 assert.equal(h5.requests.length,0);
 await h5.wake({name:'bridge-wake',userInfo:{kind:'wake',version:1}});
 assert.equal(h5.pollRequests.length,0,'wake during initial discovery does not open /poll before initial sync');
 queryGate.resolve();
 await flush();
 assert.ok(h5.requests.length>=1,'initial sync completed');
 assert.equal(h5.pollRequests.length,1,'poll opened only after initial sync succeeded');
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
 await h.commands([{
  id: 'up-1',
  name: 'upload_file',
  args: {
   tabId: 7,
   selector: '#media-upload',
   files: [{ uploadId: 'f'.repeat(64), name: 'clip.mp4', mimeType: 'video/mp4', size: large.length, lastModified: 1700000000000 }]
  }
 }]);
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
 const running = h2.commands([{
  id: 'up-2',
  name: 'upload_file',
  args: {
   tabId: 7,
   selector: '#media-upload',
   files: [{ uploadId: 'e'.repeat(64), name: 'clip.mp4', mimeType: 'video/mp4', size: large.length, lastModified: 1700000000000 }]
  }
 }]);
 await flush();
 await h2.send({ kind: 'stop' });
 assert.equal(uploadSignal?.aborted, true, 'Stop aborts the in-flight upload body read');
 gate.resolve();
 await running;
 await flush();
 assert.ok(h2.sent.some(m => m.kind === 'agent-upload-abort'));
 assert.equal(h2.sent.filter(m => m.kind === 'agent-upload-commit').length, 0);
});
