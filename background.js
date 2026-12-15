// X Unfollow Tracker - background service worker. Read-only: never clicks anything on X.
// Set this to your own X handle (no @) before loading the extension.
const HANDLE = 'YOUR_X_HANDLE';
const URL_FOLLOWERS = `https://x.com/${HANDLE}/followers`;
const PERIOD_MIN = 8 * 60;
const RETRY_MIN = 30;

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('check', { periodInMinutes: PERIOD_MIN, delayInMinutes: 1 });
});
chrome.runtime.onStartup.addListener(async () => {
  if (!(await chrome.alarms.get('check'))) chrome.alarms.create('check', { periodInMinutes: PERIOD_MIN });
});
chrome.alarms.onAlarm.addListener(a => {
  if (a.name === 'check' || a.name === 'retry') runCheck(a.name === 'retry');
});
chrome.runtime.onMessage.addListener((msg, _s, reply) => {
  if (msg && msg.type === 'checkNow') { runCheck(false).then(r => reply(r)); return true; }
  if (msg && msg.type === 'progress') onProgress(msg);
  if (msg && msg.type === 'clearLog') {
    chrome.storage.local.set({ unfollows: [] }).then(() => reply({ ok: true }));
    return true;
  }
  if (msg && msg.type === 'resetBaseline') {
    chrome.storage.local.remove(['snapshot']).then(() => setStatus({ state: 'reset', at: Date.now(), message: 'Baseline cleared; next check sets a new one.' })).then(() => reply({ ok: true }));
    return true;
  }
});
// Content script holds this port open during a scan so the worker isn't unloaded mid-scroll.
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'scan') return;
  port.onMessage.addListener(onProgress);
});
let lastProg = 0;
function onProgress(msg) {
  if (!running) return;
  const t = Date.now();
  if (!msg.done && t - lastProg < 1000) return;
  lastProg = t;
  chrome.storage.local.set({ progress: { count: msg.count, at: t, done: !!msg.done } });
}

let running = false;

function waitForLoad(tabId, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { chrome.tabs.onUpdated.removeListener(l); reject(new Error('Tab load timeout')); }, timeoutMs);
    function l(id, info) {
      if (id === tabId && info.status === 'complete') { clearTimeout(t); chrome.tabs.onUpdated.removeListener(l); resolve(); }
    }
    chrome.tabs.onUpdated.addListener(l);
  });
}

async function setStatus(s) { await chrome.storage.local.set({ status: s }); }

const URL_PROFILE = `https://x.com/${HANDLE}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function loadInTab(tabId, url) {
  if (url) await chrome.tabs.update(tabId, { url });
  await sleep(500);
  const cur = await chrome.tabs.get(tabId);
  if (cur.status !== 'complete') await waitForLoad(tabId);
  await sleep(2500);
}

// Runs in the page: read "N Followers" from the profile header.
function readHeaderCount() {
  const parse = txt => {
    const m = (txt || '').replace(/\s+/g, ' ').match(/([\d.,]+)\s*([KkMm])?/);
    if (!m) return null;
    const suf = (m[2] || '').toUpperCase();
    if (!suf) { const n = parseInt(m[1].replace(/[.,]/g, ''), 10); return isNaN(n) ? null : { value: n, exact: true, raw: txt.trim() }; }
    const f = parseFloat(m[1].replace(/,/g, '')); if (isNaN(f)) return null;
    const mult = suf === 'K' ? 1e3 : 1e6;
    const dec = (m[1].split('.')[1] || '').length;
    const step = mult / Math.pow(10, dec); // e.g. 1.1K -> step 100
    return { value: Math.round(f * mult), exact: false, low: Math.round(f * mult - step / 2), raw: txt.trim() };
  };
  const links = [...document.querySelectorAll('a[href$="/verified_followers"], a[href$="/followers"]')];
  for (const a of links) {
    // Prefer an exact number from a title/aria attribute if X provides one.
    for (const el of [a, ...a.querySelectorAll('[title],[aria-label]')]) {
      const t = el.getAttribute && (el.getAttribute('title') || el.getAttribute('aria-label'));
      const r = t && parse(t); if (r && r.exact) return r;
    }
    const r = parse(a.innerText); if (r) return r;
  }
  return null;
}

// Runs in the page: determine relationship / account status for verification.
function checkRelationship() {
  const bodyText = document.body.innerText || '';
  if (/Account suspended|This account doesn.?t exist|doesn.?t exist/i.test(bodyText)) return 'gone';
  if (/Follows you/i.test(bodyText)) return 'follows';
  return 'not_following';
}

async function runCheck(isRetry) {
  if (running) return { ok: false, error: 'Check already running' };
  running = true;
  let tab, win;
  const now = Date.now();
  const dbg = { at: now, header: null, collected: null, steps: null, stopReason: null, durationMs: null };
  try {
    await setStatus({ state: 'running', at: now });
    await chrome.storage.local.set({ progress: { count: 0, at: now, done: false } });
    // Visible, reasonably large window, focused at start so X renders and lazy-loads.
    win = await chrome.windows.create({ url: URL_PROFILE, focused: true, type: 'normal', width: 900, height: 1000, state: 'normal' });
    tab = win.tabs && win.tabs[0];
    if (!tab) { const ts = await chrome.tabs.query({ windowId: win.id }); tab = ts[0]; }
    await loadInTab(tab.id);
    let header = null;
    for (let i = 0; i < 10 && !header; i++) {
      const [h] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readHeaderCount });
      header = h && h.result; if (!header) await sleep(1500);
    }
    dbg.header = header;
    if (!header) throw new Error('Could not read follower count from profile header');

    await loadInTab(tab.id, URL_FOLLOWERS);
    try { await chrome.windows.update(win.id, { focused: true }); } catch (_) {}
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    const result = res && res.result;
    if (!result || result.error) throw new Error((result && result.error) || 'No result from page');
    dbg.collected = Object.keys(result.followers).length;
    dbg.steps = result.steps; dbg.stopReason = result.stopReason;
    return await processResult(result.followers, header, now, isRetry, tab.id);
  } catch (e) {
    await setStatus({ state: 'error', at: now, message: String(e.message || e) });
    return { ok: false, error: String(e.message || e) };
  } finally {
    dbg.durationMs = Date.now() - now;
    await chrome.storage.local.set({ lastRun: dbg, progress: null });
    if (win) { try { await chrome.windows.remove(win.id); } catch (_) {} }
    running = false;
  }
}

async function incomplete(now, isRetry, why) {
  if (!isRetry) chrome.alarms.create('retry', { delayInMinutes: RETRY_MIN });
  await setStatus({ state: 'incomplete', at: now,
    message: `${why} Nothing logged. ${isRetry ? 'Retry also incomplete; waiting for next scheduled check.' : 'Retrying in ' + RETRY_MIN + ' min.'}` });
  return { ok: false, error: 'Incomplete: ' + why };
}

async function processResult(followers, header, now, isRetry, tabId) {
  const { snapshot, unfollows = [] } = await chrome.storage.local.get(['snapshot', 'unfollows']);
  const count = Object.keys(followers).length;
  if (count === 0) throw new Error('Collected 0 followers (signed out, or X layout changed?)');

  // Ground-truth guard against the profile header count.
  const target = header.exact ? header.value : header.low;
  const need = Math.ceil(target * 0.97);
  if (count < need) return incomplete(now, isRetry,
    `Collected ${count}, header says ${header.raw} (need ≥ ${need}).`);

  const save = () => chrome.storage.local.set({ snapshot: { time: now, followers, header } });
  const prevOk = snapshot && snapshot.header &&
    Object.keys(snapshot.followers).length >= Math.ceil((snapshot.header.exact ? snapshot.header.value : snapshot.header.low) * 0.97);
  if (!prevOk) { // no baseline, or old baseline was incomplete: replace silently
    await save();
    await setStatus({ state: 'ok', at: now, count, message: `New baseline saved (${count} followers).` });
    return { ok: true, count, rebaselined: true };
  }

  const candidates = [];
  for (const [h, name] of Object.entries(snapshot.followers)) {
    if (!(h in followers)) candidates.push({ handle: h, name, last_seen: snapshot.time, first_missing: now });
  }
  const bothExact = header.exact && snapshot.header.exact;
  const allowed = bothExact ? Math.max(0, snapshot.header.value - header.value) + 3
                            : 3 + Math.ceil(header.value * 0.02);
  if (candidates.length > allowed) return incomplete(now, isRetry,
    `${candidates.length} handles missing but header count only allows ≤ ${allowed}.`);

  // Verify each candidate against their actual profile.
  const confirmed = [];
  if (candidates.length && tabId) {
    await setStatus({ state: 'verifying', at: now, message: `Verifying ${candidates.length} potential unfollow${candidates.length > 1 ? 's' : ''}…` });
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      try {
        await loadInTab(tabId, `https://x.com/${c.handle}`);
        const [check] = await chrome.scripting.executeScript({ target: { tabId }, func: checkRelationship });
        const status = check && check.result;
        if (status === 'not_following') {
          confirmed.push(c);
        }
        // 'follows' = still following (false positive, skip); 'gone' = suspended/deleted (skip or log separately if desired)
      } catch (e) {
        // On error, skip to avoid false positive
      }
      await sleep(1500); // gentle pacing
    }
  }

  if (confirmed.length) {
    await chrome.storage.local.set({ unfollows: unfollows.concat(confirmed) });
    chrome.notifications.create('unf-' + now, {
      type: 'basic', iconUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAABMElEQVR4nO3RMQ0AIADAMMAHyjGJBGT0YFWwZHOfO+IsHfC7BmANwBqANQBrANYArAFYA7AGYA3AGoA1AGsA1gCsAVgDsAZgDcAagDUAawDWAKwBWAOwBmANwBqANQBrANYArAFYA7AGYA3AGoA1AGsA1gCsAVgDsAZgDcAagDUAawDWAKwBWAOwBmANwBqANQBrANYArAFYA7AGYA3AGoA1AGsA1gCsAVgDsAZgDcAagDUAawDWAKwBWAOwBmANwBqANQBrANYArAFYA7AGYA3AGoA1AGsA1gCsAVgDsAZgDcAagDUAawDWAKwBWAOwBmANwBqANQBrANYArAFYA7AGYA3AGoA1AGsA1gCsAVgDsAZgDcAagDUAawDWAKwBWAOwBmANwBqANQBrANYA7AHorgKoWW9magAAAABJRU5ErkJggg==',
      title: `${confirmed.length} unfollow${confirmed.length > 1 ? 's' : ''} on X`,
      message: confirmed.slice(0, 5).map(f => `${f.name} (@${f.handle})`).join('\n') + (confirmed.length > 5 ? '\n…' : '')
    });
  }
  await save();
  await setStatus({ state: 'ok', at: now, count, message: candidates.length ? `Verified: ${confirmed.length} real unfollow${confirmed.length !== 1 ? 's' : ''} of ${candidates.length} candidates.` : null });
  return { ok: true, count, verified: confirmed.length, candidates: candidates.length };
}
