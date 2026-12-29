import { randomUUID } from 'node:crypto';
const exactlyOne = (...values) => values.filter(value => value !== undefined).length === 1;
// Per-reason tab counts the extension reports with each sync. Counts only.
export const diagnosticKeys = ['open','private','unknownWindow','notWeb','noAccess','unreadable','loading','available'];
export function validDiagnostics(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === diagnosticKeys.length &&
    diagnosticKeys.every(key => Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 10000);
}
// Explains an empty list_tabs from the latest counts, or from the bridge state.
export function explainEmpty({extensionConnected, stopped, diagnostics}) {
  if (!extensionConnected) return 'No tabs: the Safari Agent extension is not connected. Check that it is enabled in Safari Settings > Extensions and that Safari is running.';
  if (stopped) return 'No tabs: access is Stopped in the Safari Agent toolbar popup. Only the user can Resume.';
  if (!diagnostics) return 'No tabs reported yet; the extension has not finished discovery. Try again.';
  const d = diagnostics, parts = [];
  if (d.noAccess) parts.push(`${d.noAccess} without Safari website access for Safari Agent (Safari Settings > Extensions > Safari Agent > Edit Websites, or the toolbar button)`);
  if (d.unreadable) parts.push(`${d.unreadable} where the page script could not be injected or did not answer`);
  if (d.loading) parts.push(`${d.loading} still loading`);
  if (d.private) parts.push(`${d.private} in private windows (always excluded)`);
  if (d.unknownWindow) parts.push(`${d.unknownWindow} whose window type Safari did not report (excluded as possibly private)`);
  if (d.notWeb) parts.push(`${d.notWeb} not on an http(s) page, or whose URL Safari withheld`);
  return `No tabs available. Safari reported ${d.open} open tab${d.open === 1 ? '' : 's'}${parts.length ? ': ' + parts.join('; ') : ''}.`;
}
export class Broker {
  tabs = []; lastSync = 0; lastDiscoverySync = 0; diagnostics = null; stopped = false; pending = new Map(); queue = []; waiters = new Set(); freshWaiters = new Set(); pollWaiters = new Set();
  connectionId = null; sequence = -1; retiredConnections = new Set(); seen = new Map(); refreshRequested = false; closed = false;
  // A tab leaves the list while its next document loads after navigation.
  // Calls for a recently listed tab wait this long for it to return.
  constructor({tabWait = 12000, recentTab = 60000, onStop} = {}) { this.tabWait = tabWait; this.recentTab = recentTab; this.onStop = onStop; }
  hasActivePoll() {
    for (const waiter of this.pollWaiters) {
      if (waiter.isAlive() && (!this.connectionId || waiter.connectionId === this.connectionId)) return true;
    }
    return false;
  }
  isConnected() {
    return !this.closed && (this.hasActivePoll() || Date.now() - this.lastSync < 5000);
  }
  needsRefresh(maxAgeMs = 5000) {
    return Date.now() - this.lastDiscoverySync >= maxAgeMs;
  }
  requestRefresh() {
    if (this.closed || this.stopped) return;
    this.refreshRequested = true;
    this.flushPollWaiters();
  }
  flushPollWaiters() {
    this.queue = this.queue.filter(c => this.pending.has(c.id));
    if (!this.queue.length && !this.refreshRequested) return false;
    for (const waiter of [...this.pollWaiters]) {
      if (!waiter.isAlive()) {
        waiter.finish({commands:[],refresh:false,closing:false});
        continue;
      }
      if (this.connectionId && waiter.connectionId !== this.connectionId) {
        waiter.finish({commands:[],refresh:false,closing:true});
        continue;
      }
      if (this.stopped) {
        waiter.finish({commands:[],refresh:false,closing:false});
        continue;
      }
      const commands = this.queue; this.queue = [];
      const refresh = this.refreshRequested; this.refreshRequested = false;
      waiter.finish({commands,refresh,closing:false});
      return true;
    }
    return false;
  }
  waitForPoll(connectionId, waitMs = 25000, signal, isAlive = () => true) {
    if (this.closed) return Promise.resolve({commands:[],refresh:false,closing:true});
    if (typeof connectionId !== 'string' || this.retiredConnections.has(connectionId)) return Promise.resolve({commands:[],refresh:false,closing:true});
    if (this.connectionId && connectionId !== this.connectionId) return Promise.resolve({commands:[],refresh:false,closing:true});
    if (this.stopped) return Promise.resolve({commands:[],refresh:false,closing:false});
    if (signal?.aborted || !isAlive()) return Promise.resolve({commands:[],refresh:false,closing:false});
    this.lastSync = Date.now();
    this.queue = this.queue.filter(c => this.pending.has(c.id));
    if (this.queue.length || this.refreshRequested) {
      const commands = this.queue; this.queue = [];
      const refresh = this.refreshRequested; this.refreshRequested = false;
      return Promise.resolve({commands,refresh,closing:false});
    }
    const boundedWait = Math.min(Math.max(Number(waitMs) || 25000, 100), 25000);
    return new Promise(resolve => {
      let settled = false;
      const onAbort = () => waiter.finish({commands:[],refresh:false,closing:false});
      const finish = payload => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.pollWaiters.delete(waiter);
        resolve(payload);
      };
      const timer = setTimeout(() => {
        if (isAlive() && !signal?.aborted && !this.closed) this.lastSync = Date.now();
        finish({commands:[],refresh:false,closing:false});
      }, boundedWait);
      const waiter = {connectionId, isAlive: () => !settled && !signal?.aborted && isAlive(), finish};
      signal?.addEventListener('abort', onAbort, {once:true});
      this.pollWaiters.add(waiter);
    });
  }
  sync(tabs, results = [], metadata) {
    let unchanged = false;
    if (metadata) {
      const {connectionId,sequence,stopped,diagnostics}=metadata;
      if (this.retiredConnections.has(connectionId)) return [];
      if (connectionId !== this.connectionId) {
        if (this.connectionId) {
          this.retiredConnections.add(this.connectionId);
          for (const waiter of [...this.pollWaiters]) {
            if (waiter.connectionId !== connectionId) waiter.finish({commands:[],refresh:false,closing:true});
          }
        }
        this.connectionId=connectionId;this.sequence=-1;this.lastDiscoverySync=0;
      }
      if (sequence <= this.sequence) return [];
      this.sequence=sequence;
      this.stopped=stopped===true;
      if (this.stopped) {
        this.onStop?.();
        for (const waiter of [...this.pollWaiters]) waiter.finish({commands:[],refresh:false,closing:false});
      }
      unchanged = !this.stopped && metadata.unchanged === true && tabs === undefined && this.lastDiscoverySync > 0;
      if (!unchanged) this.diagnostics=!this.stopped && validDiagnostics(diagnostics) ? diagnostics : null;
    }
    this.lastSync = Date.now();
    if (metadata?.stopped) {
      this.tabs = [];
      this.seen.clear();
      this.lastDiscoverySync = this.lastSync;
      this.refreshRequested = false;
    } else if (!unchanged) {
      // Preserve recently active tabs across quiet periods so a tab that
      // navigates after >60s without syncs still gets the tabWait window.
      for (const t of this.tabs) this.seen.set(t.id,this.lastSync);
      this.tabs = (Array.isArray(tabs) ? tabs : []).filter(t => t && Number.isInteger(t.id) && typeof t.grantId === 'string' && t.grantId.length > 0 && /^https?:\/\//.test(t.url)).map(({id,url,title,grantId}) => ({id,url,title,grantId}));
      this.lastDiscoverySync = this.lastSync;
      this.refreshRequested = false;
    }
    for (const t of this.tabs) this.seen.set(t.id,this.lastSync);
    for (const [id,time] of this.seen) if (this.lastSync - time > this.recentTab) this.seen.delete(id);
    for (const r of results) {
      const job = this.pending.get(r.id);
      if (job) { clearTimeout(job.timer); this.pending.delete(r.id); job.resolve(r.error ? {error:String(r.error)} : r.result); }
    }
    for (const [id, job] of this.pending) {
      if (!this.tabs.some(t => t.id === job.tabId && t.grantId === job.grantId)) {
        clearTimeout(job.timer); this.pending.delete(id); job.reject(new Error('Tab access revoked or document replaced'));
      }
    }
    for (const ready of this.waiters) ready();
    this.waiters.clear();
    if (!unchanged || metadata?.stopped) {
      for (const ready of this.freshWaiters) ready();
      this.freshWaiters.clear();
    }
    if (metadata?.dequeue === false) {
      this.flushPollWaiters();
      return [];
    }
    const queued = this.queue; this.queue = [];
    return queued.filter(c => this.pending.has(c.id));
  }
  getTab(tabId) {
    if (!this.isConnected()) return null;
    return this.tabs.find(t => t.id === tabId) || null;
  }
  isGrantActive(tabId, grantId, url) {
    if (this.stopped || !this.isConnected()) return false;
    return this.tabs.some(t => t.id === tabId && t.grantId === grantId && (!url || t.url === url));
  }
  hasPendingUploadGrant(tabId, grantId) {
    if (this.stopped) return false;
    for (const job of this.pending.values()) {
      if (job.name === 'upload_file' && job.tabId === tabId && job.grantId === grantId) return true;
    }
    return false;
  }
  call(name, args = {}, timeout = 10000, expectedGrantId) {
    try {
      const connected = this.isConnected();
      if (name === 'list_tabs') return Promise.resolve(connected && !this.stopped ? this.tabs.map(({id,url,title}) => ({id,url,title})) : []);
      if (this.stopped) throw new Error('Tab is unavailable: check Safari website permission and Stop status');
      if (!['read_page','click','type','append_text','navigate','inspect_file_input','upload_file'].includes(name)) throw new Error('Unknown tool');
      if (name === 'navigate' && !/^https?:\/\//.test(args.url || '')) throw new Error('Only HTTP(S) navigation allowed');
      if (name === 'click' && !(exactlyOne(args.handle,args.selector,args.text) && [args.handle,args.selector,args.text].every(v => v === undefined || typeof v === 'string'))) throw new Error('Element handle, selector or text required (exactly one)');
      if (['type','append_text','inspect_file_input','upload_file'].includes(name) && !(exactlyOne(args.handle,args.selector) && [args.handle,args.selector].every(v => v === undefined || typeof v === 'string'))) throw new Error('Element handle or selector required (exactly one)');
      if (name === 'click' && ((args.text ?? '').length > 500 || (args.selector ?? '').length > 1000)) throw new Error('Click text is limited to 500 characters and selectors to 1000');
      if (['type','append_text','inspect_file_input','upload_file'].includes(name) && (args.selector ?? '').length > 1000) throw new Error('Selector is limited to 1000 characters');
      if (['type','append_text'].includes(name) && (typeof args.text !== 'string' || args.text.length > 10000)) throw new Error('Text must be at most 10000 characters');
      if (name === 'type' && args.append !== undefined && typeof args.append !== 'boolean') throw new Error('append must be a boolean');
      if (name === 'upload_file' && (!Array.isArray(args.files) || args.files.length < 1 || args.files.length > 10 || typeof expectedGrantId !== 'string' || !expectedGrantId)) throw new Error('Staged upload files and approved grant required');
      // Route append:true to a distinct internal command so older extensions
      // reject it cleanly instead of silently replacing existing field text.
      let commandName = name, commandArgs = args;
      if (name === 'type' && args.append === true) {
        commandName = 'append_text';
        const {append: _append, ...rest} = args;
        commandArgs = rest;
      }
      if (expectedGrantId !== undefined) return this.enqueue(commandName,commandArgs,timeout,expectedGrantId);
      // Queue synchronously when the tab is listed, so the command binds to the
      // grant current at call time; otherwise wait for a recently listed tab.
      if (connected && this.tabs.some(t => t.id === commandArgs.tabId)) return this.enqueue(commandName,commandArgs,timeout);
      return this.waitForTab(commandArgs.tabId).then(() => this.enqueue(commandName,commandArgs,timeout));
    } catch (error) { return Promise.reject(error); }
  }
  enqueue(name, args, timeout, expectedGrantId) {
    const tab = this.isConnected() ? this.tabs.find(t => t.id === args.tabId) : null;
    if (!tab) return Promise.reject(new Error('Tab is unavailable: check Safari website permission and Stop status'));
    if (expectedGrantId !== undefined && tab.grantId !== expectedGrantId) return Promise.reject(new Error('Tab access revoked or document replaced'));
    if (this.pending.size >= 16) return Promise.reject(new Error('Queue full'));
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => { this.pending.delete(id); this.queue = this.queue.filter(c => c.id !== id); reject(new Error('Extension did not respond; outcome unknown, inspect before retrying')); }, timeout);
      this.pending.set(id, {resolve, reject, timer, name, tabId: args.tabId, grantId: tab.grantId});
      this.queue.push({id, name, args, grantId: tab.grantId});
      this.flushPollWaiters();
    });
  }
  async waitForTab(tabId) {
    const present = () => this.isConnected() && this.tabs.some(t => t.id === tabId);
    if (present()) return true;
    const seen = this.seen.get(tabId);
    if (seen === undefined || Date.now() - seen > this.recentTab) return false;
    if (this.tabWait <= 0) return false;
    const deadline = Date.now() + this.tabWait;
    while (!present() && !this.closed && this.seen.has(tabId) && Date.now() < deadline) {
      await new Promise(resolve => {
        const ready=()=>{clearTimeout(timer);this.waiters.delete(ready);resolve();};
        const timer=setTimeout(ready,Math.max(0,deadline-Date.now()));this.waiters.add(ready);
      });
    }
    return present();
  }
  async waitForSync(timeout = 3500) {
    if (this.hasActivePoll() || Date.now()-this.lastSync < 3000) return;
    await new Promise(resolve => {
      const ready=()=>{clearTimeout(timer);this.waiters.delete(ready);resolve();};
      const timer=setTimeout(ready,timeout);this.waiters.add(ready);
    });
  }
  async waitForFreshSync(since, timeout = 3500) {
    if (this.closed || this.lastDiscoverySync > since) return;
    await new Promise(resolve => {
      const ready=()=>{clearTimeout(timer);this.freshWaiters.delete(ready);resolve();};
      const timer=setTimeout(ready,timeout);this.freshWaiters.add(ready);
    });
  }
  close() {
    this.closed = true;
    for (const waiter of [...this.pollWaiters]) waiter.finish({commands:[],refresh:false,closing:true});
    this.pollWaiters.clear();
    for (const ready of this.waiters) ready(); this.waiters.clear();
    for (const ready of this.freshWaiters) ready(); this.freshWaiters.clear();
    for (const job of this.pending.values()) { clearTimeout(job.timer); job.reject(new Error('Bridge stopped')); }
    this.pending.clear(); this.queue = [];
  }
}
