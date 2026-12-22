// Opt-in automatic import of newly published games for connected Lichess and Chess.com accounts.

export const AUTO_IMPORT_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const AUTO_IMPORT_CHECK_MS = 30 * 60 * 1000;

const defaultIsOnline = () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false);

export function isAutoImportDue(account, now = Date.now(), intervalMs = AUTO_IMPORT_INTERVAL_MS) {
  if (!account || !account.username) return false;
  if (!account.autoImport?.enabled) return false;
  const last = account.autoImport?.lastSyncAt;
  if (!Number.isFinite(last) || last <= 0) return true;
  return now - last >= intervalMs;
}

export function buildAutoImportRequest(provider, account) {
  if (provider === 'chesscom') {
    return { site: 'chesscom', username: account.username, months: 1 };
  }
  const last = account?.autoImport?.lastSyncAt;
  if (Number.isFinite(last) && last > 0) {
    return { site: 'lichess', username: account.username, max: 1000, since: last };
  }
  return { site: 'lichess', username: account.username, max: 50 };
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
    try {
      const req = buildAutoImportRequest(provider, account);
      const res = await postImpl('/api/games/import-online', req);
      const syncedAt = Date.now();
      const syncRes = await postImpl('/api/accounts/auto-import/sync', { provider, syncedAt });
      if (syncRes?.settings) onSettings?.(syncRes.settings);
      if (res?.imported > 0) onGamesChanged?.(res);
      onStatus?.(provider, {
        state: 'ok',
        imported: Number(res?.imported) || 0,
        duplicates: Number(res?.duplicates) || 0,
        at: syncedAt,
      });
    } catch (err) {
      onStatus?.(provider, {
        state: 'error',
        message: err?.message || 'Auto-import failed',
        at: Date.now(),
      });
    }
  }
}
