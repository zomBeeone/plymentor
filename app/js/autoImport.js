// Opt-in automatic import of newly published games for connected Lichess and Chess.com accounts.

export const AUTO_IMPORT_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const AUTO_IMPORT_CHECK_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// Lichess's `since` is when a game began, not when it ended: a game still going on at the last sync would never come.
// So each sync looks back further (games already in the library are skipped): a day, and half a year for
// correspondence games, which are few and take weeks.
export const LICHESS_LOOKBACK_MS = DAY_MS;
export const LICHESS_CORRESPONDENCE_LOOKBACK_MS = 180 * DAY_MS;

const defaultIsOnline = () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false);

export function isAutoImportDue(account, now = Date.now(), intervalMs = AUTO_IMPORT_INTERVAL_MS) {
  if (!account || !account.username) return false;
  if (!account.autoImport?.enabled) return false;
  const last = account.autoImport?.lastSyncAt;
  if (!Number.isFinite(last) || last <= 0) return true;
  return now - last >= intervalMs;
}

/** The downloads of one sync, one after the other. auto: into the account's collection, not a new one each time. */
export function buildAutoImportRequests(provider, account) {
  const last = account?.autoImport?.lastSyncAt;
  const synced = Number.isFinite(last) && last > 0;
  const base = { site: provider, username: account.username, auto: true };
  if (provider === 'chesscom') return [synced ? { ...base, since: last } : { ...base, months: 1 }]; // (every month since then)
  if (!synced) return [{ ...base, max: 50 }];
  return [
    { ...base, max: 1000, since: Math.max(1, last - LICHESS_LOOKBACK_MS) },
    { ...base, max: 1000, since: Math.max(1, last - LICHESS_CORRESPONDENCE_LOOKBACK_MS), perfType: 'correspondence' },
  ];
}

export async function runAutoImportCycle({
  settings,
  postImpl,
  now = Date.now(),
  isOnline = defaultIsOnline,
  onSettings,
  onGamesChanged,
  onStatus,
  force = false,
}) {
  const accounts = settings?.accounts || {};
  if (!isOnline()) {
    for (const provider of ['lichess', 'chesscom']) {
      if (accounts[provider]?.autoImport?.enabled) {
        onStatus?.(provider, { state: 'offline', message: 'Offline — auto-import paused until back online', at: now });
      }
    }
    return;
  }

  for (const provider of ['lichess', 'chesscom']) {
    const account = accounts[provider];
    if (!account?.username || !account.autoImport?.enabled) continue;
    if (!force && !isAutoImportDue(account, now)) continue;
    onStatus?.(provider, { state: 'syncing', at: now });
    const syncedAt = Date.now(); // (before the download: a game that ends during it comes with the next sync)
    const total = { imported: 0, duplicates: 0 };
    try {
      for (const req of buildAutoImportRequests(provider, account)) {
        const res = await postImpl('/api/games/import-online', req);
        total.imported += Number(res?.imported) || 0;
        total.duplicates += Number(res?.duplicates) || 0;
      }
      const syncRes = await postImpl('/api/accounts/auto-import/sync', { provider, username: account.username, syncedAt });
      if (syncRes?.settings) onSettings?.(syncRes.settings);
      if (total.imported) onGamesChanged?.(total);
      onStatus?.(provider, { state: 'ok', ...total, at: syncedAt });
    } catch (err) {
      if (total.imported) onGamesChanged?.(total); // (the first download came, the second did not)
      onStatus?.(provider, {
        state: 'error',
        message: err?.message || 'Auto-import failed',
        at: Date.now(),
      });
    }
  }
}
