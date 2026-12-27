// Account-connect feature: settings normalization, public Lichess & Chess.com fetchers,
// bounded game archive imports, local API routes, and read-only coach tool.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openBackend, closeBackend } from './setup.mjs';
import { getSettings, updateSettings, publicSettings } from '../../app/js/backend/settings.js';
import { fetchLichessAccount, fetchChessComAccount, importFromLichess, importFromChessCom, _resetRateLimitsForTest } from '../../app/js/backend/online.js';
import { AUTO_IMPORT_INTERVAL_MS, isAutoImportDue, buildAutoImportRequests, runAutoImportCycle } from '../../app/js/autoImport.js';
import { handle } from '../../app/js/backend/router.js';
import { collections } from '../../app/js/backend/games.js';
import { toolDef, validate } from '../../shared/tools.js';
import { executeTool } from '../../app/js/backend/coach/tools.js';
import { buildCliInstructions } from '../../shared/prompts.js';

before(openBackend);
after(closeBackend);

test('settings.accounts defaults to null for lichess and chesscom and normalizes/caps stored data', () => {
  const initial = publicSettings();
  assert.deepEqual(initial.accounts, { lichess: null, chesscom: null });

  const manyPoints = Array.from({ length: 260 }, (_, i) => [`2025-01-${String((i % 28) + 1).padStart(2, '0')}`, 1400 + i]);
  const updated = updateSettings({
    accounts: {
      lichess: {
        username: 'Alice_99',
        url: 'https://lichess.org/@/Alice_99',
        title: 'NM',
        fetchedAt: 1700000000000,
        ratings: Array.from({ length: 20 }, (_, i) => ({ perf: `p${i}`, rating: 1500 + i, games: 10 })),
        ratingHistory: [
          { perf: 'Blitz', points: manyPoints },
          ...Array.from({ length: 12 }, (_, i) => ({ perf: `Extra${i}`, points: [['2025-01-01', 1500]] })),
        ],
        historySupported: true,
        __proto__: { polluted: true },
      },
      chesscom: {
        username: 'bad name with spaces!',
      },
    },
  });

  assert.equal(updated.accounts.lichess.username, 'Alice_99');
  assert.equal(updated.accounts.lichess.ratings.length, 12, 'ratings capped at 12');
  assert.equal(updated.accounts.lichess.ratingHistory.length, 10, 'history series capped at 10');
  assert.equal(updated.accounts.lichess.ratingHistory[0].points.length, 200, 'history points capped at 200');
  assert.equal(updated.accounts.lichess.ratingHistory[0].points[0][1], 1460, 'keeps latest 200 points');
  assert.equal(updated.accounts.lichess.polluted, undefined);
  assert.equal(updated.accounts.chesscom, null, 'invalid username is dropped');

  // reset
  updateSettings({ accounts: { lichess: null, chesscom: null } });
  assert.deepEqual(getSettings().accounts, { lichess: null, chesscom: null });
});

function mockResponse(body, { status = 200, headers = {} } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const bytes = new TextEncoder().encode(text);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: k => headers[k.toLowerCase()] ?? null,
    },
    body: new ReadableStream({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
    }),
    arrayBuffer: async () => bytes.buffer,
    json: async () => JSON.parse(text),
  };
}

test('fetchLichessAccount: normalizes public profile, ratings, and caps rating-history without auth headers', async () => {
  _resetRateLimitsForTest();
  const seenHeaders = [];
  const points = Array.from({ length: 250 }, (_, i) => [2024, i % 12, (i % 28) + 1, 1400 + i]);
  const fetchImpl = async (url, opts = {}) => {
    seenHeaders.push(opts.headers || {});
    if (url.endsWith('/rating-history')) {
      return mockResponse([
        { name: 'Blitz', points },
        { name: 'Rapid', points: [[2025, 0, 5, 1620]] },
      ]);
    }
    return mockResponse({
      id: 'alice_99',
      username: 'Alice_99',
      url: 'https://lichess.org/@/Alice_99',
      title: 'WFM',
      createdAt: 1600000000000,
      seenAt: 1700000000000,
      profile: { country: 'CA' },
      count: { all: 420 },
      perfs: {
        blitz: { games: 200, rating: 1649, rd: 45, prov: false },
        rapid: { games: 10, rating: 1620, rd: 110, prov: true },
        classical: { games: 4, rating: null },
        puzzle: { games: 50, rating: 1900 },
      },
    });
  };

  const acc = await fetchLichessAccount('  Alice_99  ', { fetchImpl });
  assert.equal(acc.provider, 'lichess');
  assert.equal(acc.username, 'Alice_99');
  assert.equal(acc.title, 'WFM');
  assert.equal(acc.country, 'CA');
  assert.equal(acc.gamesTotal, 420);
  assert.equal(acc.historySupported, true);
  assert.equal(acc.ratings.find(r => r.perf === 'rapid').rating, 1620);
  assert.equal(acc.ratings.some(r => r.perf === 'classical'), false, 'null source rating is not turned into a fabricated zero');
  assert.equal(acc.ratingHistory.length, 2);
  assert.equal(acc.ratingHistory[0].points.length, 200, 'capped at 200 points');
  assert.equal(acc.ratingHistory[0].points[0][1], 1450, 'keeps latest 200 points');
  assert.equal(acc.ratingHistory[1].points[0][0], '2025-01-05', '0-indexed month converted to YYYY-MM-DD');
  for (const h of seenHeaders) assert.equal(h.Authorization, undefined, 'no auth header for public-only fetch');
});

test('fetchLichessAccount: handles empty/no-history, invalid usernames, HTTP errors, and oversized responses', async () => {
  _resetRateLimitsForTest();
  await assert.rejects(() => fetchLichessAccount('bad user!', { fetchImpl: async () => mockResponse({}) }), e => e.status === 400);

  const empty = await fetchLichessAccount('newuser', {
    fetchImpl: async url => (url.endsWith('/rating-history') ? mockResponse([]) : mockResponse({ id: 'newuser', username: 'newuser', count: { all: 120 }, perfs: {} })),
  });
  assert.deepEqual(empty.ratings, []);
  assert.deepEqual(empty.ratingHistory, []);
  assert.match(empty.historyNote, /cached public rating history|does not necessarily mean/i);

  await assert.rejects(() => fetchLichessAccount('missing', { fetchImpl: async () => mockResponse({}, { status: 404 }) }), e => e.status === 404);

  await assert.rejects(() => fetchLichessAccount('oversized', { fetchImpl: async () => mockResponse({}, { headers: { 'content-length': String(5 * 1024 * 1024) } }) }), e => e.status === 502);

  await assert.rejects(() => fetchLichessAccount('badjson', { fetchImpl: async () => mockResponse('not json') }), e => e.status === 502);

  await assert.rejects(() => fetchLichessAccount('ratelimited', { fetchImpl: async () => mockResponse({}, { status: 429 }) }), e => e.status === 429);
  // Cooldown active immediately after 429
  await assert.rejects(() => fetchLichessAccount('ratelimited', { fetchImpl: async () => mockResponse({ id: 'ratelimited', username: 'ratelimited' }) }), e => e.status === 429);
  _resetRateLimitsForTest();
});

test('fetchChessComAccount: normalizes lowercase username, stats, and explains no-history limitation', async () => {
  _resetRateLimitsForTest();
  const fetchImpl = async url => {
    if (url.endsWith('/stats')) {
      return mockResponse({
        chess_blitz: { last: { rating: 1510, rd: 50 }, best: { rating: 1580 }, record: { win: 40, loss: 35, draw: 5 } },
        chess_rapid: { last: { rating: null }, record: { win: 10, loss: 8, draw: 2 } },
      });
    }
    return mockResponse({
      username: 'Bob_Chess',
      url: 'https://www.chess.com/member/bob_chess',
      title: 'CM',
      country: 'https://api.chess.com/pub/country/US',
      joined: 1600000000,
      last_online: 1700000000,
    });
  };

  const acc = await fetchChessComAccount('  Bob_Chess ', { fetchImpl });
  assert.equal(acc.provider, 'chesscom');
  assert.equal(acc.username, 'bob_chess');
  assert.equal(acc.title, 'CM');
  assert.equal(acc.country, 'US');
  assert.equal(acc.historySupported, false);
  assert.deepEqual(acc.ratingHistory, [], 'never fabricates historical points');
  assert.match(acc.historyNote, /does not provide|no historical/i);
  const blitz = acc.ratings.find(r => r.perf === 'blitz');
  assert.equal(blitz.rating, 1510);
  assert.equal(acc.ratings.some(r => r.perf === 'rapid'), false, 'null source rating is not turned into a fabricated zero');
  assert.equal(blitz.best, 1580);
  assert.equal(blitz.games, 80);
  assert.equal(blitz.win, 40);
});

test('fetchChessComAccount: handles empty stats, 404, 429, and network failures', async () => {
  _resetRateLimitsForTest();
  const empty = await fetchChessComAccount('freshuser', {
    fetchImpl: async url => (url.endsWith('/stats') ? mockResponse({}) : mockResponse({ username: 'freshuser' })),
  });
  assert.deepEqual(empty.ratings, []);
  assert.deepEqual(empty.ratingHistory, []);

  await assert.rejects(() => fetchChessComAccount('nobody', { fetchImpl: async () => mockResponse({}, { status: 404 }) }), e => e.status === 404);
  await assert.rejects(() => fetchChessComAccount('neterr', { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } }), e => e.status === 502);
  await assert.rejects(() => fetchChessComAccount('slow', { fetchImpl: async () => mockResponse({}, { status: 429 }) }), e => e.status === 429);
  _resetRateLimitsForTest();
});

test('importFromChessCom: bounds archive fan-out to requested months and reports exact archive counts', async () => {
  _resetRateLimitsForTest();
  const requested = [];
  const samplePgn = `[Event "Live Chess"]\n[Site "Chess.com"]\n[Date "2026.01.01"]\n[White "bob_chess"]\n[Black "opp1"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 1-0\n\n`;
  const archives = Array.from({ length: 10 }, (_, i) => `https://api.chess.com/pub/player/bob_chess/games/2025/${String(i + 1).padStart(2, '0')}`);
  const fetchImpl = async url => {
    requested.push(url);
    if (url.endsWith('/games/archives')) return mockResponse({ archives });
    return mockResponse(samplePgn);
  };

  const res = await importFromChessCom({ username: 'Bob_Chess', months: 2, fetchImpl });
  assert.equal(requested.length, 3, '1 archives index + 2 monthly archives');
  assert.equal(res.archivesTotal, 10);
  assert.equal(res.archivesFetched, 2);
  assert.equal(res.imported, 1);
});

test('router: /api/accounts/connect and /api/accounts/disconnect persist account and sync profile.usernames', async () => {
  _resetRateLimitsForTest();
  updateSettings({ profile: { usernames: ['ExistingName'] }, accounts: { lichess: null, chesscom: null } });

  await assert.rejects(() => handle('POST', '/api/accounts/connect', { provider: 'invalid', username: 'alice' }), e => e.status === 400);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (url.includes('lichess.org/api/user/Alice_99/rating-history')) return mockResponse([{ name: 'Rapid', points: [[2025, 1, 10, 1550]] }]);
    if (url.includes('lichess.org/api/user/Alice_99')) return mockResponse({ id: 'alice_99', username: 'Alice_99', perfs: { rapid: { rating: 1550, games: 20 } } });
    return mockResponse({}, { status: 404 });
  };
  try {
    const res = await handle('POST', '/api/accounts/connect', { provider: 'lichess', username: 'Alice_99' });
    assert.equal(res.account.username, 'Alice_99');
    assert.deepEqual(res.settings.profile.usernames, ['ExistingName', 'Alice_99']);
    assert.equal(getSettings().accounts.lichess.username, 'Alice_99');

    const disc = await handle('POST', '/api/accounts/disconnect', { provider: 'lichess' });
    assert.equal(disc.ok, true);
    assert.equal(disc.settings.accounts.lichess, null);
    assert.deepEqual(disc.settings.profile.usernames, ['ExistingName']);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('coach tool get_account_profile: schema, empty state, connected output, and prompt context', async () => {
  const def = toolDef('get_account_profile');
  assert.ok(def, 'get_account_profile tool is defined');
  assert.equal(def.readOnly, true);
  assert.deepEqual(validate(def.input_schema, {}), []);
  assert.deepEqual(validate(def.input_schema, { provider: 'lichess' }), []);
  assert.ok(validate(def.input_schema, { provider: 'other' }).length);

  updateSettings({ accounts: { lichess: null, chesscom: null } });
  const emptyRes = await executeTool('get_account_profile', {}, { emit: () => {} });
  assert.equal(emptyRes.isError, false);
  assert.match(emptyRes.content, /No public Lichess or Chess\.com accounts/i);

  updateSettings({
    accounts: {
      lichess: {
        username: 'Alice_99',
        url: 'https://lichess.org/@/Alice_99',
        title: 'WFM',
        fetchedAt: 1700000000000,
        gamesTotal: 420,
        ratings: [{ perf: 'blitz', rating: 1649, games: 200 }],
        ratingHistory: [{ perf: 'Blitz', points: [['2025-01-01', 1500], ['2025-03-01', 1575], ['2025-06-01', 1649]] }],
        historySupported: true,
      },
      chesscom: {
        username: 'bob_chess',
        url: 'https://www.chess.com/member/bob_chess',
        fetchedAt: 1700000000000,
        ratings: [{ perf: 'rapid', rating: 1605, best: 1650, games: 20, win: 10, loss: 8, draw: 2 }],
        ratingHistory: [],
        historySupported: false,
        historyNote: "Chess.com's Published Data API provides current and best ratings per time control, but no historical rating time-series endpoint.",
      },
    },
  });

  const bothRes = await executeTool('get_account_profile', { provider: 'all' }, { emit: () => {} });
  assert.equal(bothRes.isError, false);
  assert.match(bothRes.content, /Alice_99/);
  assert.match(bothRes.content, /1500 .* 1649/);
  assert.match(bothRes.content, /2025-03-01.*1575/, 'coach receives real intermediate rating history points');
  assert.match(bothRes.content, /bob_chess/);
  assert.match(bothRes.content, /no historical rating time-series endpoint/i);

  const instr = buildCliInstructions({ profile: { usernames: ['Alice_99'] }, accounts: getSettings().accounts });
  assert.match(instr, /get_account_profile/);
  assert.match(instr, /Connected Lichess: Alice_99/);
  assert.match(instr, /Connected Chess\.com: bob_chess/);

  updateSettings({ accounts: { lichess: null, chesscom: null } });
});

test('autoImport: default-off migration/normalization for existing and new connected accounts', () => {
  const updated = updateSettings({
    accounts: {
      lichess: {
        username: 'Legacy_User',
        fetchedAt: 1700000000000,
        // no autoImport field (simulates existing connected account)
      },
      chesscom: {
        username: 'bob_chess',
        fetchedAt: 1700000000000,
        autoImport: { enabled: true, lastSyncAt: 1700000123456 },
      },
    },
  });

  assert.deepEqual(updated.accounts.lichess.autoImport, { enabled: false, lastSyncAt: null });
  assert.deepEqual(updated.accounts.chesscom.autoImport, { enabled: true, lastSyncAt: 1700000123456 });

  const invalidSync = updateSettings({
    accounts: {
      lichess: {
        username: 'Legacy_User',
        autoImport: { enabled: 'yes', lastSyncAt: -50 },
      },
    },
  });
  assert.deepEqual(invalidSync.accounts.lichess.autoImport, { enabled: false, lastSyncAt: null }, 'only literal true opts into automatic imports');

  updateSettings({ accounts: { lichess: null, chesscom: null } });
});

test('router: /api/accounts/auto-import and /api/accounts/auto-import/sync validate, persist, and keep connect default-off', async () => {
  _resetRateLimitsForTest();
  updateSettings({ profile: { usernames: [] }, accounts: { lichess: null, chesscom: null } });

  await assert.rejects(() => handle('POST', '/api/accounts/auto-import', { provider: 'invalid', enabled: true }), e => e.status === 400);
  await assert.rejects(() => handle('POST', '/api/accounts/auto-import', { provider: 'lichess', enabled: true }), e => e.status === 400);
  await assert.rejects(() => handle('POST', '/api/accounts/auto-import/sync', { provider: 'lichess' }), e => e.status === 400);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (url.includes('lichess.org/api/user/Alice_99/rating-history')) return mockResponse([]);
    if (url.includes('lichess.org/api/user/Alice_99')) return mockResponse({ id: 'alice_99', username: 'Alice_99', perfs: {} });
    return mockResponse({}, { status: 404 });
  };
  try {
    const conn = await handle('POST', '/api/accounts/connect', { provider: 'lichess', username: 'Alice_99' });
    assert.deepEqual(conn.account.autoImport, { enabled: false, lastSyncAt: null }, 'connecting must not enable auto-import');

    await assert.rejects(() => handle('POST', '/api/accounts/auto-import', { provider: 'lichess', enabled: 'true' }), e => e.status === 400);

    const toggled = await handle('POST', '/api/accounts/auto-import', { provider: 'lichess', enabled: true });
    assert.equal(toggled.account.autoImport.enabled, true);
    assert.equal(toggled.account.autoImport.lastSyncAt, null);
    assert.equal(getSettings().accounts.lichess.autoImport.enabled, true);

    const synced = await handle('POST', '/api/accounts/auto-import/sync', { provider: 'lichess', syncedAt: 1700000500000 });
    assert.equal(synced.account.autoImport.enabled, true);
    assert.equal(synced.account.autoImport.lastSyncAt, 1700000500000);
    assert.equal(getSettings().accounts.lichess.autoImport.lastSyncAt, 1700000500000);

    // Refreshing the same account preserves autoImport opt-in and lastSyncAt
    const refreshed = await handle('POST', '/api/accounts/connect', { provider: 'lichess', username: 'Alice_99' });
    assert.deepEqual(refreshed.account.autoImport, { enabled: true, lastSyncAt: 1700000500000 });

    const disabled = await handle('POST', '/api/accounts/auto-import', { provider: 'lichess', enabled: false });
    assert.equal(disabled.account.autoImport.enabled, false);
    assert.equal(disabled.account.autoImport.lastSyncAt, 1700000500000);
  } finally {
    globalThis.fetch = origFetch;
    updateSettings({ profile: { usernames: [] }, accounts: { lichess: null, chesscom: null } });
  }
});

test('importFromLichess: supports since bound and caps max at 1000', async () => {
  _resetRateLimitsForTest();
  const seenUrls = [];
  const samplePgn = `[Event "Rated Blitz game"]\n[Site "https://lichess.org/abcd1234"]\n[Date "2026.01.02"]\n[White "Alice_99"]\n[Black "Bob"]\n[Result "1-0"]\n\n1. e4 e5 1-0\n\n`;
  const fetchImpl = async url => {
    seenUrls.push(url);
    return mockResponse(samplePgn);
  };

  await importFromLichess({ username: 'Alice_99', fetchImpl });
  const firstParams = new URL(seenUrls[0]).searchParams;
  assert.equal(firstParams.get('max'), '50');
  assert.equal(firstParams.get('since'), null);

  await importFromLichess({ username: 'Alice_99', max: 5000, since: 1700000500000, fetchImpl });
  const secondParams = new URL(seenUrls[1]).searchParams;
  assert.equal(secondParams.get('max'), '1000', 'caps max at 1000');
  assert.equal(secondParams.get('since'), '1700000500000', 'passes since timestamp');
});

test('autoImport: force-on-open imports enabled accounts even when the periodic interval has not elapsed', async () => {
  const now = 1_700_000_000_000;
  const calls = [];
  await runAutoImportCycle({
    settings: {
      accounts: {
        lichess: { username: 'Alice_99', autoImport: { enabled: true, lastSyncAt: now - 1000 } },
        chesscom: null,
      },
    },
    now,
    force: true,
    isOnline: () => true,
    postImpl: async (url, body) => {
      calls.push([url, body]);
      return url === '/api/games/import-online' ? { imported: 0, duplicates: 0 } : {};
    },
  });

  assert.deepEqual(calls.map(([url]) => url), ['/api/games/import-online', '/api/games/import-online', '/api/accounts/auto-import/sync']);
  assert.equal(calls[2][1].username, 'Alice_99', 'the sync says whose games came');
});

test('autoImport helper: 6-hour interval/due selection, per-provider request bounds, offline & failure handling', async () => {
  assert.equal(AUTO_IMPORT_INTERVAL_MS, 6 * 60 * 60 * 1000);
  const now = 1_700_000_000_000;

  assert.equal(isAutoImportDue(null, now), false);
  assert.equal(isAutoImportDue({ username: 'Alice_99', autoImport: { enabled: false, lastSyncAt: null } }, now), false);
  assert.equal(isAutoImportDue({ username: 'Alice_99', autoImport: { enabled: true, lastSyncAt: null } }, now), true);
  assert.equal(isAutoImportDue({ username: 'Alice_99', autoImport: { enabled: true, lastSyncAt: now - (AUTO_IMPORT_INTERVAL_MS - 1) } }, now), false);
  assert.equal(isAutoImportDue({ username: 'Alice_99', autoImport: { enabled: true, lastSyncAt: now - AUTO_IMPORT_INTERVAL_MS } }, now), true);

  const last = 1_700_000_500_000;
  const day = 24 * 3600_000;
  const requests = (provider, username, lastSyncAt) => buildAutoImportRequests(provider, { username, autoImport: { enabled: true, lastSyncAt } });
  assert.deepEqual(requests('lichess', 'Alice_99', null), [{ site: 'lichess', username: 'Alice_99', auto: true, max: 50 }]);
  assert.deepEqual(
    requests('lichess', 'Alice_99', last),
    [
      { site: 'lichess', username: 'Alice_99', auto: true, max: 1000, since: last - day },
      { site: 'lichess', username: 'Alice_99', auto: true, max: 1000, since: last - 180 * day, perfType: 'correspondence' },
    ],
    'games that were going on at the last sync are asked for again',
  );
  assert.deepEqual(requests('chesscom', 'bob_chess', null), [{ site: 'chesscom', username: 'bob_chess', auto: true, months: 1 }]);
  assert.deepEqual(requests('chesscom', 'bob_chess', last), [{ site: 'chesscom', username: 'bob_chess', auto: true, since: last }]);

  // Offline skips all network calls
  let offlineCalls = 0;
  const offlineStatuses = [];
  await runAutoImportCycle({
    settings: {
      accounts: {
        lichess: { username: 'Alice_99', autoImport: { enabled: true, lastSyncAt: null } },
        chesscom: null,
      },
    },
    isOnline: () => false,
    postImpl: async () => { offlineCalls++; },
    onStatus: (p, st) => offlineStatuses.push([p, st]),
  });
  assert.equal(offlineCalls, 0);
  assert.equal(offlineStatuses[0][1].state, 'offline');

  // Success updates sync timestamp and fires onGamesChanged when imported > 0; failure does not update sync timestamp
  const calls = [];
  let gamesChangedCount = 0;
  const statuses = [];
  await runAutoImportCycle({
    settings: {
      accounts: {
        lichess: { username: 'Alice_99', autoImport: { enabled: true, lastSyncAt: null } },
        chesscom: { username: 'bob_chess', autoImport: { enabled: true, lastSyncAt: null } },
      },
    },
    now,
    isOnline: () => true,
    postImpl: async (url, body) => {
      calls.push([url, body]);
      if (url === '/api/games/import-online' && body.site === 'lichess') return { imported: 2, duplicates: 1 };
      if (url === '/api/games/import-online' && body.site === 'chesscom') throw new Error('Could not reach Chess.com');
      if (url === '/api/accounts/auto-import/sync') return { settings: { accounts: {} } };
      return {};
    },
    onSettings: () => {},
    onGamesChanged: () => { gamesChangedCount++; },
    onStatus: (p, st) => statuses.push([p, st]),
  });

  assert.equal(calls.filter(([u, b]) => u === '/api/accounts/auto-import/sync' && b.provider === 'lichess').length, 1);
  assert.equal(calls.filter(([u, b]) => u === '/api/accounts/auto-import/sync' && b.provider === 'chesscom').length, 0, 'failure must not update sync timestamp');
  assert.equal(gamesChangedCount, 1);
  assert.ok(statuses.some(([p, st]) => p === 'lichess' && st.state === 'ok'));
  assert.ok(statuses.some(([p, st]) => p === 'chesscom' && st.state === 'error'));
});

test('accountDrafts: persists per-provider drafts on blur without touching profile.usernames, survives reload, and clears on disconnect', async () => {
  const { updateSettings, loadSettings, getSettings } = await import('../../app/js/backend/settings.js');
  const { handle } = await import('../../app/js/backend/router.js');

  updateSettings({
    profile: { name: 'Carter', usernames: ['ExistingUser'] },
    accounts: { lichess: { username: 'ExistingLichess', ratings: [] }, chesscom: null },
    accountDrafts: { lichess: '', chesscom: '' },
  });

  // Save chess.com draft via /api/settings (as onBlur does)
  const patchRes = await handle('POST', '/api/settings', { accountDrafts: { chesscom: 'hikaru' } });
  assert.equal(patchRes.accountDrafts.chesscom, 'hikaru');
  assert.equal(patchRes.accountDrafts.lichess, '');
  assert.deepEqual(patchRes.profile.usernames, ['ExistingUser'], 'draft must not be added to profile.usernames before Connect');
  assert.equal(patchRes.profile.name, 'Carter', 'unrelated profile.name must be preserved');
  assert.equal(patchRes.accounts.lichess.username, 'ExistingLichess', 'unrelated account data must be preserved');

  // Distinct per provider
  await handle('POST', '/api/settings', { accountDrafts: { lichess: 'DrNykterstein' } });
  const reloaded = loadSettings();
  assert.equal(reloaded.accountDrafts.chesscom, 'hikaru');
  assert.equal(reloaded.accountDrafts.lichess, 'DrNykterstein');

  // Disconnect forgets both connected account and draft for that provider only
  await handle('POST', '/api/accounts/disconnect', { provider: 'chesscom' });
  const afterDisconnect = getSettings();
  assert.equal(afterDisconnect.accounts.chesscom, null);
  assert.equal(afterDisconnect.accountDrafts.chesscom, '');
  assert.equal(afterDisconnect.accountDrafts.lichess, 'DrNykterstein');
  assert.equal(afterDisconnect.accounts.lichess.username, 'ExistingLichess');
});

const pgnOf = (white, date, moves) => `[Event "Live"]\n[Site "x"]\n[Date "${date}"]\n[White "${white}"]\n[Black "opp"]\n[Result "1-0"]\n\n${moves} 1-0\n\n`;

test('importFromChessCom since: every month from the last sync on, so a new month never hides the end of the last one', async () => {
  _resetRateLimitsForTest();
  const months = ['2025/12', '2026/01', '2026/02'];
  let asked = [];
  let broken = null;
  const fetchImpl = async url => {
    if (url.endsWith('/games/archives')) return mockResponse({ archives: months.map(m => `https://api.chess.com/pub/player/since_user/games/${m}`) });
    const month = url.match(/(\d{4}\/\d{2})\/pgn$/)[1];
    asked.push(month);
    if (month === broken) return mockResponse('', { status: 500 });
    return mockResponse(pgnOf('since_user', month.replace('/', '.') + '.20', month === '2026/01' ? '1. d4 d5 2. c4' : month === '2026/02' ? '1. c4 e5 2. g3' : '1. b3 e5'));
  };
  const run = since => ((asked = []), importFromChessCom({ username: 'since_user', since, auto: true, fetchImpl }));

  assert.equal((await run(Date.UTC(2026, 0, 28))).imported, 2, 'last open on 28 January, now February: both months');
  assert.deepEqual(asked, ['2026/01', '2026/02']);
  await run(Date.UTC(2026, 1, 1, 5));
  assert.deepEqual(asked, ['2026/01', '2026/02'], 'the first hours of a month: the one before too');
  await run(Date.UTC(2026, 1, 15));
  assert.deepEqual(asked, ['2026/02']);
  const none = await run(Date.UTC(2026, 3, 10));
  assert.deepEqual([asked, none.imported], [[], 0], 'nothing played since: no error');

  broken = '2026/01';
  await assert.rejects(() => run(Date.UTC(2026, 0, 28)), e => e.status === 502, 'a month that did not come fails the sync, so it is asked for again');
  _resetRateLimitsForTest();
});

test('automatic imports go into one collection; an import by hand still makes its own', async () => {
  _resetRateLimitsForTest();
  const mine = () => collections().filter(c => c.name === 'Lichess: one_coll');
  const load = (moves, auto) => importFromLichess({ username: 'one_coll', auto, fetchImpl: async () => mockResponse(pgnOf('one_coll', '2026.03.01', moves)) });
  await load('1. e4 c5 2. Nf3', true);
  await load('1. e4 c6 2. d4', true);
  assert.deepEqual(mine().map(c => c.games), [2]);
  await load('1. e4 c6 2. d4', true); // (nothing new)
  assert.deepEqual(mine().map(c => c.games), [2], 'a sync without new games leaves the collection');
  await load('1. e4 e6 2. d4', false);
  assert.deepEqual(mine().map(c => c.games).sort(), [1, 2]);
});

test('disconnecting takes out only a username that connecting added; a sync of the account before does not count', async () => {
  _resetRateLimitsForTest();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (url.endsWith('/rating-history')) return mockResponse([]);
    if (url.endsWith('/stats')) return mockResponse({});
    return mockResponse({ username: url.split('/').at(-1) });
  };
  const start = usernames => updateSettings({ profile: { usernames }, accounts: { lichess: null, chesscom: null } });
  const connect = (provider, username) => handle('POST', '/api/accounts/connect', { provider, username });
  const disconnect = provider => handle('POST', '/api/accounts/disconnect', { provider });
  const names = () => getSettings().profile.usernames;
  try {
    start(['typed_me']);
    await connect('lichess', 'Typed_Me');
    await connect('lichess', 'Typed_Me'); // (Refresh)
    await disconnect('lichess');
    assert.deepEqual(names(), ['typed_me'], 'a name the student typed stays');

    start([]);
    await connect('lichess', 'first_one');
    await connect('lichess', 'first_one');
    await connect('lichess', 'second_one');
    assert.deepEqual(names(), ['second_one'], 'another account takes the place of the one before');
    await handle('POST', '/api/accounts/auto-import/sync', { provider: 'lichess', username: 'first_one', syncedAt: 1700000500000 });
    assert.equal(getSettings().accounts.lichess.autoImport.lastSyncAt, null);
    await disconnect('lichess');
    assert.deepEqual(names(), []);

    await connect('lichess', 'both_sites');
    await connect('chesscom', 'both_sites');
    await disconnect('lichess');
    assert.deepEqual(names(), ['both_sites'], 'still the Chess.com account’s');
    await disconnect('chesscom');
    assert.deepEqual(names(), []);
  } finally {
    globalThis.fetch = origFetch;
    start([]);
  }
});
