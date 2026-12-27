// Optional online sources, called straight from the Plymentor window: download their games from Lichess /
// Chess.com, and the Lichess opening explorer (Masters & Lichess databases — requires a free Lichess personal API
// token, which stays in the student's local settings).
import { getSettings, normalizeAccount, ACCOUNT_LIMITS } from './settings.js';
import { PgnImporter } from './games.js';

/** An error to show the user as-is, with an HTTP-like status. */
const userError = (status, message) => Object.assign(new Error(message), { status });

const MAX_ACCOUNT_JSON_BYTES = 2 * 1024 * 1024;
const LICHESS_PERFS = ['bullet', 'blitz', 'rapid', 'classical', 'correspondence', 'ultraBullet', 'chess960'];
const CHESSCOM_STATS_PERFS = [
  ['chess_bullet', 'bullet'],
  ['chess_blitz', 'blitz'],
  ['chess_rapid', 'rapid'],
  ['chess_daily', 'daily'],
  ['chess960_daily', 'chess960'],
];
export const CHESSCOM_HISTORY_NOTE =
  "Chess.com's Published Data API provides current and best ratings per time control, but no historical rating time-series endpoint.";

let lichessBusyUntil = 0;
let chesscomBusyUntil = 0;

export function _resetRateLimitsForTest() {
  lichessBusyUntil = 0;
  chesscomBusyUntil = 0;
}

async function readJsonBounded(res, siteLabel, maxBytes = MAX_ACCOUNT_JSON_BYTES) {
  const len = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(len) && len > maxBytes) throw userError(502, `${siteLabel} response too large`);
  let text;
  if (res.body?.getReader) {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw userError(502, `${siteLabel} response too large`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    text = new TextDecoder().decode(merged);
  } else {
    text = await res.text();
    if (text.length > maxBytes) throw userError(502, `${siteLabel} response too large`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw userError(502, `Invalid response from ${siteLabel}`);
  }
}

function normalizeUsername(provider, username) {
  const trimmed = String(username || '').trim();
  const normalized = provider === 'chesscom' ? trimmed.toLowerCase() : trimmed;
  if (!/^[\w-]{2,30}$/.test(normalized)) {
    throw userError(400, `Enter a valid ${provider === 'chesscom' ? 'Chess.com' : 'Lichess'} username`);
  }
  return normalized;
}

async function fetchPublicJson(url, siteLabel, busyCheck, setBusy, fetchImpl) {
  if (busyCheck()) throw userError(429, `${siteLabel} asked us to slow down — please wait a minute and try again.`);
  let res;
  try {
    res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  } catch {
    throw userError(502, `Could not reach ${siteLabel}. Check your internet connection.`);
  }
  if (res.status === 429) {
    setBusy(Date.now() + 65_000);
    throw userError(429, `${siteLabel} rate limit — wait a minute and try again.`);
  }
  if (res.status === 404) return { notFound: true };
  if (!res.ok) throw userError(502, `${siteLabel} answered ${res.status}`);
  return { data: await readJsonBounded(res, siteLabel) };
}

/** Fetches a Lichess user's public profile, ratings, and bounded rating history (username-only, no auth). */
export async function fetchLichessAccount(username, { fetchImpl = fetch } = {}) {
  const name = normalizeUsername('lichess', username);
  const profileRes = await fetchPublicJson(
    `https://lichess.org/api/user/${encodeURIComponent(name)}`,
    'Lichess',
    () => Date.now() < lichessBusyUntil,
    t => (lichessBusyUntil = t),
    fetchImpl,
  );
  if (profileRes.notFound) throw userError(404, `Lichess user "${name}" not found`);
  const profile = profileRes.data;
  if (!profile || typeof profile !== 'object' || Array.isArray(profile) || (typeof profile.username !== 'string' && typeof profile.id !== 'string')) {
    throw userError(502, 'Invalid profile data from Lichess');
  }
  const canonical = /^[\w-]{2,30}$/.test(String(profile.username || '')) ? profile.username : name;

  const historyRes = await fetchPublicJson(
    `https://lichess.org/api/user/${encodeURIComponent(canonical)}/rating-history`,
    'Lichess',
    () => Date.now() < lichessBusyUntil,
    t => (lichessBusyUntil = t),
    fetchImpl,
  );
  if (historyRes.notFound) throw userError(404, `Lichess user "${canonical}" not found`);
  if (!Array.isArray(historyRes.data)) throw userError(502, 'Invalid rating history data from Lichess');

  const ratings = [];
  if (profile.perfs && typeof profile.perfs === 'object') {
    for (const perf of LICHESS_PERFS) {
      const p = profile.perfs[perf];
      if (!p || typeof p !== 'object' || p.rating === null || p.rating === undefined || !Number.isFinite(Number(p.rating))) continue;
      if (!Number(p.games) && !Number(p.rating)) continue;
      ratings.push({
        perf,
        rating: Math.round(Number(p.rating)),
        games: Math.max(0, Math.round(Number(p.games) || 0)),
        ...(Number.isFinite(Number(p.rd)) ? { rd: Math.round(Number(p.rd)) } : {}),
        ...(p.prov !== undefined ? { prov: !!p.prov } : {}),
      });
    }
  }

  const ratingHistory = [];
  for (const series of historyRes.data.slice(0, ACCOUNT_LIMITS.maxHistorySeries)) {
    if (!series || typeof series !== 'object' || typeof series.name !== 'string' || !Array.isArray(series.points)) continue;
    const points = [];
    for (const pt of series.points.slice(-ACCOUNT_LIMITS.maxHistoryPoints)) {
      if (!Array.isArray(pt) || pt.length < 4) continue;
      const [y, m, d, r] = pt.map(Number);
      if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) || !Number.isFinite(r)) continue;
      if (y < 2000 || y > 2100 || m < 0 || m > 11 || d < 1 || d > 31) continue;
      const date = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      points.push([date, Math.round(r)]);
    }
    ratingHistory.push({ perf: series.name, points });
  }

  const hasRatingHistory = ratingHistory.some(series => series.points.length > 0);
  const historyNote = hasRatingHistory
    ? ''
    : 'Lichess returned no cached public rating history. Unauthenticated requests may receive an empty array when no cached history exists; this does not necessarily mean there is no rated history.';
  const gamesTotal = Number.isFinite(Number(profile.count?.all)) ? Number(profile.count.all) : undefined;

  return normalizeAccount('lichess', {
    username: canonical,
    url: typeof profile.url === 'string' ? profile.url : `https://lichess.org/@/${encodeURIComponent(canonical)}`,
    title: typeof profile.title === 'string' ? profile.title : '',
    country: typeof profile.profile?.country === 'string' ? profile.profile.country : '',
    fetchedAt: Date.now(),
    createdAt: Number.isFinite(Number(profile.createdAt)) ? Number(profile.createdAt) : undefined,
    lastOnline: Number.isFinite(Number(profile.seenAt)) ? Number(profile.seenAt) : undefined,
    gamesTotal,
    ratings,
    ratingHistory,
    historySupported: true,
    historyNote,
  });
}

/** Fetches a Chess.com player's public profile and current/best stats (no historical rating endpoint exists). */
export async function fetchChessComAccount(username, { fetchImpl = fetch } = {}) {
  const name = normalizeUsername('chesscom', username);
  const profileRes = await fetchPublicJson(
    `https://api.chess.com/pub/player/${encodeURIComponent(name)}`,
    'Chess.com',
    () => Date.now() < chesscomBusyUntil,
    t => (chesscomBusyUntil = t),
    fetchImpl,
  );
  if (profileRes.notFound) throw userError(404, `Chess.com user "${name}" not found`);
  const profile = profileRes.data;
  if (!profile || typeof profile !== 'object' || Array.isArray(profile) || (typeof profile.username !== 'string' && typeof profile.url !== 'string')) {
    throw userError(502, 'Invalid profile data from Chess.com');
  }
  const canonical = /^[\w-]{2,30}$/.test(String(profile.username || '').toLowerCase()) ? String(profile.username).toLowerCase() : name;

  const statsRes = await fetchPublicJson(
    `https://api.chess.com/pub/player/${encodeURIComponent(canonical)}/stats`,
    'Chess.com',
    () => Date.now() < chesscomBusyUntil,
    t => (chesscomBusyUntil = t),
    fetchImpl,
  );
  if (statsRes.notFound) throw userError(404, `Chess.com user "${canonical}" not found`);
  const stats = statsRes.data;
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) throw userError(502, 'Invalid stats data from Chess.com');

  const ratings = [];
  let gamesTotal = 0;
  for (const [key, label] of CHESSCOM_STATS_PERFS) {
    const entry = stats[key];
    if (!entry || typeof entry !== 'object') continue;
    const rating = entry.last?.rating;
    if (rating === null || rating === undefined || !Number.isFinite(Number(rating))) continue;
    const win = Math.max(0, Math.round(Number(entry.record?.win) || 0));
    const loss = Math.max(0, Math.round(Number(entry.record?.loss) || 0));
    const draw = Math.max(0, Math.round(Number(entry.record?.draw) || 0));
    const games = win + loss + draw;
    gamesTotal += games;
    ratings.push({
      perf: label,
      rating: Math.round(rating),
      games,
      ...(Number.isFinite(Number(entry.best?.rating)) ? { best: Math.round(Number(entry.best.rating)) } : {}),
      ...(Number.isFinite(Number(entry.last?.rd)) ? { rd: Math.round(Number(entry.last.rd)) } : {}),
      win,
      loss,
      draw,
    });
  }

  let country = '';
  if (typeof profile.country === 'string') {
    const m = profile.country.match(/\/country\/([A-Za-z]{2,3})$/);
    country = m ? m[1].toUpperCase() : profile.country.slice(0, 40);
  }

  return normalizeAccount('chesscom', {
    username: canonical,
    url: typeof profile.url === 'string' ? profile.url : `https://www.chess.com/member/${encodeURIComponent(canonical)}`,
    title: typeof profile.title === 'string' ? profile.title : '',
    country,
    fetchedAt: Date.now(),
    createdAt: Number.isFinite(Number(profile.joined)) ? Number(profile.joined) * 1000 : undefined,
    lastOnline: Number.isFinite(Number(profile.last_online)) ? Number(profile.last_online) * 1000 : undefined,
    gamesTotal,
    ratings,
    ratingHistory: [],
    historySupported: false,
    historyNote: CHESSCOM_HISTORY_NOTE,
  });
}

function lichessHeaders(accept) {
  const h = { Accept: accept };
  const token = getSettings().lichessToken;
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

async function streamInto(importer, body) {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      importer.feed(value);
    }
  } finally {
    reader.releaseLock();
  }
}

/** Downloads a Lichess user's recent games (with clocks) and imports them as a collection. */
export async function importFromLichess({ username, max = 50, perfType, since, auto = false, fetchImpl = fetch }) {
  username = String(username || '').trim();
  if (!/^[\w-]{2,30}$/.test(username)) throw userError(400, 'Enter a valid Lichess username');
  if (Date.now() < lichessBusyUntil) throw userError(429, 'Lichess asked us to slow down — please wait a minute and try again.');
  const params = new URLSearchParams({ max: String(Math.max(1, Math.min(Number(max) || 50, 1000))), clocks: 'true', opening: 'true', evals: 'false' });
  if (perfType && /^[a-z]+$/.test(perfType)) params.set('perfType', perfType);
  const sinceMs = Number(since);
  if (Number.isFinite(sinceMs) && sinceMs > 0) params.set('since', String(Math.floor(sinceMs)));
  let res;
  try {
    res = await fetchImpl(`https://lichess.org/api/games/user/${encodeURIComponent(username)}?${params}`, { headers: lichessHeaders('application/x-chess-pgn') });
  } catch {
    throw userError(502, 'Could not reach Lichess. Check your internet connection.');
  }
  if (res.status === 429) {
    lichessBusyUntil = Date.now() + 65_000;
    throw userError(429, 'Lichess rate limit — wait a minute and try again. Lichess allows one download at a time per network.');
  }
  if (res.status === 401) throw userError(401, 'Lichess rejected your token — check it in Settings.');
  if (res.status === 404) throw userError(404, `Lichess user "${username}" not found`);
  if (!res.ok) throw userError(502, `Lichess answered ${res.status}`);
  const importer = new PgnImporter({ name: `Lichess: ${username}`, source: 'lichess', reuse: auto });
  try {
    await streamInto(importer, res.body);
    return importer.finish();
  } finally {
    importer.close();
  }
}

/**
 * Downloads the last `months` monthly archives of a Chess.com user — or, with `since` (ms), every month from then on.
 * auto: an automatic import (into the account's collection; no games is no error).
 */
export async function importFromChessCom({ username, months = 2, since, auto = false, fetchImpl = fetch } = {}) {
  username = normalizeUsername('chesscom', username);
  if (Date.now() < chesscomBusyUntil) throw userError(429, 'Chess.com asked us to slow down — please wait a minute and try again.');
  let res;
  try {
    res = await fetchImpl(`https://api.chess.com/pub/player/${encodeURIComponent(username)}/games/archives`);
  } catch {
    throw userError(502, 'Could not reach Chess.com. Check your internet connection.');
  }
  if (res.status === 404) throw userError(404, `Chess.com user "${username}" not found`);
  if (res.status === 429) {
    chesscomBusyUntil = Date.now() + 65_000;
    throw userError(429, 'Chess.com asked us to slow down — please wait a minute and try again.');
  }
  if (!res.ok) throw userError(502, `Chess.com answered ${res.status}`);
  const { archives = [] } = await readJsonBounded(res, 'Chess.com');
  const allArchives = (Array.isArray(archives) ? archives : []).filter(u => typeof u === 'string' && u.startsWith('https://api.chess.com/pub/player/'));
  const sinceMs = Number(since);
  const bySince = Number.isFinite(sinceMs) && sinceMs > 0;
  // (a day earlier: whatever time zone Chess.com's months go by)
  const firstMonth = bySince ? new Date(Math.max(0, sinceMs - 24 * 3600_000)).toISOString().slice(0, 7).replace('-', '/') : '';
  const wanted = bySince
    ? allArchives.filter(u => (u.match(/\/(\d{4}\/\d{2})$/)?.[1] || '') >= firstMonth).slice(-24)
    : allArchives.slice(-Math.max(1, Math.min(Number(months) || 2, 24)));
  if (!wanted.length && (auto || bySince)) return { collectionId: null, imported: 0, duplicates: 0, errors: 0, skipped: 0, ids: [], archivesFetched: 0, archivesTotal: allArchives.length };
  if (!wanted.length) throw userError(404, `No games found for "${username}" on Chess.com`);
  const importer = new PgnImporter({ name: `Chess.com: ${username}`, source: 'chesscom', reuse: auto });
  let archivesFetched = 0;
  try {
    for (const url of wanted) {
      const r = await fetchImpl(`${url}/pgn`).catch(() => null);
      if (r?.status === 429) {
        chesscomBusyUntil = Date.now() + 65_000;
        throw userError(429, 'Chess.com asked us to slow down — please wait a minute and try again.');
      }
      if (!r?.ok) {
        if (auto) throw userError(502, 'Chess.com did not send every month — trying again later.'); // (else the sync would skip it for good)
        continue;
      }
      archivesFetched++;
      importer.feed(new Uint8Array(await r.arrayBuffer()));
      importer.feed('\n\n');
    }
    return { ...importer.finish(), archivesFetched, archivesTotal: allArchives.length };
  } finally {
    importer.close();
  }
}

const explorerCache = new Map();

/** Lichess opening explorer (db: 'masters' | 'lichess'). Returns { error: 'no-token' } when no token is configured. */
export async function lichessExplorer({ db = 'masters', fen, speeds, ratings }) {
  const token = getSettings().lichessToken;
  if (!token) return { error: 'no-token' };
  const params = new URLSearchParams({ fen, moves: '12', topGames: db === 'masters' ? '5' : '0', recentGames: '0' });
  if (db === 'lichess') {
    params.set('speeds', speeds || 'blitz,rapid,classical');
    params.set('ratings', ratings || '1600,1800,2000,2200,2500');
  }
  const key = `${db}?${params}`;
  const cached = explorerCache.get(key);
  if (cached && Date.now() - cached.at < 3600_000) return cached.data;
  let lastError;
  for (const host of ['https://explorer.lichess.org', 'https://explorer.lichess.ovh']) {
    try {
      const res = await fetch(`${host}/${db === 'masters' ? 'masters' : 'lichess'}?${params}`, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
      });
      if (res.status === 401) return { error: 'bad-token' };
      if (res.status === 429) return { error: 'rate-limited' };
      if (!res.ok) {
        lastError = `explorer answered ${res.status}`;
        continue;
      }
      const data = await res.json();
      if (explorerCache.size > 2000) explorerCache.clear();
      explorerCache.set(key, { at: Date.now(), data });
      return data;
    } catch (e) {
      lastError = e.message;
    }
  }
  return { error: lastError || 'unavailable' };
}
