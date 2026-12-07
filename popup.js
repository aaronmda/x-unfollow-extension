const fmt = t => t ? new Date(t).toLocaleString() : '—';
async function render() {
  const { snapshot, unfollows = [], status, progress, lastRun } = await chrome.storage.local.get(['snapshot', 'unfollows', 'status', 'progress', 'lastRun']);
  document.getElementById('dbg').textContent = lastRun ? `Last run ${fmt(lastRun.at)}: header ${lastRun.header ? lastRun.header.raw + (lastRun.header.exact ? '' : ' (approx)') : '?'} · collected ${lastRun.collected ?? '?'} · steps ${lastRun.steps ?? '?'} · stop: ${lastRun.stopReason || '—'} · ${lastRun.durationMs != null ? Math.round(lastRun.durationMs / 1000) + 's' : '?'}` : '';
  document.getElementById('prog').textContent = progress && !progress.done ? `Checking… ${progress.count} followers collected so far` : '';
  let s = snapshot ? `Last good check: ${fmt(snapshot.time)} · ${Object.keys(snapshot.followers).length} followers` : 'No snapshot yet.';
  if (status && (status.state !== 'ok' || status.message)) s += `<br>Status: ${status.state} (${fmt(status.at)})${status.message ? ' — ' + status.message : ''}`;
  document.getElementById('status').innerHTML = s;
  const list = document.getElementById('list'); list.textContent = '';
  if (!unfollows.length) { list.textContent = 'No unfollows recorded.'; return; }
  for (const u of [...unfollows].sort((a, b) => b.first_missing - a.first_missing)) {
    const d = document.createElement('div'); d.className = 'u';
    const n = document.createElement('div'); n.textContent = `${u.name} (@${u.handle})`;
    const w = document.createElement('div'); w.className = 's';
    w.textContent = `Left between ${fmt(u.last_seen)} and ${fmt(u.first_missing)}`;
    d.append(n, w); list.append(d);
  }
}
document.getElementById('check').onclick = async () => {
  const b = document.getElementById('check'); b.disabled = true; b.textContent = 'Checking… (may take minutes)';
  const r = await chrome.runtime.sendMessage({ type: 'checkNow' });
  b.disabled = false; b.textContent = 'Check now';
  if (r && !r.ok) alert('Check: ' + r.error);
  render();
};
document.getElementById('csv').onclick = async () => {
  const { unfollows = [] } = await chrome.storage.local.get('unfollows');
  const q = v => `"${String(v).replace(/"/g, '""')}"`;
  const iso = t => new Date(t).toISOString();
  const rows = [['name', 'handle', 'last_seen', 'first_missing'].join(',')]
    .concat([...unfollows].sort((a, b) => b.first_missing - a.first_missing)
      .map(u => [q(u.name), q('@' + u.handle), iso(u.last_seen), iso(u.first_missing)].join(',')));
  const url = URL.createObjectURL(new Blob([rows.join('\r\n')], { type: 'text/csv' }));
  const a = document.createElement('a'); a.href = url; a.download = 'x-unfollows.csv'; a.click();
};
document.getElementById('reset').onclick = async () => {
  if (!confirm('Clear the saved follower snapshot? The unfollow log is kept. The next check saves a new baseline.')) return;
  await chrome.runtime.sendMessage({ type: 'resetBaseline' });
  render();
};
document.getElementById('clear').onclick = async () => {
  if (!confirm('Delete ALL recorded unfollows? This cannot be undone.')) return;
  await chrome.runtime.sendMessage({ type: 'clearLog' });
  render();
};
chrome.storage.onChanged.addListener(render);
render();
