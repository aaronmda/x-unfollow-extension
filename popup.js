const fmt = t => t ? new Date(t).toLocaleString() : '—';
const num = n => typeof n === 'number' ? n.toLocaleString() : '—';

const KIND = {
  suspended: 'Suspended',
  deactivated: 'Deactivated',
  not_found: 'Account no longer exists',
  protected: 'Protected',
  protected_hidden: 'Protected or hidden',
  unavailable: 'Unavailable',
  still_follows_not_listed: 'Still follows you, but was missing from the list X returned'
};

function line(parent, text, className) {
  const el = document.createElement('div');
  if (className) el.className = className;
  el.textContent = text;
  parent.append(el);
  return el;
}

function showSection(headId, show) {
  document.getElementById(headId).hidden = !show;
}

async function render() {
  const data = await chrome.storage.local.get(['snapshot', 'unfollows', 'status', 'progress', 'lastRun', 'pending', 'exceptions', 'renames']);
  const snapshot = data.snapshot;
  const unfollows = data.unfollows || [];
  const pending = data.pending || {};
  const exceptions = data.exceptions || [];
  const renames = data.renames || [];
  const status = data.status;
  const progress = data.progress;
  const lastRun = data.lastRun;

  const counts = document.getElementById('counts');
  counts.textContent = '';
  const note = document.getElementById('note');
  const v2 = snapshot && snapshot.version >= 2 && snapshot.followers;
  if (v2) {
    const official = snapshot.officialExact && typeof snapshot.officialCount === 'number'
      ? num(snapshot.officialCount)
      : (snapshot.officialDisplay || 'Not recorded');
    const collected = typeof snapshot.collected === 'number' ? snapshot.collected : Object.keys(snapshot.followers).length;
    const row1 = document.createElement('div');
    row1.className = 'row';
    const k1 = document.createElement('div'); k1.className = 'k'; k1.textContent = 'Profile followers';
    const v1 = document.createElement('div'); v1.className = 'v'; v1.textContent = official;
    row1.append(k1, v1);
    const row2 = document.createElement('div');
    row2.className = 'row';
    const k2 = document.createElement('div'); k2.className = 'k'; k2.textContent = 'Collected from the list';
    const v2el = document.createElement('div'); v2el.className = 'v'; v2el.textContent = num(collected);
    row2.append(k2, v2el);
    counts.append(row1, row2);
    note.textContent = 'The profile number is the count on your X profile. Collected is how many accounts the followers list actually returned. They differ when X leaves out suspended, deactivated, or restricted accounts. That gap is not an unfollow.';
  } else if (snapshot && snapshot.followers) {
    line(counts, 'Saved list: ' + Object.keys(snapshot.followers).length + ' accounts (older version, stored by @handle).');
    note.textContent = 'The next full check switches to permanent account IDs and saves a new baseline. It will not mark the old list as unfollows.';
  } else {
    line(counts, 'No saved list yet.');
    note.textContent = 'The first full check saves a baseline and does not report unfollows. After that, the profile count and the collected count are shown together.';
  }

  const statusEl = document.getElementById('status');
  statusEl.textContent = '';
  if (v2) line(statusEl, 'Last saved list: ' + fmt(snapshot.time) + '.');
  else if (snapshot && snapshot.time) line(statusEl, 'Last saved list: ' + fmt(snapshot.time) + '.');
  if (status) {
    const bits = ['Status: ' + status.state + ' (' + fmt(status.at) + ')'];
    if (status.message) bits.push(status.message);
    line(statusEl, bits.join(' — '));
  }
  if (lastRun && lastRun.complete === false && v2 && lastRun.at > snapshot.time) {
    line(statusEl, 'The latest check did not finish, so the counts above are still from the last saved list.');
  }

  const prog = document.getElementById('prog');
  prog.textContent = progress && !progress.done
    ? 'Checking… ' + num(progress.count) + ' accounts collected so far'
    : '';

  const dbg = document.getElementById('dbg');
  if (lastRun) {
    const official = lastRun.officialExact && typeof lastRun.officialCount === 'number'
      ? num(lastRun.officialCount)
      : (lastRun.officialDisplay || '—');
    dbg.textContent = 'Last run ' + fmt(lastRun.at)
      + ' · profile ' + official
      + ' · collected ' + (lastRun.collected ?? '—')
      + ' · source ' + (lastRun.source || '—')
      + ' · pages ' + (lastRun.pages ?? '—')
      + ' · ' + (lastRun.complete ? 'complete' : 'not complete')
      + (lastRun.completeReason ? ' (' + lastRun.completeReason + ')' : '')
      + ' · stop: ' + (lastRun.stopReason || '—')
      + (lastRun.durationMs != null ? ' · ' + Math.round(lastRun.durationMs / 1000) + 's' : '');
  } else dbg.textContent = '';

  const pendingIds = Object.keys(pending);
  const pendingBox = document.getElementById('pending');
  pendingBox.textContent = '';
  showSection('pending-h', pendingIds.length > 0);
  pendingIds
    .map(id => pending[id])
    .sort((a, b) => (b.misses || 0) - (a.misses || 0) || (a.firstMissing || 0) - (b.firstMissing || 0))
    .slice(0, 12)
    .forEach(p => {
      const row = document.createElement('div');
      row.className = 'u';
      line(row, (p.name || p.handle) + ' (@' + (p.handle || '') + ')');
      line(row, 'Missing from ' + (p.misses || 1) + ' saved list' + ((p.misses || 1) === 1 ? '' : 's') + '. Not an unfollow yet.', 'tag');
      pendingBox.append(row);
    });
  if (pendingIds.length > 12) line(pendingBox, 'And ' + (pendingIds.length - 12) + ' more.', 'tag');

  const renameBox = document.getElementById('renames');
  renameBox.textContent = '';
  const recentRenames = [...renames].slice(-8).reverse();
  showSection('rename-h', recentRenames.length > 0);
  recentRenames.forEach(r => {
    const row = document.createElement('div');
    row.className = 'u';
    line(row, (r.name || r.to) + ': @' + r.from + ' is now @' + r.to);
    line(row, fmt(r.at), 'tag');
    renameBox.append(row);
  });

  const other = document.getElementById('other');
  other.textContent = '';
  const shownEx = [...exceptions].slice(-12).reverse();
  showSection('other-h', shownEx.length > 0);
  shownEx.forEach(e => {
    const row = document.createElement('div');
    row.className = 'u';
    line(row, (e.name || e.handle || 'Account') + (e.handle ? ' (@' + e.handle + ')' : ''));
    line(row, KIND[e.kind] || 'Not an unfollow', 'tag');
    other.append(row);
  });

  const list = document.getElementById('list');
  list.textContent = '';
  if (!unfollows.length) {
    list.textContent = 'No confirmed unfollows.';
  } else {
    [...unfollows].sort((a, b) => (b.first_missing || 0) - (a.first_missing || 0)).forEach(u => {
      const row = document.createElement('div');
      row.className = 'u';
      line(row, (u.name || u.handle) + ' (@' + u.handle + ')');
      const how = u.verified ? 'Profile check said they no longer follow you. ' : 'Confirmed after repeated checks. ';
      line(row, how + 'Between ' + fmt(u.last_seen) + ' and ' + fmt(u.first_missing) + '.', 'tag');
      list.append(row);
    });
  }
}

document.getElementById('check').onclick = async () => {
  const b = document.getElementById('check');
  b.disabled = true;
  b.textContent = 'Checking… (may take a while)';
  const r = await chrome.runtime.sendMessage({ type: 'checkNow' });
  b.disabled = false;
  b.textContent = 'Check now';
  if (r && !r.ok) alert(r.error || 'Check failed');
  render();
};
document.getElementById('csv').onclick = async () => {
  const { unfollows = [] } = await chrome.storage.local.get('unfollows');
  const q = v => {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const iso = t => t ? new Date(t).toISOString() : '';
  const rows = [['name', 'handle', 'user_id', 'last_seen_utc', 'first_missing_utc', 'confirmed_by_profile_check'].join(',')];
  [...unfollows].sort((a, b) => (b.first_missing || 0) - (a.first_missing || 0)).forEach(u => {
    rows.push([
      q(u.name),
      q(u.handle ? '@' + u.handle : ''),
      q(u.id && String(u.id).indexOf('h:') !== 0 ? u.id : ''),
      iso(u.last_seen),
      iso(u.first_missing),
      u.verified ? 'yes' : 'no'
    ].join(','));
  });
  const url = URL.createObjectURL(new Blob([rows.join('\r\n')], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'x-unfollows.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
document.getElementById('reset').onclick = async () => {
  if (!confirm('Clear the saved follower list? The unfollow log is kept. The next check saves a new baseline and does not report unfollows.')) return;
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
