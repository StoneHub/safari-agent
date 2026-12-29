import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
export function createTransport(broker, token, options = {}) {
  if (typeof token !== 'string' || token.length < 32) throw new Error('Pairing token must contain at least 32 characters');
  return http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const origin = req.headers.origin;
    // Never expose credentials or page content to ordinary website origins.
    if (origin && !/^safari-web-extension:\/\/[a-zA-Z0-9-]+$/.test(origin)) { res.writeHead(403).end(); return; }
    if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary','Origin'); }
    if (req.method === 'OPTIONS') { res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type'); res.setHeader('Access-Control-Allow-Methods','POST'); res.writeHead(204).end(); return; }
    const auth = Buffer.from(req.headers.authorization || ''); const expected = Buffer.from(`Bearer ${token}`);
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) { res.writeHead(401).end(); return; }
    if (req.method !== 'POST' || !['/sync','/poll','/call','/status','/lease','/upload'].includes(req.url)) { res.writeHead(404).end(); return; }
    if (req.url !== '/sync' && req.url !== '/poll' && req.url !== '/upload' && origin) {res.writeHead(403).end();return;}
    let body = ''; try {
      for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 262144) { res.writeHead(413).end(); return; } }
      const data = JSON.parse(body);
      let result;
      if (req.url === '/sync') {
        const unchanged = data.unchanged === true && data.tabs === undefined && data.stopped !== true;
        if ((!unchanged && (!Array.isArray(data.tabs) || data.tabs.length > 500)) || !Array.isArray(data.results) || data.results.length > 16 || typeof data.connectionId !== 'string' || !/^[a-f0-9-]{36}$/.test(data.connectionId) || !Number.isSafeInteger(data.sequence) || data.sequence < 0) throw new Error('Invalid sync');
        const dequeue = data.dequeue !== false;
        const commands = broker.sync(unchanged ? undefined : data.tabs,data.results,{connectionId:data.connectionId,sequence:data.sequence,stopped:data.stopped===true,diagnostics:data.diagnostics,unchanged,dequeue});
        result = dequeue ? {commands} : {ok:true};
      } else if (req.url === '/poll') {
        if (typeof data.connectionId !== 'string' || !/^[a-f0-9-]{36}$/.test(data.connectionId) || (data.waitMs !== undefined && (!Number.isSafeInteger(data.waitMs) || data.waitMs < 100 || data.waitMs > 25000))) throw new Error('Invalid poll');
        const pollAbort = new AbortController();
        const onClose = () => { if (!res.writableEnded) pollAbort.abort(); };
        res.on('close', onClose);
        try {
          result = await broker.waitForPoll(data.connectionId, data.waitMs ?? 25000, pollAbort.signal, () => !res.destroyed && !res.writableEnded);
        } finally {
          res.off('close', onClose);
        }
        if (res.destroyed || res.writableEnded) return;
      } else if (req.url === '/upload' && options.serveUpload) {
        if (typeof data.uploadId !== 'string' || !/^[a-f0-9]{64}$/.test(data.uploadId)) throw new Error('Invalid upload');
        if (!(await options.serveUpload(data.uploadId, res))) { res.writeHead(404).end(); }
        return;
      } else if (req.url === '/status' && options.status) result=options.status();
      else if (req.url === '/lease' && options.lease) result=options.lease(data);
      else if (req.url === '/call' && options.wake) {
        if (!['list_tabs','read_page','click','type','append_text','navigate','upload_file'].includes(data.name) || (data.args !== undefined && (!data.args || typeof data.args !== 'object' || Array.isArray(data.args)))) throw new Error('Invalid call');
        if (data.name === 'upload_file') {
          if (!options.upload) { res.writeHead(404).end(); return; }
          try { result = await options.upload(data.args); } catch (error) { result = { error: error.message }; }
        } else if (data.name === 'list_tabs') {
          if (broker.stopped) {
            result = [];
          } else if (!broker.isConnected()) {
            options.wake();
            await broker.waitForSync();
            try { result = await broker.call(data.name, data.args); } catch (error) { result = { error: error.message }; }
          } else if (broker.hasActivePoll() && broker.needsRefresh(5000)) {
            const before = broker.lastDiscoverySync;
            broker.requestRefresh();
            await broker.waitForFreshSync(before, 3500);
            try { result = await broker.call(data.name, data.args); } catch (error) { result = { error: error.message }; }
          } else {
            try { result = await broker.call(data.name, data.args); } catch (error) { result = { error: error.message }; }
          }
        } else {
          if (broker.stopped) {
            result = { error: 'Tab is unavailable: check Safari website permission and Stop status' };
          } else {
            if (!broker.isConnected()) {
              options.wake();
              await broker.waitForSync();
            }
            const pending = broker.call(data.name, data.args);
            if (broker.queue.length > 0) options.wake();
            try { result = await pending; } catch (error) { result = { error: error.message }; }
          }
        }
      } else {res.writeHead(404).end();return;}
      res.setHeader('Content-Type','application/json'); res.end(JSON.stringify(result));
    } catch { if (!res.headersSent) res.writeHead(400);res.end(); }
  });
}
