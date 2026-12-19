const RETRYABLE_OPEN_GAMES_ERROR =
  /NoModificationAllowed|locked|access handle|An operation that depends on state cached in an interface object was made,? but the state had changed since it was read from disk/i;

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Returns whether a startup backend error is a transient OPFS/SQLite lock or stale interface-state error. */
export function isRetryableOpenGamesError(error) {
  return RETRYABLE_OPEN_GAMES_ERROR.test(`${error?.name || ''} ${error?.message || ''}`);
}

/** Opens the games backend, retrying transient lock or stale interface-state errors with stopBackend and a 500ms delay. */
export async function openGamesWithRetry({ userId, startBackend, stopBackend, sleep = defaultSleep, maxRetries = 8, delayMs = 500 }) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await startBackend(userId);
    } catch (e) {
      // the previous page's worker may still be closing the database files, or OPFS cached state may be stale
      if (!isRetryableOpenGamesError(e) || attempt >= maxRetries) throw e;
      await stopBackend();
      await sleep(delayMs);
    }
  }
}
