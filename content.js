// Injected on the followers tab during a check. Scrolls so X requests the
// next page. Account records come from the page hook; DOM cells are a fallback.
(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const rand = (a, b) => a + Math.random() * (b - a);
  const dom = {};

  let port = null;
  try {
    port = chrome.runtime.connect({ name: 'scan' });
    port.onDisconnect.addListener(() => { port = null; });
  } catch (_) {}
  const progress = () => {
    const msg = { type: 'progress', count: Object.keys(dom).length };
    try { port ? port.postMessage(msg) : chrome.runtime.sendMessage(msg); } catch (_) {}
  };
  const ping = setInterval(progress, 10000);

  function cells() {
    let c = document.querySelectorAll('[data-testid="UserCell"]');
    if (!c.length) c = document.querySelectorAll('[data-testid="primaryColumn"] [data-testid="cellInnerDiv"]');
    return c;
  }

  function harvest() {
    let added = 0;
    const owner = (location.pathname.split('/')[1] || '').toLowerCase();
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
      if (handle.toLowerCase() === owner) continue;
      const link = cell.querySelector('a[role="link"]');
      let name = link ? link.innerText.split('\n')[0].trim() : '';
      if (!name || name.startsWith('@')) name = handle;
      const id = 'h:' + handle.toLowerCase();
      if (!(id in dom)) { dom[id] = { id: id, handle: handle, name: name }; added++; }
    }
    return added;
  }

  function scrollable() {
    const col = document.querySelector('[data-testid="primaryColumn"]');
    let el = col ? col.parentElement : null;
    while (el && el !== document.body) {
      const s = getComputedStyle(el);
      if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 50) return el;
      el = el.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  const loading = () => !!document.querySelector('[role="progressbar"]');

  async function status() {
    try { return await chrome.runtime.sendMessage({ type: 'scanStatus' }); }
    catch (_) { return null; }
  }

  async function waitForGrowth() {
    await sleep(rand(1100, 1800));
    let added = harvest();
    const start = (await status()) || {};
    const startCount = start.collected || 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 5500) {
      await sleep(400);
      added += harvest();
      const st = await status();
      if (st && (st.sawEnd || st.rateLimited || st.hardError)) return added;
      if (st && st.collected > startCount) return added + 1;
      if (added > 0 && st && st.graphqlPages > 0) return added;
      if (!loading() && added > 0 && Date.now() - t0 > 2000) return added;
    }
    return added;
  }

  function verifyInPage(pre) {
    const targets = pre.targets || [];
    const budget = 8000 + targets.length * 2500;
    return new Promise((resolve) => {
      const requestId = 'v' + Math.random().toString(36).slice(2);
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMsg);
        resolve([]);
      }, budget);
      function onMsg(ev) {
        if (ev.source !== window) return;
        const d = ev.data;
        if (!d || d.source !== 'x-unfollow-page' || d.type !== 'verify-result' || d.requestId !== requestId) return;
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        resolve(Array.isArray(d.results) ? d.results : []);
      }
      window.addEventListener('message', onMsg);
      window.postMessage({
        source: 'x-unfollow-ext',
        type: 'verify',
        requestId: requestId,
        targets: targets,
        owner: pre.owner || null
      }, '*');
    });
  }

  try {
    try { await chrome.runtime.sendMessage({ type: 'nudgeHook' }); } catch (_) {}
    let primed = null;
    for (let i = 0; i < 40; i++) {
      harvest();
      primed = await status();
      if (cells().length || (primed && primed.graphqlPages > 0)) break;
      await sleep(500);
    }
    if (!cells().length && !(primed && primed.graphqlPages > 0)) {
      return { error: 'No follower list found (not signed in, page changed, or rate-limited)' };
    }

    const deadline = Date.now() + 60 * 60 * 1000;
    let idle = 0;
    let steps = 0;
    let lastCollected = primed && primed.collected || 0;
    let stopReason = 'max steps';
    let domSawEnd = false;

    for (; steps < 20000 && Date.now() < deadline; steps++) {
      const st = await status();
      if (st && (st.rateLimited || st.hardError)) {
        stopReason = st.rateLimited ? 'rate_limited' : 'request_error';
        break;
      }
      if (st && st.sawEnd && !st.weakEnd && (st.collected > 0 || st.officialCount === 0)) {
        await sleep(1200);
        const st2 = await status();
        if (st2 && st2.sawEnd && !st2.weakEnd && !st2.rateLimited && !st2.hardError) {
          stopReason = 'end_of_list';
          break;
        }
      }
      const sc = scrollable();
      const cs = cells();
      const last = cs[cs.length - 1];
      if (last) {
        try { last.scrollIntoView({ block: 'end' }); } catch (_) {}
      }
      sc.scrollBy(0, Math.round((window.innerHeight || 800) * rand(0.55, 0.9)));
      const before = st ? st.collected : lastCollected;
      const addedDom = await waitForGrowth();
      const stAfter = await status();
      const collected = stAfter ? stAfter.collected : before;
      const grew = addedDom > 0 || collected > before;
      lastCollected = Math.max(lastCollected, collected);
      if (grew) idle = 0;
      else idle++;
      progress();
      const graphqlWorking = stAfter && stAfter.graphqlPages > 0;
      if (graphqlWorking && stAfter.stuck && idle >= 6) {
        try { await chrome.runtime.sendMessage({ type: 'markWeakEnd' }); } catch (_) {}
        stopReason = 'stuck_cursor';
        break;
      }
      if (graphqlWorking && idle >= 35) {
        try { await chrome.runtime.sendMessage({ type: 'markWeakEnd' }); } catch (_) {}
        stopReason = 'idle_no_growth';
        break;
      }
      if (!graphqlWorking && idle >= 25 && steps >= 8) {
        domSawEnd = true;
        stopReason = 'dom_idle';
        break;
      }
    }
    if (Date.now() >= deadline) stopReason = '60 min cap';
    harvest();

    let verified = [];
    let pre = null;
    try {
      pre = await chrome.runtime.sendMessage({ type: 'prepareVerify', domFollowers: dom, domSawEnd: domSawEnd });
    } catch (_) {}
    if (pre && pre.action === 'verify' && pre.targets && pre.targets.length) {
      try { await chrome.runtime.sendMessage({ type: 'nudgeHook' }); } catch (_) {}
      await sleep(300);
      verified = await verifyInPage(pre);
    }
    return { domFollowers: dom, steps: steps, stopReason: stopReason, domSawEnd: domSawEnd, verified: verified };
  } finally {
    clearInterval(ping);
    progress();
    try { port && port.disconnect(); } catch (_) {}
  }
})();
