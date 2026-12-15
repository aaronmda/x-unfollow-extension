// Runs in the page (MAIN world) on x.com. Wraps fetch/XHR only to read
// Followers and profile responses the page already requests. Auth headers
// stay in this closure and are never posted to the extension.
(function () {
  'use strict';
  if (window.__xUnfollowHook) return;
  window.__xUnfollowHook = true;

  const api = globalThis.XUnfollow;
  if (!api) return;

  const origFetch = window.fetch;
  const captured = {};
  let active = false;
  let decided = false;
  const buffer = [];

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function headersToObject(h) {
    const out = {};
    try {
      if (!h) return out;
      if (typeof Headers !== 'undefined' && h instanceof Headers) {
        h.forEach(function (v, k) { out[String(k).toLowerCase()] = v; });
        return out;
      }
      if (Array.isArray(h)) {
        for (let i = 0; i < h.length; i++) out[String(h[i][0]).toLowerCase()] = h[i][1];
        return out;
      }
      if (typeof h === 'object') {
        const keys = Object.keys(h);
        for (let i = 0; i < keys.length; i++) out[keys[i].toLowerCase()] = h[keys[i]];
      }
    } catch (_) {}
    return out;
  }

  function rememberHeaders(obj) {
    if (!obj) return;
    if (obj.authorization) captured.authorization = obj.authorization;
    if (obj['x-csrf-token']) captured['x-csrf-token'] = obj['x-csrf-token'];
    if (obj['x-twitter-auth-type']) captured['x-twitter-auth-type'] = obj['x-twitter-auth-type'];
  }

  function requestUrl(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input.url === 'string') return input.url;
    return '';
  }

  function slim(ex) {
    return {
      kind: ex.kind,
      screenName: ex.screenName,
      users: ex.users,
      unavailable: ex.unavailable,
      bottomCursor: ex.bottomCursor,
      sawEnd: ex.sawEnd,
      endReason: ex.endReason,
      rateLimited: ex.rateLimited,
      hardError: ex.hardError,
      unparsed: ex.unparsed,
      emptyPage: ex.emptyPage,
      profile: ex.profile
    };
  }

  function emit(ex) {
    try {
      window.postMessage({ source: 'x-unfollow-page', type: 'graphql', payload: slim(ex) }, '*');
    } catch (_) {}
  }

  function queueOrEmit(ex) {
    if (!ex || ex.kind === 'other') return;
    if (active) emit(ex);
    else if (!decided) {
      buffer.push(ex);
      if (buffer.length > 80) buffer.shift();
    }
  }

  function handle(url, status, data) {
    try {
      const kind = api.classifyGraphqlUrl(url);
      if (kind !== 'followers' && kind !== 'profile') return;
      queueOrEmit(api.extractGraphql(url, status, data));
    } catch (_) {}
  }

  window.fetch = function (input, init) {
    const result = origFetch.apply(this, arguments);
    try {
      const url = requestUrl(input);
      const kind = api.classifyGraphqlUrl(url);
      if (kind === 'followers' || kind === 'profile') {
        const fromInit = init && init.headers ? headersToObject(init.headers) : null;
        const fromReq = (typeof Request !== 'undefined' && input instanceof Request) ? headersToObject(input.headers) : null;
        rememberHeaders(fromInit);
        rememberHeaders(fromReq);
        Promise.resolve(result).then(function (res) {
          try {
            res.clone().json().then(function (data) { handle(url, res.status, data); }).catch(function () {});
          } catch (_) {}
        }).catch(function () {});
      }
    } catch (_) {}
    return result;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  const origSet = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.open = function (method, url) {
    try { this.__xufUrl = url; } catch (_) {}
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    try {
      this.__xufHeaders = this.__xufHeaders || {};
      this.__xufHeaders[String(k).toLowerCase()] = v;
    } catch (_) {}
    return origSet.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    try {
      this.addEventListener('load', function () {
        try {
          const url = this.__xufUrl || '';
          const kind = api.classifyGraphqlUrl(url);
          if (kind !== 'followers' && kind !== 'profile') return;
          rememberHeaders(this.__xufHeaders || {});
          let data = this.response;
          if (typeof data !== 'object' || data == null) {
            data = this.responseText ? JSON.parse(this.responseText) : null;
          }
          handle(url, this.status, data);
        } catch (_) {}
      });
    } catch (_) {}
    return origSend.apply(this, arguments);
  };

  function validTarget(t) {
    if (!t || typeof t !== 'object') return false;
    if (typeof t.id === 'string' && /^[0-9]{1,25}$/.test(t.id)) return true;
    return typeof t.id === 'string' && t.id.indexOf('h:') === 0 && /^[A-Za-z0-9_]{1,15}$/.test(t.handle || '');
  }

  async function verifyOne(target, owner) {
    if (!captured.authorization && !captured['x-csrf-token']) {
      return { id: target.id, status: 'no_headers' };
    }
    const headers = {
      accept: 'application/json',
      'x-twitter-active-user': 'yes'
    };
    if (captured.authorization) headers.authorization = captured.authorization;
    if (captured['x-csrf-token']) headers['x-csrf-token'] = captured['x-csrf-token'];
    if (captured['x-twitter-auth-type']) headers['x-twitter-auth-type'] = captured['x-twitter-auth-type'];
    const params = new URLSearchParams();
    const numericTarget = typeof target.id === 'string' && /^[0-9]{1,25}$/.test(target.id);
    if (owner && owner.id && numericTarget) {
      params.set('source_id', String(owner.id));
      params.set('target_id', target.id);
    } else if (owner && owner.handle && target.handle) {
      params.set('source_screen_name', owner.handle);
      params.set('target_screen_name', target.handle);
    } else {
      return { id: target.id, status: 'error' };
    }
    try {
      const res = await origFetch('https://x.com/i/api/1.1/friendships/show.json?' + params.toString(), {
        method: 'GET',
        headers: headers,
        credentials: 'include'
      });
      let body = null;
      try { body = await res.json(); } catch (_) { body = null; }
      const classified = api.classifyRelationship(res.status, body);
      return { id: target.id, status: classified.status };
    } catch (_) {
      return { id: target.id, status: 'error' };
    }
  }

  async function verifyAll(msg) {
    const requestId = msg.requestId;
    const targets = (Array.isArray(msg.targets) ? msg.targets : []).filter(validTarget).slice(0, api.VERIFY_CAP || 12);
    const results = [];
    for (let i = 0; i < targets.length; i++) {
      if (i > 0) await sleep(800);
      const one = await verifyOne(targets[i], msg.owner || {});
      results.push(one);
      if (one.status === 'rate_limited') break;
    }
    try {
      window.postMessage({ source: 'x-unfollow-page', type: 'verify-result', requestId: requestId, results: results }, '*');
    } catch (_) {}
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.source === 'x-unfollow-bridge' && data.type === 'scan') {
      decided = true;
      active = !!data.active;
      if (active) {
        const queued = buffer.splice(0, buffer.length);
        for (let i = 0; i < queued.length; i++) emit(queued[i]);
      } else {
        buffer.length = 0;
      }
      return;
    }
    if (data.source === 'x-unfollow-ext' && data.type === 'verify') {
      if (!active) {
        try {
          window.postMessage({
            source: 'x-unfollow-page',
            type: 'verify-result',
            requestId: data.requestId,
            results: []
          }, '*');
        } catch (_) {}
        return;
      }
      verifyAll(data);
    }
  });

  setTimeout(function () {
    if (!decided) {
      decided = true;
      active = false;
      buffer.length = 0;
    }
  }, 10000);
})();
