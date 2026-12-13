(() => {
  if (globalThis.__safariAgentInstalled) return;
  globalThis.__safariAgentInstalled = true;
  const documentId = crypto.randomUUID(), handles = new Map(), transfers = new Map();
  const MAX_TRANSFER_BYTES = 100 * 1024 * 1024, MAX_TRANSFER_FILES = 10;
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const clean = value => String(value || '').replace(/\s+/g,' ').trim();
  const isFileInput = el => el?.tagName === 'INPUT' && el.type === 'file';
  const isEditable = el => {
    if (!el || ['INPUT','TEXTAREA','SELECT'].includes(el.tagName)) return false;
    if (typeof el.isContentEditable === 'boolean') return el.isContentEditable;
    return typeof el.getAttribute === 'function' && ['','true','plaintext-only'].includes(el.getAttribute('contenteditable'));
  };
  // Widget roles come first when the element cap is reached, so page tabs,
  // dropdown options and menu entries are not crowded out by long link lists.
  const widgetRoles = ['tab','option','menuitem','menuitemcheckbox','menuitemradio','combobox','listbox','treeitem'];
  const controlRoles = ['button','checkbox','radio','switch','link','textbox','searchbox'];
  const interactive = ['a','button','input:not([type="hidden"])','textarea','select','summary','mat-select','mat-option',
    '[contenteditable]:not([contenteditable="false"])',
    ...[...widgetRoles,...controlRoles].map(role => `[role="${role}"]`),'[tabindex]:not([tabindex="-1"])','[onclick]'].join(',');
  const roleOf = el => el.getAttribute('role') || '';
  const priority = el => {
    const role = roleOf(el), tag = el.tagName.toLowerCase();
    if (widgetRoles.includes(role) || tag === 'mat-select' || tag === 'mat-option') return 0;
    if (['button','input','textarea','select','summary'].includes(tag) || controlRoles.includes(role) || isEditable(el)) return 1;
    if (tag === 'a') return 2;
    return 3;
  };
  const labelOf = el => {
    const labelledBy = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)
      .map(id => document.getElementById?.(id)?.innerText || '').join(' ');
    // A wrapping <label> also contains the control's own text (e.g. select options).
    const label = el.labels?.[0] ? clean(el.labels[0].innerText).replace(clean(el.innerText),'') : '';
    const editablePlaceholder = isEditable(el) ? (el.getAttribute('data-placeholder') || el.getAttribute('placeholder')) : '';
    return clean(el.getAttribute('aria-label') || labelledBy || label || editablePlaceholder || el.innerText ||
      el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || el.getAttribute('title') || (['button','submit','reset'].includes(el.type) ? el.value : '')).slice(0,200);
  };
  const handleFor = el => {
    let handle = [...handles].find(([,node]) => node === el)?.[0];
    if (!handle) { handle = crypto.randomUUID(); handles.set(handle,el); }
    return handle;
  };
  const describe = el => {
    const entry = {handle:handleFor(el),tag:el.tagName.toLowerCase(),label:labelOf(el),type:el.type || ''};
    const role = roleOf(el); if (role) entry.role = role;
    for (const state of ['selected','expanded','checked','pressed']) {
      const value = el.getAttribute(`aria-${state}`);
      if (value === 'true' || value === 'false') entry[state] = value === 'true';
    }
    if (typeof el.checked === 'boolean' && ['checkbox','radio'].includes(el.type)) entry.checked = el.checked;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') entry.disabled = true;
    if (isEditable(el)) entry.contentEditable = true;
    if (isFileInput(el)) {
      if (el.accept) entry.accept = String(el.accept).slice(0,200);
      if (el.multiple) entry.multiple = true;
      if (!visible(el)) entry.hidden = true;
    }
    if (el.tagName === 'SELECT') entry.options = [...el.options].slice(0,50).map(option => clean(option.text).slice(0,100));
    return entry;
  };
  // Visible interactive elements in document order (plus connected hidden file
  // inputs commonly styled behind media buttons), minus nested focus wrappers
  // or nested descendants inside an already-listed contenteditable root.
  const candidates = () => {
    const found = [...document.querySelectorAll(interactive)].slice(0,3000)
      .filter(el => visible(el) || (isFileInput(el) && !el.disabled && el.getAttribute?.('aria-disabled') !== 'true'));
    const kept = new Set(found);
    return found.filter(el => {
      if (isEditable(el)) {
        for (let parent = el.parentElement; parent; parent = parent.parentElement) if (isEditable(parent)) { kept.delete(el); return false; }
      }
      if (priority(el) < 3) return true;
      for (let parent = el.parentElement; parent; parent = parent.parentElement) if (kept.has(parent) && priority(parent) < 3) { kept.delete(el); return false; }
      return true;
    });
  };
  const usable = el => {
    if (!el?.isConnected || !visible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') throw new Error('Stale or unavailable element; read page again');
    return el;
  };
  const usableFileInput = el => {
    if (!el?.isConnected || el.disabled || el.getAttribute?.('aria-disabled') === 'true') throw new Error('Stale or unavailable element; read page again');
    if (!isFileInput(el)) throw new Error('Target element is not a file input');
    return el;
  };
  const single = (matches, what) => {
    if (!matches.length) throw new Error(`No visible element matches that ${what}; read page again`);
    if (matches.length > 1) throw new Error(`${matches.length} visible elements match that ${what}; use a handle or a more specific selector`);
    return matches[0];
  };
  const targetFileInput = args => {
    if (typeof args.handle === 'string') return usableFileInput(handles.get(args.handle));
    if (typeof args.selector === 'string') {
      if (!args.selector || args.selector.length > 1000) throw new Error('Invalid selector');
      let matches; try { matches = [...document.querySelectorAll(args.selector)]; } catch { throw new Error('Invalid selector'); }
      const fileMatches = matches.filter(el => isFileInput(el) && el.isConnected && !el.disabled && el.getAttribute?.('aria-disabled') !== 'true');
      if (!fileMatches.length) throw new Error('No file input matches that selector; read page again');
      if (fileMatches.length > 1) throw new Error(`${fileMatches.length} file inputs match that selector; use a handle or a more specific selector`);
      return fileMatches[0];
    }
    throw new Error('Element handle or selector required');
  };
  const byText = text => {
    const wanted = clean(text).toLowerCase();
    if (!wanted) throw new Error('Text required');
    const listed = candidates();
    const exact = listed.filter(el => labelOf(el).toLowerCase() === wanted);
    if (exact.length) return single(exact,'text');
    // Framework click handlers leave no trace in the DOM, so fall back to the
    // innermost visible element whose own text matches exactly.
    // The click lands on that text element and bubbles to the handler.
    const all = [...(document.body?.querySelectorAll('*') || [])].slice(0,5000);
    const textual = all.filter(el => (el.textContent || '').length < wanted.length*4+200 && clean(el.textContent).toLowerCase() === wanted && visible(el));
    return single(textual.filter(el => !textual.some(other => other !== el && el.contains(other))),'text');
  };
  const target = args => {
    if (typeof args.handle === 'string') return usable(handles.get(args.handle));
    if (typeof args.selector === 'string') {
      if (!args.selector || args.selector.length > 1000) throw new Error('Invalid selector');
      let matches; try { matches = [...document.querySelectorAll(args.selector)]; } catch { throw new Error('Invalid selector'); }
      return usable(single(matches.filter(visible),'selector'));
    }
    if (typeof args.text === 'string' && args.text.length <= 500) return usable(byText(args.text));
    throw new Error('Element handle, selector or text required');
  };
  // Many component libraries (Angular Material, Radix, MUI) listen on an inner
  // trigger or on pointer/mouse down, so a bare el.click() on the host does
  // nothing. Send the sequence a real click produces to the element on top.
  const contains = (box, x, y) => box.width && box.height && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
  // Background tabs and covered elements can defeat elementFromPoint, so fall
  // back to the innermost descendant whose box holds the point.
  const innermostAt = (el, x, y) => {
    for (let node = el, next; ; node = next) {
      next = [...node.children].reverse().find(child => contains(child.getBoundingClientRect(),x,y) && visible(child));
      if (!next) return node;
    }
  };
  const activate = el => {
    el.scrollIntoView?.({block:'center',inline:'center'});
    const box = el.getBoundingClientRect?.();
    let hit = el;
    if (box?.width && box?.height) {
      const clientX = box.left + box.width/2, clientY = box.top + box.height/2;
      const top = document.elementFromPoint?.(clientX,clientY);
      hit = top && el.contains(top) ? top : innermostAt(el,clientX,clientY);
      // SVG icons have no click(); and never hand the click to a different
      // control nested inside the target (e.g. a button inside a card link).
      while (hit !== el && typeof hit.click !== 'function') hit = hit.parentElement || el;
      const control = hit === el ? el : hit.closest?.(interactive);
      if (control && control !== el && el.contains(control)) hit = el;
      const init = {bubbles:true,cancelable:true,composed:true,clientX,clientY,button:0};
      const pointer = typeof PointerEvent === 'function', mouse = typeof MouseEvent === 'function';
      if (pointer) hit.dispatchEvent(new PointerEvent('pointerdown',{...init,buttons:1,pointerType:'mouse',isPrimary:true}));
      if (mouse) hit.dispatchEvent(new MouseEvent('mousedown',{...init,buttons:1}));
      if (pointer) hit.dispatchEvent(new PointerEvent('pointerup',{...init,buttons:0,pointerType:'mouse',isPrimary:true}));
      if (mouse) hit.dispatchEvent(new MouseEvent('mouseup',{...init,buttons:0}));
    }
    hit.click();
  };
  const decodeBase64 = value => {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };
  const dropTransfer = id => {
    const state = transfers.get(id);
    if (!state) return;
    clearTimeout(state.timer);
    transfers.delete(id);
  };
  const typeContentEditable = async (el, text, {append = false} = {}) => {
    el.scrollIntoView?.({block:'center',inline:'center'});
    el.focus?.();
    const snapshot = () => ({
      inner: typeof el.innerText === 'string' ? el.innerText : '',
      text: el.textContent || '',
      html: typeof el.innerHTML === 'string' ? el.innerHTML : ''
    });
    const before = snapshot();
    const hadText = before.text.length > 0 || before.inner.length > 0;
    if (typeof document.createRange === 'function' && typeof globalThis.getSelection === 'function') {
      const range = document.createRange();
      range.selectNodeContents(el);
      if (append) range.collapse(false);
      const selection = globalThis.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.dispatchEvent?.(new Event('selectionchange'));
      // Allow Draft.js / Lexical to synchronize internal selection state before replacing or appending to existing text.
      if (hadText) await new Promise(resolve => setTimeout(resolve,16));
    }
    const InputEv = typeof InputEvent === 'function' ? InputEvent : Event;
    if (text === '') {
      if (append || !hadText) return;
      const beforeEv = new InputEv('beforeinput',{bubbles:true,cancelable:true,inputType:'deleteContentBackward',data:null});
      el.dispatchEvent(beforeEv);
      if (beforeEv.defaultPrevented) {
        await new Promise(resolve => setTimeout(resolve,0));
        if ((el.textContent || '').length > 0) throw new Error('Editor did not accept text clearing');
        return;
      }
      let cleared = typeof document.execCommand === 'function' && document.execCommand('delete',false) === true;
      if (!cleared || (el.textContent || '').length > 0) {
        el.textContent = '';
        el.dispatchEvent(new InputEv('input',{bubbles:true,inputType:'deleteContentBackward',data:null}));
      }
      if ((el.textContent || '').length > 0) throw new Error('Editor did not accept text clearing');
      return;
    }
    const unchanged = () => {
      const after = snapshot();
      const same = after.inner === before.inner && after.text === before.text && after.html === before.html;
      if (!same) return false;
      return append || (before.inner !== text && before.text !== text);
    };
    let handled = false;
    // Draft.js, Lexical, Quill and ProseMirror handle paste with clipboardData,
    // preserving multi-line paragraphs and updating internal editor state atomically.
    if (typeof ClipboardEvent === 'function' && typeof DataTransfer === 'function') {
      const dt = new DataTransfer();
      dt.setData('text/plain',text);
      const pasteEvent = new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:dt});
      if (pasteEvent.clipboardData?.getData('text/plain') === text) {
        el.dispatchEvent(pasteEvent);
        if (pasteEvent.defaultPrevented) {
          await new Promise(resolve => setTimeout(resolve,0));
          if (unchanged()) throw new Error('Editor did not accept pasted text');
          handled = true;
        }
      }
    }
    if (!handled && typeof document.execCommand === 'function') {
      handled = document.execCommand('insertText',false,text) === true;
    }
    if (!handled) {
      const before = new InputEv('beforeinput',{bubbles:true,cancelable:true,inputType:'insertText',data:text});
      el.dispatchEvent(before);
      if (before.defaultPrevented) {
        await new Promise(resolve => setTimeout(resolve,0));
        if (unchanged()) throw new Error('Editor did not accept text input');
      } else {
        el.textContent = append ? (el.textContent || '') + text : text;
        el.dispatchEvent(new InputEv('input',{bubbles:true,inputType:'insertText',data:text}));
      }
    }
  };
  browser.runtime.onMessage.addListener(message => {
    if (message.kind === 'identify') return Promise.resolve(documentId);
    if (message.kind === 'state') return Promise.resolve({url:location.href,ready:document.readyState});
    if (message.kind === 'agent-upload-abort') {
      if (message.document === documentId && typeof message.transferId === 'string') dropTransfer(message.transferId);
      return Promise.resolve({aborted:true});
    }
    if (message.kind === 'agent-upload-begin') {
      return Promise.resolve().then(() => {
        if (message.document !== documentId) throw new Error('Document changed; grant again');
        if (typeof message.transferId !== 'string' || !message.transferId) throw new Error('Invalid upload transfer');
        if (transfers.size >= 2) throw new Error('Another upload is already in progress');
        const el = targetFileInput(message.target || {});
        const files = message.files;
        if (!Array.isArray(files) || files.length < 1 || files.length > MAX_TRANSFER_FILES) throw new Error('Invalid upload file list');
        if (files.length > 1 && !el.multiple) throw new Error('Target file input does not accept multiple files');
        let declaredTotal = 0;
        const prepared = files.map(f => {
          if (!f || typeof f.name !== 'string' || !f.name || !Number.isSafeInteger(f.size) || f.size <= 0 || !Number.isSafeInteger(f.totalChunks) || f.totalChunks < 1) throw new Error('Invalid upload metadata');
          declaredTotal += f.size;
          if (declaredTotal > MAX_TRANSFER_BYTES) throw new Error('Upload exceeds size limit');
          return {name:f.name,mimeType:typeof f.mimeType === 'string' && f.mimeType ? f.mimeType : 'application/octet-stream',size:f.size,lastModified:Number.isSafeInteger(f.lastModified) ? f.lastModified : Date.now(),totalChunks:f.totalChunks,chunks:new Array(f.totalChunks),receivedChunks:0,receivedBytes:0};
        });
        const timer = setTimeout(() => dropTransfer(message.transferId),60000);
        transfers.set(message.transferId,{el,files:prepared,receivedTotal:0,timer});
        return {ready:true};
      });
    }
    if (message.kind === 'agent-upload-chunk') {
      return Promise.resolve().then(() => {
        if (message.document !== documentId) throw new Error('Document changed; grant again');
        const state = transfers.get(message.transferId);
        if (!state) throw new Error('Upload transfer not found');
        const file = state.files[message.fileIndex];
        if (!file || !Number.isInteger(message.chunkIndex) || message.chunkIndex < 0 || message.chunkIndex >= file.totalChunks || file.chunks[message.chunkIndex] !== undefined || typeof message.data !== 'string') {
          dropTransfer(message.transferId);
          throw new Error('Invalid upload chunk');
        }
        const bytes = decodeBase64(message.data);
        if (file.receivedBytes + bytes.length > file.size || state.receivedTotal + bytes.length > MAX_TRANSFER_BYTES) {
          dropTransfer(message.transferId);
          throw new Error('Upload chunk exceeds declared file size');
        }
        file.chunks[message.chunkIndex] = bytes;
        file.receivedChunks++;
        file.receivedBytes += bytes.length;
        state.receivedTotal += bytes.length;
        return {ok:true};
      });
    }
    if (message.kind === 'agent-upload-commit') {
      return Promise.resolve().then(() => {
        if (message.document !== documentId) throw new Error('Document changed; grant again');
        const state = transfers.get(message.transferId);
        if (!state) throw new Error('Upload transfer not found');
        try {
          const el = usableFileInput(state.el);
          if (state.files.length > 1 && !el.multiple) throw new Error('Target file input does not accept multiple files');
          const dt = new DataTransfer();
          for (const file of state.files) {
            if (file.receivedChunks !== file.totalChunks || file.receivedBytes !== file.size) throw new Error('Incomplete upload transfer');
            dt.items.add(new File(file.chunks,file.name,{type:file.mimeType,lastModified:file.lastModified}));
          }
          const descriptor = typeof HTMLInputElement === 'function' ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'files') : null;
          if (descriptor?.set) descriptor.set.call(el,dt.files); else el.files = dt.files;
          el.dispatchEvent(new Event('input',{bubbles:true}));
          el.dispatchEvent(new Event('change',{bubbles:true}));
          return {uploaded:true,files:state.files.map(f => ({name:f.name,size:f.size,mimeType:f.mimeType}))};
        } finally {
          dropTransfer(message.transferId);
        }
      });
    }
    if (message.kind !== 'agent-command') return;
    return Promise.resolve().then(async () => {
      if (message.document !== documentId) throw new Error('Document changed; grant again');
      const {name} = message.command, args = message.command.args || {};
      if (name === 'read_page') {
        // Handles stay bound to their actual DOM node, never a reused CSS selector.
        const listed = candidates();
        const chosen = listed.length <= 150 ? listed :
          new Set(listed.map((el,index) => ({el,index,rank:priority(el)})).sort((a,b) => a.rank-b.rank || a.index-b.index).slice(0,150).map(item => item.el));
        const elements = listed.filter(el => listed.length <= 150 || chosen.has(el)).map(describe);
        for (const [key,node] of handles) if (!node.isConnected) handles.delete(key);
        return {url:location.href,title:document.title,text:(document.body?.innerText || '').slice(0,30000),elements,
          ...(listed.length > 150 ? {elementsOmitted:listed.length-150} : {})};
      }
      if (name === 'click') {
        const el = target(args);
        activate(el);
        return {clicked:true,tag:el.tagName.toLowerCase(),label:labelOf(el),...(roleOf(el) ? {role:roleOf(el)} : {})};
      }
      if (name === 'inspect_file_input') {
        try {
          const el = targetFileInput({handle:args.handle,selector:args.selector});
          if (Number.isInteger(args.fileCount) && args.fileCount > 1 && !el.multiple) {
            return {ok:false,error:'Target file input does not accept multiple files'};
          }
          return {ok:true,multiple:Boolean(el.multiple),accept:el.accept || ''};
        } catch (error) {
          return {ok:false,error:error.message};
        }
      }
      if (name === 'type' || name === 'append_text') {
        const el = target({handle:args.handle,selector:args.selector});
        if (typeof args.text !== 'string' || args.text.length > 10000) throw new Error('Invalid text');
        if (args.append !== undefined && typeof args.append !== 'boolean') throw new Error('Invalid append flag');
        const append = name === 'append_text' || args.append === true;
        if (el.tagName === 'SELECT') {
          if (append) throw new Error('append is not supported on <select> elements');
          const wanted = clean(args.text);
          const option = [...el.options].find(o => clean(o.text) === wanted) || [...el.options].find(o => o.value === args.text);
          if (!option || option.disabled) throw new Error('No matching enabled option; read page for option labels');
          el.selectedIndex = option.index;
          el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true}));
          return {typed:true};
        }
        // Check INPUT/TEXTAREA (including password/file/hidden/readOnly guards)
        // before contenteditable so a password input inside an editable ancestor stays blocked.
        if (['INPUT','TEXTAREA'].includes(el.tagName)) {
          if (el.readOnly || ['password','file','hidden'].includes(el.type)) throw new Error('Field cannot be edited by agent');
          const proto = el.tagName === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
          const nextValue = append ? (el.value || '') + args.text : args.text;
          Object.getOwnPropertyDescriptor(proto,'value').set.call(el,nextValue);
          el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true}));
          return {typed:true};
        }
        if (isEditable(el)) {
          if (el.getAttribute?.('aria-readonly') === 'true') throw new Error('Field cannot be edited by agent');
          await typeContentEditable(el,args.text,{append});
          return {typed:true};
        }
        throw new Error('Field cannot be edited by agent');
      }
      throw new Error('Unsupported command');
    });
  });
})();
