// Isolated-world relay. Forwards followers/profile extracts to the extension
// only while a check is running in this tab. Drops them otherwise.
(function () {
  'use strict';
  let scanning = false;

  function tell(active) {
    window.postMessage({ source: 'x-unfollow-bridge', type: 'scan', active: !!active }, '*');
  }

  chrome.runtime.onMessage.addListener(function (msg) {
    if (!msg) return;
    if (msg.type === 'scan-start') { scanning = true; tell(true); }
    if (msg.type === 'scan-stop') { scanning = false; tell(false); }
  });

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== 'x-unfollow-page' || data.type !== 'graphql' || !data.payload) return;
    if (!scanning) return;
    try { chrome.runtime.sendMessage({ type: 'graphql', payload: data.payload }); } catch (_) {}
  });

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  (async function () {
    for (let i = 0; i < 20; i++) {
      try {
        const res = await chrome.runtime.sendMessage({ type: 'bridgeHello' });
        if (res && res.scanning) {
          scanning = true;
          tell(true);
          return;
        }
      } catch (_) {}
      await sleep(250);
    }
    if (!scanning) tell(false);
  })();
})();
