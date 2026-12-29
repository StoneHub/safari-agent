const grants = new Map(), outgoing = new Map(), knownDocuments = new Map();
// Remember the document a navigation is replacing, so a reload of the same URL
// cannot re-grant the old page before the new one replaces it. knownDocuments
// is non-authorizing and persists across idle so a reload started while idle
// still fences out the outgoing document after wake.
function release(id) {
  const document = grants.get(id)?.document ?? knownDocuments.get(id);
  if (document) outgoing.set(id,document);
  grants.delete(id);
  invalidateDiscovery();
}
let pairing = null, syncing = false, executingCommands = false;
let syncQueued = false, syncForceTabs = false, syncForceSend = false, syncConnectIfIdle = false;
let results = [];
let status = 'Idle — ready for local agent', generation = 0;
let stopped = true, initialized = false, pendingWake = false, wakeRequested = false;
const DISCOVERY_FAILED = Symbol('discovery-failed');
let syncController = null, pollController = null, uploadController = null, discoveryAbort = null, nativePort = null;
let pollingKey = null;
let syncDebounceTimer = null, loadingRetryTimer = null, loadingRetryStartedAt = 0;
let reconnectTimer = null, reconnectAttempt = 0;
let lastSyncedSnapshot = null, lastSyncedTabs = null, lastDiscoveryHadLoading = false;
const RECONNECT_DELAYS_MS = [400, 1200, 3000];
const POLL_WAIT_MS = 25000, POLL_TIMEOUT_MS = 30000;
const LOADING_RETRY_MS = 250, LOADING_RETRY_MAX_MS = 15000;
const connectionId = crypto.randomUUID();
let sequence = 0;
let discoveryVersion = 0, cachedDiscovery = null;
// Counts only (never URLs or titles): why open tabs are not available. Lets the
// bridge and popup explain an empty tab list instead of returning a bare [].
let diagnostics = null;
const emptyDiagnostics = () => ({open:0,private:0,unknownWindow:0,notWeb:0,noAccess:0,unreadable:0,loading:0,available:0});
function invalidateDiscovery() { discoveryVersion++; cachedDiscovery = null; }
const within = (promise, ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(new Error('Aborted')); return; }
  const onAbort = () => { clearTimeout(timer); reject(new Error('Aborted')); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); reject(new Error('Timed out')); }, ms);
  signal?.addEventListener('abort', onAbort, {once:true});
  promise.then(
    value => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(value); },
    error => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(error); }
  );
});
const safeURL = url => {
  try { const parsed = new URL(url); return ['http:', 'https:'].includes(parsed.protocol) && !!parsed.hostname; }
  catch { return false; }
};
// Loading tabs stay eligible: their new document is granted once it reports
// the tab's URL and has parsed (readyState interactive), not at the load event.
const eligibleTab = tab => Number.isInteger(tab?.id) && tab.incognito === false && safeURL(tab.url);
async function hostAllowed(url) {
  if (!safeURL(url)) return false;
  try {
    // Safari match-pattern hosts cannot contain a port. Host permissions cover
    // all ports; the actual tab URL remains unchanged for document checks.
    const parsed = new URL(url);
    return await browser.permissions.contains({origins:[`${parsed.protocol}//${parsed.hostname}/*`]});
  }
  catch { return false; }
}
const current = epoch => epoch === generation && !stopped;
function clearTimers() {
  if (syncDebounceTimer) { clearTimeout(syncDebounceTimer); syncDebounceTimer = null; }
  if (loadingRetryTimer) { clearTimeout(loadingRetryTimer); loadingRetryTimer = null; }
  loadingRetryStartedAt = 0;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
}
function clearLoadingRetry() {
  if (loadingRetryTimer) { clearTimeout(loadingRetryTimer); loadingRetryTimer = null; }
  loadingRetryStartedAt = 0;
}
function scheduleLoadingRetry(epoch) {
  if (!current(epoch) || !pairing || loadingRetryTimer) return;
  const now = Date.now();
  if (!loadingRetryStartedAt) loadingRetryStartedAt = now;
  if (now - loadingRetryStartedAt >= LOADING_RETRY_MAX_MS) return;
  loadingRetryTimer = setTimeout(() => {
    loadingRetryTimer = null;
    if (current(epoch) && pairing) void pushSync({forceTabs:true});
  }, LOADING_RETRY_MS);
}
function goIdle(epoch, nextStatus = 'Idle — ready for local agent', {resetReconnect = true} = {}) {
  if (epoch !== generation) return generation;
  generation++;
  clearTimers();
  if (resetReconnect) reconnectAttempt = 0;
  syncQueued = false;
  syncForceTabs = false;
  syncForceSend = false;
  syncConnectIfIdle = false;
  discoveryAbort?.abort(); discoveryAbort = null;
  syncController?.abort(); syncController = null;
  pollController?.abort(); pollController = null;
  uploadController?.abort(); uploadController = null;
  pairing = null;
  grants.clear();
  results = [];
  lastSyncedSnapshot = null;
  lastSyncedTabs = null;
  lastDiscoveryHadLoading = false;
  invalidateDiscovery();
  status = stopped ? 'Stopped — no agent access' : nextStatus;
  return generation;
}
function scheduleReconnect(epoch) {
  if (!current(epoch) || reconnectTimer || reconnectAttempt >= RECONNECT_DELAYS_MS.length) {
    if (current(epoch) && !pairing && !reconnectTimer) status = 'Idle — ready for local agent';
    return;
  }
  const delay = RECONNECT_DELAYS_MS[reconnectAttempt++];
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (current(epoch) && !pairing) void connectAndStart(epoch);
  }, delay);
}
function attachNativePort() {
  if (nativePort || typeof browser.runtime.connectNative !== 'function') return;
  try {
    const port = browser.runtime.connectNative('app.stonehub.safari-agent');
    nativePort = port;
    port.onMessage.addListener(message => {
      const wake = message?.name === 'bridge-wake' ? message.userInfo : message;
      if (wake?.kind === 'wake' && wake.version === 1) {
        if (!initialized) { pendingWake = true; return; }
        if (stopped) return;
        // Native messages trigger reconnect/resync only; never accept credentials or access settings here.
        void onNativeWake();
      }
    });
    port.onDisconnect.addListener(() => {
      if (nativePort !== port) return;
      nativePort = null;
      invalidateDiscovery();
      // Fallback alarm only when the native port unexpectedly disconnects while not stopped.
      if (!stopped) browser.alarms?.create?.('safari-agent-reconnect', {periodInMinutes:1});
    });
    browser.alarms?.clear?.('safari-agent-reconnect')?.catch?.(() => {});
  } catch {
    nativePort = null;
  }
}
async function fetchNativeConnection(epoch) {
  const reply = await browser.runtime.sendNativeMessage('app.stonehub.safari-agent',{kind:'connection',version:1});
  if (!current(epoch)) return null;
  if (reply?.ok !== true || reply.version !== 1 || !Number.isInteger(reply.port) || reply.port < 1024 || reply.port > 65535 || !/^[a-f0-9]{64}$/i.test(reply.token || '')) {
    const error = new Error('Native connection unavailable');
    error.unavailable = reply?.error === 'bridge-unavailable';
    throw error;
  }
  return {port:reply.port,token:reply.token};
}
async function onNativeWake() {
  const epoch = generation;
  if (!current(epoch)) return;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  reconnectAttempt = 0;
  // When already connected, verify whether the daemon actually changed before
  // tearing down an active poll or discarding in-flight command results.
  if (pairing) {
    try {
      const next = await fetchNativeConnection(epoch);
      if (!next || !current(epoch)) return;
      if (pairing && pairing.port === next.port && pairing.token === next.token) {
        if (!executingCommands) ensurePollLoop(epoch, pairing);
        void pushSync({forceTabs:true,forceSend:true});
        return;
      }
      // Daemon changed: invalidate the old generation so in-flight commands or
      // uploads from the previous daemon never leak into the replacement daemon.
      invalidate();
      pairing = next;
      void pushSync({forceTabs:true,forceSend:true,connectIfIdle:true});
    } catch (error) {
      if (current(epoch)) {
        const wasUnavailable = error?.unavailable === true;
        goIdle(epoch, wasUnavailable ? 'Idle — ready for local agent' : 'Bridge unavailable — waiting for local agent', {resetReconnect:wasUnavailable});
      }
    }
    return;
  }
  clearTimers();
  lastSyncedSnapshot = null;
  lastSyncedTabs = null;
  invalidateDiscovery();
  if (syncing) { wakeRequested = true; return; }
  void connectAndStart(epoch);
}
// Register synchronously at top level so a wake message that launches a
// suspended MV3 background script is never missed before storage resolves.
attachNativePort();

async function discover(epoch, {force = false} = {}) {
  if (!force && cachedDiscovery && cachedDiscovery.epoch === epoch && cachedDiscovery.version === discoveryVersion && Date.now() - cachedDiscovery.at < 5000) {
    lastDiscoveryHadLoading = false;
    return cachedDiscovery.tabs.filter(tab => {
      const grant = grants.get(tab.id);
      return grant?.grantId === tab.grantId && grant.url === tab.url;
    });
  }
  const version = discoveryVersion;
  const abortController = new AbortController();
  discoveryAbort = abortController;
  const signal = abortController.signal;
  const valid = () => current(epoch) && version === discoveryVersion && !signal.aborted;
  const abortable = promise => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('Aborted')); return; }
    const onAbort = () => reject(new Error('Aborted'));
    signal.addEventListener('abort', onAbort, {once:true});
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); }
    );
  });
  try {
  const tabs = await abortable(browser.tabs.query({}));
  if (!valid()) return null;
  const allowed = [];
  const present = new Set();
  const counts = emptyDiagnostics();
  counts.open = Math.min(tabs.length,500); // the tabs actually checked below
  let loadingSkipped = false;
  for (const tab of tabs.slice(0,500)) {
    if (!valid()) return null;
    if (!eligibleTab(tab)) { counts[tab?.incognito === true ? 'private' : tab?.incognito === false && Number.isInteger(tab?.id) ? 'notWeb' : 'unknownWindow']++; grants.delete(tab.id); continue; }
    if (!(await abortable(hostAllowed(tab.url)))) { counts.noAccess++; grants.delete(tab.id); continue; }
    if (!valid()) return null;
    try {
      let grant = grants.get(tab.id), document;
      if (grant?.url === tab.url) {
        try { document = await abortable(browser.tabs.sendMessage(tab.id,{kind:'identify'})); } catch { if (signal.aborted) return null; grant = null; }
      }
      if (!grant || grant.url !== tab.url || document !== grant.document) {
        // A page still loading must not stall discovery for every other tab.
        const bounded = promise => tab.status === 'loading' ? within(promise,1500,signal) : abortable(promise);
        await bounded(browser.scripting.executeScript({target:{tabId:tab.id},files:['content.js']}));
        if (!valid()) return null;
        document = await bounded(browser.tabs.sendMessage(tab.id,{kind:'identify'}));
        if (!valid()) return null;
        if (tab.status === 'loading') {
          // Never bind the outgoing document, or one still parsing, to the new URL.
          const state = await bounded(browser.tabs.sendMessage(tab.id,{kind:'state'}));
          if (!valid()) return null;
          if (document === outgoing.get(tab.id) || state?.url !== tab.url || !['interactive','complete'].includes(state?.ready)) { grants.delete(tab.id); loadingSkipped = true; counts.loading++; continue; }
        }
        grant = {url:tab.url,document,grantId:crypto.randomUUID()};
      }
      const latest = await abortable(browser.tabs.get(tab.id));
      if (!valid()) return null;
      if (!eligibleTab(latest) || latest.url !== tab.url || typeof document !== 'string' || !document || document.length > 128) {
        grants.delete(tab.id); counts.unreadable++; continue;
      }
      grants.set(tab.id,grant); present.add(tab.id);
      knownDocuments.set(tab.id,grant.document);
      if (latest.status !== 'loading') outgoing.delete(tab.id);
      allowed.push({id:tab.id,url:tab.url,title:latest.title || '',grantId:grant.grantId});
    } catch {
      if (signal.aborted) return null;
      grants.delete(tab.id);
      if (tab.status === 'loading') { loadingSkipped = true; counts.loading++; } else counts.unreadable++;
    }
  }
  if (!valid()) return null;
  counts.available = allowed.length;
  diagnostics = counts;
  for (const id of grants.keys()) if (!present.has(id)) grants.delete(id);
  lastDiscoveryHadLoading = loadingSkipped;
  // While a page is still loading, schedule a bounded retry instead of caching
  // its absence for five seconds.
  cachedDiscovery = loadingSkipped ? null : {epoch,version,at:Date.now(),tabs:allowed};
  if (loadingSkipped) scheduleLoadingRetry(epoch); else clearLoadingRetry();
  return allowed;
  } catch {
    if (!valid()) return null;
    return DISCOVERY_FAILED;
  } finally {
    if (discoveryAbort === abortController) discoveryAbort = null;
  }
}
async function connect(epoch) {
  if (!stopped) attachNativePort();
  if (pairing) return pairing;
  const next = await fetchNativeConnection(epoch);
  if (!next || !current(epoch)) return null;
  pairing = next;
  lastSyncedSnapshot = null;
  lastSyncedTabs = null;
  invalidateDiscovery();
  return pairing;
}
const UPLOAD_CHUNK_BYTES = 512 * 1024;
function bytesToBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}
async function performUpload(tabId, grant, command, connection, epoch) {
  const args = command.args || {};
  const files = Array.isArray(args.files) ? args.files : [];
  if (files.length < 1 || files.length > 10) throw new Error('Invalid upload file list');
  const transferId = crypto.randomUUID();
  const metadata = files.map(f => ({
    name: f.name,
    mimeType: f.mimeType,
    size: f.size,
    lastModified: f.lastModified,
    totalChunks: Math.ceil(f.size / UPLOAD_CHUNK_BYTES)
  }));
  const stillAllowed = () => current(epoch) && grants.get(tabId) === grant;
  await browser.tabs.sendMessage(tabId,{kind:'agent-upload-begin',document:grant.document,transferId,target:{handle:args.handle,selector:args.selector},files:metadata});
  try {
    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      if (!stillAllowed()) throw new Error('Access stopped or document changed');
      const file = files[fileIndex];
      const activeUploadController = new AbortController();
      uploadController = activeUploadController;
      const timeout = setTimeout(() => activeUploadController.abort(),20000);
      let bytes;
      try {
        const response = await fetch(`http://127.0.0.1:${connection.port}/upload`,{
          method:'POST',
          headers:{'Content-Type':'application/json',Authorization:`Bearer ${connection.token}`},
          body:JSON.stringify({uploadId:file.uploadId}),
          signal:activeUploadController.signal
        });
        if (!response.ok) throw new Error('Approved upload expired or unavailable');
        bytes = new Uint8Array(await response.arrayBuffer());
      } finally {
        clearTimeout(timeout);
        if (uploadController === activeUploadController) uploadController = null;
      }
      if (!stillAllowed()) throw new Error('Access stopped or document changed');
      if (bytes.length !== file.size) throw new Error('Upload byte size mismatch');
      const totalChunks = metadata[fileIndex].totalChunks;
      for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
        if (!stillAllowed()) throw new Error('Access stopped or document changed');
        const slice = bytes.subarray(chunkIndex * UPLOAD_CHUNK_BYTES,(chunkIndex + 1) * UPLOAD_CHUNK_BYTES);
        await browser.tabs.sendMessage(tabId,{kind:'agent-upload-chunk',document:grant.document,transferId,fileIndex,chunkIndex,data:bytesToBase64(slice)});
      }
    }
    if (!stillAllowed()) throw new Error('Access stopped or document changed');
    return await browser.tabs.sendMessage(tabId,{kind:'agent-upload-commit',document:grant.document,transferId});
  } catch (error) {
    await browser.tabs.sendMessage(tabId,{kind:'agent-upload-abort',document:grant.document,transferId}).catch(() => {});
    throw error;
  }
}
async function executeCommands(commands, connection, epoch) {
  if (!Array.isArray(commands) || commands.length > 16) throw new Error('Invalid bridge response');
  executingCommands = true;
  try {
    for (const command of commands) {
      if (!current(epoch)) break;
      try {
        if (!['read_page','click','type','append_text','navigate','inspect_file_input','upload_file'].includes(command.name)) throw new Error('Unsupported command');
        const tab = await browser.tabs.get(command.args?.tabId);
        const grant = grants.get(command.args?.tabId);
        if (!current(epoch)) throw new Error('Access stopped');
        if (!eligibleTab(tab) || !grant || command.grantId !== grant.grantId || tab.url !== grant.url || !(await hostAllowed(tab.url))) throw new Error('Document access expired');
        if (!current(epoch) || grants.get(tab.id) !== grant) throw new Error('Access stopped or document changed');
        let result;
        if (command.name === 'navigate') {
          if (!(await hostAllowed(command.args.url))) throw new Error('Browser website access required');
          if (!current(epoch) || grants.get(tab.id) !== grant) throw new Error('Access stopped or document changed');
          release(tab.id);
          await browser.tabs.update(tab.id,{url:command.args.url});
          result = {navigating:true,documentAccessRefreshing:true};
        } else if (command.name === 'upload_file') {
          result = await performUpload(tab.id,grant,command,connection,epoch);
        } else {
          result = await browser.tabs.sendMessage(tab.id,{kind:'agent-command',document:grant.document,command});
        }
        if (current(epoch)) results.push({id:command.id,result});
      } catch {
        if (current(epoch)) results.push({id:command.id,error:'Command rejected or document unavailable; inspect before retrying'});
      }
    }
  } finally {
    executingCommands = false;
    if (!current(epoch)) void drainQueuedSync();
  }
}
function drainQueuedSync() {
  if (stopped || syncing || executingCommands) return Promise.resolve();
  const queued = syncQueued;
  const nextForceTabs = syncForceTabs;
  const nextForceSend = syncForceSend;
  const nextConnectIfIdle = syncConnectIfIdle;
  syncQueued = false;
  syncForceTabs = false;
  syncForceSend = false;
  syncConnectIfIdle = false;
  if (queued && (pairing || nextConnectIfIdle)) {
    return pushSync({forceTabs:nextForceTabs,forceSend:nextForceSend,connectIfIdle:nextConnectIfIdle});
  }
  if (pairing && results.length > 0) return pushSync();
  return Promise.resolve();
}
async function sendStopNotice(connection, epoch) {
  if (!connection) return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    await fetch(`http://127.0.0.1:${connection.port}/sync`,{
      method:'POST',
      headers:{'Content-Type':'application/json',Authorization:`Bearer ${connection.token}`},
      body:JSON.stringify({tabs:[],results:[],connectionId,sequence:++sequence,stopped:true,dequeue:false}),
      signal:controller.signal
    });
  } catch {}
  finally {
    clearTimeout(timeout);
    if (epoch === generation) status = 'Stopped — no agent access';
  }
}
async function pushSync({forceTabs = false, forceSend = false, connectIfIdle = false} = {}) {
  if (!initialized || stopped) return;
  if (!pairing && !connectIfIdle) return;
  if (syncing || executingCommands) {
    syncQueued = true;
    if (forceTabs) syncForceTabs = true;
    if (forceSend) syncForceSend = true;
    if (connectIfIdle) syncConnectIfIdle = true;
    // Preempt an in-flight slow discovery immediately when finished command results need delivery.
    if (syncing && !executingCommands && results.length > 0 && lastSyncedTabs !== null) {
      discoveryAbort?.abort();
    }
    return;
  }
  syncing = true;
  const epoch = generation;
  let requestDiscoveryVersion = discoveryVersion;
  let connection = null;
  try {
    connection = await connect(epoch);
    if (!connection || !current(epoch) || pairing !== connection) return;
    requestDiscoveryVersion = discoveryVersion;
    const batchResults = results.slice();
    let body, nextSnapshot = lastSyncedSnapshot, nextTabs = lastSyncedTabs;
    // Prioritize immediate result delivery so slow loading-tab discovery or
    // rapid tab events cannot starve command replies. Filter the last synced
    // tab list against active grants so released tabs (e.g. navigate) are
    // retracted atomically alongside the result.
    if (batchResults.length > 0 && lastSyncedTabs !== null) {
      const liveTabs = lastSyncedTabs.filter(t => grants.get(t.id)?.grantId === t.grantId);
      const discoveryDirty = forceTabs || forceSend || lastDiscoveryHadLoading ||
        !cachedDiscovery || cachedDiscovery.epoch !== epoch || cachedDiscovery.version !== discoveryVersion;
      if (discoveryDirty) {
        syncQueued = true;
        if (forceTabs) syncForceTabs = true;
        if (forceSend) syncForceSend = true;
      }
      if (liveTabs.length !== lastSyncedTabs.length) {
        nextTabs = liveTabs;
        nextSnapshot = JSON.stringify({tabs:liveTabs,diagnostics});
        body = {tabs:liveTabs,results:batchResults,connectionId,sequence:++sequence,stopped:false,dequeue:false,...(diagnostics ? {diagnostics} : {})};
      } else {
        body = {unchanged:true,results:batchResults,connectionId,sequence:++sequence,stopped:false,dequeue:false};
      }
    } else if (!forceTabs && !forceSend && lastSyncedSnapshot !== null &&
        cachedDiscovery?.epoch === epoch && cachedDiscovery?.version === discoveryVersion &&
        !lastDiscoveryHadLoading) {
      ensurePollLoop(epoch, connection);
      return;
    } else {
      const tabs = await discover(epoch, {force:forceTabs});
      if (!current(epoch) || pairing !== connection) return;
      if (tabs === DISCOVERY_FAILED) {
        if (lastSyncedTabs !== null) ensurePollLoop(epoch, connection);
        else {
          const nextEpoch = goIdle(epoch, 'Bridge unavailable — waiting for local agent', {resetReconnect:false});
          scheduleReconnect(nextEpoch);
        }
        return;
      }
      if (tabs === null) {
        // Re-queue this sync preserving force flags so daemon refreshes are never dropped.
        syncQueued = true;
        if (forceTabs) syncForceTabs = true;
        if (forceSend) syncForceSend = true;
        if (connectIfIdle) syncConnectIfIdle = true;
        return;
      }
      nextTabs = tabs;
      nextSnapshot = JSON.stringify({tabs,diagnostics});
      if (!forceSend && batchResults.length === 0 && nextSnapshot === lastSyncedSnapshot) {
        ensurePollLoop(epoch, connection);
        return;
      }
      body = {tabs,results:batchResults,connectionId,sequence:++sequence,stopped:false,dequeue:false,...(diagnostics ? {diagnostics} : {})};
    }
    const requestController = new AbortController();
    syncController = requestController;
    const timeout = setTimeout(() => requestController.abort(),5000);
    let response;
    try {
      response = await fetch(`http://127.0.0.1:${connection.port}/sync`,{
        method:'POST',
        headers:{'Content-Type':'application/json',Authorization:`Bearer ${connection.token}`},
        body:JSON.stringify(body),
        signal:requestController.signal
      });
    } finally {
      clearTimeout(timeout);
      if (syncController === requestController) syncController = null;
    }
    if (!response.ok) throw new Error('Bridge unavailable');
    await response.json();
    if (!current(epoch) || pairing !== connection) return;
    results.splice(0, batchResults.length);
    lastSyncedTabs = nextTabs;
    lastSyncedSnapshot = nextSnapshot;
    status = 'Connected — open permitted tabs are available';
    ensurePollLoop(epoch, connection);
  } catch (error) {
    if (epoch === generation && !stopped && pairing === connection) {
      const wasUnavailable = error?.unavailable === true;
      const nextEpoch = goIdle(epoch, wasUnavailable ? 'Idle — ready for local agent' : 'Bridge unavailable — waiting for local agent', {resetReconnect:wasUnavailable});
      if (!wasUnavailable && connection) scheduleReconnect(nextEpoch);
    }
  } finally {
    syncing = false;
    if (wakeRequested && !stopped && !executingCommands) {
      wakeRequested = false;
      void onNativeWake();
    } else {
      if (epoch === generation && pairing && !stopped && (results.length > 0 || requestDiscoveryVersion !== discoveryVersion)) {
        syncQueued = true;
      }
      void drainQueuedSync();
    }
  }
}
function ensurePollLoop(epoch, connection) {
  const key = `${epoch}:${connection.port}:${connection.token}`;
  if (!current(epoch) || pairing !== connection || lastSyncedTabs === null || pollingKey === key) return;
  void pollLoop(epoch, connection, key);
}
async function pollLoop(epoch, connection, key) {
  if (pollingKey === key) return;
  pollingKey = key;
  try {
    while (current(epoch) && pairing === connection) {
      const requestController = new AbortController();
      pollController = requestController;
      const timeout = setTimeout(() => requestController.abort(), POLL_TIMEOUT_MS);
      let response;
      try {
        response = await fetch(`http://127.0.0.1:${connection.port}/poll`,{
          method:'POST',
          headers:{'Content-Type':'application/json',Authorization:`Bearer ${connection.token}`},
          body:JSON.stringify({connectionId,waitMs:POLL_WAIT_MS}),
          signal:requestController.signal
        });
      } finally {
        clearTimeout(timeout);
        if (pollController === requestController) pollController = null;
      }
      if (!current(epoch) || pairing !== connection) return;
      if (!response.ok) throw new Error('Bridge poll unavailable');
      reconnectAttempt = 0;
      const data = await response.json();
      if (!current(epoch) || pairing !== connection) return;
      if (data.closing === true) {
        goIdle(epoch);
        return;
      }
      if (data.refresh === true) {
        invalidateDiscovery();
        void pushSync({forceTabs:true,forceSend:true});
      }
      if (Array.isArray(data.commands) && data.commands.length > 0) {
        await executeCommands(data.commands, connection, epoch);
        if (current(epoch)) {
          if (syncing && results.length > 0 && lastSyncedTabs !== null) discoveryAbort?.abort();
          await drainQueuedSync();
        }
      }
    }
  } catch {
    if (current(epoch) && pairing === connection) {
      const nextEpoch = goIdle(epoch, 'Bridge unavailable — waiting for local agent', {resetReconnect:false});
      scheduleReconnect(nextEpoch);
    }
  } finally {
    if (pollingKey === key) pollingKey = null;
  }
}
async function connectAndStart(epoch) {
  if (!initialized || !current(epoch)) return;
  await pushSync({forceTabs:true,forceSend:true,connectIfIdle:true});
}
function scheduleActiveSync(delayMs = 0) {
  if (!initialized || stopped || !pairing) return;
  if (delayMs <= 0) {
    if (syncDebounceTimer) { clearTimeout(syncDebounceTimer); syncDebounceTimer = null; }
    void pushSync();
    return;
  }
  if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
  syncDebounceTimer = setTimeout(() => {
    syncDebounceTimer = null;
    if (!stopped && pairing) void pushSync();
  }, delayMs);
}
function invalidate() {
  generation++;
  clearTimers();
  reconnectAttempt = 0;
  syncQueued = false;
  syncForceTabs = false;
  syncForceSend = false;
  syncConnectIfIdle = false;
  diagnostics = null;
  grants.clear();
  results = [];
  lastSyncedSnapshot = null;
  lastSyncedTabs = null;
  lastDiscoveryHadLoading = false;
  invalidateDiscovery();
  discoveryAbort?.abort(); discoveryAbort = null;
  syncController?.abort(); syncController = null;
  pollController?.abort(); pollController = null;
  uploadController?.abort(); uploadController = null;
}
browser.tabs.onRemoved.addListener(id => { grants.delete(id); outgoing.delete(id); knownDocuments.delete(id); invalidateDiscovery(); scheduleActiveSync(0); });
browser.tabs.onUpdated.addListener((id, change) => {
  invalidateDiscovery();
  // Only a new load retires the document; a history-API URL change keeps it.
  if (change.status === 'loading') {
    release(id);
    loadingRetryStartedAt = 0;
    scheduleActiveSync(0);
  } else if (change.url) {
    grants.delete(id);
    scheduleActiveSync(0);
  } else {
    scheduleActiveSync(50);
  }
});
browser.tabs.onCreated?.addListener(() => { invalidateDiscovery(); scheduleActiveSync(50); });
browser.tabs.onActivated?.addListener(() => { invalidateDiscovery(); scheduleActiveSync(50); });
browser.permissions.onRemoved?.addListener(() => {
  const wasConnected = !!pairing;
  invalidate();
  if (wasConnected && !stopped) void connectAndStart(generation);
});
browser.permissions.onAdded?.addListener(() => { invalidateDiscovery(); scheduleActiveSync(0); });
browser.windows?.onFocusChanged?.addListener(() => { invalidateDiscovery(); scheduleActiveSync(50); });
browser.runtime.onStartup?.addListener(() => { if (!stopped) void connectAndStart(generation); });
browser.runtime.onInstalled?.addListener(() => { if (!stopped) void connectAndStart(generation); });
browser.alarms?.onAlarm?.addListener(alarm => {
  if (alarm.name === 'safari-agent-reconnect' && !stopped) {
    attachNativePort();
    if (!pairing) void connectAndStart(generation);
  }
});
browser.runtime.onMessage.addListener(async (message, sender) => {
  // Normal pages and content scripts cannot connect, stop, resume or supply credentials.
  if (sender.tab || sender.id !== browser.runtime.id || sender.url !== browser.runtime.getURL('popup.html')) throw new Error('Popup required');
  if (!['status','stop','resume'].includes(message?.kind)) throw new Error('Unsupported popup request');
  if (message.kind === 'stop') {
    const activePairing = pairing;
    pairing = null;
    wakeRequested = false;
    invalidate();
    stopped = true;
    status = 'Stopped — no agent access';
    nativePort?.disconnect(); nativePort = null;
    browser.alarms?.clear?.('safari-agent-reconnect')?.catch?.(() => {});
    await browser.storage.local.set({agentStopped:true});
    await sendStopNotice(activePairing, generation);
  } else if (message.kind === 'resume') {
    invalidate();
    stopped = false;
    pairing = null;
    status = 'Connecting automatically';
    attachNativePort();
    await browser.storage.local.set({agentStopped:false});
    await connectAndStart(generation);
  } else if (message.kind === 'status' && !stopped) {
    if (!pairing && message.probe === true) await connectAndStart(generation);
    else if (pairing) await pushSync();
  }
  return {status,stopped,available:grants.size,diagnostics:stopped ? null : diagnostics};
});
// Tokens and document nonces are memory-only. Stop survives extension suspension/restart.
const initializationEpoch = generation;
browser.storage.local.get({agentStopped:false}).then(settings => {
  if (generation === initializationEpoch) stopped = settings.agentStopped === true;
  initialized = true;
  if (stopped) {
    pendingWake = false;
    status = 'Stopped — no agent access';
    nativePort?.disconnect(); nativePort = null;
    browser.alarms?.clear?.('safari-agent-reconnect')?.catch?.(() => {});
    return;
  }
  const woke = pendingWake;
  pendingWake = false;
  if (woke) void onNativeWake();
  else void connectAndStart(generation);
}).catch(() => {
  initialized = true;
  pendingWake = false;
  stopped = true;
  status = 'Stopped — local settings unavailable';
  nativePort?.disconnect(); nativePort = null;
});
