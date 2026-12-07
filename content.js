// Injected into x.com/<handle>/followers. Only scrolls and reads text; never clicks.
(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const rand = (a, b) => a + Math.random() * (b - a);
  const followers = {}; // incremental across scrolls (X virtualizes the list)

  // Long-lived port keeps the service worker alive and carries progress.
  let port = null;
  try { port = chrome.runtime.connect({ name: 'scan' }); port.onDisconnect.addListener(() => { port = null; }); } catch (_) {}
  const progress = (extra = {}) => {
    const msg = { type: 'progress', count: Object.keys(followers).length, ...extra };
    try { port ? port.postMessage(msg) : chrome.runtime.sendMessage(msg); } catch (_) {}
  };
  const ping = setInterval(() => progress(), 10000);

  function cells() {
    let c = document.querySelectorAll('[data-testid="UserCell"]');
    if (!c.length) c = document.querySelectorAll('[data-testid="primaryColumn"] [data-testid="cellInnerDiv"]');
    return c;
  }
  function harvest() {
    let added = 0;
    for (const cell of cells()) {
      let handle = null;
      for (const sp of cell.querySelectorAll('span')) {
        const t = sp.textContent.trim();
        if (/^@[A-Za-z0-9_]{1,15}$/.test(t)) { handle = t.slice(1); break; }
      }
      if (!handle) {
        const a = cell.querySelector('a[role="link"][href^="/"]');
        const m = a && a.getAttribute('href').match(/^\/([A-Za-z0-9_]{1,15})$/);
        if (m) handle = m[1];
      }
      if (!handle) continue;
      const link = cell.querySelector(`a[href="/${handle}" i]`) || cell.querySelector('a[role="link"]');
      let name = link ? link.innerText.split('\n')[0].trim() : '';
      if (!name || name.startsWith('@')) name = handle;
      const key = handle.toLowerCase();
      if (key === location.pathname.split('/')[1].toLowerCase()) continue; // skip the profile owner
      if (!(key in followers)) { followers[key] = name; added++; }
    }
    return added;
  }
  // "At bottom" = last rendered UserCell is inside the viewport (not page-height math).
  const atBottom = () => {
    const cs = cells(); const last = cs[cs.length - 1];
    if (!last) return false;
    const r = last.getBoundingClientRect();
    return r.bottom <= window.innerHeight + 10;
  };
  const loading = () => !!document.querySelector('[role="progressbar"]');

  // Wait for new cells / network after a scroll: up to maxMs, returns early when growth seen.
  async function waitForGrowth(minMs, maxMs) {
    await sleep(minMs);
    const t0 = Date.now();
    let added = harvest();
    while (!added && Date.now() - t0 < maxMs - minMs) {
      await sleep(400);
      added += harvest();
      if (!added && !loading() && Date.now() - t0 > 1500) break;
    }
    return added;
  }

  try {
    for (let i = 0; i < 30 && !cells().length; i++) await sleep(1000);
    if (!cells().length) return { error: 'No follower cells found (not signed in, page changed, or rate-limited)' };
    harvest(); progress();

    const IDLE_STOP = 25, DEADLINE = Date.now() + 60 * 60 * 1000;
    let idle = 0, steps = 0, stopReason = 'max steps';
    for (; steps < 20000; steps++) {
      if (Date.now() > DEADLINE) { stopReason = '60 min cap'; break; }
      const cs = cells();
      const last = cs[cs.length - 1];
      if (last) last.scrollIntoView({ block: 'end' });
      window.scrollBy(0, Math.round(window.innerHeight * rand(0.5, 0.9)));
      let added = await waitForGrowth(rand(1500, 3000), 8000);
      if (!added) {
        idle++;
        if (idle % 3 === 0) { // stall: nudge up then back down to retrigger loading
          window.scrollBy(0, -Math.round(window.innerHeight * rand(1, 2)));
          await sleep(rand(800, 1500));
          const l2 = cells()[cells().length - 1];
          if (l2) l2.scrollIntoView({ block: 'end' });
          window.scrollBy(0, window.innerHeight);
          added = await waitForGrowth(rand(2000, 3000), 8000);
          if (added) idle = 0;
        }
      } else idle = 0;
      progress({ idle });
      if (idle >= IDLE_STOP && !loading()) {
        stopReason = atBottom() ? `end of list (${IDLE_STOP} no-growth tries, last cell in view)` : `${IDLE_STOP} no-growth tries, NOT at end`;
        if (atBottom() || idle >= IDLE_STOP * 2) break;
      }
    }
    harvest();
    return { followers, steps, stopReason };
  } finally {
    clearInterval(ping);
    progress({ done: true });
    try { port && port.disconnect(); } catch (_) {}
  }
})();
