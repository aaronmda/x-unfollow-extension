// X Unfollow Tracker. Read-only: scrolls your followers page and reads the
// responses X already sends. Set HANDLE to your own username (no @).
importScripts('lib/logic.js');
const L = globalThis.XUnfollow;

const HANDLE = 'YOUR_X_HANDLE';
const URL_PROFILE = `https://x.com/${HANDLE}`;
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

let running = false;
let scanTabId = null;
let scan = null;
let lastProg = 0;

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || !msg.type) return;
  if (msg.type === 'checkNow') { runCheck(false).then(reply); return true; }
  if (msg.type === 'bridgeHello') {
    reply({ scanning: !!(running && sender.tab && sender.tab.id === scanTabId) });
    return;
  }
  if (msg.type === 'graphql') {
    if (running && scan && sender.tab && sender.tab.id === scanTabId) ingest(msg.payload);
    return;
  }
  if (msg.type === 'scanStatus') { reply(scanStatus()); return; }
  if (msg.type === 'markWeakEnd') {
    if (running && scan) L.noteWeakEnd(scan);
    reply(scanStatus());
    return;
  }
  if (msg.type === 'nudgeHook') {
    nudgeHook().then(() => reply({ ok: true }));
    return true;
  }
  if (msg.type === 'prepareVerify') {
    prepareVerify(msg).then(reply);
    return true;
  }
  if (msg.type === 'progress') onProgress(msg);
  if (msg.type === 'clearLog') {
    chrome.storage.local.set({ unfollows: [] }).then(() => reply({ ok: true }));
    return true;
  }
  if (msg.type === 'resetBaseline') {
    chrome.storage.local.remove(['snapshot', 'pending', 'exceptions', 'renames'])
      .then(() => setStatus({ state: 'reset', at: Date.now(), message: 'Baseline cleared. The next check saves a new one and does not report unfollows.' }))
      .then(() => reply({ ok: true }));
    return true;
  }
});

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'scan') return;
  port.onMessage.addListener(onProgress);
});

function onProgress(msg) {
  if (!running) return;
  const t = Date.now();
  if (!msg.done && t - lastProg < 1000) return;
  publishProgress(msg.count || 0, !!msg.done);
}

function publishProgress(domCount, done) {
  const t = Date.now();
  if (!done && t - lastProg < 1000) return;
  lastProg = t;
  const gql = scan ? Object.keys(scan.users).length : 0;
  chrome.storage.local.set({
    progress: { count: Math.max(gql, domCount || 0), at: t, done: !!done, source: gql > 0 ? 'graphql' : 'screen' }
  });
}

function scanStatus() {
  if (!scan) return { collected: 0, graphqlPages: 0, sawEnd: false, weakEnd: false, rateLimited: false, hardError: false, officialCount: null, stuck: false };
  return {
    collected: Object.keys(scan.users).length,
    graphqlPages: scan.pages,
    sawEnd: !!scan.sawEnd,
    weakEnd: !!scan.weakEnd,
    rateLimited: !!scan.rateLimited,
    hardError: !!scan.hardError,
    officialCount: scan.officialExact ? scan.officialCount : null,
    stuck: !!scan.stuck
  };
}

function ingest(payload) {
  if (!scan || !payload) return;
  if (payload.kind === 'profile' && payload.profile) {
    const profile = payload.profile;
    if (!profile.handle && payload.screenName) profile.handle = payload.screenName;
    L.applyProfile(scan, profile, HANDLE);
    publishProgress(0, false);
    return;
  }
  if (payload.kind === 'followers') {
    L.noteGraphql(scan, payload);
    publishProgress(0, false);
  }
}

async function nudgeHook() {
  if (scanTabId == null) return;
  try { await chrome.tabs.sendMessage(scanTabId, { type: 'scan-start' }); } catch (_) {}
}

async function prepareVerify(msg) {
  if (!scan) return { action: 'skip', reason: 'no_scan', targets: [] };
  const stored = await chrome.storage.local.get(['snapshot', 'pending', 'exceptions']);
  const incoming = L.buildIncoming(scan, {
    now: Date.now(),
    domFollowers: msg.domFollowers || {},
    domSawEnd: !!msg.domSawEnd,
    source: L.chooseSource(scan)
  });
  if (!incoming.complete) return { action: 'skip', reason: incoming.completeReason, targets: [] };
  const step = L.advance({
    previous: stored.snapshot,
    incoming: incoming,
    pending: stored.pending || {},
    now: Date.now()
  });
  if (step.action !== 'updated') return { action: 'skip', reason: step.reason, targets: [] };
  const targets = L.selectForVerification(step.pending, L.VERIFY_CAP);
  const watch = L.selectWatch(stored.exceptions, targets, L.VERIFY_CAP);
  const all = targets.concat(watch);
  if (!all.length) return { action: 'skip', reason: 'none', targets: [] };
  return {
    action: 'verify',
    targets: all,
    owner: { id: scan.ownerId || null, handle: HANDLE }
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function pathOf(url) {
  try { return new URL(url).pathname.replace(/\/+$/, '').toLowerCase(); }
  catch (_) { return ''; }
}

async function navigate(tabId, url) {
  const want = pathOf(url);
  await chrome.tabs.update(tabId, { url });
  const start = Date.now();
  while (Date.now() - start < 45000) {
    const tab = await chrome.tabs.get(tabId);
    const current = tab.url || '';
    if (/\/i\/flow\/login|\/login/.test(current)) {
      throw new Error('Not signed in to X in this Chrome profile. Sign in, then run the check again.');
    }
    if (tab.status === 'complete' && pathOf(current) === want) {
      await sleep(1200);
      return;
    }
    await sleep(250);
  }
  throw new Error('The X page did not finish loading.');
}

async function setStatus(s) { await chrome.storage.local.set({ status: s }); }

function readHeaderCount() {
  const api = globalThis.XUnfollow;
  if (!api) return null;
  const links = [...document.querySelectorAll('a[href]')].filter(a => api.isFollowersHref(a.getAttribute('href')));
  let approx = null;
  for (const a of links) {
    const blobs = [];
    const aria = a.getAttribute('aria-label');
    const title = a.getAttribute('title');
    if (aria) blobs.push(aria);
    if (title) blobs.push(title);
    for (const el of a.querySelectorAll('[title],[aria-label]')) {
      const t = el.getAttribute('title') || el.getAttribute('aria-label');
      if (t) blobs.push(t);
    }
    blobs.push(a.innerText || '');
    for (const blob of blobs) {
      const parsed = api.parseFollowerCountText(blob);
      if (!parsed) continue;
      if (parsed.exact && /follower/i.test(blob)) return parsed;
      if (!approx && /follower/i.test(blob)) approx = parsed;
    }
  }
  return approx;
}

async function readHeader(tabId) {
  try {
    const [h] = await chrome.scripting.executeScript({
      target: { tabId: tabId },
      world: 'MAIN',
      func: readHeaderCount
    });
    return h && h.result;
  } catch (_) {
    return null;
  }
}

function validHandle(h) {
  return typeof h === 'string' && /^[A-Za-z0-9_]{1,15}$/.test(h) && h !== 'YOUR_X_HANDLE';
}

const INCOMPLETE_WHY = {
  rate_limited: 'X rate-limited the followers list before it finished.',
  request_error: 'X returned an error while loading followers.',
  end_not_reached: 'The followers list did not finish loading.',
  short_of_official: 'Scrolling stopped well short of the profile follower count.',
  far_below_official: 'The list X returned is much shorter than the profile count, so it was not treated as complete.',
  empty: 'No follower accounts were collected.',
  dom_short: 'The on-screen list was shorter than the profile count.',
  dom_without_official_count: 'The profile follower count could not be read, so the on-screen list was not compared.',
  ended_without_official_count: 'The list stopped growing and the profile count was not available.',
  no_pages: 'The followers list did not load.',
  empty_account: 'The profile shows 0 followers.'
};

function countsPhrase(incoming) {
  if (!incoming) return '';
  const collected = incoming.collected;
  if (incoming.officialExact && typeof incoming.officialCount === 'number') {
    return ` Collected ${collected.toLocaleString()}. Profile shows ${incoming.officialCount.toLocaleString()}.`;
  }
  if (incoming.officialDisplay) return ` Collected ${collected.toLocaleString()}. Profile header said ${incoming.officialDisplay}.`;
  return ` Collected ${collected.toLocaleString()}.`;
}

function statusMessage(outcome, incoming, isRetry) {
  if (outcome.action === 'incomplete') {
    const why = INCOMPLETE_WHY[outcome.reason] || 'This check did not finish cleanly.';
    const retry = isRetry
      ? ' The retry also did not finish. Waiting for the next scheduled check.'
      : ' Nobody was marked as unfollowing. Retrying in ' + RETRY_MIN + ' minutes.';
    return why + countsPhrase(incoming) + retry;
  }
  if (outcome.action === 'baseline') {
    if (outcome.reason === 'migrated_legacy') {
      return 'Saved a new baseline.' + countsPhrase(incoming) + ' This was the first full check after the update, so no unfollows were recorded.';
    }
    if (outcome.reason === 'source_changed') {
      return 'Saved a new baseline after the list source changed.' + countsPhrase(incoming) + ' No unfollows were recorded for this check.';
    }
    return 'New baseline saved.' + countsPhrase(incoming) + ' No unfollows are recorded on a first baseline.';
  }
  const n = (outcome.unfollows || []).length;
  const p = Object.keys(outcome.pending || {}).length;
  const rn = (outcome.renames || []).length;
  const parts = [];
  if (n) parts.push(n + ' confirmed unfollow' + (n === 1 ? '' : 's') + '.');
  else parts.push('No confirmed unfollows.');
  if (p) parts.push(p + ' account' + (p === 1 ? ' is' : 's are') + ' missing from the list and waiting for confirmation.');
  if (rn) parts.push(rn + ' rename' + (rn === 1 ? '' : 's') + ' recognized.');
  return parts.join(' ') + countsPhrase(incoming);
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
  if (!validHandle(HANDLE)) {
    const message = 'Open background.js, set HANDLE to your X username (no @), then reload the extension.';
    await setStatus({ state: 'error', at: Date.now(), message: message });
    return { ok: false, error: message };
  }
  running = true;
  const now = Date.now();
  const dbg = {
    at: now,
    source: null,
    officialCount: null,
    officialExact: false,
    officialDisplay: null,
    collected: null,
    pages: null,
    stopReason: null,
    steps: null,
    complete: null,
    completeReason: null,
    durationMs: null,
    pending: null,
    confirmed: null
  };
  let win = null;
  scan = L.createScanState();
  try {
    await setStatus({ state: 'running', at: now, message: 'Opening your profile…' });
    await chrome.storage.local.set({ progress: { count: 0, at: now, done: false, source: 'graphql' } });
    win = await chrome.windows.create({
      url: 'about:blank',
      focused: true,
      type: 'normal',
      width: 1000,
      height: 1000,
      state: 'normal'
    });
    let tab = win.tabs && win.tabs[0];
    if (!tab) {
      const ts = await chrome.tabs.query({ windowId: win.id });
      tab = ts[0];
    }
    scanTabId = tab.id;

    await navigate(tab.id, URL_PROFILE);
    await nudgeHook();
    for (let i = 0; i < 12 && !(scan.officialFrom === 'graphql' && scan.officialExact); i++) {
      const header = await readHeader(tab.id);
      if (header) L.noteDomHeader(scan, header);
      if (scan.officialFrom === 'graphql' && scan.officialExact) break;
      await sleep(700);
    }

    await setStatus({ state: 'running', at: now, message: 'Reading your followers list…' });
    await navigate(tab.id, URL_FOLLOWERS);
    try { await chrome.windows.update(win.id, { focused: true }); } catch (_) {}
    await nudgeHook();

    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    const result = res && res.result;
    if (!result || result.error) {
      const message = (result && result.error) || 'No result from the followers page';
      dbg.stopReason = message;
      dbg.steps = result && result.steps;
      dbg.complete = false;
      dbg.completeReason = 'error';
      if (!isRetry) chrome.alarms.create('retry', { delayInMinutes: RETRY_MIN });
      const text = message + (isRetry
        ? ' Retry also failed. Waiting for the next scheduled check.'
        : ' Nobody was marked as unfollowing. Retrying in ' + RETRY_MIN + ' minutes.');
      await setStatus({ state: 'error', at: now, message: text });
      return { ok: false, error: text };
    }

    const verified = {};
    for (const item of result.verified || []) {
      if (item && item.id && item.status) verified[item.id] = { status: item.status };
    }
    const stored = await chrome.storage.local.get(['snapshot', 'pending', 'unfollows', 'exceptions', 'renames']);
    const incoming = L.buildIncoming(scan, {
      now: now,
      domFollowers: result.domFollowers || {},
      domSawEnd: !!result.domSawEnd,
      source: L.chooseSource(scan)
    });
    const outcome = L.reconcile({
      previous: stored.snapshot,
      pending: stored.pending || {},
      incoming: incoming,
      verified: verified,
      now: now
    });
    const watched = L.applyWatch(
      outcome.action === 'baseline' ? [] : L.mergeExceptions(stored.exceptions, (outcome.snapshot && outcome.snapshot.followers) || {}, outcome.exceptions || [], now),
      outcome.action === 'updated' ? verified : {},
      now
    );
    if (outcome.action === 'updated' && watched.unfollows.length) {
      outcome.unfollows = (outcome.unfollows || []).concat(watched.unfollows);
    }

    dbg.source = incoming.source;
    dbg.officialCount = incoming.officialExact ? incoming.officialCount : null;
    dbg.officialExact = !!incoming.officialExact;
    dbg.officialDisplay = incoming.officialDisplay;
    dbg.collected = incoming.collected;
    dbg.pages = scan.pages;
    dbg.stopReason = result.stopReason;
    dbg.steps = result.steps;
    dbg.complete = incoming.complete;
    dbg.completeReason = incoming.completeReason;
    dbg.pending = Object.keys(outcome.pending || {}).length;
    dbg.confirmed = (outcome.unfollows || []).length;

    await persist(outcome, stored, watched.exceptions, now);
    const message = statusMessage(outcome, incoming, isRetry);
    if (outcome.action === 'incomplete') {
      if (!isRetry) chrome.alarms.create('retry', { delayInMinutes: RETRY_MIN });
      await setStatus({ state: 'incomplete', at: now, count: incoming.collected, message: message });
      return { ok: false, error: message };
    }
    try { await chrome.alarms.clear('retry'); } catch (_) {}
    if (outcome.unfollows && outcome.unfollows.length) {
      const fresh = outcome.unfollows;
      try {
        chrome.notifications.create('unf-' + now, {
          type: 'basic',
          iconUrl: NOTIFY_ICON,
          title: fresh.length + ' unfollow' + (fresh.length > 1 ? 's' : '') + ' on X',
          message: fresh.slice(0, 5).map(f => (f.name || f.handle) + ' (@' + f.handle + ')').join('\n') + (fresh.length > 5 ? '\n…' : '')
        }, function () { void chrome.runtime.lastError; });
      } catch (_) {}
    }
    await setStatus({
      state: 'ok',
      at: now,
      count: incoming.collected,
      officialCount: incoming.officialExact ? incoming.officialCount : null,
      message: message
    });
    return { ok: true, count: incoming.collected, message: message };
  } catch (e) {
    const message = String(e && e.message || e);
    dbg.complete = false;
    dbg.completeReason = 'error';
    dbg.stopReason = message;
    if (!isRetry) {
      try { chrome.alarms.create('retry', { delayInMinutes: RETRY_MIN }); } catch (_) {}
    }
    const text = message + (isRetry
      ? ' Retry also failed. Waiting for the next scheduled check.'
      : ' Nobody was marked as unfollowing. Retrying in ' + RETRY_MIN + ' minutes.');
    await setStatus({ state: 'error', at: now, message: text });
    return { ok: false, error: text };
  } finally {
    dbg.durationMs = Date.now() - now;
    if (scan && dbg.officialCount == null && scan.officialExact) {
      dbg.officialCount = scan.officialCount;
      dbg.officialExact = true;
      dbg.officialDisplay = scan.officialDisplay;
    }
    await chrome.storage.local.set({ lastRun: dbg, progress: null });
    try {
      if (scanTabId != null) await chrome.tabs.sendMessage(scanTabId, { type: 'scan-stop' });
    } catch (_) {}
    if (win) { try { await chrome.windows.remove(win.id); } catch (_) {} }
    scan = null;
    scanTabId = null;
    running = false;
  }
}

async function persist(outcome, stored, watchExceptions, now) {
  if (outcome.action === 'incomplete') return;
  const patch = { snapshot: outcome.snapshot, pending: outcome.pending || {} };
  if (outcome.action === 'baseline') {
    patch.pending = {};
    patch.exceptions = [];
    if (outcome.migrated || outcome.reason === 'source_changed') patch.renames = [];
  } else {
    patch.exceptions = watchExceptions;
    const renames = (stored.renames || []).concat((outcome.renames || []).map(r => Object.assign({}, r, { at: now })));
    patch.renames = renames.slice(-50);
    if (outcome.unfollows && outcome.unfollows.length) {
      patch.unfollows = (stored.unfollows || []).concat(outcome.unfollows.map(u => ({
        id: u.id,
        handle: u.handle,
        name: u.name,
        last_seen: u.last_seen,
        first_missing: u.first_missing,
        verified: !!u.verified
      })));
    }
  }
  await chrome.storage.local.set(patch);
}

const NOTIFY_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAABMElEQVR4nO3RMQ0AIADAMMAHyjGJBGT0YFWwZHOfO+IsHfC7BmANwBqANQBrANYArAFYA7AGYA3AGoA1AGsA1gCsAVgDsAZgDcAagDUAawDWAKwBWAOwBmANwBqANQBrANYArAFYA7AGYA3AGoA1AGsA1gCsAVgDsAZgDcAagDUAawDWAKwBWAOwBmANwBqANQBrANYArAFYA7AGYA3AGoA1AGsA1gCsAVgDsAZgDcAagDUAawDWAKwBWAOwBmANwBqANQBrANYArAFYA7AGYA3AGoA1AGsA1gCsAVgDsAZgDcAagDUAawDWAKwBWAOwBmANwBqANQBrANYArAFYA7AGYA3AGoA1AGsA1gCsAVgDsAZgDcAagDUAawDWAKwBWAOwBmANwBqANQBrANYA7AHorgKoWW9magAAAABJRU5ErkJggg==';
