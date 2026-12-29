import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, stat, chmod, readFile, writeFile, symlink, unlink, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import { connectionPath, prepareDirectory, publishConnection, readConnection, removeConnection, connectionRequest } from '../src/connection.mjs';
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const synthetic = token => ({version:1,port:19447,token,pid:process.pid});
async function fixture(run) {
 const root=await mkdtemp(join(tmpdir(),'safari-agent-connection-'));
 const previous=process.env.SAFARI_AGENT_CONNECTION_DIR;
 process.env.SAFARI_AGENT_CONNECTION_DIR=join(root,'private');
 try {await run(root);} finally {
  if(previous===undefined)delete process.env.SAFARI_AGENT_CONNECTION_DIR;else process.env.SAFARI_AGENT_CONNECTION_DIR=previous;
  await rm(root,{recursive:true,force:true});
 }
}
test('descriptor publication is atomic/private and removes only its own token',()=>fixture(async root=>{
 const first=synthetic('a'.repeat(64)), second=synthetic('b'.repeat(64));
 await publishConnection(first);
 assert.equal((await stat(join(root,'private'))).mode&0o777,0o700);
 assert.equal((await stat(connectionPath())).mode&0o777,0o600);
 assert.deepEqual(await readConnection(),first);
 await publishConnection(second);
 assert.deepEqual(await readConnection(),second);
 assert.deepEqual(await readdir(join(root,'private')),['connection.json'],'no partially published files remain');
 await removeConnection(first.token);assert.deepEqual(await readConnection(),second,'old daemon cannot remove replacement descriptor');
 await removeConnection(second.token);await assert.rejects(readConnection(),{code:'ENOENT'});
}));
test('descriptor reader rejects permissive modes, symlinks and foreign ownership',()=>fixture(async root=>{
 await publishConnection(synthetic('a'.repeat(64)));
 const path=connectionPath();
 await chmod(path,0o644);await assert.rejects(readConnection(),/Unsafe native connection descriptor/);await chmod(path,0o600);
 const directory=join(root,'private');
 await chmod(directory,0o755);await assert.rejects(readConnection(),/Unsafe native connection directory/);await chmod(directory,0o700);
 const originalUID=process.getuid;
 try {process.getuid=()=>originalUID()+1;await assert.rejects(readConnection(),/Unsafe native connection directory/);} finally {process.getuid=originalUID;}
 await unlink(path);const outside=join(root,'sentinel.json');const text=JSON.stringify(synthetic('c'.repeat(64)));
 await writeFile(outside,text,{mode:0o600});await symlink(outside,path);
 await assert.rejects(readConnection());
 assert.equal(await readFile(outside,'utf8'),text,'reader never modifies symlink target');
 await unlink(path);await rm(directory,{recursive:true});
 await symlink(root,directory);await assert.rejects(prepareDirectory(),/private and owned/);
}));
test('descriptor reader rejects oversized and malformed records',()=>fixture(async()=>{
 await prepareDirectory();
 const path=connectionPath();
 await writeFile(path,'x'.repeat(4097),{mode:0o600});await assert.rejects(readConnection(),/Unsafe native connection descriptor/);
 for(const record of [synthetic('short'),{...synthetic('a'.repeat(64)),port:80},{...synthetic('a'.repeat(64)),pid:0}]){
  await writeFile(path,JSON.stringify(record));await assert.rejects(readConnection(),/Invalid native connection descriptor/);
 }
}));

function mcp(environment) {
 const child=spawn(process.execPath,['src/server.mjs'],{cwd:new URL('..',import.meta.url),env:environment,stdio:['pipe','pipe','pipe']});
 const lines=readline.createInterface({input:child.stdout})[Symbol.asyncIterator]();
 // Drain private child diagnostics; no credentials/content are printed by tests.
 child.stderr.resume();
 let id=0;
 return {child,request:async(method,params={})=>{
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
  let timeout;
  try {return JSON.parse((await Promise.race([lines.next(),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('Synthetic MCP reply timeout')),10000);})])).value);}
  finally {clearTimeout(timeout);}
 }};
}
test('invalid list_tabs filters fail before opening a bridge or echoing the query',()=>fixture(async()=>{
 const client=mcp({...process.env,SAFARI_AGENT_PORT:'0'});
 try {
  for(const args of [null,[],{unknown:true},{limit:0},{limit:501},{limit:2.5},{tabId:'7'},
   {query:' '},{query:'x'.repeat(201)},{query:42},{origin:'file:///fixture'},
   {origin:'https://private-marker@one.test'},{origin:'https://one.test/path'},
   {origin:'https://one.test?private-marker'},{origin:'https://one.test#fragment'}]){
   const {result}=await client.request('tools/call',{name:'list_tabs',arguments:args});
   assert.equal(result.isError,true);
   assert.doesNotMatch(result.content[0].text,/private-marker/);
  }
  await assert.rejects(readConnection(),{code:'ENOENT'});
 } finally {client.child.stdin.end();client.child.kill();}
}));

test('two MCP clients share one isolated daemon and filter only current synthetic tabs',()=>fixture(async()=>{
 const environment={...process.env,SAFARI_AGENT_PORT:'0'};
 const first=mcp(environment), second=mcp(environment);
 let ownedDaemon;
 try {
  assert.equal((await first.request('initialize')).result.serverInfo.name,'safari-agent');
  const firstCall=first.request('tools/call',{name:'list_tabs',arguments:{}}).catch(error=>({testFailure:error}));
  const deadline=Date.now()+7000;
  while(Date.now()<deadline){
   try {ownedDaemon=await readConnection();break;} catch {await pause(25);}
  }
  assert.ok(ownedDaemon,'our isolated descriptor was published');
  assert.notEqual(ownedDaemon.pid,process.pid);
  const session=randomUUID();
  await connectionRequest(ownedDaemon,'/sync',{tabs:[],results:[],connectionId:session,sequence:1});
  const firstResult=await firstCall;
  assert.equal(firstResult.testFailure,undefined);
  assert.equal(firstResult.result.isError,undefined);
  assert.deepEqual(JSON.parse(firstResult.result.content[0].text),[]);
  assert.equal((await second.request('initialize')).result.serverInfo.name,'safari-agent');
  const secondResult=await second.request('tools/call',{name:'list_tabs',arguments:{}});
  assert.equal(secondResult.result.isError,undefined);
  assert.equal((await readConnection()).pid,ownedDaemon.pid,'second MCP client reused the established daemon');
  assert.equal((await connectionRequest(ownedDaemon,'/status')).pid,ownedDaemon.pid);

  // Same title across origins and two tabs at one origin. Only synthetic
  // metadata reaches this daemon, even if Safari is running.
  const tabs=[
   {id:7,url:'https://one.test:8443/report',title:'Quarterly report'},
   {id:8,url:'https://two.test/',title:'Quarterly report'},
   {id:9,url:'https://one.test:8443/report?onlyInURL',title:'Dashboard'}
  ];
  const sync=async(sequence,entries)=>connectionRequest(ownedDaemon,'/sync',{
   tabs:entries.map(tab=>({...tab,grantId:randomUUID()})),results:[],connectionId:session,sequence
  });
  await sync(2,tabs);
  const list=async args=>{
   const {result}=await first.request('tools/call',{name:'list_tabs',arguments:args});
   assert.equal(result.isError,undefined);
   return [JSON.parse(result.content[0].text),result.content[1]?.text];
  };
  assert.deepEqual(await list({}),[tabs,undefined]);
  assert.deepEqual(await list({query:'REPORT',origin:'https://ONE.test:8443/'}),[[tabs[0]],undefined]);
  assert.deepEqual(await list({tabId:8}),[[tabs[1]],undefined]);
  assert.deepEqual(await list({origin:'https://two.test:443'}),[[tabs[1]],undefined]);
  assert.deepEqual((await list({query:'onlyInURL'}))[0],[]);
  assert.deepEqual((await list({tabId:8,origin:'https://one.test:8443'}))[0],[]);
  assert.deepEqual((await list({query:'.*'}))[0],[]);
  const [limited,note]=await list({query:'one.test',limit:1});
  assert.deepEqual(limited,[tabs[0]]);
  assert.match(note,/1 more/);
  const [miss,reason]=await list({origin:'https://one.test'});
  assert.deepEqual(miss,[]);
  assert.match(reason,/No matching/);
  await sync(3,[tabs[2],tabs[0]]);
  assert.deepEqual((await list({tabId:7}))[0],[tabs[0]]);
  assert.deepEqual((await list({tabId:8}))[0],[]);
  await sync(4,[]);
  assert.match((await list({query:'report'}))[1],/discovery/);
 } finally {
  // Close only subprocesses spawned here, and the daemon proved by this fixture's descriptor.
  for(const client of [first,second]){
   client.child.stdin.end();
   if(client.child.exitCode===null)client.child.kill('SIGTERM');
  }
  if(ownedDaemon){
   const current=await readConnection().catch(()=>null);
   if(current?.pid===ownedDaemon.pid && current.token===ownedDaemon.token){
    process.kill(ownedDaemon.pid,'SIGTERM');
    const deadline=Date.now()+3000;
    while(Date.now()<deadline && await readConnection().catch(()=>null))await pause(25);
    await assert.rejects(readConnection(),{code:'ENOENT'});
   }
  }
 }
}));

test('isolated daemon notifies open /poll with closing:true on shutdown and preserves stopped status without polling',()=>fixture(async()=>{
 const environment={...process.env,SAFARI_AGENT_PORT:'0'};
 const client=mcp(environment);
 let ownedDaemon;
 try {
  assert.equal((await client.request('initialize')).result.serverInfo.name,'safari-agent');
  const firstCall=client.request('tools/call',{name:'list_tabs',arguments:{}}).catch(error=>({testFailure:error}));
  const deadline=Date.now()+7000;
  while(Date.now()<deadline){
   try {ownedDaemon=await readConnection();break;} catch {await pause(25);}
  }
  assert.ok(ownedDaemon,'isolated daemon started');
  const session=randomUUID();
  await connectionRequest(ownedDaemon,'/sync',{tabs:[],results:[],connectionId:session,sequence:1,dequeue:false});
  await firstCall;
  // Open /poll, then stop the daemon and verify it cleanly sends {closing:true}.
  const pollPromise=connectionRequest(ownedDaemon,'/poll',{connectionId:session,waitMs:10000},5000);
  await pause(40);
  // Also verify stopped status persists on /status after a single stopped:true sync.
  await connectionRequest(ownedDaemon,'/sync',{tabs:[],results:[],connectionId:session,sequence:2,stopped:true,dequeue:false});
  const stoppedStatus=await connectionRequest(ownedDaemon,'/status');
  assert.equal(stoppedStatus.stopped,true);
  assert.equal(stoppedStatus.extensionConnected,true);
  await pollPromise;
  // Resume with a non-stopped sync, re-open /poll, then SIGTERM daemon to prove {closing:true}.
  await connectionRequest(ownedDaemon,'/sync',{tabs:[],results:[],connectionId:session,sequence:3,stopped:false,dequeue:false});
  const closePollPromise=connectionRequest(ownedDaemon,'/poll',{connectionId:session,waitMs:10000},5000);
  await pause(40);
  process.kill(ownedDaemon.pid,'SIGTERM');
  const pollReply=await closePollPromise;
  assert.equal(pollReply.closing,true);
  const stopDeadline=Date.now()+3000;
  while(Date.now()<stopDeadline && await readConnection().catch(()=>null))await pause(25);
  await assert.rejects(readConnection(),{code:'ENOENT'});
 } finally {
  client.child.stdin.end();
  if(client.child.exitCode===null)client.child.kill('SIGTERM');
  if(ownedDaemon){
   const current=await readConnection().catch(()=>null);
   if(current?.pid===ownedDaemon.pid && current.token===ownedDaemon.token)process.kill(ownedDaemon.pid,'SIGTERM');
  }
 }
}));
