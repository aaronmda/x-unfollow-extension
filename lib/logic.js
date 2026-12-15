// Pure followers-list logic. No Chrome APIs, no tokens.
// Loaded by the service worker (importScripts), the x.com page hook, and node:test.
(function (root, factory) {
  const api = factory();
  root.XUnfollow = api;
  const inNode = typeof module === 'object' && module && module.exports
    && typeof process !== 'undefined' && process.versions && process.versions.node;
  if (inNode) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // How many profile/relationship lookups one check may make.
  const VERIFY_CAP = 12;
  // A clean end can still omit suspended/restricted accounts. Below this
  // fraction of the official count, a "finished" list is treated as truncated.
  const CLEAN_MIN_RATIO = 0.25;
  // Stopping because the list stopped growing is only trusted this close to
  // the official count. The gap is pending, not an unfollow.
  const WEAK_MIN_RATIO = 0.9;
  const DOM_MIN_RATIO = 0.85;

  function handlesEqual(a, b) {
    if (!a || !b) return false;
    return String(a).toLowerCase() === String(b).toLowerCase();
  }

  function numericId(v) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return String(Math.trunc(v));
    if (typeof v === 'string' && /^[0-9]{1,25}$/.test(v)) return v;
    return null;
  }

  function asCount(v) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.round(v);
    if (typeof v === 'string' && /^\d{1,12}$/.test(v)) return Number(v);
    return null;
  }

  function domFollowerKey(handle) {
    return 'h:' + String(handle || '').replace(/^@/, '').toLowerCase();
  }

  // The profile "Followers" link. Must not match /verified_followers, which
  // also ends in the letters "followers".
  function isFollowersHref(href) {
    if (!href) return false;
    const path = String(href).split('?')[0].split('#')[0];
    if (/verified_followers/i.test(path)) return false;
    return /\/followers\/?$/i.test(path);
  }

  function parseFollowerCountText(txt) {
    const raw = String(txt || '').replace(/\s+/g, ' ').trim();
    if (!raw) return null;
    const normalized = raw.replace(/(\d)[\s\u00a0\u202f](?=\d)/g, '$1');
    const m = normalized.match(/([\d.,]+)\s*([KkMm])?/);
    if (!m) return null;
    const suf = (m[2] || '').toUpperCase();
    if (!suf) {
      const n = parseInt(m[1].replace(/[.,]/g, ''), 10);
      if (!Number.isFinite(n)) return null;
      return { value: n, exact: true, raw: raw };
    }
    const f = parseFloat(m[1].replace(/,/g, ''));
    if (!Number.isFinite(f)) return null;
    const mult = suf === 'K' ? 1e3 : 1e6;
    const dec = (m[1].split('.')[1] || '').length;
    const step = mult / Math.pow(10, dec);
    const value = Math.round(f * mult);
    return {
      value: value,
      exact: false,
      low: Math.round(value - step / 2),
      high: Math.round(value + step / 2),
      raw: raw
    };
  }

  function classifyGraphqlUrl(url) {
    const path = String(url || '').split('?')[0];
    if (/\/BlueVerifiedFollowers$/i.test(path)) return 'other';
    if (/\/FollowersYouKnow$/i.test(path)) return 'other';
    if (/\/Followers$/i.test(path)) return 'followers';
    if (/\/UserByScreenName$/i.test(path)) return 'profile';
    if (/\/UserByRestId$/i.test(path)) return 'profile';
    return 'other';
  }

  function screenNameFromGraphqlUrl(url) {
    try {
      const u = new URL(String(url), 'https://x.com');
      const vars = u.searchParams.get('variables');
      if (!vars) return null;
      const obj = JSON.parse(vars);
      const name = obj && (obj.screen_name || obj.screenName);
      return typeof name === 'string' && name ? name : null;
    } catch (_) {
      return null;
    }
  }

  function normalizeReason(reason) {
    const s = String(reason || '').toLowerCase();
    if (s.includes('suspend')) return 'suspended';
    if (s.includes('deactivat') || s.includes('offboard')) return 'deactivated';
    if (s.includes('protect') || s.includes('private')) return 'protected';
    if (s.includes('not found') || s.includes("doesn't exist") || s.includes('does not exist')) return 'not_found';
    return 'unavailable';
  }

  function readFollowersCount(user) {
    const rel = (user && (user.relationship_counts || user.relationshipCounts)) || {};
    const legacy = (user && user.legacy) || {};
    const ordered = [rel.followers, legacy.followers_count, legacy.normal_followers_count];
    for (let i = 0; i < ordered.length; i++) {
      const n = asCount(ordered[i]);
      if (n != null) return n;
    }
    return null;
  }

  function readFollower(result) {
    if (!result || typeof result !== 'object') return null;
    if (result.__typename === 'UserUnavailable') {
      return {
        unavailable: true,
        id: numericId(result.rest_id),
        reason: normalizeReason(result.reason || result.message)
      };
    }
    const id = numericId(result.rest_id);
    if (!id) return null;
    const legacy = result.legacy || {};
    const core = result.core || {};
    const privacy = result.privacy || {};
    const handle = core.screen_name || legacy.screen_name || '';
    const name = core.name || legacy.name || handle || '';
    let isProtected = false;
    if (typeof privacy.protected === 'boolean') isProtected = privacy.protected;
    else if (typeof legacy.protected === 'boolean') isProtected = legacy.protected;
    return { id: id, handle: handle, name: name, protected: isProtected, unavailable: false };
  }

  function extractProfile(body) {
    if (!body || typeof body !== 'object') return null;
    let user = (body.data && body.data.user && body.data.user.result)
      || (body.data && body.data.user_result && (body.data.user_result.result || body.data.user_result))
      || null;
    if (user && user.result && user.result.rest_id) user = user.result;
    if (!user || typeof user !== 'object') return null;
    if (user.__typename === 'UserUnavailable') {
      return {
        unavailable: true,
        reason: normalizeReason(user.reason || user.message),
        id: numericId(user.rest_id),
        handle: null,
        followersCount: null,
        protected: false
      };
    }
    const legacy = user.legacy || {};
    const core = user.core || {};
    const handle = core.screen_name || legacy.screen_name || null;
    const id = numericId(user.rest_id);
    const followersCount = readFollowersCount(user);
    if (!id && !handle) return null;
    const privacy = user.privacy || {};
    let isProtected = false;
    if (typeof privacy.protected === 'boolean') isProtected = privacy.protected;
    else if (typeof legacy.protected === 'boolean') isProtected = legacy.protected;
    return {
      unavailable: false,
      id: id,
      handle: handle,
      followersCount: followersCount,
      protected: isProtected
    };
  }

  function findInstructions(body) {
    const user = body && body.data && body.data.user && body.data.user.result;
    if (!user || typeof user !== 'object') return null;
    const timeline = user.timeline || user.timeline_response || user.timeline_v2;
    if (!timeline || typeof timeline !== 'object') return null;
    const inner = timeline.timeline || timeline;
    if (inner && Array.isArray(inner.instructions)) return inner.instructions;
    if (Array.isArray(timeline.instructions)) return timeline.instructions;
    return null;
  }

  function considerEntry(entry, bucket) {
    if (!entry || typeof entry !== 'object') return;
    const content = entry.content || entry;
    if (content && content.cursorType === 'Bottom' && typeof content.value === 'string') bucket.bottom = content.value;
    const item = (content && (content.itemContent || content)) || null;
    if (item && item.cursorType === 'Bottom' && typeof item.value === 'string') bucket.bottom = item.value;
    const results = item && item.user_results;
    if (results && results.result) {
      const u = readFollower(results.result);
      if (u && u.unavailable) bucket.unavailable.push(u);
      else if (u) bucket.users.push(u);
    }
    const items = (content && content.items) || (item && item.items);
    if (Array.isArray(items)) {
      for (let i = 0; i < items.length; i++) considerEntry(items[i] && (items[i].item || items[i]), bucket);
    }
    if (entry.entry) considerEntry(entry.entry, bucket);
  }

  function collectTimeline(instructions) {
    const bucket = { users: [], unavailable: [], bottom: null };
    for (let i = 0; i < instructions.length; i++) {
      const inst = instructions[i];
      if (!inst || typeof inst !== 'object') continue;
      if (Array.isArray(inst.entries)) {
        for (let j = 0; j < inst.entries.length; j++) considerEntry(inst.entries[j], bucket);
      }
      if (inst.entry) considerEntry(inst.entry, bucket);
      if (Array.isArray(inst.items)) {
        for (let j = 0; j < inst.items.length; j++) considerEntry(inst.items[j] && (inst.items[j].item || inst.items[j]), bucket);
      }
    }
    return bucket;
  }

  function dedupeUsers(list) {
    const byId = {};
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const u = list[i];
      if (!u || !u.id) continue;
      if (!byId[u.id]) out.push(u);
      else {
        const prev = byId[u.id];
        const idx = out.indexOf(prev);
        if (idx >= 0) out[idx] = u;
      }
      byId[u.id] = u;
    }
    return out;
  }

  function extractGraphql(url, status, payload) {
    const kind = classifyGraphqlUrl(url);
    const base = {
      kind: kind,
      screenName: screenNameFromGraphqlUrl(url),
      users: [],
      unavailable: [],
      bottomCursor: null,
      terminalCursor: false,
      emptyPage: false,
      sawEnd: false,
      endReason: null,
      rateLimited: false,
      hardError: false,
      unparsed: false,
      profile: null
    };
    if (kind === 'other') return base;

    let body = payload;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); }
      catch (_) { base.hardError = true; base.unparsed = true; return base; }
    }
    const http = typeof status === 'number' ? status : 200;
    const errors = body && Array.isArray(body.errors) ? body.errors : [];
    const rate = http === 429 || errors.some(function (e) {
      return e && (e.code === 88 || e.code === 420 || e.code === 429);
    });
    if (rate) {
      base.rateLimited = true;
      base.hardError = true;
      return base;
    }
    if (http >= 400) {
      base.hardError = true;
      return base;
    }

    if (kind === 'profile') {
      base.profile = extractProfile(body);
      if (!base.profile) base.unparsed = true;
      return base;
    }

    const instructions = findInstructions(body);
    if (!instructions) {
      base.unparsed = true;
      if (errors.length) base.hardError = true;
      return base;
    }
    const bucket = collectTimeline(instructions);
    base.users = dedupeUsers(bucket.users);
    base.unavailable = bucket.unavailable;
    base.bottomCursor = bucket.bottom;
    const terminal = bucket.bottom != null && (bucket.bottom === '0' || String(bucket.bottom).indexOf('0|') === 0);
    base.terminalCursor = terminal;
    if (base.users.length === 0 && base.unavailable.length === 0) {
      base.emptyPage = true;
      base.sawEnd = true;
      base.endReason = 'empty_page';
    } else if (terminal) {
      base.sawEnd = true;
      base.endReason = 'terminal_cursor';
    } else if (!bucket.bottom) {
      base.sawEnd = true;
      base.endReason = 'no_cursor';
    }
    return base;
  }

  function classifyRelationship(status, body) {
    if (body && body.status === 'no_headers') return { status: 'no_headers' };
    const http = typeof status === 'number' ? status : 0;
    if (http === 429) return { status: 'rate_limited' };
    const errors = body && Array.isArray(body.errors) ? body.errors : [];
    if (errors.some(function (e) { return e && (e.code === 88 || e.code === 420 || e.code === 429); })) {
      return { status: 'rate_limited' };
    }
    const rel = body && body.relationship;
    const followedBy = rel && rel.source && rel.source.followed_by;
    if (typeof followedBy === 'boolean') {
      return { status: followedBy ? 'still_follows' : 'not_following' };
    }
    const blob = errors.map(function (e) { return (e && e.message) || ''; }).join(' ').toLowerCase();
    if (errors.some(function (e) { return e && e.code === 63; }) || blob.includes('suspend')) return { status: 'suspended' };
    if (blob.includes('deactivat')) return { status: 'deactivated' };
    if (errors.some(function (e) { return e && (e.code === 50 || e.code === 34); })
      || blob.includes('not found') || blob.includes('does not exist')) {
      return { status: 'not_found' };
    }
    if (blob.includes('protect')) return { status: 'protected' };
    if (http >= 400 || errors.length) return { status: 'error' };
    return { status: 'unknown' };
  }

  function createScanState() {
    return {
      users: {},
      unavailable: {},
      pages: 0,
      unparsed: 0,
      sawEnd: false,
      weakEnd: false,
      endReason: null,
      rateLimited: false,
      hardError: false,
      lastCursor: null,
      repeatStreak: 0,
      stuck: false,
      ownerId: null,
      officialCount: null,
      officialExact: false,
      officialDisplay: null,
      officialFrom: null,
      officialApprox: null,
      domHeader: null
    };
  }

  function applyProfile(state, profile, expectedHandle) {
    if (!state || !profile || profile.unavailable) return false;
    if (!handlesEqual(profile.handle, expectedHandle)) return false;
    if (profile.id) state.ownerId = profile.id;
    if (typeof profile.followersCount === 'number') {
      state.officialCount = profile.followersCount;
      state.officialExact = true;
      state.officialDisplay = String(profile.followersCount);
      state.officialFrom = 'graphql';
    }
    return true;
  }

  function noteDomHeader(state, header) {
    if (!state || !header) return;
    state.domHeader = { raw: header.raw || null, exact: !!header.exact, value: header.value };
    if (state.officialFrom === 'graphql' && state.officialExact) return;
    if (header.exact && typeof header.value === 'number') {
      state.officialCount = header.value;
      state.officialExact = true;
      state.officialDisplay = header.raw || String(header.value);
      state.officialFrom = 'dom';
      return;
    }
    if (header.raw && !state.officialExact) state.officialDisplay = header.raw;
    if (typeof header.value === 'number' && !state.officialExact) state.officialApprox = header.value;
  }

  function noteGraphql(state, ex) {
    if (!state || !ex || ex.kind === 'other' || ex.kind === 'profile') return state;
    if (ex.kind !== 'followers') return state;
    if (ex.unparsed) {
      state.unparsed += 1;
      if (ex.hardError) state.hardError = true;
      if (ex.rateLimited) state.rateLimited = true;
      return state;
    }
    state.pages += 1;
    if (ex.rateLimited) state.rateLimited = true;
    if (ex.hardError) state.hardError = true;
    let added = 0;
    const users = ex.users || [];
    for (let i = 0; i < users.length; i++) {
      const u = users[i];
      if (!u || !u.id) continue;
      if (state.ownerId && u.id === state.ownerId) continue;
      if (!state.users[u.id]) added += 1;
      state.users[u.id] = {
        id: u.id,
        handle: u.handle || '',
        name: u.name || u.handle || '',
        protected: !!u.protected
      };
      if (state.unavailable[u.id]) delete state.unavailable[u.id];
    }
    const unavailable = ex.unavailable || [];
    for (let i = 0; i < unavailable.length; i++) {
      const u = unavailable[i];
      if (!u || !u.id) continue;
      if (state.ownerId && u.id === state.ownerId) continue;
      state.unavailable[u.id] = { id: u.id, reason: u.reason || 'unavailable' };
      if (state.users[u.id]) delete state.users[u.id];
    }
    if (ex.sawEnd) {
      const clean = ex.endReason && ex.endReason !== 'idle_no_more_pages';
      if (clean) {
        // A leading empty page is a shell, not the end, when the profile
        // still has followers (or we do not yet know that it has zero).
        const noAccountsYet = Object.keys(state.users).length === 0 && Object.keys(state.unavailable).length === 0;
        const knownEmptyAccount = state.officialExact && state.officialCount === 0;
        const emptyShell = ex.endReason === 'empty_page' && noAccountsYet && !knownEmptyAccount;
        if (!emptyShell) {
          state.sawEnd = true;
          state.weakEnd = false;
          state.endReason = ex.endReason;
        }
      } else if (!state.sawEnd) {
        state.sawEnd = true;
        state.endReason = ex.endReason;
      }
    }
    if (ex.bottomCursor) {
      if (ex.bottomCursor === state.lastCursor && added === 0) state.repeatStreak += 1;
      else state.repeatStreak = 0;
      state.lastCursor = ex.bottomCursor;
      if (state.repeatStreak >= 2) state.stuck = true;
    }
    return state;
  }

  function noteWeakEnd(state) {
    if (!state || state.rateLimited || state.hardError) return state;
    if (state.sawEnd && !state.weakEnd) return state;
    state.sawEnd = true;
    state.weakEnd = true;
    state.endReason = 'idle_no_more_pages';
    return state;
  }

  function chooseSource(state) {
    if (!state) return 'dom';
    if (state.rateLimited || state.hardError) return 'graphql';
    if (state.pages > 0 && (Object.keys(state.users).length > 0 || Object.keys(state.unavailable).length > 0 || state.sawEnd)) {
      return 'graphql';
    }
    return 'dom';
  }

  function assessCompleteness(input) {
    const collected = input.collected || 0;
    const official = typeof input.officialCount === 'number' ? input.officialCount : null;
    if (input.rateLimited) return { complete: false, reason: 'rate_limited' };
    if (input.hardError) return { complete: false, reason: 'request_error' };
    if (!input.sawEnd) return { complete: false, reason: 'end_not_reached' };
    if (input.source !== 'dom' && (input.pages || 0) < 1) return { complete: false, reason: 'no_pages' };
    if (collected === 0) {
      if (official === 0) return { complete: true, reason: 'empty_account' };
      return { complete: false, reason: 'empty' };
    }
    if (input.source === 'dom') {
      if (official == null) return { complete: false, reason: 'dom_without_official_count' };
      if (collected < official * DOM_MIN_RATIO) return { complete: false, reason: 'dom_short' };
      return { complete: true, reason: 'dom_ok' };
    }
    if (input.weakEnd) {
      if (official == null) return { complete: false, reason: 'ended_without_official_count' };
      if (collected < official * WEAK_MIN_RATIO) return { complete: false, reason: 'short_of_official' };
      return { complete: true, reason: 'weak_end_ok' };
    }
    if (official != null && official >= 40 && collected < official * CLEAN_MIN_RATIO) {
      return { complete: false, reason: 'far_below_official' };
    }
    return { complete: true, reason: 'ok' };
  }

  function buildIncoming(state, opts) {
    opts = opts || {};
    const source = opts.source || chooseSource(state);
    const useDom = source === 'dom';
    const followers = {};
    if (useDom) {
      const dom = opts.domFollowers || {};
      for (const id of Object.keys(dom)) {
        const u = dom[id] || {};
        followers[id] = {
          id: id,
          handle: u.handle || '',
          name: u.name || u.handle || '',
          protected: false,
          dom: true
        };
      }
    } else {
      const users = (state && state.users) || {};
      const unavailable = (state && state.unavailable) || {};
      for (const id of Object.keys(users)) {
        if (unavailable[id]) continue;
        const u = users[id];
        followers[id] = { id: id, handle: u.handle || '', name: u.name || '', protected: !!u.protected };
      }
    }
    const collected = Object.keys(followers).length;
    const officialCount = state && state.officialExact ? state.officialCount : null;
    const sawEnd = useDom ? !!opts.domSawEnd : !!(state && state.sawEnd);
    const weakEnd = useDom ? true : !!(state && state.weakEnd);
    let assessment;
    if (useDom && state && (state.rateLimited || state.hardError)) {
      assessment = { complete: false, reason: state.rateLimited ? 'rate_limited' : 'request_error' };
    } else {
      assessment = assessCompleteness({
        collected: collected,
        sawEnd: sawEnd,
        weakEnd: weakEnd,
        rateLimited: !useDom && !!(state && state.rateLimited),
        hardError: !useDom && !!(state && state.hardError),
        officialCount: officialCount,
        source: useDom ? 'dom' : 'graphql',
        pages: useDom ? (opts.domSawEnd ? 1 : 0) : (state ? state.pages : 0)
      });
    }
    return {
      version: 2,
      source: useDom ? 'dom' : 'graphql',
      time: opts.now,
      followers: followers,
      unavailable: useDom ? {} : ((state && state.unavailable) || {}),
      officialCount: officialCount,
      officialExact: !!(state && state.officialExact),
      officialDisplay: state && state.officialExact
        ? String(state.officialCount)
        : (state && state.officialDisplay) || null,
      collected: collected,
      complete: assessment.complete,
      completeReason: assessment.reason,
      endReason: useDom ? (opts.domSawEnd ? 'dom_scroll' : null) : (state && state.endReason) || null,
      weakEnd: weakEnd
    };
  }

  function isLegacySnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return false;
    if (snapshot.version >= 2) return false;
    if (!snapshot.followers || typeof snapshot.followers !== 'object' || Array.isArray(snapshot.followers)) return false;
    return true;
  }

  function toSnapshot(incoming, baselineOfficial) {
    const followers = {};
    const src = incoming.followers || {};
    for (const id of Object.keys(src)) {
      const u = src[id] || {};
      const rec = {
        id: id,
        handle: u.handle || '',
        name: u.name || u.handle || '',
        protected: !!u.protected
      };
      if (u.dom) rec.dom = true;
      followers[id] = rec;
    }
    const official = incoming.officialExact ? incoming.officialCount : null;
    return {
      version: 2,
      source: incoming.source,
      time: incoming.time,
      officialCount: official,
      officialExact: !!incoming.officialExact,
      officialDisplay: incoming.officialDisplay || (incoming.officialExact ? String(incoming.officialCount) : null),
      collected: Object.keys(followers).length,
      complete: true,
      endReason: incoming.endReason || null,
      baselineOfficial: baselineOfficial != null ? baselineOfficial : official,
      followers: followers
    };
  }

  function copyPending(pending) {
    const out = {};
    if (!pending) return out;
    for (const id of Object.keys(pending)) {
      if (pending[id]) out[id] = Object.assign({}, pending[id]);
    }
    return out;
  }

  function advance(args) {
    const previous = args.previous;
    const incoming = args.incoming;
    const now = args.now;
    const prevPending = copyPending(args.pending);
    if (!incoming || !incoming.complete) {
      return {
        action: 'incomplete',
        reason: (incoming && incoming.completeReason) || 'incomplete',
        snapshot: null,
        pending: prevPending,
        renames: [],
        exceptions: [],
        migrated: false
      };
    }
    const legacy = isLegacySnapshot(previous);
    const sourceChanged = !!(previous && previous.version >= 2 && previous.source && previous.source !== incoming.source);
    const noPrevious = !previous || !previous.followers;
    const prevNotUsable = !!(previous && previous.version >= 2 && previous.complete === false);
    if (legacy || sourceChanged || noPrevious || prevNotUsable) {
      let reason = 'no_previous';
      if (legacy) reason = 'migrated_legacy';
      else if (sourceChanged) reason = 'source_changed';
      else if (prevNotUsable) reason = 'previous_incomplete';
      const official = incoming.officialExact ? incoming.officialCount : null;
      return {
        action: 'baseline',
        reason: reason,
        snapshot: toSnapshot(incoming, official),
        pending: {},
        renames: [],
        exceptions: [],
        migrated: legacy
      };
    }

    const prevFollowers = previous.followers || {};
    const nextFollowers = incoming.followers || {};
    const unavailable = incoming.unavailable || {};
    const renames = [];
    const exceptions = [];
    const nextPending = {};

    for (const id of Object.keys(nextFollowers)) {
      const user = nextFollowers[id];
      const prev = prevFollowers[id];
      if (prev && prev.handle && user && user.handle && !handlesEqual(prev.handle, user.handle)) {
        renames.push({ id: id, from: prev.handle, to: user.handle, name: user.name || prev.name || user.handle });
      }
    }

    const missing = {};
    for (const id of Object.keys(prevFollowers)) {
      if (!nextFollowers[id]) missing[id] = true;
    }
    for (const id of Object.keys(prevPending)) {
      if (!nextFollowers[id]) missing[id] = true;
    }
    for (const id of Object.keys(missing)) {
      const prior = prevFollowers[id] || prevPending[id] || {};
      const unavail = unavailable[id];
      if (unavail) {
        exceptions.push({
          id: id,
          handle: prior.handle || '',
          name: prior.name || prior.handle || '',
          kind: unavail.reason || 'unavailable'
        });
        continue;
      }
      const old = prevPending[id];
      nextPending[id] = {
        id: id,
        handle: prior.handle || (old && old.handle) || '',
        name: prior.name || (old && old.name) || '',
        protected: !!(prior.protected || (old && old.protected)),
        dom: !!(prior.dom || (old && old.dom) || String(id).indexOf('h:') === 0),
        misses: ((old && old.misses) || 0) + 1,
        firstMissing: (old && old.firstMissing) || now,
        lastSeen: (old && old.lastSeen) || previous.time || now,
        verifyAttempts: (old && old.verifyAttempts) || 0
      };
    }

    return {
      action: 'updated',
      reason: 'ok',
      snapshot: toSnapshot(incoming, null),
      pending: nextPending,
      renames: renames,
      exceptions: exceptions,
      migrated: false
    };
  }

  function anchorCount(previous) {
    if (!previous) return null;
    if (typeof previous.baselineOfficial === 'number') return previous.baselineOfficial;
    if (previous.officialExact && typeof previous.officialCount === 'number') return previous.officialCount;
    return null;
  }

  function exactDrop(previous, incoming) {
    const anchor = anchorCount(previous);
    if (anchor == null || !incoming || !incoming.officialExact || typeof incoming.officialCount !== 'number') return null;
    return Math.max(0, anchor - incoming.officialCount);
  }

  function confirmedFrom(p, verified) {
    return {
      id: p.id,
      handle: p.handle || '',
      name: p.name || '',
      last_seen: p.lastSeen,
      first_missing: p.firstMissing,
      verified: !!verified,
      protected: !!p.protected
    };
  }

  function exceptionFrom(p, kind) {
    return { id: p.id, handle: p.handle || '', name: p.name || '', kind: kind };
  }

  function finalize(args) {
    const next = copyPending(args.pending);
    const verified = args.verified || {};
    const cap = args.verifyCap || VERIFY_CAP;
    const confirmed = [];
    const exceptions = [];
    let sawRateLimit = false;

    for (const id of Object.keys(next)) {
      const p = next[id];
      const v = verified[id];
      if (!v || !v.status) continue;
      if (v.status === 'rate_limited') {
        sawRateLimit = true;
        continue;
      }
      p.verifyAttempts = (p.verifyAttempts || 0) + 1;
      if (v.status === 'still_follows') {
        exceptions.push(exceptionFrom(p, 'still_follows_not_listed'));
        delete next[id];
        continue;
      }
      if (v.status === 'suspended' || v.status === 'deactivated' || v.status === 'not_found') {
        exceptions.push(exceptionFrom(p, v.status));
        delete next[id];
        continue;
      }
      if (v.status === 'protected') {
        exceptions.push(exceptionFrom(p, 'protected_hidden'));
        delete next[id];
        continue;
      }
      if (v.status === 'not_following') {
        confirmed.push(confirmedFrom(p, true));
        delete next[id];
      }
    }

    if (!sawRateLimit) {
      const budget = exactDrop(args.previous, args.incoming);
      const ready = Object.keys(next).map(function (id) { return next[id]; }).filter(function (p) {
        return p.misses >= 2 && !p.protected && !p.dom && String(p.id).indexOf('h:') !== 0;
      });
      ready.sort(function (a, b) {
        return (a.firstMissing || 0) - (b.firstMissing || 0)
          || String(a.handle || '').localeCompare(String(b.handle || ''));
      });
      const endpointInconclusive = ready.length > 0 && ready.every(function (p) {
        return (p.verifyAttempts || 0) >= 2;
      });
      // Suspensions and profile-confirmed unfollows already explain a drop in
      // the profile count. Do not spend that drop on anyone else.
      const explained = confirmed.length + exceptions.filter(function (e) {
        return e.kind !== 'still_follows_not_listed';
      }).length;
      const room = budget == null ? 0 : budget - explained;
      if (room > 0 && endpointInconclusive) {
        const take = ready.slice(0, Math.min(room, cap));
        for (let i = 0; i < take.length; i++) {
          confirmed.push(confirmedFrom(take[i], false));
          delete next[take[i].id];
        }
      }
    }

    return { pending: next, confirmed: confirmed, exceptions: exceptions, rateLimited: sawRateLimit };
  }

  function reconcile(args) {
    const step = advance({
      previous: args.previous,
      incoming: args.incoming,
      pending: args.pending,
      now: args.now
    });
    if (step.action === 'incomplete') {
      return Object.assign({}, step, { unfollows: [] });
    }
    if (step.action === 'baseline') {
      return Object.assign({}, step, { unfollows: [] });
    }
    const fin = finalize({
      pending: step.pending,
      verified: args.verified || {},
      previous: args.previous,
      incoming: args.incoming,
      verifyCap: args.verifyCap
    });
    let anchor = anchorCount(args.previous);
    if (Object.keys(fin.pending).length === 0 && args.incoming && args.incoming.officialExact) {
      anchor = args.incoming.officialCount;
    }
    if (step.snapshot) step.snapshot.baselineOfficial = anchor;
    return {
      action: 'updated',
      reason: 'ok',
      snapshot: step.snapshot,
      pending: fin.pending,
      unfollows: fin.confirmed,
      exceptions: step.exceptions.concat(fin.exceptions),
      renames: step.renames,
      migrated: false,
      verifyRateLimited: fin.rateLimited
    };
  }

  function selectForVerification(pending, cap) {
    const limit = cap || VERIFY_CAP;
    return Object.keys(pending || {}).map(function (id) { return pending[id]; }).filter(function (p) {
      return p && p.id;
    }).sort(function (a, b) {
      return (b.misses || 0) - (a.misses || 0)
        || (a.verifyAttempts || 0) - (b.verifyAttempts || 0)
        || (a.firstMissing || 0) - (b.firstMissing || 0)
        || String(a.handle || '').localeCompare(String(b.handle || ''));
    }).slice(0, limit).map(function (p) {
      return { id: p.id, handle: p.handle || '', name: p.name || '' };
    });
  }

  // Accounts X omitted while a relationship check still showed them as followers.
// Recheck a few each run so a later real unfollow is not forgotten.
function selectWatch(exceptions, already, cap) {
  const limit = cap || VERIFY_CAP;
  const have = {};
  const chosen = already || [];
  for (let i = 0; i < chosen.length; i++) have[chosen[i].id] = true;
  const room = limit - chosen.length;
  if (room <= 0) return [];
  return (exceptions || []).filter(function (e) {
    return e && e.kind === 'still_follows_not_listed' && e.id && !have[e.id];
  }).sort(function (a, b) {
    return (a.checked || a.at || 0) - (b.checked || b.at || 0);
  }).slice(0, room).map(function (e) {
    return { id: e.id, handle: e.handle || '', name: e.name || '' };
  });
}

function applyWatch(exceptions, verified, now) {
  const unfollows = [];
  const next = [];
  const list = exceptions || [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!e || e.kind !== 'still_follows_not_listed') {
      if (e) next.push(e);
      continue;
    }
    const v = verified && verified[e.id];
    const status = v && v.status;
    if (!status || status === 'rate_limited' || status === 'error' || status === 'unknown' || status === 'no_headers') {
      next.push(e);
      continue;
    }
    if (status === 'not_following') {
      unfollows.push({
        id: e.id,
        handle: e.handle || '',
        name: e.name || '',
        last_seen: e.checked || e.at || now,
        first_missing: now,
        verified: true,
        protected: false
      });
      continue;
    }
    if (status === 'still_follows') {
      next.push(Object.assign({}, e, { checked: now }));
      continue;
    }
    if (status === 'suspended' || status === 'deactivated' || status === 'not_found') {
      next.push(Object.assign({}, e, { kind: status, at: now }));
      continue;
    }
    if (status === 'protected') {
      next.push(Object.assign({}, e, { kind: 'protected_hidden', at: now }));
      continue;
    }
    next.push(e);
  }
  return { exceptions: next, unfollows: unfollows };
}

function mergeExceptions(existing, followers, additions, now) {
    const ids = {};
    const followerIds = followers || {};
    for (const id of Object.keys(followerIds)) ids[id] = true;
    const fresh = (additions || []).map(function (a) {
      return Object.assign({}, a, { at: now });
    });
    const freshIds = {};
    for (let i = 0; i < fresh.length; i++) freshIds[fresh[i].id] = true;
    const kept = (existing || []).filter(function (e) {
      return e && e.id && !ids[e.id] && !freshIds[e.id];
    });
    return kept.concat(fresh).slice(-100);
  }

  return {
    VERIFY_CAP: VERIFY_CAP,
    isFollowersHref: isFollowersHref,
    parseFollowerCountText: parseFollowerCountText,
    classifyGraphqlUrl: classifyGraphqlUrl,
    screenNameFromGraphqlUrl: screenNameFromGraphqlUrl,
    extractGraphql: extractGraphql,
    classifyRelationship: classifyRelationship,
    createScanState: createScanState,
    noteGraphql: noteGraphql,
    noteWeakEnd: noteWeakEnd,
    applyProfile: applyProfile,
    noteDomHeader: noteDomHeader,
    chooseSource: chooseSource,
    assessCompleteness: assessCompleteness,
    buildIncoming: buildIncoming,
    isLegacySnapshot: isLegacySnapshot,
    advance: advance,
    finalize: finalize,
    reconcile: reconcile,
    selectForVerification: selectForVerification,
    handlesEqual: handlesEqual,
    domFollowerKey: domFollowerKey,
    mergeExceptions: mergeExceptions,
    anchorCount: anchorCount,
    selectWatch: selectWatch,
    applyWatch: applyWatch
  };
});
