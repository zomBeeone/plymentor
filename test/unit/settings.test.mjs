// The board's preferences: their defaults, what is accepted, and what is kept for the next start.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openBackend, closeBackend } from './setup.mjs';
import { kvSet } from '../../app/js/backend/db.js';
import { loadSettings, updateSettings } from '../../app/js/backend/settings.js';

before(openBackend);
after(closeBackend);

test('uniform coordinate color: off unless turned on, and kept', () => {
  assert.equal(loadSettings().board.uniformCoords, false, 'new settings');
  kvSet('settings', { board: { theme: 'blue', coords: false } });
  assert.equal(loadSettings().board.uniformCoords, false, 'settings saved before the preference existed');
  for (const bad of ['true', 1, null]) {
    assert.equal(updateSettings({ board: { uniformCoords: bad } }).board.uniformCoords, false, JSON.stringify(bad));
  }
  updateSettings({ board: { uniformCoords: true } });
  const { board } = loadSettings();
  assert.deepEqual([board.uniformCoords, board.coords, board.theme], [true, false, 'blue']);
});
