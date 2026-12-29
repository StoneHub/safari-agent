import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { Broker } from './broker.mjs';
import { createTransport } from './transport.mjs';
import { publishConnection, removeConnection } from './connection.mjs';
import { UploadStore, createUploadHandler, createUploadServer } from './uploads.mjs';

const token = randomBytes(32).toString('hex');
const uploadStore = new UploadStore();
const broker = new Broker({ onStop: () => uploadStore.revokeAll() });
const clients = new Map();
let lastClient = Date.now(), closing = false, lastWake = 0, activeApprovals = 0;
const wake = () => {
  if (process.env.SAFARI_AGENT_CONNECTION_DIR) return; // Isolated tests never wake the real browser.
  if (Date.now() - lastWake < 400) return;
  lastWake = Date.now();
  execFile('/Applications/Safari Agent.app/Contents/MacOS/Safari Agent', ['--bridge-wake'], {timeout:4000}, () => {});
};
const server = createTransport(broker, token, {
  wake,
  upload: createUploadHandler({
    broker,
    uploadStore,
    wake,
    onApprovalStart: () => { activeApprovals++; },
    onApprovalEnd: () => { activeApprovals = Math.max(0, activeApprovals - 1); lastClient = Date.now(); }
  }),
  serveUpload: createUploadServer(uploadStore, broker),
  status: () => {
    const extensionConnected = broker.isConnected();
    return {
      version: 1,
      pid: process.pid,
      extensionConnected: extensionConnected || broker.stopped,
      availableTabs: extensionConnected && !broker.stopped ? broker.tabs.length : 0,
      stopped: broker.stopped,
      diagnostics: extensionConnected && !broker.stopped ? broker.diagnostics : null
    };
  },
  lease: ({clientId,active}) => {
    if (typeof clientId !== 'string' || !/^[a-f0-9-]{36}$/.test(clientId)) throw new Error('Invalid client lease');
    if (active) clients.set(clientId,Date.now()); else clients.delete(clientId);
    lastClient = Date.now();
    return {ok:true};
  }
});
async function close() {
  if (closing) return;
  closing = true;
  clearInterval(idle);
  uploadStore.revokeAll();
  const hadPoll = broker.hasActivePoll();
  broker.close();
  // Allow an in-flight /poll response to flush {closing:true} so the extension drops cleanly to idle.
  if (hadPoll) await new Promise(resolve => setTimeout(resolve, 50));
  server.closeAllConnections(); server.close();
  await removeConnection(token);
}
const idle = setInterval(() => {
  for (const [id,time] of clients) if (Date.now()-time > 45000) clients.delete(id);
  if (!clients.size && !broker.pending.size && !activeApprovals && Date.now()-lastClient > 45000) close();
},5000);
for (const signal of ['SIGTERM','SIGINT']) process.on(signal,close);
server.on('error', () => { clearInterval(idle); process.exitCode = 1; });
server.listen(Number(process.env.SAFARI_AGENT_PORT || 19447),'127.0.0.1',async () => {
  try {
    await publishConnection({version:1,port:server.address().port,token,pid:process.pid});
    wake();
  } catch { console.error('Safari Agent could not publish its private native connection. Open the installed extension once and retry.'); await close(); process.exitCode=1; }
});
