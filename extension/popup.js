const status = document.getElementById('status');
const stop = document.getElementById('stop');
const resume = document.getElementById('resume');
async function send(kind, probe = false) {
  try {
    const result = await browser.runtime.sendMessage(kind === 'status' && probe ? {kind, probe: true} : {kind});
    const d = result.diagnostics;
    const why = d && d.available === 0 && d.open > 0
      ? [d.noAccess && `${d.noAccess} need website access`, d.unreadable && `${d.unreadable} unreadable`, d.loading && `${d.loading} loading`, (d.private + d.unknownWindow) && `${d.private + d.unknownWindow} private`, d.notWeb && `${d.notWeb} not web pages`].filter(Boolean).join(', ')
      : '';
    status.textContent = `${result.status}; ${result.available} open tabs available${why ? ` (${why})` : ''}`;
    stop.hidden = result.stopped;
    resume.hidden = !result.stopped;
    document.getElementById('mode').textContent = result.stopped
      ? 'STOPPED. Agents cannot access Safari tabs. This survives Safari and extension restarts.'
      : 'ON. Agents can read and act in open normal web tabs where Safari permits website access. Private windows are excluded.';
  } catch {
    status.textContent = 'Connection unavailable. Check the Safari Agent app and Safari website access settings.';
  }
}
stop.addEventListener('click',() => send('stop'));
resume.addEventListener('click',() => send('resume'));
send('status', true);
setInterval(() => send('status', false),1000);
