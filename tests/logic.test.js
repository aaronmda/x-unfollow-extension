const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../lib/logic.js');

function userEntry(id, handle, extra) {
  extra = extra || {};
  const result = {
    __typename: 'User',
    rest_id: String(id),
    legacy: Object.assign({
      screen_name: handle,
      name: extra.name || handle,
      protected: !!extra.protected
    }, extra.legacy || {})
  };
  if (extra.core) result.core = extra.core;
  if (extra.privacy) result.privacy = extra.privacy;
  if (extra.onlyCore) {
    delete result.legacy;
    result.core = { screen_name: handle, name: extra.name || handle };
    if (extra.protected) result.privacy = { protected: true };
  }
  return {
    entryId: 'user-' + id,
    content: {
      entryType: 'TimelineTimelineItem',
      itemContent: { itemType: 'TimelineUser', user_results: { result: result } }
    }
  };
}

function cursorEntry(value) {
  return {
    entryId: 'cursor-bottom-' + value,
    content: { entryType: 'TimelineTimelineCursor', cursorType: 'Bottom', value: value }
  };
}

function followersPayload(entries, extraInstructions) {
  const instructions = [{ type: 'TimelineAddEntries', entries: entries }].concat(extraInstructions || []);
  return { data: { user: { result: { timeline: { timeline: { instructions: instructions } } } } } };
}

function snap(followers, official, time) {
  const map = {};
  for (const id of Object.keys(followers)) {
    const u = followers[id];
    map[id] = { id: id, handle: u.handle, name: u.name || u.handle, protected: !!u.protected };
    if (u.dom) map[id].dom = true;
  }
  return {
    version: 2,
    source: 'graphql',
    time: time || 1000,
    officialCount: official,
    officialExact: true,
    officialDisplay: String(official),
    collected: Object.keys(map).length,
    complete: true,
    endReason: 'no_cursor',
    baselineOfficial: official,
    followers: map
  };
}

function incoming(followers, official, opts) {
  opts = opts || {};
  return {
    version: 2,
    source: opts.source || 'graphql',
    time: opts.time || 2000,
    followers: followers,
    unavailable: opts.unavailable || {},
    officialCount: official,
    officialExact: opts.officialExact !== false,
    officialDisplay: official == null ? null : String(official),
    collected: Object.keys(followers).length,
    complete: opts.complete !== false,
    completeReason: opts.completeReason || 'ok',
    endReason: opts.endReason || 'no_cursor',
    weakEnd: !!opts.weakEnd
  };
}

function person(id, handle, extra) {
  return Object.assign({ id: id, handle: handle, name: handle, protected: false }, extra || {});
}

test('followers href ignores verified followers and matches the real tab', () => {
  assert.equal(L.isFollowersHref('/someone/verified_followers'), false);
  assert.equal(L.isFollowersHref('https://x.com/someone/verified_followers'), false);
  assert.equal(L.isFollowersHref('/someone/followers'), true);
  assert.equal(L.isFollowersHref('https://x.com/someone/followers?foo=1'), true);
  assert.equal(L.isFollowersHref('/someone/following'), false);
});

test('parses exact and abbreviated follower counts', () => {
  const exact = L.parseFollowerCountText('1,234 Followers');
  assert.equal(exact.exact, true);
  assert.equal(exact.value, 1234);
  const spaced = L.parseFollowerCountText('12 345 Followers');
  assert.equal(spaced.exact, true);
  assert.equal(spaced.value, 12345);
  const approx = L.parseFollowerCountText('12.3K Followers');
  assert.equal(approx.exact, false);
  assert.equal(approx.value, 12300);
});

test('classifies followers URLs and ignores verified and you-know variants', () => {
  assert.equal(L.classifyGraphqlUrl('https://x.com/i/api/graphql/abc/Followers?variables=%7B%7D'), 'followers');
  assert.equal(L.classifyGraphqlUrl('https://x.com/i/api/graphql/abc/BlueVerifiedFollowers'), 'other');
  assert.equal(L.classifyGraphqlUrl('https://x.com/i/api/graphql/abc/FollowersYouKnow'), 'other');
  assert.equal(L.classifyGraphqlUrl('https://x.com/i/api/graphql/abc/UserByScreenName?variables=' + encodeURIComponent(JSON.stringify({ screen_name: 'Ada' }))), 'profile');
  assert.equal(L.screenNameFromGraphqlUrl('https://x.com/i/api/graphql/abc/UserByScreenName?variables=' + encodeURIComponent(JSON.stringify({ screen_name: 'Ada' }))), 'Ada');
});

test('extracts followers, keeps a bottom cursor from meaning the list ended, and ignores terminate-only', () => {
  const page = followersPayload(
    [userEntry('1', 'ann'), userEntry('2', 'bob'), cursorEntry('CURSOR1')],
    [{ type: 'TimelineTerminateTimeline', direction: 'Bottom' }]
  );
  const ex = L.extractGraphql('https://x.com/i/api/graphql/abc/Followers', 200, page);
  assert.equal(ex.kind, 'followers');
  assert.equal(ex.users.length, 2);
  assert.equal(ex.users[0].handle, 'ann');
  assert.equal(ex.bottomCursor, 'CURSOR1');
  assert.equal(ex.sawEnd, false);
});

test('a page of users with no bottom cursor is the end', () => {
  const ex = L.extractGraphql('https://x.com/i/api/graphql/abc/Followers', 200, followersPayload([userEntry('9', 'zoe')]));
  assert.equal(ex.sawEnd, true);
  assert.equal(ex.endReason, 'no_cursor');
});

test('an empty page is an end signal from that response', () => {
  const ex = L.extractGraphql('https://x.com/i/api/graphql/abc/Followers', 200, followersPayload([cursorEntry('STILL')]));
  assert.equal(ex.emptyPage, true);
  assert.equal(ex.sawEnd, true);
  assert.equal(ex.endReason, 'empty_page');
});

test('a terminal 0| cursor ends the list and keeps that page\'s users', () => {
  const ex = L.extractGraphql('https://x.com/i/api/graphql/abc/Followers', 200, followersPayload([
    userEntry('3', 'cy'),
    cursorEntry('0|1754000000')
  ]));
  assert.equal(ex.sawEnd, true);
  assert.equal(ex.endReason, 'terminal_cursor');
  assert.equal(ex.users.length, 1);
});

test('reads screen name from core when legacy is absent, and protected from privacy', () => {
  const ex = L.extractGraphql('https://x.com/i/api/graphql/abc/Followers', 200, followersPayload([
    userEntry('4', 'nova', { onlyCore: true, protected: true, name: 'Nova' })
  ]));
  assert.equal(ex.users[0].handle, 'nova');
  assert.equal(ex.users[0].name, 'Nova');
  assert.equal(ex.users[0].protected, true);
});

test('extracts unavailable followers with a reason and rest_id', () => {
  const payload = followersPayload([{
    entryId: 'user-5',
    content: {
      itemContent: {
        user_results: { result: { __typename: 'UserUnavailable', rest_id: '5', reason: 'Suspended' } }
      }
    }
  }]);
  const ex = L.extractGraphql('https://x.com/i/api/graphql/abc/Followers', 200, payload);
  assert.equal(ex.unavailable.length, 1);
  assert.equal(ex.unavailable[0].id, '5');
  assert.equal(ex.unavailable[0].reason, 'suspended');
  assert.equal(ex.sawEnd, true);
});

test('rate-limit error code 88 is not a complete page', () => {
  const ex = L.extractGraphql('https://x.com/i/api/graphql/abc/Followers', 200, {
    errors: [{ code: 88, message: 'Rate limit exceeded.' }]
  });
  assert.equal(ex.rateLimited, true);
  assert.equal(ex.hardError, true);
  assert.equal(ex.sawEnd, false);
  assert.equal(ex.users.length, 0);
});

test('profile count prefers relationship_counts.followers, then legacy', () => {
  const modern = L.extractGraphql('https://x.com/i/api/graphql/abc/UserByScreenName?variables=' + encodeURIComponent(JSON.stringify({ screen_name: 'me' })), 200, {
    data: { user: { result: {
      __typename: 'User',
      rest_id: '42',
      core: { screen_name: 'me', name: 'Me' },
      relationship_counts: { followers: 12347 },
      legacy: { followers_count: 12000, normal_followers_count: 12000, screen_name: 'me' }
    } } }
  });
  assert.equal(modern.profile.followersCount, 12347);
  assert.equal(modern.profile.id, '42');
  assert.equal(modern.screenName, 'me');

  const legacy = L.extractGraphql('https://x.com/i/api/graphql/abc/UserByScreenName', 200, {
    data: { user: { result: { __typename: 'User', rest_id: '7', legacy: { screen_name: 'me', followers_count: 80, normal_followers_count: 70 } } } }
  });
  assert.equal(legacy.profile.followersCount, 80);
});

test('a leading empty page does not end a scan when the profile count is nonzero', () => {
  const state = L.createScanState();
  L.applyProfile(state, { id: '1', handle: 'me', followersCount: 100 }, 'me');
  const empty = L.extractGraphql('https://x.com/i/api/graphql/abc/Followers', 200, followersPayload([cursorEntry('C1')]));
  L.noteGraphql(state, empty);
  assert.equal(state.sawEnd, false);
  const page = L.extractGraphql('https://x.com/i/api/graphql/abc/Followers', 200, followersPayload([
    userEntry('2', 'ann'), cursorEntry('C2')
  ]));
  L.noteGraphql(state, page);
  assert.equal(state.users['2'].handle, 'ann');
  assert.equal(state.sawEnd, false);
  const done = L.extractGraphql('https://x.com/i/api/graphql/abc/Followers', 200, followersPayload([cursorEntry('C3')]));
  L.noteGraphql(state, done);
  assert.equal(state.sawEnd, true);
  assert.equal(state.endReason, 'empty_page');
});

test('same cursor twice with no new accounts marks the scan stuck, not ended', () => {
  const state = L.createScanState();
  const page = (cursor) => L.extractGraphql('https://x.com/i/api/graphql/abc/Followers', 200, followersPayload([
    userEntry('2', 'ann'), cursorEntry(cursor)
  ]));
  L.noteGraphql(state, page('C'));
  L.noteGraphql(state, page('C'));
  assert.equal(state.stuck, false);
  L.noteGraphql(state, page('C'));
  assert.equal(state.stuck, true);
  assert.equal(state.sawEnd, false);
  assert.equal(Object.keys(state.users).length, 1);
});

test('owner id is not stored as a follower', () => {
  const state = L.createScanState();
  L.applyProfile(state, { id: '1', handle: 'me', followersCount: 1 }, 'me');
  L.noteGraphql(state, L.extractGraphql('https://x.com/i/api/graphql/abc/Followers', 200, followersPayload([
    userEntry('1', 'me'), userEntry('2', 'ann')
  ])));
  assert.equal(state.users['1'], undefined);
  assert.equal(state.users['2'].handle, 'ann');
});

test('graphql profile count wins over an earlier DOM header', () => {
  const state = L.createScanState();
  L.noteDomHeader(state, { value: 12000, exact: true, raw: '12,000 Followers' });
  assert.equal(state.officialCount, 12000);
  L.applyProfile(state, { id: '1', handle: 'me', followersCount: 12347 }, 'me');
  assert.equal(state.officialCount, 12347);
  assert.equal(state.officialFrom, 'graphql');
  L.noteDomHeader(state, { value: 12000, exact: true, raw: '12,000 Followers' });
  assert.equal(state.officialCount, 12347);
});

test('completeness rejects rate limits, unfinished lists, and truncated lists', () => {
  assert.equal(L.assessCompleteness({
    collected: 100, sawEnd: true, rateLimited: true, officialCount: 100, source: 'graphql', pages: 2
  }).complete, false);
  assert.equal(L.assessCompleteness({
    collected: 100, sawEnd: false, officialCount: 100, source: 'graphql', pages: 2
  }).reason, 'end_not_reached');
  assert.equal(L.assessCompleteness({
    collected: 10, sawEnd: true, officialCount: 100, source: 'graphql', pages: 1, weakEnd: false
  }).reason, 'far_below_official');
  assert.equal(L.assessCompleteness({
    collected: 80, sawEnd: true, officialCount: 100, source: 'graphql', pages: 2, weakEnd: false
  }).complete, true);
  assert.equal(L.assessCompleteness({
    collected: 80, sawEnd: true, weakEnd: true, officialCount: 100, source: 'graphql', pages: 2
  }).reason, 'short_of_official');
  assert.equal(L.assessCompleteness({
    collected: 95, sawEnd: true, weakEnd: true, officialCount: 100, source: 'graphql', pages: 2
  }).complete, true);
  assert.equal(L.assessCompleteness({
    collected: 70, sawEnd: true, source: 'dom', officialCount: 100, pages: 1
  }).reason, 'dom_short');
  assert.equal(L.assessCompleteness({
    collected: 90, sawEnd: true, source: 'dom', officialCount: 100, pages: 1
  }).complete, true);
  assert.equal(L.assessCompleteness({
    collected: 0, sawEnd: true, officialCount: 0, source: 'graphql', pages: 1
  }).reason, 'empty_account');
});

test('an errored or unfinished scan does not change the saved snapshot or pending set', () => {
  const previous = snap({ '1': person('1', 'ann') }, 1, 1000);
  const pending = { '9': { id: '9', handle: 'old', misses: 1, firstMissing: 500, lastSeen: 400 } };
  const frozen = structuredClone(previous);
  const result = L.reconcile({
    previous: previous,
    pending: pending,
    now: 3000,
    incoming: incoming({}, 1, { complete: false, completeReason: 'rate_limited' })
  });
  assert.equal(result.action, 'incomplete');
  assert.equal(result.reason, 'rate_limited');
  assert.equal(result.snapshot, null);
  assert.equal(result.unfollows.length, 0);
  assert.equal(result.pending['9'].misses, 1);
  assert.deepEqual(previous, frozen);
});

test('a legacy handle snapshot is replaced without logging unfollows', () => {
  const legacy = {
    time: 1000,
    header: { value: 3, exact: true, raw: '3' },
    followers: { alice: 'Alice', bob: 'Bob', carol: 'Carol' }
  };
  const next = incoming({
    '10': person('10', 'zoe'),
    '11': person('11', 'yan')
  }, 2, { time: 5000 });
  const result = L.reconcile({ previous: legacy, pending: { alice: { id: 'alice', misses: 2 } }, incoming: next, now: 5000 });
  assert.equal(result.action, 'baseline');
  assert.equal(result.reason, 'migrated_legacy');
  assert.equal(result.migrated, true);
  assert.equal(result.unfollows.length, 0);
  assert.deepEqual(result.pending, {});
  assert.equal(result.snapshot.version, 2);
  assert.equal(result.snapshot.followers['10'].handle, 'zoe');
  assert.equal(result.snapshot.baselineOfficial, 2);
});

test('a handle rename is not an unfollow', () => {
  const previous = snap({ '5': person('5', 'oldname', { name: 'Pat' }) }, 1, 1000);
  const next = incoming({ '5': person('5', 'newname', { name: 'Pat' }) }, 1, { time: 2000 });
  const result = L.reconcile({ previous: previous, pending: {}, incoming: next, now: 2000 });
  assert.equal(result.unfollows.length, 0);
  assert.equal(result.renames.length, 1);
  assert.equal(result.renames[0].from, 'oldname');
  assert.equal(result.renames[0].to, 'newname');
  assert.equal(result.snapshot.followers['5'].handle, 'newname');
});

test('one missing account is pending, not an unfollow, even inside the old +3 allowance', () => {
  const previous = snap({
    '1': person('1', 'ann'),
    '2': person('2', 'bob'),
    '3': person('3', 'cy')
  }, 3, 1000);
  const next = incoming({
    '1': person('1', 'ann'),
    '2': person('2', 'bob')
  }, 3, { time: 2000 });
  const result = L.reconcile({ previous: previous, pending: {}, incoming: next, now: 2000 });
  assert.equal(result.unfollows.length, 0);
  assert.equal(result.pending['3'].misses, 1);
  assert.equal(result.pending['3'].handle, 'cy');
  assert.equal(result.snapshot.followers['3'], undefined);
  assert.equal(result.snapshot.baselineOfficial, 3);
});

test('a second miss with an unchanged profile count is still not an unfollow', () => {
  const previous = snap({
    '1': person('1', 'ann'),
    '2': person('2', 'bob')
  }, 3, 2000);
  previous.baselineOfficial = 3;
  const pending = {
    '3': { id: '3', handle: 'cy', name: 'cy', misses: 1, firstMissing: 2000, lastSeen: 1000, verifyAttempts: 0, protected: false, dom: false }
  };
  const next = incoming({
    '1': person('1', 'ann'),
    '2': person('2', 'bob')
  }, 3, { time: 3000 });
  const result = L.reconcile({ previous: previous, pending: pending, incoming: next, now: 3000 });
  assert.equal(result.unfollows.length, 0);
  assert.equal(result.pending['3'].misses, 2);
});

test('a second miss keeps the anchor count so a drop is not forgotten', () => {
  const previous = snap({ '1': person('1', 'ann') }, 95, 2000);
  previous.baselineOfficial = 100;
  const pending = {
    '3': { id: '3', handle: 'cy', name: 'cy', misses: 1, firstMissing: 2000, lastSeen: 1000, verifyAttempts: 1, protected: false, dom: false }
  };
  const next = incoming({ '1': person('1', 'ann') }, 95, { time: 3000 });
  const verified = { '3': { status: 'error' } };
  const result = L.reconcile({ previous: previous, pending: pending, incoming: next, verified: verified, now: 3000 });
  assert.equal(result.unfollows.length, 1);
  assert.equal(result.unfollows[0].verified, false);
  assert.equal(result.unfollows[0].handle, 'cy');
  assert.equal(result.snapshot.baselineOfficial, 95);
});

test('relationship check: still following clears the miss; not following confirms it', () => {
  const previous = snap({
    '1': person('1', 'ann'),
    '2': person('2', 'bob')
  }, 2, 1000);
  const gone = incoming({ '1': person('1', 'ann') }, 2, { time: 2000 });
  const still = L.reconcile({
    previous: previous, pending: {}, incoming: gone, now: 2000,
    verified: { '2': { status: 'still_follows' } }
  });
  assert.equal(still.unfollows.length, 0);
  assert.equal(still.pending['2'], undefined);
  assert.equal(still.exceptions[0].kind, 'still_follows_not_listed');

  const left = L.reconcile({
    previous: previous, pending: {}, incoming: gone, now: 2000,
    verified: { '2': { status: 'not_following' } }
  });
  assert.equal(left.unfollows.length, 1);
  assert.equal(left.unfollows[0].verified, true);
  assert.equal(left.unfollows[0].handle, 'bob');
  assert.equal(left.pending['2'], undefined);
});

test('suspended, deactivated, and timeline-unavailable accounts are not unfollows', () => {
  const previous = snap({
    '1': person('1', 'ann'),
    '2': person('2', 'bob'),
    '3': person('3', 'cy')
  }, 3, 1000);
  const next = incoming({ '1': person('1', 'ann') }, 2, {
    time: 2000,
    unavailable: { '3': { id: '3', reason: 'suspended' } }
  });
  const result = L.reconcile({
    previous: previous,
    pending: {},
    incoming: next,
    now: 2000,
    verified: { '2': { status: 'deactivated' } }
  });
  assert.equal(result.unfollows.length, 0);
  const kinds = result.exceptions.map(e => e.id + ':' + e.kind).sort();
  assert.deepEqual(kinds, ['2:deactivated', '3:suspended']);
});

test('a protected account is not auto-confirmed, and is an unfollow only when the relationship says so', () => {
  const previous = snap({
    '1': person('1', 'ann'),
    '2': person('2', 'locked', { protected: true })
  }, 2, 1000);
  const next = incoming({ '1': person('1', 'ann') }, 1, { time: 2000 });
  const held = L.reconcile({ previous: previous, pending: {}, incoming: next, now: 2000 });
  assert.equal(held.unfollows.length, 0);
  assert.equal(held.pending['2'].protected, true);

  const pending = held.pending;
  pending['2'].misses = 2;
  pending['2'].verifyAttempts = 2;
  const previous2 = snap({ '1': person('1', 'ann') }, 1, 2000);
  previous2.baselineOfficial = 2;
  const stillHeld = L.reconcile({ previous: previous2, pending: pending, incoming: next, now: 3000 });
  assert.equal(stillHeld.unfollows.length, 0);

  const confirmed = L.reconcile({
    previous: previous, pending: {}, incoming: next, now: 2000,
    verified: { '2': { status: 'not_following' } }
  });
  assert.equal(confirmed.unfollows.length, 1);
  assert.equal(confirmed.unfollows[0].handle, 'locked');
});

test('DOM-only ids and a source change never flood unfollows', () => {
  const domPrev = snap({
    'h:ann': person('h:ann', 'ann', { dom: true }),
    'h:bob': person('h:bob', 'bob', { dom: true })
  }, 2, 1000);
  domPrev.source = 'dom';
  domPrev.followers['h:ann'].dom = true;
  domPrev.followers['h:bob'].dom = true;
  const graphqlNext = incoming({ '9': person('9', 'someoneelse') }, 2, { time: 2000, source: 'graphql' });
  const switched = L.reconcile({ previous: domPrev, pending: {}, incoming: graphqlNext, now: 2000 });
  assert.equal(switched.action, 'baseline');
  assert.equal(switched.reason, 'source_changed');
  assert.equal(switched.unfollows.length, 0);

  const domNext = incoming({
    'h:ann': person('h:ann', 'ann', { dom: true })
  }, 1, { time: 2000, source: 'dom' });
  const pending = {
    'h:bob': { id: 'h:bob', handle: 'bob', name: 'bob', misses: 2, firstMissing: 1500, lastSeen: 1000, verifyAttempts: 2, protected: false, dom: true }
  };
  const domOnly = L.reconcile({ previous: domPrev, pending: pending, incoming: domNext, now: 2000 });
  assert.equal(domOnly.unfollows.length, 0);
  assert.equal(domOnly.pending['h:bob'].misses, 3);
});

test('an account that returns is removed from pending', () => {
  const previous = snap({ '1': person('1', 'ann') }, 2, 2000);
  const pending = {
    '2': { id: '2', handle: 'bob', name: 'bob', misses: 1, firstMissing: 2000, lastSeen: 1000, verifyAttempts: 0, protected: false, dom: false }
  };
  const next = incoming({
    '1': person('1', 'ann'),
    '2': person('2', 'bob')
  }, 2, { time: 3000 });
  const result = L.reconcile({ previous: previous, pending: pending, incoming: next, now: 3000 });
  assert.equal(result.pending['2'], undefined);
  assert.equal(result.unfollows.length, 0);
  assert.equal(result.snapshot.followers['2'].handle, 'bob');
});

test('fallback confirmation stays inside the profile-count drop and the verify cap', () => {
  const followers = {};
  for (let i = 0; i < 5; i++) followers[String(i)] = person(String(i), 'u' + i);
  const previous = snap(followers, 10, 1000);
  const kept = { '0': person('0', 'u0') };
  const next = incoming(kept, 6, { time: 2000 });
  const pending = {};
  for (let i = 1; i < 5; i++) {
    pending[String(i)] = {
      id: String(i), handle: 'u' + i, name: 'u' + i, misses: 2,
      firstMissing: 1000 + i, lastSeen: 1000, verifyAttempts: 2, protected: false, dom: false
    };
  }
  const result = L.reconcile({ previous: previous, pending: pending, incoming: next, now: 2000, verifyCap: 2 });
  assert.equal(result.unfollows.length, 2);
  assert.deepEqual(result.unfollows.map(u => u.handle), ['u1', 'u2']);
  assert.equal(Object.keys(result.pending).length, 2);
});

test('a profile-confirmed unfollow uses up the count drop before anyone else is guessed', () => {
  const previous = snap({
    '1': person('1', 'ann'),
    '2': person('2', 'bob'),
    '3': person('3', 'cy')
  }, 3, 1000);
  const next = incoming({ '1': person('1', 'ann') }, 2, { time: 2000 });
  const pending = {
    '2': { id: '2', handle: 'bob', name: 'bob', misses: 1, firstMissing: 1100, lastSeen: 1000, verifyAttempts: 0, protected: false, dom: false },
    '3': { id: '3', handle: 'cy', name: 'cy', misses: 2, firstMissing: 1000, lastSeen: 900, verifyAttempts: 2, protected: false, dom: false }
  };
  const result = L.reconcile({
    previous: previous,
    pending: pending,
    incoming: next,
    now: 2000,
    verified: { '2': { status: 'not_following' } }
  });
  assert.deepEqual(result.unfollows.map(u => u.handle), ['bob']);
  assert.equal(result.pending['3'].misses, 3);
});

test('verification ordering prefers more misses and is capped', () => {
  const pending = {
    a: { id: 'a', handle: 'a', misses: 1, verifyAttempts: 0, firstMissing: 1 },
    b: { id: 'b', handle: 'b', misses: 3, verifyAttempts: 1, firstMissing: 1 },
    c: { id: 'c', handle: 'c', misses: 3, verifyAttempts: 0, firstMissing: 2 }
  };
  const picked = L.selectForVerification(pending, 2);
  assert.deepEqual(picked.map(p => p.id), ['c', 'b']);
});

test('relationship payloads map to statuses', () => {
  assert.equal(L.classifyRelationship(200, { relationship: { source: { followed_by: true } } }).status, 'still_follows');
  assert.equal(L.classifyRelationship(200, { relationship: { source: { followed_by: false } } }).status, 'not_following');
  assert.equal(L.classifyRelationship(200, { errors: [{ code: 63, message: 'User has been suspended.' }] }).status, 'suspended');
  assert.equal(L.classifyRelationship(403, { errors: [{ code: 50, message: 'User not found.' }] }).status, 'not_found');
  assert.equal(L.classifyRelationship(429, {}).status, 'rate_limited');
  assert.equal(L.classifyRelationship(200, { errors: [{ message: 'User has been deactivated.' }] }).status, 'deactivated');
  assert.equal(L.classifyRelationship(0, { status: 'no_headers' }).status, 'no_headers');
});

test('exceptions for someone who follows again are dropped', () => {
  const merged = L.mergeExceptions(
    [{ id: '2', handle: 'bob', kind: 'suspended', at: 1 }, { id: '3', handle: 'cy', kind: 'deactivated', at: 1 }],
    { '2': { id: '2' } },
    [{ id: '4', handle: 'dee', kind: 'protected_hidden' }],
    50
  );
  assert.deepEqual(merged.map(e => e.id), ['3', '4']);
});

test('hidden followers who still follow are rechecked later and can become unfollows', () => {
  const exceptions = [
    { id: '2', handle: 'bob', name: 'Bob', kind: 'still_follows_not_listed', at: 10, checked: 10 },
    { id: '3', handle: 'cy', name: 'Cy', kind: 'suspended', at: 10 }
  ];
  const extra = L.selectWatch(exceptions, [{ id: '9', handle: 'new' }], 12);
  assert.deepEqual(extra.map(e => e.id), ['2']);
  const watched = L.applyWatch(exceptions, { '2': { status: 'not_following' } }, 80);
  assert.equal(watched.unfollows.length, 1);
  assert.equal(watched.unfollows[0].handle, 'bob');
  assert.equal(watched.unfollows[0].verified, true);
  assert.equal(watched.exceptions.some(e => e.id === '2'), false);
  assert.equal(watched.exceptions.some(e => e.id === '3'), true);
  const again = L.applyWatch(exceptions, { '2': { status: 'still_follows' } }, 90);
  assert.equal(again.unfollows.length, 0);
  assert.equal(again.exceptions.find(e => e.id === '2').checked, 90);
});

test('buildIncoming treats a rate-limited graphql scan as incomplete and skips the owner', () => {
  const state = L.createScanState();
  L.applyProfile(state, { id: '9', handle: 'me', followersCount: 2 }, 'me');
  L.noteGraphql(state, {
    kind: 'followers',
    users: [{ id: '9', handle: 'me', name: 'Me', protected: false }, { id: '1', handle: 'ann', name: 'Ann', protected: false }],
    unavailable: [],
    sawEnd: true,
    endReason: 'no_cursor',
    rateLimited: true,
    hardError: true,
    unparsed: false,
    bottomCursor: null
  });
  const incomingResult = L.buildIncoming(state, { now: 5, source: 'graphql' });
  assert.equal(incomingResult.complete, false);
  assert.equal(incomingResult.completeReason, 'rate_limited');
  assert.equal(incomingResult.followers['9'], undefined);
  assert.equal(L.chooseSource(state), 'graphql');
});
