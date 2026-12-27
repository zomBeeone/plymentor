import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRetryableOpenGamesError, openGamesWithRetry } from '../../app/js/openGames.js';

const STALE_STATE_MESSAGE =
  'An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.';

test('isRetryableOpenGamesError matches existing lock/access-handle errors and the exact stale interface-state DOMException', () => {
  assert.equal(
    isRetryableOpenGamesError(Object.assign(new Error('NoModificationAllowedError'), { name: 'NoModificationAllowedError' })),
    true,
  );
  assert.equal(isRetryableOpenGamesError(new Error('database is locked')), true);
  assert.equal(isRetryableOpenGamesError(new Error('could not create access handle')), true);
  assert.equal(
    isRetryableOpenGamesError(Object.assign(new Error(STALE_STATE_MESSAGE), { name: 'InvalidStateError' })),
    true,
  );
  assert.equal(isRetryableOpenGamesError(new Error('Some unrelated failure')), false);
  assert.equal(
    isRetryableOpenGamesError(Object.assign(new Error('Different invalid state'), { name: 'InvalidStateError' })),
    false,
  );
});

test('openGamesWithRetry retries on the stale interface-state DOMException with stopBackend and 500ms delay', async () => {
  const events = [];
  let calls = 0;
  const result = await openGamesWithRetry({
    userId: 'local',
    startBackend: async userId => {
      events.push(['start', userId]);
      calls++;
      if (calls === 1) {
        throw Object.assign(new Error(STALE_STATE_MESSAGE), { name: 'InvalidStateError' });
      }
      return { storage: { persistent: true } };
    },
    stopBackend: async () => {
      events.push(['stop']);
    },
    sleep: async ms => {
      events.push(['sleep', ms]);
    },
  });

  assert.deepEqual(result, { storage: { persistent: true } });
  assert.deepEqual(events, [
    ['start', 'local'],
    ['stop'],
    ['sleep', 500],
    ['start', 'local'],
  ]);
});

test('openGamesWithRetry stops after 8 retries and does not retry unrelated errors', async () => {
  let retryCalls = 0;
  await assert.rejects(
    () =>
      openGamesWithRetry({
        userId: 'local',
        startBackend: async () => {
          retryCalls++;
          throw Object.assign(new Error(STALE_STATE_MESSAGE), { name: 'InvalidStateError' });
        },
        stopBackend: async () => {},
        sleep: async () => {},
      }),
    err => err.message === STALE_STATE_MESSAGE,
  );
  assert.equal(retryCalls, 9);

  let nonRetryCalls = 0;
  let stopped = false;
  await assert.rejects(
    () =>
      openGamesWithRetry({
        userId: 'local',
        startBackend: async () => {
          nonRetryCalls++;
          throw new Error('Fatal startup error');
        },
        stopBackend: async () => {
          stopped = true;
        },
        sleep: async () => {},
      }),
    /Fatal startup error/,
  );
  assert.equal(nonRetryCalls, 1);
  assert.equal(stopped, false);
});
