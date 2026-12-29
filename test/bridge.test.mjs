import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, writeFile, mkdir, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';
import { Broker, explainEmpty } from '../src/broker.mjs';
import { createTransport } from '../src/transport.mjs';
import { UploadStore, createUploadHandler, createUploadServer, isDeniedPath, prepareUploadFiles } from '../src/uploads.mjs';
const token = 'fixture-only-not-a-real-token-'.repeat(2);
const fixture = {id:1,grantId:'grant-1',url:'https://example.test'};

test('grants, queue delivery, results, revocation and scheme validation', async () => {
 const broker = new Broker({tabWait:20});
 await assert.rejects(broker.call('read_page',{tabId:1}),/unavailable/);
 broker.sync([{id:1,grantId:'grant-1',url:'https://example.test',title:'Fixture'},{id:2,url:'file:///secret',title:'Hidden'}]);
 assert.equal((await broker.call('list_tabs')).length,1);
 await assert.rejects(broker.call('navigate',{tabId:1,url:'javascript:alert(1)'}),/HTTP/);
 const pending = broker.call('read_page',{tabId:1});
 const [job] = broker.sync([{id:1,grantId:'grant-1',url:'https://example.test'}]);
 assert.equal(job.name,'read_page');
 broker.sync([], [{id:job.id,result:{text:'Fixture'}}]);
 assert.deepEqual(await pending,{text:'Fixture'});
 await assert.rejects(broker.call('click',{tabId:1,handle:'old'}),/unavailable/);
 broker.close();
});

test('timed-out commands cannot execute late', async () => {
 const broker = new Broker(); const tabs = [{id:1,grantId:'grant-1',url:'https://example.test'}]; broker.sync(tabs);
 await assert.rejects(broker.call('read_page',{tabId:1},5),/outcome unknown/);
 assert.deepEqual(broker.sync(tabs),[]); broker.close();
});

test('loopback transport rejects missing auth and website origins, accepts authenticated extension', async t => {
 const broker = new Broker(); const server = createTransport(broker,token);
 server.listen(0,'127.0.0.1'); await once(server,'listening');
 t.after(() => {broker.close();server.closeAllConnections();server.close();});
 const url = `http://127.0.0.1:${server.address().port}/sync`;
 const request = headers => fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify({tabs:[],results:[],connectionId:'00000000-0000-4000-8000-000000000001',sequence:1})});
 assert.equal((await request({})).status,401);
 assert.equal((await request({Authorization:`Bearer ${token}`,Origin:'https://evil.example'})).status,403);
 assert.equal((await request({Authorization:'Bearer wrong',Origin:'safari-web-extension://fixture'})).status,401);
 const result = await request({Authorization:`Bearer ${token}`,Origin:'safari-web-extension://fixture'});
 assert.equal(result.status,200); assert.deepEqual(await result.json(),{commands:[]});
 assert.equal(result.headers.get('access-control-allow-origin'),'safari-web-extension://fixture');
 const oversized = await fetch(url,{method:'POST',headers:{Authorization:`Bearer ${token}`},body:'x'.repeat(262145)});
 assert.equal(oversized.status,413);
});

test('MCP stdio initializes and advertises automatic-tab tools without starting browser work', async t => {
 const child=spawn(process.execPath,['src/server.mjs'],{cwd:new URL('..',import.meta.url),stdio:['pipe','pipe','pipe']});
 t.after(()=>{child.stdin.end();child.kill();});
 const responses=readline.createInterface({input:child.stdout})[Symbol.asyncIterator]();
 const request=async(id,method,params)=>{child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');return JSON.parse((await responses.next()).value);};
 assert.equal((await request(1,'initialize',{})).result.serverInfo.version,'0.3.0');
 const tools=(await request(2,'tools/list')).result.tools;
 assert.deepEqual(tools.map(t=>t.name),['list_tabs','read_page','click','type','upload_file','navigate']);
 assert.match(tools[0].description,/open Safari/);
 assert.deepEqual(Object.keys(tools[0].inputSchema.properties).sort(),['limit','origin','query','tabId']);
 assert.match(tools[1].inputSchema.properties.tabId.description,/list_tabs/);
});

 test('queued commands cannot inherit a fresh grant on the same tab and document', async () => {
 const broker = new Broker();
 broker.sync([{id:1,url:'https://example.test',grantId:'first'}]);
 const old = broker.call('click',{tabId:1,handle:'same-document-node'});
 const rejected = assert.rejects(old,/access revoked or document replaced/);
 assert.deepEqual(broker.sync([{id:1,url:'https://example.test',grantId:'second'}]),[]);
 await rejected;
 assert.equal(JSON.stringify(await broker.call('list_tabs')).includes('grantId'),false);
 broker.close();
});

test('out-of-order sync cannot restore access after Stop or a new background session',async()=>{
 const broker=new Broker();
 const tabs=[{id:1,url:'https://example.test',grantId:'first'}];
 const session='00000000-0000-4000-8000-000000000001';
 broker.sync(tabs,[],{connectionId:session,sequence:1});
 const old=broker.call('click',{tabId:1,handle:'old'});
 const rejected=assert.rejects(old,/access revoked/);
 broker.sync([],[],{connectionId:session,sequence:3});
 await rejected;
 assert.deepEqual(broker.sync(tabs,[],{connectionId:session,sequence:2}),[]);
 assert.deepEqual(await broker.call('list_tabs'),[]);
 broker.sync([],[],{connectionId:'00000000-0000-4000-8000-000000000002',sequence:1});
 broker.sync(tabs,[],{connectionId:session,sequence:4});
 assert.deepEqual(await broker.call('list_tabs'),[]);
 broker.close();
});

test('a call during navigation waits for the tab to return instead of failing at once', async () => {
 const broker = new Broker({tabWait:2000});
 broker.sync([fixture]);
 broker.sync([]); // the tab is loading its next document
 const started = Date.now();
 const pending = broker.call('read_page',{tabId:1});
 setTimeout(() => broker.sync([{...fixture,grantId:'grant-2'}]),30);
 await new Promise(resolve => setTimeout(resolve,50));
 const [job] = broker.sync([{...fixture,grantId:'grant-2'}]);
 assert.equal(job.grantId,'grant-2','the waiting call binds to the new document');
 broker.sync([{...fixture,grantId:'grant-2'}],[{id:job.id,result:{text:'Next page'}}]);
 assert.deepEqual(await pending,{text:'Next page'});
 assert.ok(Date.now()-started < 1000);
 await assert.rejects(broker.call('read_page',{tabId:99}),/unavailable/,'never-listed tabs still fail immediately');
 broker.close();
});

test('waiting for a tab gives up after the limit and on close', async () => {
 const broker = new Broker({tabWait:30});
 broker.sync([fixture]); broker.sync([]);
 await assert.rejects(broker.call('read_page',{tabId:1}),/unavailable/);
 const slow = new Broker({tabWait:60000}); slow.sync([fixture]); slow.sync([]);
 const pending = slow.call('read_page',{tabId:1}); slow.close();
 await assert.rejects(pending,/unavailable/);
});

test('click and type accept exactly one target', async () => {
 const broker = new Broker(); broker.sync([fixture]);
 await assert.rejects(broker.call('click',{tabId:1}),/exactly one/);
 await assert.rejects(broker.call('click',{tabId:1,handle:'h',text:'Save'}),/exactly one/);
 await assert.rejects(broker.call('click',{tabId:1,selector:7}),/exactly one/);
 await assert.rejects(broker.call('type',{tabId:1,text:'x'}),/exactly one/);
 await assert.rejects(broker.call('type',{tabId:1,selector:'#name'}),/Text/);
 await assert.rejects(broker.call('type',{tabId:1,selector:'#name',text:'Ada',append:'yes'}),/boolean/);
 for (const args of [{handle:'h'},{selector:'[role=tab]'},{text:'DNS'}]) broker.call('click',{tabId:1,...args}).catch(()=>{});
 broker.call('type',{tabId:1,selector:'#name',text:'Ada'}).catch(()=>{});
 broker.call('type',{tabId:1,selector:'#name',text:' Lovelace',append:true}).catch(()=>{});
 assert.deepEqual(broker.sync([fixture]).map(job => job.name),['click','click','click','type','append_text']);
 broker.close();
});

test('Stop ends a wait at once so the call cannot run after Resume', async () => {
 const broker = new Broker({tabWait:60000});
 const session = '00000000-0000-4000-8000-000000000001';
 broker.sync([fixture],[],{connectionId:session,sequence:1});
 broker.sync([],[],{connectionId:session,sequence:2});
 const pending = broker.call('click',{tabId:1,text:'Delete'});
 broker.sync([],[],{connectionId:session,sequence:3,stopped:true});
 await assert.rejects(pending,/unavailable/);
 assert.deepEqual(broker.sync([{...fixture,grantId:'after-resume'}],[],{connectionId:session,sequence:4}),[]);
 await assert.rejects(broker.call('click',{tabId:1,text:'x'.repeat(501)}),/500/);
 broker.close();
});

test('empty tab lists say why, from counts only', async t => {
 const broker = new Broker(); const server = createTransport(broker,token);
 server.listen(0,'127.0.0.1'); await once(server,'listening');
 t.after(() => {broker.close();server.closeAllConnections();server.close();});
 const url = `http://127.0.0.1:${server.address().port}/sync`;
 const counts = {open:3,private:0,unknownWindow:0,notWeb:0,noAccess:3,unreadable:0,loading:0,available:0};
 const sync = (sequence,extra) => fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`,Origin:'safari-web-extension://fixture'},body:JSON.stringify({tabs:[],results:[],connectionId:'00000000-0000-4000-8000-000000000001',sequence,...extra})});
 // Bad counts are dropped; they never cost the sync itself.
 assert.equal((await sync(1,{diagnostics:{...counts,url:1}})).status,200); assert.equal(broker.diagnostics,null);
 assert.equal((await sync(2,{diagnostics:{...counts,open:-1}})).status,200); assert.equal(broker.diagnostics,null);
 assert.equal((await sync(3,{diagnostics:counts})).status,200);
 assert.deepEqual(broker.diagnostics,counts);
 const message = explainEmpty({extensionConnected:true,stopped:false,diagnostics:broker.diagnostics});
 assert.match(message,/3 open tabs: 3 without Safari website access/);
 assert.equal((await sync(4,{stopped:true,diagnostics:counts})).status,200);
 assert.equal(broker.diagnostics,null); assert.equal(broker.stopped,true);
 assert.match(explainEmpty({extensionConnected:true,stopped:true}),/Stopped/);
 assert.match(explainEmpty({extensionConnected:false}),/not connected/);
});

test('upload path validation enforces realpath, denylist, regular file and size caps', async t => {
 const root = await mkdtemp(join(tmpdir(), 'safari-agent-uploads-'));
 t.after(() => rm(root, { recursive: true, force: true }));
 const fakeHome = join(root, 'home');
 const externalSsh = join(root, 'external-ssh');
 const sshDir = join(fakeHome, '.ssh');
 const groupDir = join(fakeHome, 'Library', 'Group Containers', 'ABCDE12345.app.stonehub.safari-agent');
 await mkdir(fakeHome, { recursive: true });
 await mkdir(externalSsh, { recursive: true });
 await symlink(externalSsh, sshDir);
 await mkdir(groupDir, { recursive: true });
 const keyFile = join(sshDir, 'id_ed25519');
 const realKeyFile = join(externalSsh, 'id_ed25519');
 const groupFile = join(groupDir, 'connection.json');
 const goodFile = join(root, 'clip.mp4');
 const emptyFile = join(root, 'empty.txt');
 const bigFile = join(root, 'big.bin');
 const sneakyLink = join(root, 'innocent.png');
 const fifoPath = join(root, 'pipe.fifo');
 await writeFile(realKeyFile, 'fake-key');
 await writeFile(groupFile, '{}');
 await writeFile(goodFile, Buffer.alloc(1024, 0x55));
 await writeFile(emptyFile, '');
 await writeFile(bigFile, Buffer.alloc(2048, 0x11));
 await symlink(keyFile, sneakyLink);
 execFileSync('mkfifo', [fifoPath]);

 const opts = { home: fakeHome, maxFileBytes: 1500, maxTotalBytes: 2500 };
 assert.equal(isDeniedPath(join(fakeHome, '.ssh', 'id_ed25519'), { home: fakeHome }), true);
 assert.equal(isDeniedPath(realKeyFile, { home: fakeHome }), true);
 assert.equal(isDeniedPath(join(fakeHome, '.aws', 'credentials'), { home: fakeHome }), true);
 assert.equal(isDeniedPath(groupFile, { home: fakeHome }), true);

 await assert.rejects(prepareUploadFiles(['relative/clip.mp4'], opts), /absolute/);
 await assert.rejects(prepareUploadFiles([root], opts), /regular file/);
 await assert.rejects(prepareUploadFiles([fifoPath], opts), /regular file/);
 await assert.rejects(prepareUploadFiles([emptyFile], opts), /empty/);
 await assert.rejects(prepareUploadFiles([bigFile], opts), /limit/);
 await assert.rejects(prepareUploadFiles([keyFile], opts), /protected directory/);
 await assert.rejects(prepareUploadFiles([realKeyFile], opts), /protected directory/);
 await assert.rejects(prepareUploadFiles([sneakyLink], opts), /protected directory/);
 await assert.rejects(prepareUploadFiles([groupFile], opts), /protected directory/);

 const prepared = await prepareUploadFiles([goodFile], opts);
 try {
  assert.equal(prepared.files.length, 1);
  assert.equal(prepared.files[0].name, 'clip.mp4');
  assert.equal(prepared.files[0].mimeType, 'video/mp4');
  assert.equal(prepared.files[0].size, 1024);
 } finally {
  await prepared.closeAll();
 }
});

test('upload_file gates on user approval, rechecks document grant, and serves single-use binary bytes over /upload', async t => {
 const root = await mkdtemp(join(tmpdir(), 'safari-agent-upload-e2e-'));
 t.after(() => rm(root, { recursive: true, force: true }));
 const mediaPath = join(root, 'demo.mp4');
 const mediaPath2 = join(root, 'thumb.png');
 const mediaBytes = Buffer.alloc(1200 * 1024);
 for (let i = 0; i < mediaBytes.length; i++) mediaBytes[i] = i & 0xff;
 const thumbBytes = Buffer.from('PNG-THUMB-BYTES');
 await writeFile(mediaPath, mediaBytes);
 await writeFile(mediaPath2, thumbBytes);

 const uploadStore = new UploadStore();
 const broker = new Broker({ onStop: () => uploadStore.revokeAll() });
 let approvalDecision = false;
 let approvalRequests = [];
 let approvalGate = null;
 let onWake = null;
 const server = createTransport(broker, token, {
  wake: () => onWake?.(),
  upload: createUploadHandler({
   broker,
   uploadStore,
   wake: () => onWake?.(),
   confirmUpload: async req => {
    approvalRequests.push(req);
    if (approvalGate) await approvalGate;
    return approvalDecision;
   }
  }),
  serveUpload: createUploadServer(uploadStore, broker)
 });
 server.listen(0, '127.0.0.1');
 await once(server, 'listening');
 t.after(() => { uploadStore.revokeAll(); broker.close(); server.closeAllConnections(); server.close(); });

 const base = `http://127.0.0.1:${server.address().port}`;
 const session = '00000000-0000-4000-8000-000000000099';
 let seq = 0;
 const tab = { id: 1, grantId: 'grant-1', url: 'https://x.test/compose/post', title: 'Compose / X' };
 const postSync = (tabs, results = [], extra = {}) => fetch(`${base}/sync`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'safari-web-extension://fixture' },
  body: JSON.stringify({ tabs, results, connectionId: session, sequence: ++seq, ...extra })
 }).then(r => r.json());
 const waitForCommand = async (tabs, expectedName) => {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
   const res = await postSync(tabs);
   if (res.commands.length) {
    assert.equal(res.commands[0].name, expectedName);
    return res.commands[0];
   }
   await new Promise(r => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${expectedName}`);
 };
 const postCall = (name, args) => fetch(`${base}/call`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify({ name, args })
 }).then(r => r.json());

 await postSync([tab]);

 // 1. Pre-flight failure avoids prompting the user at all.
 const badTargetCall = postCall('upload_file', { tabId: 1, selector: '#not-file', paths: [mediaPath] });
 let cmd = await waitForCommand([tab], 'inspect_file_input');
 await postSync([tab], [{ id: cmd.id, result: { ok: false, error: 'Target element is not a file input' } }]);
 assert.match((await badTargetCall).error, /not a file input/);
 assert.equal(approvalRequests.length, 0);

 // 2. Denied approval cancels cleanly and never stages an upload; untrusted title/url are omitted.
 approvalDecision = false;
 const deniedCall = postCall('upload_file', { tabId: 1, selector: '#media', paths: [mediaPath] });
 cmd = await waitForCommand([tab], 'inspect_file_input');
 await postSync([tab], [{ id: cmd.id, result: { ok: true, multiple: true, accept: 'video/mp4' } }]);
 assert.match((await deniedCall).error, /cancelled by user/);
 assert.equal(approvalRequests.length, 1);
 assert.equal(approvalRequests[0].origin, 'https://x.test');
 assert.equal('tabTitle' in approvalRequests[0], false);
 assert.equal('url' in approvalRequests[0], false);
 assert.equal(approvalRequests[0].files[0].size, mediaBytes.length);
 assert.equal(uploadStore.entries.size, 0);

 // 3. Tab navigation during approval aborts even if the user clicks Allow.
 let releaseGate;
 approvalGate = new Promise(r => { releaseGate = r; });
 approvalDecision = true;
 const navRaceCall = postCall('upload_file', { tabId: 1, selector: '#media', paths: [mediaPath] });
 cmd = await waitForCommand([tab], 'inspect_file_input');
 await postSync([tab], [{ id: cmd.id, result: { ok: true, multiple: true, accept: 'video/mp4' } }]);
 while (approvalRequests.length < 2) await new Promise(r => setTimeout(r, 10));
 const navigatedTab = { ...tab, grantId: 'grant-2', url: 'https://other.test/' };
 await postSync([navigatedTab]);
 releaseGate();
 approvalGate = null;
 assert.match((await navRaceCall).error, /changed or access stopped/);
 assert.equal(uploadStore.entries.size, 0);

 // 4. Post-approval wake resyncs a suspended extension (>5s stale) and multi-file upload survives >5s between files.
 approvalGate = new Promise(r => { releaseGate = r; });
 const okCall = postCall('upload_file', { tabId: 1, selector: '#media', paths: [mediaPath, mediaPath2] });
 cmd = await waitForCommand([navigatedTab], 'inspect_file_input');
 await postSync([navigatedTab], [{ id: cmd.id, result: { ok: true, multiple: true, accept: 'video/mp4,image/png' } }]);
 while (approvalRequests.length < 3) await new Promise(r => setTimeout(r, 10));
 // Simulate MV3 background suspension (>5s stale lastSync) during approval; post-approval wake restores sync.
 broker.lastSync = Date.now() - 6000;
 let wakeSynced;
 const wakeDone = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Timed out waiting for post-approval wake')), 2000);
  onWake = () => {
   onWake = null;
   setTimeout(() => {
    postSync([navigatedTab]).then(res => { clearTimeout(timer); wakeSynced = res; resolve(); }, err => { clearTimeout(timer); reject(err); });
   }, 15);
  };
 });
 releaseGate();
 approvalGate = null;
 await wakeDone;
 assert.ok(wakeSynced, 'post-approval wake triggered a fresh sync');
 cmd = wakeSynced.commands[0]?.name === 'upload_file' ? wakeSynced.commands[0] : await waitForCommand([navigatedTab], 'upload_file');
 const [staged1, staged2] = cmd.args.files;
 assert.equal(staged1.size, mediaBytes.length);
 assert.equal(staged2.size, thumbBytes.length);

 // Website origin and missing auth are rejected on /upload.
 const badOrigin = await fetch(`${base}/upload`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'https://evil.example' },
  body: JSON.stringify({ uploadId: staged1.uploadId })
 });
 assert.equal(badOrigin.status, 403);
 const noAuth = await fetch(`${base}/upload`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: 'safari-web-extension://fixture' },
  body: JSON.stringify({ uploadId: staged1.uploadId })
 });
 assert.equal(noAuth.status, 401);

 // Valid extension fetch receives exact 1.2 MiB bytes; second fetch returns 404 (single-use).
 const firstFetch = await fetch(`${base}/upload`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'safari-web-extension://fixture' },
  body: JSON.stringify({ uploadId: staged1.uploadId })
 });
 assert.equal(firstFetch.status, 200);
 assert.deepEqual(Buffer.from(await firstFetch.arrayBuffer()), mediaBytes);

 const replayFetch = await fetch(`${base}/upload`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'safari-web-extension://fixture' },
  body: JSON.stringify({ uploadId: staged1.uploadId })
 });
 assert.equal(replayFetch.status, 404);

 // File 2 still succeeds even after >5s has elapsed since last /sync while upload_file is pending.
 broker.lastSync = Date.now() - 6000;
 const secondFetch = await fetch(`${base}/upload`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'safari-web-extension://fixture' },
  body: JSON.stringify({ uploadId: staged2.uploadId })
 });
 assert.equal(secondFetch.status, 200);
 assert.deepEqual(Buffer.from(await secondFetch.arrayBuffer()), thumbBytes);

 await postSync([navigatedTab], [{ id: cmd.id, result: { uploaded: true, files: [{ name: 'demo.mp4', size: mediaBytes.length, mimeType: 'video/mp4' }, { name: 'thumb.png', size: thumbBytes.length, mimeType: 'image/png' }] } }]);
 assert.deepEqual(await okCall, { uploaded: true, files: [{ name: 'demo.mp4', size: mediaBytes.length, mimeType: 'video/mp4' }, { name: 'thumb.png', size: thumbBytes.length, mimeType: 'image/png' }] });

 // 5. File modified during approval is rejected before staging.
 const mutablePath = join(root, 'mutable.txt');
 await writeFile(mutablePath, 'original');
 approvalGate = new Promise(r => { releaseGate = r; });
 const modifiedCall = postCall('upload_file', { tabId: 1, selector: '#media', paths: [mutablePath] });
 cmd = await waitForCommand([navigatedTab], 'inspect_file_input');
 await postSync([navigatedTab], [{ id: cmd.id, result: { ok: true, multiple: true, accept: '' } }]);
 while (approvalRequests.length < 4) await new Promise(r => setTimeout(r, 10));
 await writeFile(mutablePath, 'original-plus-unapproved-bytes');
 releaseGate();
 approvalGate = null;
 assert.match((await modifiedCall).error, /File changed during upload approval/);

 // 6. Stop immediately revokes staged upload tokens.
 const stopCall = postCall('upload_file', { tabId: 1, selector: '#media', paths: [mediaPath] });
 cmd = await waitForCommand([navigatedTab], 'inspect_file_input');
 await postSync([navigatedTab], [{ id: cmd.id, result: { ok: true, multiple: true, accept: 'video/mp4' } }]);
 cmd = await waitForCommand([navigatedTab], 'upload_file');
 const revokedId = cmd.args.files[0].uploadId;
 await postSync([], [], { stopped: true });
 const afterStopFetch = await fetch(`${base}/upload`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'safari-web-extension://fixture' },
  body: JSON.stringify({ uploadId: revokedId })
 });
 assert.equal(afterStopFetch.status, 404);
 assert.match((await stopCall).error, /revoked|stopped|unavailable/i);
});

test('long-poll /poll wakes immediately on commands, skips native wake while connected, supports unchanged /sync and on-demand refresh', async t => {
 const broker = new Broker();
 let wakeCount = 0;
 const server = createTransport(broker, token, { wake: () => { wakeCount++; } });
 server.listen(0, '127.0.0.1');
 await once(server, 'listening');
 t.after(() => { broker.close(); server.closeAllConnections(); server.close(); });
 const base = `http://127.0.0.1:${server.address().port}`;
 const session = '00000000-0000-4000-8000-000000000077';
 const extHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'safari-web-extension://fixture' };
 const postSync = (payload) => fetch(`${base}/sync`, { method: 'POST', headers: extHeaders, body: JSON.stringify({ connectionId: session, dequeue: false, ...payload }) }).then(r => r.json());
 const postPoll = (waitMs = 5000, signal) => fetch(`${base}/poll`, { method: 'POST', headers: extHeaders, body: JSON.stringify({ connectionId: session, waitMs }), signal });
 const postCall = (name, args) => fetch(`${base}/call`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ name, args }) }).then(r => r.json());

 // Website origin is rejected on /poll.
 const badOrigin = await fetch(`${base}/poll`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'https://evil.example' }, body: JSON.stringify({ connectionId: session, waitMs: 500 }) });
 assert.equal(badOrigin.status, 403);

 // Initial full sync establishes tabs.
 const waitUntil = async (predicate, label, timeoutMs = 1500) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
   if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
   await new Promise(r => setTimeout(r, 5));
  }
 };
 const sync1 = await postSync({ sequence: 1, tabs: [fixture], results: [] });
 assert.deepEqual(sync1, { ok: true });

 // Open long-poll; verify command wakes it immediately without invoking wake().
 const poll1Promise = postPoll(10000).then(r => r.json());
 await waitUntil(() => broker.hasActivePoll(), 'initial active poll');
 assert.equal(broker.isConnected(), true);
 const started = Date.now();
 const callPromise = postCall('read_page', { tabId: 1 });
 const poll1 = await poll1Promise;
 assert.ok(Date.now() - started < 1000, 'command woke long-poll immediately');
 assert.equal(poll1.commands.length, 1);
 assert.equal(poll1.commands[0].name, 'read_page');
 assert.equal(wakeCount, 0, 'active long-poll avoids spawning native wake');

 // Deliver result via unchanged:true without re-sending tabs array.
 await postSync({ sequence: 2, unchanged: true, results: [{ id: poll1.commands[0].id, result: { text: 'Fast reply' } }] });
 assert.deepEqual(await callPromise, { text: 'Fast reply' });
 assert.equal(broker.tabs.length, 1, 'unchanged sync preserved broker tabs');

 // Stale discovery triggers on-demand refresh over active /poll on list_tabs.
 broker.lastDiscoverySync = Date.now() - 6000;
 const poll2Promise = postPoll(10000).then(r => r.json());
 await waitUntil(() => broker.hasActivePoll(), 'refresh active poll');
 const listPromise = postCall('list_tabs', {});
 const poll2 = await poll2Promise;
 assert.equal(poll2.refresh, true);
 await postSync({ sequence: 3, tabs: [{ ...fixture, title: 'Refreshed' }], results: [] });
 assert.deepEqual(await listPromise, [{ id: 1, url: 'https://example.test', title: 'Refreshed' }]);
 assert.equal(wakeCount, 0);

 // Aborting /poll cleans up the waiter so broker.hasActivePoll() drops immediately.
 const abortCtrl = new AbortController();
 const abortedPoll = postPoll(10000, abortCtrl.signal).catch(() => {});
 await waitUntil(() => broker.hasActivePoll(), 'abortable active poll');
 abortCtrl.abort();
 await abortedPoll;
 await waitUntil(() => !broker.hasActivePoll(), 'aborted poll cleanup');
 assert.equal(broker.hasActivePoll(), false);

 // Closing broker wakes an open /poll with {closing: true}.
 const poll3Promise = postPoll(10000).then(r => r.json());
 await waitUntil(() => broker.hasActivePoll(), 'closing active poll');
 broker.close();
 const poll3 = await poll3Promise;
 assert.equal(poll3.closing, true);
});

test('commands and uploads submitted while Stopped fail immediately even after >5s and never run on Resume', async t => {
 const uploadStore = new UploadStore();
 const broker = new Broker({ onStop: () => uploadStore.revokeAll() });
 let wakeCount = 0;
 const server = createTransport(broker, token, {
  wake: () => { wakeCount++; },
  upload: createUploadHandler({ broker, uploadStore, wake: () => { wakeCount++; }, confirmUpload: async () => true }),
  serveUpload: createUploadServer(uploadStore, broker)
 });
 server.listen(0, '127.0.0.1');
 await once(server, 'listening');
 t.after(() => { uploadStore.revokeAll(); broker.close(); server.closeAllConnections(); server.close(); });
 const base = `http://127.0.0.1:${server.address().port}`;
 const session = '00000000-0000-4000-8000-000000000090';
 const extHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'safari-web-extension://fixture' };
 const postSync = (payload) => fetch(`${base}/sync`, { method: 'POST', headers: extHeaders, body: JSON.stringify({ connectionId: session, dequeue: false, ...payload }) }).then(r => r.json());
 const postCall = (name, args) => fetch(`${base}/call`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ name, args }) }).then(r => r.json());

 await postSync({ sequence: 1, tabs: [fixture], results: [] });
 await postSync({ sequence: 2, tabs: [], results: [], stopped: true });
 // Simulate >5s elapsed since Stop (no polling while Stopped).
 broker.lastSync = Date.now() - 6000;
 const clickRes = await postCall('click', { tabId: 1, handle: 'h1' });
 assert.match(clickRes.error, /unavailable/);
 const listRes = await postCall('list_tabs', {});
 assert.deepEqual(listRes, []);
 const uploadRes = await postCall('upload_file', { tabId: 1, selector: '#f', paths: ['/tmp/nonexistent'] });
 assert.match(uploadRes.error, /unavailable/);
 assert.equal(wakeCount, 0, 'stopped broker never wakes or waits for Resume');
 // Resuming must not find any queued command from while Stopped.
 await postSync({ sequence: 3, tabs: [{ ...fixture, grantId: 'resumed-grant' }], results: [], stopped: false });
 assert.equal(broker.queue.length, 0);
});

test('a tab navigating after more than 60s of quiet long-poll still gets waitForTab', async () => {
 const broker = new Broker({ tabWait: 2000, recentTab: 60000 });
 const session = '00000000-0000-4000-8000-000000000088';
 broker.sync([fixture], [], { connectionId: session, sequence: 1, dequeue: false });
 // Simulate >60s quiet period with active long-poll (seen timestamp is stale, but tab stayed in broker.tabs).
 broker.seen.set(1, Date.now() - 70000);
 const ac = new AbortController();
 const poll = broker.waitForPoll(session, 5000, ac.signal);
 // Tab begins loading and disappears from tabs; sync must refresh seen from previous tabs before pruning.
 broker.sync([], [], { connectionId: session, sequence: 2, dequeue: false });
 const pending = broker.call('read_page', { tabId: 1 });
 setTimeout(() => broker.sync([{ ...fixture, grantId: 'grant-2' }], [], { connectionId: session, sequence: 3, dequeue: false }), 25);
 const pollReply = await poll;
 assert.equal(pollReply.commands.length, 1);
 assert.equal(pollReply.commands[0].grantId, 'grant-2');
 broker.sync(undefined, [{ id: pollReply.commands[0].id, result: { text: 'After quiet nav' } }], { connectionId: session, sequence: 4, unchanged: true, dequeue: false });
 assert.deepEqual(await pending, { text: 'After quiet nav' });
 broker.close();
});

test('a slow command exceeding 5s does not wipe broker tabs before unchanged result sync restores liveness', async () => {
 const broker = new Broker();
 const session = '00000000-0000-4000-8000-000000000089';
 broker.sync([fixture], [], { connectionId: session, sequence: 1, dequeue: false });
 const ac = new AbortController();
 const poll = broker.waitForPoll(session, 5000, ac.signal);
 const pending = broker.call('read_page', { tabId: 1 });
 const pollReply = await poll;
 // Simulate >5s elapsed while command executes (no open /poll).
 broker.lastSync = Date.now() - 6000;
 // Concurrent list_tabs / getTab see disconnected empty view without destroying broker.tabs.
 assert.deepEqual(await broker.call('list_tabs'), []);
 assert.equal(broker.getTab(1), null);
 // Command finishes and delivers result via unchanged:true; tabs remain intact once liveness resumes.
 broker.sync(undefined, [{ id: pollReply.commands[0].id, result: { text: 'Slow OK' } }], { connectionId: session, sequence: 2, unchanged: true, dequeue: false });
 assert.deepEqual(await pending, { text: 'Slow OK' });
 assert.deepEqual(await broker.call('list_tabs'), [{ id: 1, url: 'https://example.test', title: undefined }]);
 assert.equal(broker.getTab(1)?.id, 1);
 broker.close();
});

test('an already-aborted poll never dequeues pending commands or refreshes liveness', async () => {
 const broker = new Broker();
 const session = '00000000-0000-4000-8000-000000000091';
 broker.sync([fixture], [], { connectionId: session, sequence: 1, dequeue: false });
 const pending = broker.call('read_page', { tabId: 1 });
 const staleSync = Date.now() - 2000;
 broker.lastSync = staleSync;
 const aborted = new AbortController();
 aborted.abort();
 const deadReply = await broker.waitForPoll(session, 5000, aborted.signal);
 assert.deepEqual(deadReply.commands, []);
 assert.equal(broker.queue.length, 1, 'aborted poll leaves queued command intact');
 assert.equal(broker.lastSync, staleSync, 'aborted poll does not refresh liveness');
 const liveReply = await broker.waitForPoll(session, 5000);
 assert.equal(liveReply.commands.length, 1);
 broker.sync(undefined, [{ id: liveReply.commands[0].id, result: { text: 'Delivered' } }], { connectionId: session, sequence: 2, unchanged: true, dequeue: false });
 assert.deepEqual(await pending, { text: 'Delivered' });
 broker.close();
});
