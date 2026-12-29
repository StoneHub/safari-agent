import { constants, realpathSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';

export const MAX_UPLOAD_FILES = 10;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
export const UPLOAD_TTL_MS = 30000;
export const APPROVAL_TIMEOUT_MS = 90000;
export const APP_EXECUTABLE = '/Applications/Safari Agent.app/Contents/MacOS/Safari Agent';

const MIME_BY_EXT = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/plain',
  '.log': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip'
};

export function mimeForName(name) {
  return MIME_BY_EXT[extname(String(name || '')).toLowerCase()] || 'application/octet-stream';
}

function canonicalDir(dir) {
  try { return realpathSync(dir); } catch { return resolve(dir); }
}

function within(targetPath, directory) {
  const cleanDir = directory.endsWith('/') ? directory.slice(0, -1) : directory;
  return targetPath === cleanDir || targetPath.startsWith(cleanDir + '/');
}

export function isDeniedPath(inputPath, { home = homedir(), connectionDir = process.env.SAFARI_AGENT_CONNECTION_DIR } = {}) {
  const candidates = new Set([canonicalDir(inputPath), resolve(inputPath)]);
  const homes = [...new Set([canonicalDir(home), resolve(home)])];
  const protectedRelative = [
    ['.ssh'],
    ['.gnupg'],
    ['.aws'],
    ['Library', 'Keychains'],
    ['.local', 'state', 'safari-agent']
  ];
  const protectedDirs = [];
  for (const h of homes) {
    for (const parts of protectedRelative) {
      const lexical = join(h, ...parts);
      protectedDirs.push(lexical, canonicalDir(lexical));
    }
  }
  if (connectionDir) protectedDirs.push(canonicalDir(connectionDir), resolve(connectionDir));
  for (const candidate of candidates) {
    if (protectedDirs.some(dir => within(candidate, dir))) return true;
    for (const h of homes) {
      for (const groupContainers of [join(h, 'Library', 'Group Containers'), canonicalDir(join(h, 'Library', 'Group Containers'))]) {
        if (within(candidate, groupContainers) && candidate.length > groupContainers.length + 1) {
          const firstSegment = candidate.slice(groupContainers.length + 1).split('/')[0];
          if (firstSegment.endsWith('.app.stonehub.safari-agent')) return true;
        }
      }
    }
  }
  return false;
}

export async function prepareUploadFiles(paths, options = {}) {
  const maxFiles = options.maxFiles ?? MAX_UPLOAD_FILES;
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_BYTES;
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > maxFiles) {
    throw new Error(`Between 1 and ${maxFiles} file paths are required`);
  }
  const files = [];
  let totalBytes = 0;
  const closeAll = async () => {
    while (files.length) {
      const entry = files.pop();
      if (entry.handle) {
        const handle = entry.handle;
        entry.handle = null;
        await handle.close().catch(() => {});
      }
    }
  };
  try {
    for (const rawPath of paths) {
      if (typeof rawPath !== 'string' || !rawPath || rawPath.length > 4096 || rawPath.includes('\0') || !isAbsolute(rawPath)) {
        throw new Error('Each upload path must be a valid absolute file path');
      }
      if (isDeniedPath(rawPath, options)) {
        throw new Error('File path is in a protected directory and cannot be uploaded');
      }
      let canonical;
      try { canonical = await realpath(rawPath); }
      catch { throw new Error(`File not found or inaccessible: ${basename(rawPath)}`); }
      if (isDeniedPath(canonical, options)) {
        throw new Error('File path is in a protected directory and cannot be uploaded');
      }
      // Check lstat before open and pass O_NONBLOCK so named pipes (FIFOs) never hang.
      const preStat = await lstat(canonical);
      if (!preStat.isFile()) throw new Error(`Upload path must be a regular file: ${basename(canonical)}`);
      const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK || 0);
      const handle = await open(canonical, flags);
      const entry = { handle, path: canonical, name: basename(canonical), size: 0, mimeType: mimeForName(basename(canonical)), lastModified: 0, exactMtimeMs: 0 };
      files.push(entry);
      const info = await handle.stat();
      if (!info.isFile()) throw new Error(`Upload path must be a regular file: ${entry.name}`);
      if (info.size <= 0) throw new Error(`Upload file cannot be empty: ${entry.name}`);
      if (info.size > maxFileBytes) throw new Error(`File exceeds ${Math.round(maxFileBytes / (1024 * 1024))} MiB limit: ${entry.name}`);
      totalBytes += info.size;
      if (totalBytes > maxTotalBytes) throw new Error(`Total upload size exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MiB limit`);
      entry.size = info.size;
      entry.exactMtimeMs = info.mtimeMs;
      entry.lastModified = Math.trunc(info.mtimeMs || Date.now());
    }
    return { files, closeAll };
  } catch (error) {
    await closeAll();
    throw error;
  }
}

export function confirmUploadNative(request, { executable = APP_EXECUTABLE, timeoutMs = APPROVAL_TIMEOUT_MS } = {}) {
  return new Promise(resolveApproval => {
    const child = execFile(executable, ['--confirm-upload'], { timeout: timeoutMs, maxBuffer: 4096 }, (error, stdout) => {
      if (error) { resolveApproval(false); return; }
      try {
        const parsed = JSON.parse(String(stdout || '').trim());
        resolveApproval(parsed?.approved === true);
      } catch {
        resolveApproval(false);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

export class UploadStore {
  entries = new Map();
  stage(file, { tabId, grantId, ttlMs = UPLOAD_TTL_MS }) {
    const uploadId = randomBytes(32).toString('hex');
    const handle = file.handle;
    file.handle = null;
    const timer = setTimeout(() => {
      const current = this.entries.get(uploadId);
      if (current) {
        this.entries.delete(uploadId);
        current.handle.close().catch(() => {});
      }
    }, ttlMs);
    this.entries.set(uploadId, { handle, name: file.name, mimeType: file.mimeType, size: file.size, lastModified: file.lastModified, exactMtimeMs: file.exactMtimeMs, tabId, grantId, timer });
    return { uploadId, name: file.name, mimeType: file.mimeType, size: file.size, lastModified: file.lastModified };
  }
  take(uploadId) {
    if (typeof uploadId !== 'string' || !/^[a-f0-9]{64}$/.test(uploadId)) return null;
    const entry = this.entries.get(uploadId);
    if (!entry) return null;
    clearTimeout(entry.timer);
    this.entries.delete(uploadId);
    return entry;
  }
  revoke(uploadId) {
    const entry = this.take(uploadId);
    if (entry) entry.handle.close().catch(() => {});
  }
  revokeAll() {
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer);
      entry.handle.close().catch(() => {});
    }
    this.entries.clear();
  }
}

const exactlyOne = (...values) => values.filter(value => value !== undefined).length === 1;

export function createUploadHandler({ broker, uploadStore, confirmUpload = confirmUploadNative, wake, onApprovalStart, onApprovalEnd, prepareOptions = {} }) {
  return async function handleUpload(args = {}) {
    if (!Number.isInteger(args.tabId)) return { error: 'Valid tabId required' };
    if (!(exactlyOne(args.handle, args.selector) && [args.handle, args.selector].every(v => v === undefined || typeof v === 'string'))) {
      return { error: 'Element handle or selector required (exactly one)' };
    }
    if ((args.selector ?? '').length > 1000) return { error: 'Selector is limited to 1000 characters' };
    if (!Array.isArray(args.paths) || args.paths.length < 1 || args.paths.length > (prepareOptions.maxFiles ?? MAX_UPLOAD_FILES)) {
      return { error: `Between 1 and ${prepareOptions.maxFiles ?? MAX_UPLOAD_FILES} file paths are required` };
    }

    if (broker.stopped) return { error: 'Tab is unavailable: check Safari website permission and Stop status' };
    if (!broker.isConnected()) {
      wake?.();
      await broker.waitForSync();
    }
    if (broker.stopped) return { error: 'Tab is unavailable: check Safari website permission and Stop status' };
    if (!broker.getTab(args.tabId)) await broker.waitForTab(args.tabId);
    const tab = broker.getTab(args.tabId);
    if (!tab) return { error: 'Tab is unavailable: check Safari website permission and Stop status' };

    // Confirm the target is a connected, enabled <input type="file"> (and supports
    // multiple when >1 file is requested) before prompting the user.
    const inspectTarget = args.handle !== undefined ? { handle: args.handle } : { selector: args.selector };
    let inspect;
    try {
      const pendingInspect = broker.call('inspect_file_input', { tabId: tab.id, ...inspectTarget, fileCount: args.paths.length }, 10000, tab.grantId);
      if (broker.queue.length > 0) wake?.();
      inspect = await pendingInspect;
    } catch (error) {
      return { error: error.message };
    }
    if (inspect?.error) return { error: inspect.error };
    if (inspect?.ok !== true) return { error: 'Target element is not a file input' };

    let prepared;
    try {
      prepared = await prepareUploadFiles(args.paths, prepareOptions);
    } catch (error) {
      return { error: error.message };
    }

    const stagedIds = [];
    try {
      let origin;
      try { origin = new URL(tab.url).origin; } catch { return { error: 'Invalid target tab URL' }; }
      const request = {
        version: 1,
        origin,
        files: prepared.files.map(({ name, path, size, mimeType }) => ({ name, path, size, mimeType }))
      };
      onApprovalStart?.();
      let approved = false;
      try {
        approved = await confirmUpload(request);
      } finally {
        onApprovalEnd?.();
      }
      if (approved !== true) return { error: 'Upload cancelled by user' };
      // Safari MV3 may suspend background execution while waiting for human approval;
      // refresh via the open long-poll or wake before verifying the original document grant.
      if (broker.hasActivePoll()) {
        const before = broker.lastDiscoverySync;
        broker.requestRefresh();
        await broker.waitForFreshSync(before, 3500);
      } else {
        wake?.();
        await broker.waitForSync();
      }
      if (!broker.getTab(tab.id)) await broker.waitForTab(tab.id);
      if (!broker.isGrantActive(tab.id, tab.grantId, tab.url)) {
        return { error: 'Tab changed or access stopped during upload approval' };
      }
      for (const file of prepared.files) {
        const current = await file.handle.stat();
        if (!current.isFile() || current.size !== file.size || current.mtimeMs !== file.exactMtimeMs) {
          return { error: `File changed during upload approval: ${file.name}` };
        }
      }

      const staged = prepared.files.map(file => {
        const meta = uploadStore.stage(file, { tabId: tab.id, grantId: tab.grantId });
        stagedIds.push(meta.uploadId);
        return meta;
      });
      const pendingUpload = broker.call('upload_file', { tabId: tab.id, ...inspectTarget, files: staged }, 30000, tab.grantId);
      if (broker.queue.length > 0) wake?.();
      const result = await pendingUpload;
      return result;
    } catch (error) {
      return { error: error.message };
    } finally {
      await prepared.closeAll();
      for (const id of stagedIds) uploadStore.revoke(id);
    }
  };
}

export function createUploadServer(uploadStore, broker) {
  return async function serveUpload(uploadId, res) {
    if (broker.stopped) return false;
    const entry = uploadStore.take(uploadId);
    if (!entry) return false;
    if (!broker.hasPendingUploadGrant(entry.tabId, entry.grantId)) {
      await entry.handle.close().catch(() => {});
      return false;
    }
    let current;
    try { current = await entry.handle.stat(); }
    catch { await entry.handle.close().catch(() => {}); return false; }
    // Re-verify grant after async stat() so Stop or navigation during stat cannot stream bytes.
    if (broker.stopped || !broker.hasPendingUploadGrant(entry.tabId, entry.grantId) ||
        !current.isFile() || current.size !== entry.size || current.mtimeMs !== entry.exactMtimeMs) {
      await entry.handle.close().catch(() => {});
      return false;
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(entry.size));
    res.writeHead(200);
    const stream = entry.handle.createReadStream({ start: 0, end: entry.size - 1, autoClose: true });
    res.on('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.on('error', () => {
      if (!res.writableEnded) res.destroy();
    });
    stream.pipe(res);
    return true;
  };
}
