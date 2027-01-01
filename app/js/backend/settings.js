// The student's app settings: kept in their games database (on their computer), one set per profile.
// The coach's own settings (which coach, model, start-up prompt) and its notes are kept by the main process instead.
import { kvGet, kvSet } from './db.js';

export const BATCH_PRESETS = {
  fast: { label: 'Fast', nodes: 150_000 },
  standard: { label: 'Standard', nodes: 400_000 },
  deep: { label: 'Deep', nodes: 1_200_000 },
};

export const VOICE_ENGINES = ['natural', 'browser']; // natural: Kokoro in the window; browser: the system's voices (Web Speech)
export const NATURAL_VOICES = {
  af_heart: 'Heart — American English, female',
  af_bella: 'Bella — American English, female',
  af_nicole: 'Nicole — American English, female, soft',
  am_michael: 'Michael — American English, male',
  am_fenrir: 'Fenrir — American English, male',
  am_puck: 'Puck — American English, male',
  bf_emma: 'Emma — British English, female',
  bm_george: 'George — British English, male',
  bm_fable: 'Fable — British English, male',
};

export const cpuThreads = () => Math.max(1, Math.min(32, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4));

function defaults() {
  const cores = cpuThreads();
  return {
    // naturalDownloaded: the natural voice's model is in the window's cache (set by the page after the download)
    voice: { enabled: false, engine: 'natural', naturalVoice: 'af_heart', browserVoice: '', rate: 1, naturalDownloaded: false },
    language: 'English',
    autoComment: 'off', // off | mistakes | all (the coach's comments on moves played on the analysis board)
    profile: { name: '', usernames: [], rating: '', goals: '' },
    engine: {
      liveThreads: Math.max(1, Math.min(8, Math.floor(cores / 2))),
      liveHash: 64,
      liveMultiPv: 3,
      liveMaxSeconds: 60,
      agentThreads: Math.max(1, Math.min(4, Math.floor(cores / 4))),
      agentHash: 32,
      // the batch analysis: most of the computer (its positions are searched to a number of nodes, one per worker:
      // more workers, sooner done — the student, or their coach, is waiting for it)
      batchWorkers: Math.max(1, Math.min(8, cores - 2)),
      batchThreads: 1,
      batchHash: 16,
      batchPreset: 'standard',
      // Maia, the human-like engine (its network, while it predicts a position: a twentieth of a second or so)
      maiaThreads: Math.max(1, Math.min(4, Math.floor(cores / 4))),
    },
    board: { theme: 'brown', pieces: 'cburnett', sound: true, coords: true, uniformCoords: false, bestArrow: true, evalBar: true },
    accounts: { lichess: null, chesscom: null },
    accountDrafts: { lichess: '', chesscom: '' },
    lichessToken: '',
  };
}

let settings = null;

function merge(base, over) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) out[k] = merge(base[k], v);
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

const int = (v, lo, hi, dflt) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
};
const text = (v, max) => String(v ?? '').slice(0, max);

export const ACCOUNT_LIMITS = {
  maxRatings: 12,
  maxHistorySeries: 10,
  maxHistoryPoints: 200,
};

function normalizeRatingEntry(r) {
  if (!r || typeof r !== 'object') return null;
  const perf = text(r.perf, 30).trim();
  const rating = int(r.rating, 0, 4000, -1);
  if (!perf || rating < 0) return null;
  const out = { perf, rating, games: int(r.games, 0, 10_000_000, 0) };
  if (r.best !== undefined && r.best !== null) {
    const best = int(r.best, 0, 4000, -1);
    if (best >= 0) out.best = best;
  }
  if (r.rd !== undefined && r.rd !== null) {
    const rd = int(r.rd, 0, 1000, -1);
    if (rd >= 0) out.rd = rd;
  }
  if (r.prov !== undefined) out.prov = !!r.prov;
  if (r.win !== undefined) out.win = int(r.win, 0, 10_000_000, 0);
  if (r.loss !== undefined) out.loss = int(r.loss, 0, 10_000_000, 0);
  if (r.draw !== undefined) out.draw = int(r.draw, 0, 10_000_000, 0);
  return out;
}

function normalizeHistorySeries(s) {
  if (!s || typeof s !== 'object') return null;
  const perf = text(s.perf, 30).trim();
  if (!perf || !Array.isArray(s.points)) return null;
  const points = [];
  for (const pt of s.points) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const date = text(pt[0], 16).trim();
    const rating = int(pt[1], 0, 4000, -1);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || rating < 0) continue;
    points.push([date, rating]);
  }
  return { perf, points: points.slice(-ACCOUNT_LIMITS.maxHistoryPoints) };
}

export function normalizeAccount(provider, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawName = text(raw.username, 40).trim();
  const username = provider === 'chesscom' ? rawName.toLowerCase() : rawName;
  if (!/^[\w-]{2,30}$/.test(username)) return null;
  const url = text(raw.url, 120).trim();
  const safeUrl = /^https:\/\/(lichess\.org|www\.chess\.com|api\.chess\.com)\//.test(url) ? url : '';
  const fetchedAt = int(raw.fetchedAt, 0, 9_999_999_999_999, 0);
  const ratings = Array.isArray(raw.ratings) ? raw.ratings.map(normalizeRatingEntry).filter(Boolean).slice(0, ACCOUNT_LIMITS.maxRatings) : [];
  const ratingHistory =
    provider === 'lichess' && Array.isArray(raw.ratingHistory)
      ? raw.ratingHistory.map(normalizeHistorySeries).filter(Boolean).slice(0, ACCOUNT_LIMITS.maxHistorySeries)
      : [];
  const rawAuto = raw.autoImport && typeof raw.autoImport === 'object' ? raw.autoImport : {};
  const rawSyncAt = Number(rawAuto.lastSyncAt);
  const lastSyncAt = Number.isFinite(rawSyncAt) && rawSyncAt > 0 ? Math.min(Math.round(rawSyncAt), 9_999_999_999_999) : null;
  const out = {
    provider,
    username,
    url: safeUrl,
    title: text(raw.title, 16).trim(),
    country: text(raw.country, 40).trim(),
    fetchedAt,
    ratings,
    ratingHistory,
    historySupported: provider === 'lichess',
    historyNote: text(raw.historyNote, 240).trim(),
    addedUsername: raw.addedUsername === true, // connecting put the name into profile.usernames (disconnecting takes it out)
    autoImport: {
      enabled: rawAuto.enabled === true,
      lastSyncAt,
    },
  };
  if (raw.gamesTotal !== undefined && raw.gamesTotal !== null) out.gamesTotal = int(raw.gamesTotal, 0, 10_000_000, 0);
  if (raw.createdAt !== undefined && raw.createdAt !== null) out.createdAt = int(raw.createdAt, 0, 9_999_999_999_999, 0);
  if (raw.lastOnline !== undefined && raw.lastOnline !== null) out.lastOnline = int(raw.lastOnline, 0, 9_999_999_999_999, 0);
  return out;
}

/** Repairs values that are not valid (an older app version, a crafted request). Only known keys are kept. */
function normalize(s) {
  const d = defaults();
  const cores = cpuThreads();
  const usernames = Array.isArray(s.profile?.usernames)
    ? s.profile.usernames
    : String(s.profile?.usernames ?? '')
        .split(',')
        .map(x => x.trim());
  return {
    voice: {
      enabled: !!s.voice?.enabled,
      engine: VOICE_ENGINES.includes(s.voice?.engine) ? s.voice.engine : d.voice.engine,
      naturalVoice: Object.hasOwn(NATURAL_VOICES, s.voice?.naturalVoice) ? s.voice.naturalVoice : d.voice.naturalVoice,
      browserVoice: text(s.voice?.browserVoice, 200),
      rate: Math.max(0.7, Math.min(1.4, Number(s.voice?.rate) || 1)),
      naturalDownloaded: !!s.voice?.naturalDownloaded,
    },
    language: text(s.language, 40).trim() || 'English',
    autoComment: ['off', 'mistakes', 'all'].includes(s.autoComment) ? s.autoComment : d.autoComment,
    profile: {
      name: text(s.profile?.name, 80),
      usernames: [...new Set(usernames.map(x => text(x, 40).trim()).filter(Boolean))].slice(0, 20),
      rating: text(s.profile?.rating, 60),
      goals: text(s.profile?.goals, 1000),
    },
    engine: {
      liveThreads: int(s.engine?.liveThreads, 1, cores, d.engine.liveThreads),
      liveHash: int(s.engine?.liveHash, 1, 512, d.engine.liveHash),
      liveMultiPv: int(s.engine?.liveMultiPv, 1, 5, d.engine.liveMultiPv),
      liveMaxSeconds: int(s.engine?.liveMaxSeconds, 5, 600, d.engine.liveMaxSeconds),
      agentThreads: int(s.engine?.agentThreads, 1, cores, d.engine.agentThreads),
      agentHash: int(s.engine?.agentHash, 1, 512, d.engine.agentHash),
      batchWorkers: int(s.engine?.batchWorkers, 1, 8, d.engine.batchWorkers),
      batchThreads: int(s.engine?.batchThreads, 1, cores, d.engine.batchThreads),
      batchHash: int(s.engine?.batchHash, 1, 256, d.engine.batchHash),
      batchPreset: Object.hasOwn(BATCH_PRESETS, s.engine?.batchPreset) ? s.engine.batchPreset : d.engine.batchPreset,
      maiaThreads: int(s.engine?.maiaThreads, 1, Math.min(cores, 8), d.engine.maiaThreads),
    },
    board: {
      theme: text(s.board?.theme, 40) || d.board.theme,
      pieces: text(s.board?.pieces, 40) || d.board.pieces,
      sound: s.board?.sound !== false,
      coords: s.board?.coords !== false,
      uniformCoords: s.board?.uniformCoords === true,
      bestArrow: s.board?.bestArrow !== false,
      evalBar: s.board?.evalBar !== false,
    },
    accounts: {
      lichess: normalizeAccount('lichess', s.accounts?.lichess),
      chesscom: normalizeAccount('chesscom', s.accounts?.chesscom),
    },
    accountDrafts: {
      lichess: text(s.accountDrafts?.lichess, 100).trim(),
      chesscom: text(s.accountDrafts?.chesscom, 100).trim(),
    },
    lichessToken: text(s.lichessToken, 200).trim(),
  };
}

export function loadSettings() {
  const stored = kvGet('settings', {});
  settings = normalize(merge(defaults(), stored));
  // (1.0.1: the batch analysis got more workers. Settings still at the number before — never changed — take the
  // new one, once.)
  if (kvGet('engineDefaults', 1) < 2) {
    const cores = cpuThreads();
    if (stored.engine?.batchWorkers === Math.max(1, Math.min(4, Math.floor(cores / 4)))) {
      settings = normalize(merge(settings, { engine: { batchWorkers: defaults().engine.batchWorkers } }));
      kvSet('settings', settings);
    }
    kvSet('engineDefaults', 2);
  }
  return settings;
}

export function getSettings() {
  return settings || loadSettings();
}

export function updateSettings(patch) {
  settings = normalize(merge(getSettings(), patch && typeof patch === 'object' ? patch : {}));
  kvSet('settings', settings);
  return settings;
}

/** Settings as sent to the page: the Lichess token is replaced by a flag. */
export function publicSettings() {
  const { lichessToken, ...rest } = getSettings();
  return { ...rest, lichessTokenSet: !!lichessToken, batchPresets: BATCH_PRESETS, naturalVoices: NATURAL_VOICES, cpuThreads: cpuThreads() };
}
