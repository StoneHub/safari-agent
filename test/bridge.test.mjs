import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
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
 broker.call('type',{tabId:1,selector:'#name',text:'Ada',append:true}).catch(()=>{});
 assert.deepEqual(broker.sync([fixture]).map(job => job.name),['click','click','click','type']);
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
 const sshDir = join(fakeHome, '.ssh');
 const groupDir = join(fakeHome, 'Library', 'Group Containers', 'ABCDE12345.app.stonehub.safari-agent');
 await mkdir(sshDir, { recursive: true });
 await mkdir(groupDir, { recursive: true });
 const keyFile = join(sshDir, 'id_ed25519');
 const groupFile = join(groupDir, 'connection.json');
 const goodFile = join(root, 'clip.mp4');
 const emptyFile = join(root, 'empty.txt');
 const bigFile = join(root, 'big.bin');
 const sneakyLink = join(root, 'innocent.png');
 await writeFile(keyFile, 'fake-key');
 await writeFile(groupFile, '{}');
 await writeFile(goodFile, Buffer.alloc(1024, 0x55));
 await writeFile(emptyFile, '');
 await writeFile(bigFile, Buffer.alloc(2048, 0x11));
 await symlink(keyFile, sneakyLink);

 const opts = { home: fakeHome, maxFileBytes: 1500, maxTotalBytes: 2500 };
 assert.equal(isDeniedPath(join(fakeHome, '.ssh', 'id_ed25519'), { home: fakeHome }), true);
 assert.equal(isDeniedPath(join(fakeHome, '.aws', 'credentials'), { home: fakeHome }), true);
 assert.equal(isDeniedPath(groupFile, { home: fakeHome }), true);

 await assert.rejects(prepareUploadFiles(['relative/clip.mp4'], opts), /absolute/);
 await assert.rejects(prepareUploadFiles([root], opts), /regular file/);
 await assert.rejects(prepareUploadFiles([emptyFile], opts), /empty/);
 await assert.rejects(prepareUploadFiles([bigFile], opts), /limit/);
 await assert.rejects(prepareUploadFiles([keyFile], opts), /protected directory/);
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
 const mediaBytes = Buffer.alloc(1200 * 1024);
 for (let i = 0; i < mediaBytes.length; i++) mediaBytes[i] = i & 0xff;
 await writeFile(mediaPath, mediaBytes);

 const uploadStore = new UploadStore();
 const broker = new Broker({ onStop: () => uploadStore.revokeAll() });
 let approvalDecision = false;
 let approvalRequests = [];
 let approvalGate = null;
 const server = createTransport(broker, token, {
  wake: () => {},
  upload: createUploadHandler({
   broker,
   uploadStore,
   wake: () => {},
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
 const postCall = (name, args) => fetch(`${base}/call`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify({ name, args })
 }).then(r => r.json());

 await postSync([tab]);

 // 1. Pre-flight failure avoids prompting the user at all.
 const badTargetCall = postCall('upload_file', { tabId: 1, selector: '#not-file', paths: [mediaPath] });
 await new Promise(r => setTimeout(r, 20));
 let { commands } = await postSync([tab]);
 assert.equal(commands[0].name, 'inspect_file_input');
 await postSync([tab], [{ id: commands[0].id, result: { ok: false, error: 'Target element is not a file input' } }]);
 assert.match((await badTargetCall).error, /not a file input/);
 assert.equal(approvalRequests.length, 0);

 // 2. Denied approval cancels cleanly and never stages an upload.
 approvalDecision = false;
 const deniedCall = postCall('upload_file', { tabId: 1, selector: '#media', paths: [mediaPath] });
 await new Promise(r => setTimeout(r, 20));
 ({ commands } = await postSync([tab]));
 await postSync([tab], [{ id: commands[0].id, result: { ok: true, multiple: true, accept: 'video/mp4' } }]);
 assert.match((await deniedCall).error, /cancelled by user/);
 assert.equal(approvalRequests.length, 1);
 assert.equal(approvalRequests[0].origin, 'https://x.test');
 assert.equal(approvalRequests[0].files[0].size, mediaBytes.length);
 assert.equal(uploadStore.entries.size, 0);

 // 3. Tab navigation during approval aborts even if the user clicks Allow.
 let releaseGate;
 approvalGate = new Promise(r => { releaseGate = r; });
 approvalDecision = true;
 const navRaceCall = postCall('upload_file', { tabId: 1, selector: '#media', paths: [mediaPath] });
 await new Promise(r => setTimeout(r, 20));
 ({ commands } = await postSync([tab]));
 await postSync([tab], [{ id: commands[0].id, result: { ok: true, multiple: true, accept: 'video/mp4' } }]);
 await new Promise(r => setTimeout(r, 20));
 const navigatedTab = { ...tab, grantId: 'grant-2', url: 'https://other.test/' };
 await postSync([navigatedTab]);
 releaseGate();
 approvalGate = null;
 assert.match((await navRaceCall).error, /changed or access stopped/);
 assert.equal(uploadStore.entries.size, 0);

 // 4. Approved upload serves exact binary bytes once over /upload, rejects bad auth/origin, and returns result.
 const okCall = postCall('upload_file', { tabId: 1, selector: '#media', paths: [mediaPath] });
 await new Promise(r => setTimeout(r, 20));
 ({ commands } = await postSync([navigatedTab]));
 assert.equal(commands[0].name, 'inspect_file_input');
 await postSync([navigatedTab], [{ id: commands[0].id, result: { ok: true, multiple: true, accept: 'video/mp4' } }]);
 await new Promise(r => setTimeout(r, 20));
 ({ commands } = await postSync([navigatedTab]));
 assert.equal(commands[0].name, 'upload_file');
 const staged = commands[0].args.files[0];
 assert.equal(staged.size, mediaBytes.length);

 // Website origin and missing auth are rejected on /upload.
 const badOrigin = await fetch(`${base}/upload`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'https://evil.example' },
  body: JSON.stringify({ uploadId: staged.uploadId })
 });
 assert.equal(badOrigin.status, 403);
 const noAuth = await fetch(`${base}/upload`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: 'safari-web-extension://fixture' },
  body: JSON.stringify({ uploadId: staged.uploadId })
 });
 assert.equal(noAuth.status, 401);

 // Valid extension fetch receives exact 1.2 MiB bytes; second fetch returns 404 (single-use).
 const firstFetch = await fetch(`${base}/upload`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'safari-web-extension://fixture' },
  body: JSON.stringify({ uploadId: staged.uploadId })
 });
 assert.equal(firstFetch.status, 200);
 const downloaded = Buffer.from(await firstFetch.arrayBuffer());
 assert.deepEqual(downloaded, mediaBytes);

 const replayFetch = await fetch(`${base}/upload`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'safari-web-extension://fixture' },
  body: JSON.stringify({ uploadId: staged.uploadId })
 });
 assert.equal(replayFetch.status, 404);

 await postSync([navigatedTab], [{ id: commands[0].id, result: { uploaded: true, files: [{ name: 'demo.mp4', size: mediaBytes.length, mimeType: 'video/mp4' }] } }]);
 assert.deepEqual(await okCall, { uploaded: true, files: [{ name: 'demo.mp4', size: mediaBytes.length, mimeType: 'video/mp4' }] });

 // 5. Stop immediately revokes staged upload tokens.
 const stopCall = postCall('upload_file', { tabId: 1, selector: '#media', paths: [mediaPath] });
 await new Promise(r => setTimeout(r, 20));
 ({ commands } = await postSync([navigatedTab]));
 await postSync([navigatedTab], [{ id: commands[0].id, result: { ok: true, multiple: true, accept: 'video/mp4' } }]);
 await new Promise(r => setTimeout(r, 20));
 ({ commands } = await postSync([navigatedTab]));
 const revokedId = commands[0].args.files[0].uploadId;
 await postSync([], [], { stopped: true });
 const afterStopFetch = await fetch(`${base}/upload`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'safari-web-extension://fixture' },
  body: JSON.stringify({ uploadId: revokedId })
 });
 assert.equal(afterStopFetch.status, 404);
 assert.match((await stopCall).error, /revoked|stopped|unavailable/i);
});
