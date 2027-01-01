// End-to-end test of the Plymentor desktop app: starts the real app (Electron) with a DevTools port and drives its
// window — the games database, Stockfish, import, batch analysis, the board, a training game, reports, openings,
// the coach (a fake coach program, no subscription used) through the real MCP server, a game database added by the
// student (a small Scid 5 database; PLYMENTOR_PICK_FILE stands in for the file dialog), Settings (no 1.x import and no
// Lichess token any more), backup and restore, closing cleanly, starting again with the same data (and the database
// still added), one running copy, and
// updates from a stand-in for GitHub on 127.0.0.1 (fake-github.mjs, a release signed with the test's own key): up to
// date, a release with another key refused, then an update downloaded — only its changed parts — and handed over to the
// installer when the student says so (the installer itself is not run: the app writes what it would start); and the
// first start after an update, while the installer is still finishing (a program running from its folder).
//
// Run: npm run build && npm run test:e2e            (the app from build/, with the Electron of node_modules)
//      E2E_EXE=release\win-unpacked\Plymentor.exe npm run test:e2e   (a packaged app; the portable .exe works too)
//      E2E_VOICE=1 also downloads and tests the natural voice (~90 MB); E2E_ONLINE=1 downloads games from Lichess.
// Everything happens in test/.tmp (PLYMENTOR_HOME, and PLYMENTOR_LEGACY_HOME for the Chess Coach 1.x data): your own
// data is never touched.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, readFileSync, readdirSync, existsSync, writeFileSync, copyFileSync, statSync } from 'node:fs';
import { basename, join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { buildBlockMap } from 'app-builder-lib/out/targets/blockmap/blockmap.js';
import { App, sleep } from './cdp.mjs';
import { startFakeGitHub } from './fake-github.mjs';
import { makeEpub, makePdf, makeScannedPdf } from './make-books.mjs';
import { extract7z } from '../../desktop/gigabase/sevenzip.js';
import { hashFile, portableName, setupName, signRelease } from '../../desktop/update-manifest.js';
import { APP_VERSION, LOCAL_PROFILE_ID } from '../../shared/protocol.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TMP = join(ROOT, 'test', '.tmp');
const HOME = join(TMP, 'e2e-home');
const LEGACY = join(TMP, 'e2e-legacy'); // where Chess Coach 1.x kept its data
const DOWNLOADS = join(TMP, 'e2e-downloads');
const SCID = join(TMP, 'e2e-scid'); // a game database the student downloaded and unpacked themselves
const fixture = readFileSync(join(ROOT, 'test', 'fixtures', 'games.pgn'), 'utf8');
const EXE = process.env.E2E_EXE ? join(ROOT, process.env.E2E_EXE) : join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
// (the window keeps drawing when other windows cover it: the steps through a game's moves go with the screen's frames)
const VISIBLE = ['--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'];
const ARGS = process.env.E2E_EXE ? VISIBLE : [ROOT, ...VISIBLE];
const ENV = {
  PLYMENTOR_HOME: HOME,
  PLYMENTOR_LEGACY_HOME: LEGACY,
  PLYMENTOR_CLAUDE_PATH: join(ROOT, 'test', 'e2e', 'fake-cli.mjs'), // the fake coach (a script: runs on this Node.js)
  PLYMENTOR_DOWNLOAD_DIR: DOWNLOADS,
  PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
};

let failures = 0;
let passes = 0;
let app = null;
const apps = [];
let updates = null;

function log(...a) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
}

async function step(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passes++;
    log(`✔ ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  } catch (e) {
    failures++;
    log(`✖ ${name}: ${e.message}`);
    await app?.page?.screenshot(join(TMP, `fail-${failures}.png`)).catch(() => {});
    if (process.env.E2E_STOP_ON_FAIL) throw e;
  }
}

const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

async function launch(more = {}) {
  const a = await App.launch({ exe: EXE, args: ARGS, env: ENV, ...more });
  apps.push(a);
  return a;
}

/** The running processes of the Stockfish program the app ships (in build/ or in the packaged app), by their path. */
function stockfishProcesses() {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter "Name='stockfish.exe'" | ForEach-Object { $_.ExecutablePath }`], { encoding: 'utf8' });
  // (this repository's only: the owner's own Plymentor may be open meanwhile)
  return out.split(/\r?\n/).filter(p => /[\\/]build[\\/]desktop[\\/]stockfish[\\/]stockfish\.exe$/i.test(p) && p.split(/[\\/]/).includes(basename(ROOT)));
}

/** The coach's terminal in its panel and its voice off, however a step in the chat view ended: the steps after it need them. */
async function terminalAgain(page) {
  await page.eval(`(() => { document.querySelector('.term-coach .voice-toggle[aria-pressed="true"]')?.click(); [...document.querySelectorAll('.coach-mode-toggle button')].find(b => b.textContent.trim() === 'CLI')?.click(); return true; })()`);
  await page.waitFor(`document.querySelector('.term-coach .term-wrap')`, { timeout: 5000, what: 'the terminal again' });
}

const appReady = page => page.waitFor(`document.querySelector('.topbar .nav') ? true : false`, { timeout: 60000, what: 'the app' });
const go = (page, hash) => page.eval(`(location.hash = ${JSON.stringify(hash)}, true)`);

/** The rank numbers stand on the board's left, 2px in, each in the colour made for its square (a1 is dark). */
async function checkRankLabels(page, board, what) {
  const { left, black, labels } = await page.eval(`(() => {
    const wrap = document.querySelector('${board}'), ranks = wrap.querySelector('coords.ranks');
    return {
      left: Math.round(ranks.getBoundingClientRect().left - wrap.getBoundingClientRect().left),
      black: wrap.classList.contains('orientation-black'),
      labels: [...ranks.children].map(c => [Number(c.textContent), c.className]),
    };
  })()`);
  // (on the left: the a-file with White at the bottom, its odd ranks dark; the h-file with Black, its even ranks dark)
  const wrong = labels.filter(([rank, cls]) => cls !== ((rank % 2 === 1) !== black ? 'coord-dark' : 'coord-light')).map(([rank]) => rank);
  assert(labels.length === 8 && !wrong.length && left === 2, `${what}: ranks ${wrong} in the other squares’ colour, ${left}px from the left`);
}
const text = (page, sel) => page.eval(`[...document.querySelectorAll(${JSON.stringify(sel)})].map(e => e.innerText).join('\\n')`);
const pills = page => text(page, '.status-pills .pill');
const term = page => page.eval(`document.querySelector('.xterm-rows')?.innerText || ''`);
const gameRows = page => page.eval(`document.querySelectorAll('table.data tbody tr').length`);
// Types into the coach's terminal (in the coach panel on the screen), as the student would — input events of the page,
// not key presses: those only arrive while the test window has the keyboard focus.
const ask = (page, text) =>
  page.eval(`(t => { t.focus(); for (const data of [${JSON.stringify(text)}, '\\r']) t.dispatchEvent(new InputEvent('input', { data, inputType: 'insertText', bubbles: true })); return true; })([...document.querySelectorAll('.xterm-helper-textarea')].find(t => t.offsetParent))`);

/** Drags a resize handle with the real mouse. */
async function drag(page, selector, dx, dy = 0) {
  const r = await page.eval(`(b => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 }))(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', buttons: 1, clickCount: 1 });
  for (let i = 1; i <= 6; i++) {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x + (dx * i) / 6, y: r.y + (dy * i) / 6, button: 'left', buttons: 1 });
    await sleep(25);
  }
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x + dx, y: r.y + dy, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(150);
}

/** Holds an arrow key down for `ms` with real key events (the first press only: the app does not use the repeats). */
async function holdKey(page, key, ms) {
  const vk = { ArrowLeft: 37, ArrowRight: 39 }[key];
  const event = { key, code: key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
  await sleep(ms);
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
}

/**
 * Plays a Learn to its end, as a student would: a move shown by its arrow is played and remembered; in an in-between, the
 * move remembered for the position (the other of two is answered with its arrow). Returns what the pop-ups said.
 */
async function learnToTheEnd(page, side, timeout = 120000) {
  const known = new Map();
  const pops = new Set();
  let last = null;
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const s = await page.eval(`(() => {
      const wrap = document.querySelector('.board-area .cg-wrap');
      const pieces = [...wrap.querySelectorAll('cg-board piece:not(.fading)')];
      const last = [...wrap.querySelectorAll('square.last-move')].map(e => e.cgKey);
      const moved = pieces.find(p => last.includes(p.cgKey));
      return {
        feedback: document.querySelector('.feedback')?.innerText || '',
        arrows: [...wrap.querySelectorAll('svg g[cgHash]')].map(g => g.getAttribute('cgHash')),
        mover: moved ? (moved.classList.contains('white') ? 'white' : 'black') : 'white-next',
        // (each piece and its square: a piece on its way has another class)
        board: pieces.map(p => p.cgKey + [...p.classList].filter(c => /^(white|black|pawn|knight|bishop|rook|queen|king)$/.test(c)).sort()).sort().join(),
        moving: !!wrap.querySelector('piece.anim, piece.dragging'),
        pop: document.querySelector('.learned-pop')?.innerText || '',
      };
    })()`);
    last = s;
    if (s.pop) pops.add(s.pop.replace(/\s+/g, ' '));
    if (/is learned\. Drill them/.test(s.feedback)) return [...pops];
    const mine = side === 'black' ? s.mover === 'white' : s.mover === 'black' || s.mover === 'white-next';
    const arrow = s.arrows.map(h => /,([a-h][1-8]),([a-h][1-8]),/.exec(h)).find(Boolean);
    const move = arrow ? [arrow[1], arrow[2]] : known.get(s.board);
    if (mine && move && !s.moving && !/Line gone through|Line learned|from memory\.$|comes again|still know/.test(s.feedback)) {
      if (arrow) known.set(s.board, move);
      await page.clickSquare('.board-area .cg-wrap', move[0], side);
      await page.clickSquare('.board-area .cg-wrap', move[1], side);
    }
    await sleep(120);
  }
  throw new Error(`the Learn did not end: ${JSON.stringify({ ...last, board: undefined })}`);
}

/** The test's game database as the student would have it after unpacking a download: Test_Base.si5/.sn5/.sg5. */
function makeScidDatabase() {
  rmSync(SCID, { recursive: true, force: true });
  mkdirSync(SCID, { recursive: true });
  extract7z(join(ROOT, 'test', 'fixtures', 'gigabase', 'test-db.7z'), f => (f.dir ? null : join(SCID, f.name.split('/').pop())));
  return join(SCID, 'Test_Base.si5');
}

const PORTABLE = /portable\.exe$/i.test(process.env.E2E_EXE || '');
const NEXT = APP_VERSION.replace(/\d+$/, n => String(Number(n) + 1)); // the test's update
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');

/**
 * The test's updates: a release key of its own, a stand-in for GitHub where this version is the newest, the
 * "installers" of this version and of the next (3 MB; the next one has 40 kB changed and 20 kB more) with their
 * blockmaps — this version's is where the installer leaves a copy of itself, for differential downloads —, and the
 * next portable .exe. publish(key) makes the next version the newest release, signed with key.
 */
async function setUpUpdates() {
  const keys = [0, 1].map(() => generateKeyPairSync('ed25519'));
  const github = await startFakeGitHub();
  ENV.PLYMENTOR_UPDATE_URL = github.url;
  ENV.PLYMENTOR_UPDATE_KEY = keys[0].publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  if (!PORTABLE) ENV.PLYMENTOR_UPDATE_MODE = 'installed'; // (the portable .exe is portable by itself)
  const dir = join(TMP, 'e2e-release');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const files = { old: join(dir, setupName(APP_VERSION)), setup: join(dir, setupName(NEXT)), portable: join(dir, portableName(NEXT)) };
  const old = randomBytes(3 << 20);
  writeFileSync(files.old, old);
  writeFileSync(files.setup, Buffer.concat([old.subarray(0, 1 << 20), randomBytes(40 << 10), old.subarray((1 << 20) + (40 << 10)), randomBytes(20 << 10)]));
  writeFileSync(files.portable, randomBytes(2 << 20));
  for (const f of [files.old, files.setup]) await buildBlockMap(f, 'gzip', `${f}.blockmap`);
  const cache = join(HOME, 'update-cache', 'plymentor-updater');
  mkdirSync(cache, { recursive: true });
  copyFileSync(files.old, join(cache, 'installer.exe'));
  const current = await hashFile(files.old);
  github.release(APP_VERSION, {
    'latest.yml': JSON.stringify({ version: APP_VERSION, files: [{ url: setupName(APP_VERSION), ...current }], path: setupName(APP_VERSION), sha512: current.sha512 }),
    [`${setupName(APP_VERSION)}.blockmap`]: readFileSync(`${files.old}.blockmap`),
  });
  const publish = async key => {
    const [setup, portable] = await Promise.all([hashFile(files.setup), hashFile(files.portable)]);
    const notes = `${NEXT} — 2026-10-23 — the test's update\n\n- **New:** something better.`;
    const latest = { version: NEXT, files: [{ url: setupName(NEXT), ...setup }], path: setupName(NEXT), sha512: setup.sha512, releaseDate: new Date().toISOString(), plymentor: signRelease({ version: NEXT, date: '2026-10-23', notes, setup, portable }, key) };
    github.release(NEXT, {
      'latest.yml': JSON.stringify(latest),
      [setupName(NEXT)]: readFileSync(files.setup),
      [`${setupName(NEXT)}.blockmap`]: readFileSync(`${files.setup}.blockmap`),
      [portableName(NEXT)]: readFileSync(files.portable),
    });
  };
  return { github, files, publish, key: keys[0].privateKey.export({ type: 'pkcs8', format: 'pem' }), otherKey: keys[1].privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

/** A Chess Coach 1.x database (two games) in the test's old data folder: Settings no longer offers to import it. */
function makeV1Data() {
  mkdirSync(join(LEGACY, 'data'), { recursive: true });
  const db = new DatabaseSync(join(LEGACY, 'data', 'coach.db'));
  db.exec(`
    CREATE TABLE collections (id INTEGER PRIMARY KEY, name TEXT NOT NULL, source TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE games (id INTEGER PRIMARY KEY, collection_id INTEGER, hash TEXT UNIQUE, white TEXT, black TEXT, white_elo INTEGER, black_elo INTEGER,
      result TEXT, date TEXT, event TEXT, site TEXT, round TEXT, eco TEXT, opening TEXT, time_control TEXT, termination TEXT, start_fen TEXT,
      ply_count INTEGER NOT NULL DEFAULT 0, moves TEXT NOT NULL DEFAULT '', sans TEXT NOT NULL DEFAULT '', clocks TEXT, pgn TEXT, headers TEXT, created_at INTEGER NOT NULL);
  `);
  db.prepare('INSERT INTO collections (id, name, source, created_at) VALUES (1, ?, ?, ?)').run('My 1.x games', 'file', 1700000000000);
  for (const [i, moves, sans] of [
    [1, 'e2e4 c7c5 g1f3', 'e4 c5 Nf3'],
    [2, 'd2d4 g8f6 c2c4', 'd4 Nf6 c4'],
  ]) {
    const hash = createHash('sha1').update(`old${i}|x|2025.01.0${i}|1-0||${moves}`).digest('hex');
    db.prepare('INSERT INTO games (id, collection_id, hash, white, black, result, date, ply_count, moves, sans, created_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(i, hash, `old${i}`, 'x', '1-0', `2025.01.0${i}`, 3, moves, sans, 1700000000000);
  }
  db.close();
}

// ---------------------------------------------------------------------------------------------

async function main() {
  rmSync(HOME, { recursive: true, force: true });
  rmSync(LEGACY, { recursive: true, force: true });
  rmSync(DOWNLOADS, { recursive: true, force: true });
  mkdirSync(DOWNLOADS, { recursive: true });
  makeV1Data();
  ENV.PLYMENTOR_PICK_FILE = makeScidDatabase(); // the file "chosen" when the student adds a database
  updates = await setUpUpdates();
  const { makeGames } = await import('../unit/scid-fixtures.mjs');
  const dbGames = makeGames(1);
  if (!process.env.E2E_EXE && !existsSync(join(ROOT, 'build', 'desktop', 'main.mjs'))) throw new Error('Build first: npm run build');
  log(`Starting ${process.env.E2E_EXE || 'the app from build/'} with its data in ${HOME}`);

  app = await launch();
  let page = app.page;

  await step('the app opens in its own window: games database, isolation, Stockfish 19 — the program, with its full network', async () => {
    await appReady(page);
    const env = await page.eval(`({ origin: location.origin, isolated: crossOriginIsolated, desktop: !!window.plymentor, node: typeof require, title: document.title, brand: document.querySelector('.topbar .brand')?.innerText })`);
    assert(env.origin === 'app://plymentor' && env.isolated && env.desktop, JSON.stringify(env));
    assert(env.title === 'Plymentor' && env.brand === 'Plymentor', `the name: ${env.title} / ${env.brand}`);
    assert(env.node === 'undefined', 'the window has no Node.js');
    const p = await page.waitFor(`(t => /Stockfish/.test(t) && t)([...document.querySelectorAll('.status-pills .pill')].map(e => e.innerText).join(' | '))`, { timeout: 60000, what: 'the engine pill' });
    assert(/Stockfish 19(?! Lite)/.test(p) && !/WASM/i.test(p), p);
    const title = await page.eval(`[...document.querySelectorAll('.status-pills .pill')].find(e => /Stockfish/.test(e.innerText)).title`);
    assert(/official Stockfish program with its full neural network, multi-threaded/.test(title), title);
    const running = stockfishProcesses();
    assert(running.length >= 1, `the program runs: ${running.join(', ') || 'none'}`);
  });

  await step('the coach starts and greets through the tools (fake coach, real MCP server)', async () => {
    await page.waitFor(`/Claude Code: (ready|working|starting)/.test(document.querySelector('.status-pills').innerText)`, { timeout: 30000, what: 'the coach pill' });
    await page.waitFor(`/Greeting done/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 60000, what: 'the greeting in the terminal' });
    const t = await term(page);
    assert(/board: Active screen: Board/.test(t), 'get_board_state ran in the window');
    assert(/analysis: 1\) /.test(t), 'analyze_position ran with Stockfish');
    assert(/memory saved: Saved/.test(t), 'notes saved by the coach host');
    assert(/set_board: Shown on the student's board/.test(t), 'set_board');
    await page.waitFor(`/The Najdorf/.test(document.querySelector('.board-caption')?.innerText || '')`, { what: 'the position shown on the board' });
    const mem = readFileSync(join(HOME, 'users', LOCAL_PROFILE_ID, 'coach-memory.md'), 'utf8');
    assert(/Najdorf/.test(mem), 'the notes are in the data folder');
  });

  await step('the chat view: formatted replies, the way to the terminal when none came, and back', async () => {
    try {
      const mode = label => page.click('.coach-mode-toggle button', label);
      const write = async line => {
        await page.waitFor(`(t => t && !t.disabled)(document.querySelector('.harness-compose textarea'))`, { what: 'the message box' });
        await page.eval(`(t => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, ${JSON.stringify(line)}); t.dispatchEvent(new Event('input', { bubbles: true })); return true; })(document.querySelector('.harness-compose textarea'))`);
        await sleep(200);
        await page.eval(`document.querySelector('.harness-compose textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
      };
      assert(await page.eval(`!document.querySelector('.harness-wrap') && !!document.querySelector('.term-wrap')`), 'the terminal is the default');
      await mode('Chat');
      await write('Please answer in the chat');
      await page.waitFor(`document.querySelector('.msg.coach .md strong')?.innerText === '1. e4'`, { timeout: 15000, what: 'the formatted reply' });
      await page.waitFor(`document.querySelectorAll('.msg.coach .diagram cg-board piece').length === 32`, { what: 'the diagram' });
      assert((await text(page, '.msg.coach .diagram .cap')) === 'After 1. e4', 'the diagram’s caption');
      assert((await text(page, '.msg.user')) === 'Please answer in the chat', 'the student’s words, without the app’s notice');
      await page.screenshot(join(TMP, 'chat-view.png')).catch(() => {});
      await write('Forget the chat once');
      await page.waitFor(`/answered in the terminal/.test(document.querySelector('.coach-fallback-banner')?.innerText || '')`, { timeout: 20000, what: 'the way to the terminal' });
      await page.screenshot(join(TMP, 'chat-waiting.png')).catch(() => {});
      await page.click('.coach-fallback-banner button', 'Open the terminal');
      await page.waitFor(`[...document.querySelectorAll('.xterm-helper-textarea')].some(t => t.offsetParent) && !document.querySelector('.harness-wrap')`, { what: 'the terminal again' });
      await ask(page, 'Please answer in the chat');
      await page.waitFor(`/chat reply: terminal/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 15000, what: 'the coach told that the student reads the terminal' });
    } finally {
      await terminalAgain(page);
    }
  });

  await step('import games by pasting a PGN', async () => {
    await go(page, '#/games');
    // (the coach terminal has a hidden textarea of its own: look inside the import panel)
    await page.waitFor(`document.querySelector('.card .dropzone') || (document.querySelector('.page h1') && [...document.querySelectorAll('button')].some(b => b.textContent.includes('Import games')))`, { what: 'the games page' });
    await page.eval(`(() => { if (!document.querySelector('.card .dropzone')) [...document.querySelectorAll('button')].find(b => b.textContent.includes('Import games')).click(); return true; })()`);
    await page.waitFor(`document.querySelector('.card .dropzone')`, { what: 'the import panel' });
    await page.type('.card .dropzone ~ textarea, .card .col textarea', fixture);
    await page.click('button', 'Import pasted PGN');
    await page.waitFor(`document.body.innerText.includes('4 imported')`, { what: 'the import result' });
    await page.waitFor(`document.querySelectorAll('table.data tbody tr').length === 4`, { what: '4 rows' });
  });

  await step('profile: set my username', async () => {
    await go(page, '#/settings');
    await page.waitFor(`[...document.querySelectorAll('label.field span')].some(s => s.textContent === 'Your usernames')`, { what: 'settings' });
    // the "Saved" toast shows for 1.5 s: record every toast rather than hoping to look at the right moment
    await page.eval(`(() => { window.ccToasts = []; new MutationObserver(() => document.querySelectorAll('.toasts .toast').forEach(t => window.ccToasts.push(t.textContent))).observe(document.querySelector('.toasts'), { childList: true, subtree: true, characterData: true }); return true; })()`);
    // DOM events rather than real key presses: those only arrive while the test window has the keyboard focus
    const field = `[...document.querySelectorAll('label.field')].find(l => l.querySelector('span')?.textContent === 'Your usernames').querySelector('input')`;
    await page.eval(`(i => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'student1'); i.dispatchEvent(new Event('input', { bubbles: true })); return true; })(${field})`);
    await sleep(300); // the field re-renders with the typed value before Enter saves it
    await page.eval(`${field}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    try {
      await page.waitFor(`window.ccToasts.includes('Saved')`, { timeout: 10000, what: 'the "Saved" toast' });
    } catch (e) {
      throw new Error(`${e.message}; toasts: ${await page.eval('JSON.stringify(window.ccToasts)')}; field: ${await page.eval(`${field}.value`)}; route: ${await page.eval('location.hash')}`);
    }
  });

  await step('the coach analyses the student’s games with Stockfish (analyze_games through the MCP server)', async () => {
    await go(page, '#/games');
    await page.waitFor(`document.querySelectorAll('table.data tbody tr').length === 4`, { what: 'games' });
    // the analysis bar is there before any game is selected
    await page.waitFor(`/Select games to analyse/.test(document.querySelector('.games-actions')?.innerText || '') && [...document.querySelectorAll('.games-actions button')].find(b => b.textContent.includes('Analyse with Stockfish'))?.disabled`, { what: 'the analysis bar, with nothing selected' });
    // typed into the coach's terminal (in the coach panel of the Board screen), as the student would
    await go(page, '#/analysis');
    await page.waitFor(`[...document.querySelectorAll('.xterm-helper-textarea')].some(t => t.offsetParent)`, { what: 'the coach panel' });
    await ask(page, 'Please analyse my games');
    await page.waitFor(`/> Please analyse my games/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 15000, what: 'the request in the coach’s terminal' });
    await page.waitFor(`/analyze_games: finished, 3 games$/m.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 90000, what: 'the coach’s analysis result' });
    await page.waitFor(`/get_analysis_status: finished/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { what: 'the analysis status' });
    // the student's 3 games (student1) have their accuracy in the list; the 4th is someone else's
    await go(page, '#/games');
    await page.waitFor(`[...document.querySelectorAll('td.acc')].filter(td => /\\d/.test(td.innerText)).length === 3`, { timeout: 30000, what: 'accuracy of the student’s 3 games' });
  });

  await step('batch analysis with Stockfish', async () => {
    await go(page, '#/games');
    await page.waitFor(`document.querySelectorAll('table.data tbody tr').length === 4`, { what: 'games' });
    await page.eval(`document.querySelector('table.data thead input[type=checkbox]').click()`);
    await page.waitFor(`document.body.innerText.includes('4 selected')`, { what: 'selection' });
    await page.eval(`(() => { const s = [...document.querySelectorAll('select')].find(x => [...x.options].some(o => o.value === 'fast')); s.value = 'fast'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await page.click('button', 'Analyse with Stockfish');
    await page.waitFor(`[...document.querySelectorAll('td.acc')].filter(td => /\\d/.test(td.innerText)).length === 4`, { timeout: 240000, what: 'accuracy of 4 games' });
  });

  await step('games: the mouse resting on a game plays it over beside the cursor — after a moment, a move every 0.3 s, the student’s side at the bottom; it goes with the mouse, is gone when the mouse leaves, and starts from the beginning when it comes back', async () => {
    await go(page, '#/games');
    await page.waitFor(`document.querySelectorAll('table.data tbody tr').length === 4`, { what: 'games' });
    // the student's game as Black (opp2 – student1, 14 half-moves, 7 moves)
    const row = await page.eval(`(r => r && (b => ({ x: Math.round(b.x + b.width * 0.6), y: Math.round(b.y + b.height / 2) }))(r.getBoundingClientRect()))([...document.querySelectorAll('table.data tbody tr')].find(r => r.innerText.includes('opp2')))`);
    assert(row, 'the row of opp2 – student1');
    const preview = `(e => e && e.classList.contains('on') ? { ply: Number(e.dataset.ply), caption: e.querySelector('.gp-caption').textContent, end: e.querySelector('.gp-caption').dataset.end, black: !!e.querySelector('.cg-wrap.orientation-black'), pieces: e.querySelectorAll('cg-board piece').length, box: (b => ({ left: b.left, top: b.top, right: b.right, bottom: b.bottom }))(e.getBoundingClientRect()) } : null)(document.querySelector('.game-preview'))`;
    const mouse = (x, y) => page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    const away = await page.eval(`(b => ({ x: Math.round(b.x + 10), y: Math.round(b.y + b.height / 2) }))(document.querySelector('.page h1').getBoundingClientRect())`);
    await mouse(away.x, away.y);
    const t0 = Date.now();
    await mouse(row.x, row.y);
    await sleep(200);
    assert((await page.eval(preview)) === null, 'not at once: only after the mouse has rested a moment');
    const first = await page.waitFor(preview, { interval: 50, timeout: 5000, what: 'the game beside the cursor' });
    assert(Date.now() - t0 >= 450, `shown after ${Date.now() - t0} ms`);
    assert(first.ply === 0 && first.caption === '7 moves' && first.black && first.pieces === 32, `its first position, Black at the bottom: ${JSON.stringify(first)}`);
    const near = b => Math.max(b.left - row.x, 0, row.x - b.right) <= 24 && Math.max(b.top - row.y, 0, row.y - b.bottom) <= 24 && !(row.x > b.left && row.x < b.right && row.y > b.top && row.y < b.bottom);
    assert(near(first.box), `beside the cursor (${row.x}, ${row.y}): ${JSON.stringify(first.box)}`);
    // the moves go by, one every 0.3 s
    const seen = [];
    const t1 = Date.now();
    while (Date.now() - t1 < 2600) {
      const p = await page.eval(preview);
      if (p && seen.at(-1)?.ply !== p.ply) seen.push(p);
      await sleep(60);
    }
    const plies = seen.map(p => p.ply);
    assert(plies.length >= 6 && plies.every((p, i) => !i || p === plies[i - 1] + 1), `a move at a time: ${plies}`);
    assert(seen.find(p => p.ply === 1)?.caption === '1. e4' && seen.find(p => p.ply === 2)?.caption === '1... c5', `the moves named: ${JSON.stringify(seen.slice(0, 3).map(p => p.caption))}`);
    // it goes with the mouse
    await mouse(row.x + 40, row.y);
    await page.waitFor(`(p => p && Math.abs(p.box.left - ${first.box.left + 40}) <= 1)(${preview})`, { timeout: 3000, what: 'the picture following the mouse' });
    // the last position with the result, then it starts again
    await page.waitFor(`(p => p && p.ply === 14 && p.end === '0-1')(${preview})`, { interval: 50, timeout: 8000, what: 'the last move, with the result' });
    await page.waitFor(`(p => p && p.ply === 0)(${preview})`, { interval: 50, timeout: 5000, what: 'the game again from its first position' });
    // the mouse leaves: gone at once; back on the game: from the beginning again, not from where it was
    await page.waitFor(`(p => p && p.ply >= 3)(${preview})`, { interval: 50, timeout: 5000, what: 'a few moves in' });
    await mouse(away.x, away.y);
    await page.waitFor(`${preview} === null`, { interval: 50, timeout: 1000, what: 'the picture gone with the mouse' });
    await sleep(400);
    await mouse(row.x, row.y);
    const again = await page.waitFor(preview, { interval: 30, timeout: 5000, what: 'the game again under the mouse' });
    assert(again.ply === 0 && again.caption === '7 moves', `from the beginning again: ${JSON.stringify(again)}`);
    await mouse(away.x, away.y);
    await page.waitFor(`${preview} === null`, { timeout: 1000, what: 'gone again' });
  });

  await step('the board: live analysis and the judgement of a move played on the board', async () => {
    await go(page, '#/analysis');
    await page.waitFor(`document.querySelector('.cg-wrap')`, { what: 'the board' });
    await page.click('button', 'New');
    await sleep(500);
    await page.waitFor(`/depth (1[0-9]|[2-9][0-9])/.test(document.querySelector('.engine')?.innerText || '')`, { timeout: 30000, what: 'live depth ≥ 10' });
    await page.clickSquare('.board-area .cg-wrap', 'e2');
    await page.clickSquare('.board-area .cg-wrap', 'e4');
    await page.waitFor(`document.querySelector('.judgement .tag')?.innerText`, { timeout: 30000, what: 'a move judgement' });
  });

  await step('the board’s rank numbers are coloured for their squares, either way up', async () => {
    const board = '.board-area .cg-wrap';
    await checkRankLabels(page, board, 'White at the bottom');
    await page.press('f');
    await page.waitFor(`document.querySelector('${board}.orientation-black')`, { what: 'the board flipped' });
    await checkRankLabels(page, board, 'Black at the bottom');
    await page.press('f');
    await page.waitFor(`document.querySelector('${board}.orientation-white')`, { what: 'the board flipped back' });
  });

  await step('an app button types a request; the coach reads the board', async () => {
    await page.click('.coach-input .quick button', 'Explain position');
    await page.waitFor(`/explain: Current position/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 30000, what: 'the explain request' });
  });

  await step('the coach sees whether the student’s Stockfish is on, and switches it off and on again (set_engine)', async () => {
    // (on the Board, with its live analysis on)
    await ask(page, 'Please switch Stockfish off');
    await page.waitFor(`/Stockfish off/.test(document.querySelector('.engine')?.innerText || '') && !document.querySelector('.engine .switch.on') && /Your coach turned off Stockfish on the Board screen/.test(document.querySelector('.toasts')?.innerText || '')`, { timeout: 15000, what: 'Stockfish off on the board, and the toast' });
    await page.waitFor(`/engine here: off/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 15000, what: 'the coach seeing it off' });
    await ask(page, 'Please switch Stockfish on');
    await page.waitFor(`/engine here: on/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 15000, what: 'the coach seeing it on' });
    await page.waitFor(`document.querySelector('.engine .switch.on') && /depth [1-9]/.test(document.querySelector('.engine')?.innerText || '')`, { timeout: 30000, what: 'Stockfish on again' });
  });

  await step('the coach’s voice: a long lesson said whole and read like a book — its moves in words, each played on the board once it has been said, the sentence being read marked; paused, read from a sentence clicked, to its end, a sentence back; a reply said in parts read part after part, each on from where the one before left the board, its marks on the board while their part is read', async () => {
    // a stand-in for the system voice: nothing is said out loud, every part "takes" 150 ms; what is said and the moves the
    // board shows (the move list's move on the board) in one log
    await page.eval(`(() => { window.ccSaid = []; window.ccLog = []; speechSynthesis.speak = u => { window.ccSaid.push(u.text); window.ccLog.push('say ' + u.text); window.ccNow = u; setTimeout(() => window.ccNow === u && u.onend?.(), 150); }; speechSynthesis.cancel = () => { const u = window.ccNow; window.ccNow = null; if (u) setTimeout(() => u.onerror?.(), 0); }; return true; })()`);
    await page.click('.side-col.middle .tab', 'Moves');
    const onBoard = `document.querySelector('.side-col.middle .movelist .active span')?.textContent`;
    assert((await page.eval(onBoard)) === 'e4', 'the board at 1. e4');
    // (and the moves marked in the text as they are said: ccMarked)
    await page.eval(`(() => { let at = 'e4'; window.ccMarked = []; new MutationObserver(() => { const a = ${onBoard}; if (a && a !== at) window.ccLog.push('board ' + (at = a)); const m = document.querySelector('.coach-voice .cv-now')?.textContent; if (m && window.ccMarked.at(-1) !== m) window.ccMarked.push(m); }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] }); return true; })()`);
    const said = 'window.ccSaid';
    await page.click('.term-coach .voice-toggle');
    await page.waitFor(`document.querySelector('.term-coach .voice-toggle')?.getAttribute('aria-pressed') === 'true'`, { what: 'the coach’s voice on' });
    // (the app tells the coach: typed into its terminal a moment later — not into the middle of the request below)
    await page.waitFor(`/> \\[App\\] I switched your voice on/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 15000, what: 'the coach told of its voice' });
    await ask(page, 'Please read me a long lesson');
    await page.waitFor(`/lesson said: Said out loud in the app\\./.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 20000, what: 'the lesson said whole (800 words)' });
    await page.waitFor(`document.querySelectorAll('.coach-voice [data-s]').length === 43`, { what: 'the whole lesson under the coach’s terminal' });
    // its moves said in words, part by part — the Najdorf from 1. e4, the move on the board —, the board playing each
    // once it has been said: as its part ends (the system voice goes on with the next part at once, the board drawn a
    // moment later — never before the part after the next one)
    await page.waitFor(`${said}.includes('Black keeps every option open.') && window.ccLog.includes('board a6')`, { what: 'its moves said in words and played' });
    const log = await page.eval(`window.ccLog.slice(window.ccLog.indexOf('say After 1. e4'))`);
    const najdorf = [['c5', 'c5'], ['2. knight to f3', 'Nf3'], ['d6', 'd6'], ['3. d4', 'd4'], ['c takes d4', 'cxd4'], ['4. knight takes d4', 'Nxd4'], ['knight to f6', 'Nf6'], ['5. knight to c3', 'Nc3'], ['a6', 'a6']];
    const parts = log.filter(e => e.startsWith('say ')).slice(0, 11);
    assert(JSON.stringify(parts) === JSON.stringify(['say After 1. e4', ...najdorf.map(([words]) => `say ${words}`), 'say Black keeps every option open.']), JSON.stringify(parts));
    let saidSoFar = 0;
    const played = [];
    for (const e of log) {
      if (e.startsWith('say ')) saidSoFar++;
      else played.push([e.slice('board '.length), saidSoFar]);
    }
    // (move k is part k + 1's: on the board once k + 2 parts have begun, before the (k + 4)th)
    assert(JSON.stringify(played.map(([san]) => san)) === JSON.stringify(najdorf.map(([, san]) => san)) && played.every(([, n], k) => n === k + 2 || n === k + 3), JSON.stringify(log));
    // (chessground draws the position on its next frame)
    await page.waitFor(`[...document.querySelectorAll('.board-area cg-board piece.black.pawn')].some(p => p.cgKey === 'a6') && [...document.querySelectorAll('.board-area cg-board piece.white.knight')].some(p => p.cgKey === 'd4')`, { timeout: 3000, what: 'the board at the Najdorf' });
    const marked = await page.eval('window.ccMarked.slice(0, 10)');
    assert(JSON.stringify(marked) === JSON.stringify(['1. e4', 'c5', '2. Nf3', 'd6', '3. d4', 'cxd4', '4. Nxd4', 'Nf6', '5. Nc3', 'a6']), `the move being said marked: ${JSON.stringify(marked)}`);
    await page.waitFor(`Number(document.querySelector('.coach-voice .cv-cur')?.dataset.s) >= 3`, { what: 'the sentence being read marked, and moving on' });
    // paused: nothing more is said
    await page.click('.coach-voice .cv-play', 'Pause');
    await sleep(400);
    const n = await page.eval(`${said}.length`);
    await sleep(600);
    assert((await page.eval(`${said}.length`)) === n && (await page.eval(`document.querySelector('.coach-voice .cv-play').innerText`)).includes('Continue'), 'the reading paused');
    // a sentence clicked: read from there, on to the end
    await page.click('.coach-voice [data-s="40"]');
    await page.waitFor(`${said}.at(-1)?.startsWith('Remember the plan with a-pawn takes b5 and a-rook to d1')`, { timeout: 15000, what: 'the reading from the sentence clicked to the end' });
    const fromClick = await page.eval(`${said}.slice(${n})`);
    assert(fromClick[0] === 'Point 39: the knight on d5 is strong, and 14... knight to d7, 15. f4, e takes f4, 16. bishop takes f4, gives White the attack.' && fromClick.length === 3, JSON.stringify(fromClick));
    await page.waitFor(`document.querySelector('.coach-voice .cv-play')?.innerText.includes('Listen')`, { what: 'the end of the lesson' });
    // a sentence back, and on again from there
    await page.click('.coach-voice .cv-bar button', '⏮');
    await page.click('.coach-voice .cv-play', 'Continue');
    await page.waitFor(`${said}.length === ${n + 4} && ${said}.at(-1).startsWith('Remember the plan')`, { what: 'the last sentence again' });
    // a question on the board said aloud: the moves it names are not played there (they would give the answer away)
    await ask(page, 'Please quiz me aloud');
    await page.waitFor(`${said}.includes('White to move: is 1. king to d4 or 1. king to e4 better?')`, { timeout: 15000, what: 'the question said whole' });
    await sleep(600);
    assert(
      await page.eval(`[...document.querySelectorAll('.board-area cg-board piece.white.king')].some(p => p.cgKey === 'e3') && /Your turn/.test(document.querySelector('.board-area .board-banner')?.innerText || '')`),
      'the board still at the question',
    );
    // a reply said in three parts, the coach going on while the first is read: the parts one after the other, none
    // skipped; each part's moves from where the part before left the board (never back to its start); the coach's
    // marks on the board as their part is read, off when the board plays the next move (the log: what the board's
    // arrows, circles and coloured squares are — chessground's shape hashes have their squares and brush)
    await page.eval(`(() => {
      window.ccLog = [];
      const marks = () => {
        const out = [];
        for (const g of document.querySelectorAll('.board-area svg.cg-shapes g[cgHash]')) {
          const t = g.getAttribute('cgHash').split(',');
          const i = t.findIndex(x => /^[a-h][1-8]$/.test(x));
          const arrow = i >= 0 && /^[a-h][1-8]$/.test(t[i + 1] || '');
          const brush = t[i + (arrow ? 2 : 1)];
          if (i >= 0 && /^(green|red|blue|yellow)$/.test(brush)) out.push(arrow ? 'arrow ' + t[i] + t[i + 1] + ' ' + brush : 'circle ' + t[i] + ' ' + brush);
        }
        // (a square no longer coloured stays in chessground's board, hidden, to be used again)
        for (const s of document.querySelectorAll('.board-area cg-board square')) {
          const c = /(?:^| )hl-(\\w+)/.exec(s.className);
          if (c && s.style.display !== 'none') out.push('square ' + s.cgKey + ' ' + c[1]);
        }
        return out.sort().join(', ') || '—';
      };
      let was = marks();
      new MutationObserver(() => { const m = marks(); if (m !== was) window.ccLog.push('marks ' + (was = m)); }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'cgHash'] });
      return true;
    })()`);
    await ask(page, 'Please teach me in parts');
    await page.waitFor(`/parts said: 3/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 20000, what: 'the reply said in three parts' });
    await page.waitFor(`window.ccLog.includes('board Ba4') && window.ccLog.includes('say and White keeps the bishop with 4. bishop to a4')`, { timeout: 15000, what: 'the three parts read and their moves played' });
    await sleep(400);
    const partsLog = await page.eval('window.ccLog');
    const partsSaid = partsLog.filter(e => e.startsWith('say '));
    assert(
      JSON.stringify(partsSaid) ===
        JSON.stringify(['say Part one: after 1. e4', 'say e5', 'say 2. knight to f3', 'say Black must defend e5.', 'say 2... knight to c6', 'say does it.', 'say Part two: 3. bishop to b5', 'say attacks the defender of e5.', 'say Part three: Black answers 3... a6', 'say and White keeps the bishop with 4. bishop to a4']),
      `the parts one after the other: ${JSON.stringify(partsSaid)}`,
    );
    // (the board at 1. e4 first — the coach's set_board —, then on, never back)
    const partsBoard = partsLog.filter((e, i) => e.startsWith('board ') && !(e === 'board e4' && i === partsLog.findIndex(x => x.startsWith('board '))));
    assert(JSON.stringify(partsBoard) === JSON.stringify(['board e5', 'board Nf3', 'board Nc6', 'board Bb5', 'board a6', 'board Ba4']), `each part on from the one before: ${JSON.stringify(partsLog)}`);
    // (a move played takes the marks off and the next marks come in the same moment — chessground colours the squares as
    // the move's animation goes, and draws the arrows and circles at its end: a moment with some of each in between)
    const partsMarks = partsLog.filter(e => e.startsWith('marks '));
    const marksDrawn = ['marks arrow f3e5 green', 'marks circle c6 green', 'marks arrow b5c6 red, square e5 yellow'];
    const allowed = new Set(['arrow f3e5 green', 'circle c6 green', 'arrow b5c6 red', 'square e5 yellow']);
    assert(
      marksDrawn.every((m, i) => partsMarks.indexOf(m) >= 0 && (!i || partsMarks.indexOf(m) > partsMarks.indexOf(marksDrawn[i - 1]))) &&
        partsMarks.at(-1) === 'marks —' &&
        partsMarks.every(e => e === 'marks —' || e.slice(6).split(', ').every(x => allowed.has(x))),
      `the marks: ${JSON.stringify(partsLog)}`,
    );
    // (each after its part was said — the board drawn a moment later —, before the part after the next; off with the move)
    const at = e => partsLog.indexOf(e);
    for (const [mark, part, before, off] of [
      ['marks arrow f3e5 green', 'say Black must defend e5.', 'say does it.', 'board Nc6'],
      ['marks circle c6 green', 'say does it.', 'say attacks the defender of e5.', 'board Bb5'],
      ['marks arrow b5c6 red, square e5 yellow', 'say attacks the defender of e5.', 'say and White keeps the bishop with 4. bishop to a4', 'board a6'],
    ]) {
      const k = at(mark);
      const gone = partsLog.findIndex((e, i) => i > k && e.startsWith('marks '));
      assert(k > at(part) && k < at(before) && Math.abs(gone - at(off)) <= 2, `${mark} after “${part.slice(4)}”, off with ${off.slice(6)}: ${JSON.stringify(partsLog)}`);
    }
    // the voice off: the text goes from the panel (and the coach is told, before anything else is typed to it)
    await page.click('.term-coach .voice-toggle');
    await page.waitFor(`!document.querySelector('.coach-voice')`, { what: 'no text with the voice off' });
    await page.waitFor(`/> \\[App\\] I switched your voice off/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 15000, what: 'the coach told its voice is off' });
  });

  await step('the coach’s voice in the chat view: the reply itself read aloud — its sentence and move marked, its moves played —, no panel over the message box; stopped and gone on, read from a sentence clicked, stopped by the student’s move', async () => {
    try {
      // (the stand-in for the system voice, and the log of the step before)
      const lit = name => `[...(CSS.highlights.get('${name}') || [])].map(r => r.toString()).join()`;
      await page.click('.coach-mode-toggle button', 'Chat');
      await page.click('.term-coach .voice-toggle');
      await page.waitFor(`document.querySelector('.term-coach .voice-toggle')?.getAttribute('aria-pressed') === 'true'`, { what: 'the voice on' });
      await page.eval(`(() => { window.ccSaid = []; window.ccLog = []; window.ccLit = []; window.ccLitTimer = setInterval(() => { const s = ${lit('chat-said')} + ' | ' + ${lit('chat-move')}; if (window.ccLit.at(-1) !== s) window.ccLit.push(s); }, 20); return true; })()`);
      await page.waitFor(`document.querySelector('.harness-compose textarea')`, { what: 'the message box' });
      await page.eval(`(t => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, 'Please tell me in the chat'); t.dispatchEvent(new Event('input', { bubbles: true })); return true; })(document.querySelector('.harness-compose textarea'))`);
      await sleep(200);
      await page.eval(`document.querySelector('.harness-compose textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
      await page.waitFor(`window.ccSaid.some(s => s.startsWith('Point 2'))`, { timeout: 20000, what: 'the reply read aloud' });
      await page.click('.harness-compose .chat-stop', 'Stop voice');
      await sleep(400);
      const n = await page.eval('window.ccSaid.length');
      await sleep(500);
      assert((await page.eval('window.ccSaid.length')) === n && /Continue/.test(await text(page, '.msg.coach.reading .chat-play')), 'stopped');
      const got = await page.eval(`({ said: window.ccSaid, board: window.ccLog.filter(e => e.startsWith('board ')), lit: window.ccLit, shown: [...document.querySelectorAll('.msg.coach')].at(-1).innerText, bold: [...document.querySelectorAll('.msg.coach')].at(-1).querySelector('.md strong')?.innerText, table: !!document.querySelector('.msg.coach .md table') })`);
      assert(!got.said.includes('Said twice.') && got.said[0] === 'The Spanish', `said: ${JSON.stringify(got.said)}`);
      assert(JSON.stringify(got.board.slice(-4)) === JSON.stringify(['board e5', 'board Nf3', 'board Nc6', 'board Bb5']), `the moves played: ${JSON.stringify(got.board)}`);
      assert(!/\[arrow/.test(got.shown) && got.bold === '1. e4 e5' && got.table, `formatted, without the marks: ${got.shown.slice(0, 200)}`);
      assert(got.lit.some(s => /^After 1\. e4 e5 2\. Nf3 Black defends with 2\.\.\.Nc6\.? \| 2\. Nf3$/.test(s)), `the sentence and its move marked: ${JSON.stringify(got.lit)}`);
      // nothing over the message box, and no panel of the voice's own
      const free = await page.eval(`(() => { const p = document.querySelector('.term-coach').getBoundingClientRect(); const t = document.querySelector('.harness-compose textarea'); const r = t.getBoundingClientRect(); return { panel: !!document.querySelector('.coach-voice'), top: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === t, in: r.bottom <= p.bottom && r.height > 30 }; })()`);
      assert(!free.panel && free.top && free.in, `the message box free: ${JSON.stringify(free)}`);
      await page.screenshot(join(TMP, 'chat-voice.png')).catch(() => {});
      // a sentence clicked (with the real mouse): read from there
      const clickOn = async words => {
        const p = await page.eval(`(() => { const el = [...document.querySelectorAll('.msg.coach .md p')].filter(x => x.innerText.startsWith(${JSON.stringify(words)})).at(-1); el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.x + 30, y: r.y + r.height / 2 }; })()`);
        for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
      };
      await clickOn('Point 11');
      await page.waitFor(`window.ccSaid.at(-1) === 'Remember this plan.'`, { timeout: 10000, what: 'the reading from the sentence clicked to the end' });
      const from = await page.eval(`window.ccSaid.slice(${n})`);
      assert(JSON.stringify(from) === JSON.stringify(['Point 11: keep the centre.', 'Point 12: keep the centre.', 'Remember this plan.']), JSON.stringify(from));
      // the student plays a move: the voice stops, the move stays
      await clickOn('Point 1:');
      await page.waitFor(`window.ccSaid.at(-1).startsWith('Point 1:')`, { what: 'the reading again' });
      const side = await page.eval(`document.querySelector('.board-area .cg-wrap').classList.contains('orientation-black') ? 'black' : 'white'`);
      for (const sq of ['a7', 'a6']) await page.clickSquare('.board-area .cg-wrap', sq, side);
      await page.waitFor(`/Continue/.test(document.querySelector('.chat-stop')?.innerText || '')`, { timeout: 3000, what: 'the voice stopped by the move' });
      await sleep(300);
      const k = await page.eval('window.ccSaid.length');
      await sleep(500);
      assert((await page.eval('window.ccSaid.length')) === k && !(await page.eval(`window.ccSaid.slice(-1)[0]`)).startsWith('Remember'), 'nothing more is said');
      assert((await page.eval(`document.querySelector('.side-col.middle .movelist .active span')?.textContent`)) === 'a6', 'the student’s move on the board');
      await page.eval('(clearInterval(window.ccLitTimer), true)');
      // the voice off, and the terminal again
      await page.click('.term-coach .voice-toggle');
      await page.waitFor(`!document.querySelector('.chat-voice')`, { what: 'no voice in the replies' });
      await page.click('.coach-mode-toggle button', 'CLI');
      await page.waitFor(`/told in chat: once/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { what: 'the coach told not to say it again' });
    } finally {
      await terminalAgain(page);
    }
  });

  await step('the coach is told what changed on the board since it last looked: the moves played since, and a word in a chess tool’s answer', async () => {
    const termHas = re => `${re}.test(document.querySelector('.xterm-rows')?.innerText || '')`;
    await page.click('button', 'New');
    await page.waitFor(`[...document.querySelectorAll('.board-area cg-board piece')].some(p => p.cgKey === 'e2')`, { what: 'the new board' });
    // (a new board has a coach panel of its own: the terminal moves into it)
    await page.waitFor(`[...document.querySelectorAll('.xterm-helper-textarea')].some(t => t.offsetParent)`, { what: 'the coach panel of the new board' });
    await ask(page, 'Where is my game now?');
    await page.waitFor(termHas('/game seen: /'), { timeout: 15000, what: 'the coach looking at the board' });
    for (const sq of ['e2', 'e4', 'e7', 'e5']) await page.clickSquare('.board-area .cg-wrap', sq);
    await ask(page, 'Where is my game now?');
    await page.waitFor(termHas('/game seen: two moves on/'), { timeout: 15000, what: 'the coach told the two moves played since it looked' });
    await page.clickSquare('.board-area .cg-wrap', 'g1');
    await page.clickSquare('.board-area .cg-wrap', 'f3');
    await ask(page, 'Analyse the position please');
    await page.waitFor(termHas('/stale note: yes/'), { timeout: 30000, what: 'a chess tool’s answer saying the board has changed since' });
  });

  await step('the board: a PGN’s comments — marks in the move list, the move’s comment under it, its arrows; the evaluation bar: all White’s at a checkmate, none with Stockfish off', async () => {
    const pgn = `[Event "Comments"]\n\n{A short game} 1. e4 e5 2. Bc4 {Aiming at f7 [%cal Gc4f7]} Nc6 3. Qh5 {The queen joins the attack} Nf6 $4 {A blunder} (3... g6 {Defends}) 4. Qxf7# 1-0`;
    await page.click('.side-col.middle .tab', 'Moves');
    await page.click('button', 'Load PGN / FEN');
    await page.waitFor(`document.querySelector('.modal textarea')`, { what: 'the load dialog' });
    await page.type('.modal textarea', pgn);
    await page.click('.modal .btn.primary', 'Load');
    // at the checkmate: the bar is all White's (Stockfish has no lines there)
    await page.waitFor(`document.querySelector('.ml-move.active')?.textContent.includes('Qxf7') && document.querySelector('.board-area .eval-bar .white')?.style.height === '100%'`, { what: 'the bar all White’s at the mate' });
    const list = await page.eval(`({ marks: document.querySelectorAll('.movelist .cm').length, text: document.querySelector('.movelist').innerText, note: !!document.querySelector('.move-comment') })`);
    assert(list.marks === 5 && !/queen joins|Defends|short game/.test(list.text) && !list.note, `the move list: ${JSON.stringify(list)}`);
    // a move's comment under the list; the comment's arrow on the board
    await page.click('.movelist .ml-move', 'Qh5');
    await page.waitFor(`/3\\. Qh5\\s+The queen joins the attack/.test(document.querySelector('.panel .move-comment')?.innerText || '')`, { what: 'the comment of 3. Qh5' });
    await page.click('.movelist .ml-move', 'Bc4');
    await page.waitFor(`/Aiming at f7/.test(document.querySelector('.move-comment')?.innerText || '') && [...document.querySelectorAll('.board-area .cg-wrap svg line')].some(l => l.getAttribute('stroke') === '#15781B' && l.getAttribute('opacity') === '1')`, { what: 'the comment’s green arrow' });
    await page.click('.movelist .vm', 'g6');
    await page.waitFor(`/Defends/.test(document.querySelector('.move-comment')?.innerText || '')`, { what: 'a variation’s comment' });
    await page.click('.movelist .ml-intro');
    await page.waitFor(`/Before the first move\\s+A short game/.test(document.querySelector('.move-comment')?.innerText || '')`, { what: 'the comment before the first move' });
    // Stockfish off: no evaluation bar (its room kept); on again
    await page.click('.side-col.middle .engine .switch');
    await page.waitFor(`(b => b && getComputedStyle(b).visibility === 'hidden')(document.querySelector('.board-area .eval-bar.off'))`, { what: 'no bar with Stockfish off' });
    await page.click('.side-col.middle .engine .switch');
    await page.waitFor(`document.querySelector('.board-area .eval-bar') && !document.querySelector('.board-area .eval-bar.off')`, { what: 'the bar back' });
  });

  await step('Maia beside Stockfish: the coach turns it on at a rating (set_engine), the student sees what players of that rating choose — the moves with their share, orange arrows beside Stockfish’s — and plays one from the panel, chooses another rating; the coach asks Maia itself (maia_moves) and turns it off', async () => {
    // (on the Board, Stockfish on, at the start of the game the step before loaded)
    const shapes = `[...document.querySelectorAll('.board-area svg.cg-shapes g[cgHash]')].map(g => g.getAttribute('cgHash'))`;
    await ask(page, 'Please switch Maia on at 1100');
    await page.waitFor(`/Your coach turned on Maia \\(1100\\) on the Board screen/.test(document.querySelector('.toasts')?.innerText || '')`, { timeout: 15000, what: 'the coach turning Maia on, and the toast' });
    await page.waitFor(
      `(m => !!m && !!m.querySelector('.switch.on') && m.querySelector('.maia-rating')?.value === '1100' && m.querySelectorAll('.maia-move').length >= 2 && /players rated 1100/.test(m.querySelector('.maia-move').title))(document.querySelector('.side-col.middle .engine.maia'))`,
      { timeout: 30000, what: 'Maia’s moves at 1100 under Stockfish’s lines' },
    );
    await page.waitFor(`/maia set: ok/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 15000, what: 'the coach’s answer' });
    await page.waitFor(`(h => h.some(x => /,maia(,|$)/.test(x)) && h.some(x => /,paleBlue(,|$)/.test(x)))(${shapes})`, { timeout: 30000, what: 'Maia’s orange arrows beside Stockfish’s' });
    await page.waitFor(`/maia here: on/.test(document.querySelector('.xterm-rows')?.innerText || '') && /maia_moves: Players rated 1100/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 15000, what: 'the coach seeing it on, and asking Maia' });
    assert(await page.eval(`!!document.querySelector('.side-col.middle .engine:not(.maia) .switch.on')`), 'Stockfish stays on');
    // a move of Maia's panel, played on the board
    const uci = await page.eval(`document.querySelector('.engine.maia .maia-move')?.dataset.uci`);
    assert(/^[a-h][1-8][a-h][1-8]/.test(uci || ''), `Maia's move: ${uci}`);
    await page.click('.engine.maia .maia-move');
    await page.waitFor(`(ps => ps.some(p => p.cgKey === '${uci.slice(2, 4)}') && !ps.some(p => p.cgKey === '${uci.slice(0, 2)}'))([...document.querySelectorAll('.board-area cg-board piece:not(.fading)')])`, { what: `${uci} played from Maia's panel` });
    // the student's own rating choice
    await page.eval(`(s => { s.value = '1900'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })(document.querySelector('.engine.maia .maia-rating'))`);
    await page.waitFor(`/players rated 1900/.test(document.querySelector('.engine.maia .maia-move')?.title || '')`, { timeout: 30000, what: 'Maia’s moves at 1900' });
    await ask(page, 'Please switch Maia off');
    await page.waitFor(`/maia here: off/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 15000, what: 'the coach seeing it off' });
    await page.waitFor(`!document.querySelector('.engine.maia .switch.on') && !document.querySelector('.engine.maia .maia-move') && !${shapes}.some(x => /,maia(,|$)/.test(x))`, { what: 'Maia off: no moves, no orange arrows' });
  });

  await step('the arrow buttons: Stockfish’s and Maia’s arrows on and off apart from their lines — the lines alone, the arrows back; an arrow button turns its engine on with them', async () => {
    // (on the Board, Stockfish on, Maia off)
    const shapes = `[...document.querySelectorAll('.board-area svg.cg-shapes g[cgHash]')].map(g => g.getAttribute('cgHash'))`;
    const has = brush => `${shapes}.some(x => /,${brush}(,|$)/.test(x))`;
    const sf = '.side-col.middle .engine:not(.maia)';
    const maia = '.side-col.middle .engine.maia';
    const lines = `document.querySelectorAll('${sf} .pv:not(.muted)').length > 0`;
    await page.waitFor(`${has('paleBlue')} && document.querySelector('${sf} .btn.arrows.on') && ${lines}`, { timeout: 30000, what: 'Stockfish’s lines and its arrow, the button pressed' });
    // only the lines
    await page.click(`${sf} .btn.arrows`);
    await page.waitFor(`!${has('paleBlue')} && !document.querySelector('${sf} .btn.arrows.on') && document.querySelector('${sf} .switch.on')`, { what: 'no arrow, the switch on' });
    await sleep(1500); // (Stockfish goes on: its lines keep coming, still no arrow)
    assert(await page.eval(`${lines} && !${has('paleBlue')} && /depth [1-9]/.test(document.querySelector('${sf}').innerText)`), 'the lines without the arrow');
    await page.click(`${sf} .btn.arrows`);
    await page.waitFor(`${has('paleBlue')} && document.querySelector('${sf} .btn.arrows.on')`, { timeout: 30000, what: 'the arrow back' });
    // Stockfish off: no lines, no arrow; its arrow button turns both on
    await page.click(`${sf} .switch`);
    await page.waitFor(`!document.querySelector('${sf} .switch.on') && !${has('paleBlue')} && !document.querySelector('${sf} .btn.arrows.on')`, { what: 'Stockfish off' });
    await page.click(`${sf} .btn.arrows`);
    await page.waitFor(`document.querySelector('${sf} .switch.on') && ${has('paleBlue')} && ${lines}`, { timeout: 30000, what: 'Stockfish on with its arrow, from the arrow button' });
    // Maia (off): its arrow button turns it on with its arrows; then its moves without them
    await page.click(`${maia} .btn.arrows`);
    await page.waitFor(`document.querySelector('${maia} .switch.on') && document.querySelectorAll('${maia} .maia-move').length > 0 && ${has('maia')}`, { timeout: 30000, what: 'Maia on with its arrows, from the arrow button' });
    await page.click(`${maia} .btn.arrows`);
    await page.waitFor(`!${has('maia')} && document.querySelectorAll('${maia} .maia-move').length > 0 && ${has('paleBlue')}`, { what: 'Maia’s moves without its arrows, Stockfish’s arrow still there' });
    // the choice is the screen's own: the Openings screen still has both arrows; back on the Board, Maia's still off
    await go(page, '#/openings');
    await page.waitFor(`document.querySelector('.side-col.middle .engine:not(.maia) .btn.arrows.on')`, { what: 'the Openings screen’s Stockfish arrow on' });
    await go(page, '#/analysis');
    await page.waitFor(`document.querySelector('${maia} .switch.on') && !document.querySelector('${maia} .btn.arrows.on') && document.querySelectorAll('${maia} .maia-move').length > 0 && !${has('maia')}`, { timeout: 30000, what: 'Maia’s moves still without arrows on the Board' });
    // (as before for the steps after: Maia's arrows chosen, Maia off)
    await page.click(`${maia} .btn.arrows`);
    await page.waitFor(has('maia'), { timeout: 30000, what: 'Maia’s arrows back' });
    await page.click(`${maia} .switch`);
    await page.waitFor(`!document.querySelector('${maia} .switch.on') && !${has('maia')}`, { what: 'Maia off' });
  });

  await step('a training game against Stockfish', async () => {
    await page.click('button', 'Play a training game');
    await page.waitFor(`document.querySelector('.modal')`, { what: 'the new-game dialog' });
    await page.waitFor(`!document.querySelector('.modal .btn.primary').disabled`, { what: 'levels' });
    await page.click('.modal .btn.primary', 'Start game');
    await sleep(800);
    await page.clickSquare('.board-area .cg-wrap', 'd2');
    await page.clickSquare('.board-area .cg-wrap', 'd4');
    await page.waitFor(`document.querySelectorAll('.movelist .ml-move:not(.empty)').length >= 2`, { timeout: 20000, what: 'the engine’s reply' });
    await page.click('button', 'Resign');
    await page.waitFor(`document.body.innerText.includes('You lost')`, { what: 'the result' });
  });

  await step('the coach makes the student play an endgame against Stockfish (start_training_game): the app goes to the Board, the goal shows, the result goes back to the coach', async () => {
    // (asked on the Openings screen: the app goes to the Board for the game)
    await go(page, '#/openings');
    await page.click('.side-col:not(.middle) .tab', 'Coach');
    await page.waitFor(`[...document.querySelectorAll('.xterm-helper-textarea')].some(t => t.offsetParent)`, { what: 'the coach panel' });
    await ask(page, 'Please give me an endgame to play');
    await page.waitFor(`/training game: ok/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 20000, what: 'the coach’s answer' });
    await page.waitFor(
      `location.hash.startsWith('#/analysis') && /Your coach's goal:\\s*Mate with the rook/.test(document.querySelector('.board-caption.goal')?.innerText || '') && /vs Beginner · you play white/.test(document.querySelector('.side-col.middle .panel-head')?.innerText || '')`,
      { timeout: 15000, what: 'the game on the Board, with its goal' },
    );
    await page.waitFor(`/game seen: started by me/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 15000, what: 'the coach seeing the game it started' });
    assert(await page.eval(`[...document.querySelectorAll('.board-controls button')].some(b => /Back to your last game/.test(b.textContent))`), 'the game before waits behind “↩ Back to your last game”');
    // the student's move and Stockfish's reply; then they resign: the coach hears the result and its goal
    await page.clickSquare('.board-area .cg-wrap', 'a1');
    await page.clickSquare('.board-area .cg-wrap', 'a5');
    await page.waitFor(`document.querySelectorAll('.movelist .ml-move:not(.empty)').length >= 2`, { timeout: 20000, what: 'Stockfish’s reply' });
    await page.click('button', 'Resign');
    await page.waitFor(`document.body.innerText.includes('You lost')`, { what: 'the result' });
    await page.waitFor(`/game end: 0-1 \\+ goal/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 20000, what: 'the result at the coach, with its goal' });
  });

  await step('a training game against Maia: chosen at a rating in the new-game dialog, it replies with a move players of that rating choose; the coach starts one too (start_training_game with opponent "maia"), where Maia moves first', async () => {
    await page.click('button', 'New game');
    await page.waitFor(`document.querySelector('.modal')`, { what: 'the new-game dialog' });
    await page.eval(`(s => { s.value = 'maia'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })([...document.querySelectorAll(".modal select")].find(s => [...s.options].some(o => o.value === 'maia')))`);
    await page.waitFor(`!![...document.querySelectorAll(".modal select")].find(s => [...s.options].some(o => o.value === '2600'))`, { what: 'Maia’s ratings in the dialog' });
    await page.eval(`(s => { s.value = '1300'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })([...document.querySelectorAll(".modal select")].find(s => [...s.options].some(o => o.value === '2600')))`);
    await page.waitFor(`/Maia plays the moves players rated 1300 choose/.test(document.querySelector('.modal')?.innerText || '')`, { what: 'the rating chosen' });
    await page.click('.modal .btn.primary', 'Start game');
    await page.waitFor(`/vs Maia 1300 · you play white/.test(document.querySelector('.side-col.middle .panel-head')?.innerText || '')`, { what: 'the game against Maia 1300' });
    await sleep(800);
    await page.clickSquare('.board-area .cg-wrap', 'e2');
    await page.clickSquare('.board-area .cg-wrap', 'e4');
    await page.waitFor(`document.querySelectorAll('.movelist .ml-move:not(.empty)').length >= 2`, { timeout: 20000, what: 'Maia’s reply' });
    await page.click('button', 'Resign');
    await page.waitFor(`document.body.innerText.includes('You lost')`, { what: 'the result' });
    // the coach makes the student play Black against Maia 1500: Maia moves first
    await ask(page, 'Please play Maia with me');
    await page.waitFor(`/maia game: ok/.test(document.querySelector('.xterm-rows')?.innerText || '') && /maia game seen: yes/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 20000, what: 'the coach starting a game against Maia, and seeing it' });
    await page.waitFor(`/vs Maia 1500 · you play black/.test(document.querySelector('.side-col.middle .panel-head')?.innerText || '') && document.querySelectorAll('.movelist .ml-move:not(.empty)').length >= 1`, { timeout: 20000, what: 'Maia’s first move as White' });
    await page.click('button', 'Resign');
    await page.waitFor(`document.body.innerText.includes('You lost')`, { what: 'the result' });
  });

  await step('reports: statistics, then the coach writes the report', async () => {
    await go(page, '#/reports');
    await page.click('button', 'Report from all my analysed games');
    await page.waitFor(`document.querySelector('.stat-cards')`, { timeout: 20000, what: 'report tiles' });
    assert(/3 analysed games/.test(await text(page, '.detail')), 'the report counts the 3 games of student1');
    await page.click('button', 'Write my report');
    await page.waitFor(`/A test report written by the fake coach/.test(document.querySelector('.report-text')?.innerText || '')`, { timeout: 30000, what: 'the saved report' });
    await page.waitFor(`document.querySelector('.report-text .diagram .cg-wrap')`, { what: 'the board diagram in the report' });
  });

  await step('the coach adds a report by itself (create_report): it opens on the Reports screen, written', async () => {
    // (typed in the coach panel of the report it has just written)
    await ask(page, 'Please make me a report of all my games');
    await page.waitFor(`/create_report: Added report #\\d+/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 30000, what: 'the coach’s answer' });
    await page.waitFor(`document.querySelector('.detail h1')?.innerText === 'Report by the coach' && /A report the fake coach added by itself/.test(document.querySelector('.report-text')?.innerText || '')`, { timeout: 15000, what: 'the new report, open' });
    await page.waitFor(`(l => l.length === 2 && /Report by the coach[\\s\\S]*3 games[\\s\\S]*coach report/.test(l[0].innerText) && l[0].classList.contains('active'))([...document.querySelectorAll('.report-item')])`, { what: 'the new report first in the list' });
    assert(/3 analysed games/.test(await text(page, '.detail')), 'its statistics: the 3 games of student1');
  });

  await step('openings: search, the opening’s name, and the explorer’s two tabs (Database, My games)', async () => {
    await go(page, '#/openings');
    await page.type('input[type=search]', 'najdorf');
    await page.waitFor(`document.querySelectorAll('.search-results .item').length > 0`, { what: 'search results' });
    await page.click('.search-results .item');
    await page.waitFor(`/Najdorf/.test(document.querySelector('.opening-name')?.innerText || '')`, { what: 'the opening name' });
    const tabs = await page.eval(`[...document.querySelectorAll('.explorer .tab')].map(t => t.textContent.trim())`);
    assert(JSON.stringify(tabs) === '["Database","My games"]', `the explorer's tabs: ${tabs}`);
    assert((await page.eval(`document.querySelector('.explorer .tab.active')?.textContent.trim()`)) === 'Database', 'Database is the first tab');
  });

  await step('game database: add a Scid 5 database (.si5), explore it, open a game and save it', async () => {
    await go(page, '#/openings');
    await page.click('button', 'Reset');
    await page.click('.explorer .tab', 'Database');
    await page.waitFor(`document.body.innerText.includes('Scid 5 format (.si5)')`, { what: 'the card to add a database' });
    await page.click('button', 'Add a database');
    await page.waitFor(`document.querySelector('.gdb .ex-table tbody tr')`, { timeout: 120000, what: 'the explorer of the added database' });
    const std = dbGames.filter(g => !g.fen && g.result !== '*');
    const total = await page.eval(`document.querySelector('.gdb-total span').innerText`);
    assert(total.startsWith(`${std.length.toLocaleString('en-US')} games`), `the start position: ${total}`);
    const e4 = std.filter(g => g.line[0].san === 'e4').length;
    const rows = await page.eval(`[...document.querySelectorAll('.gdb .ex-table tbody tr')].map(r => [...r.cells].slice(0, 2).map(c => c.innerText))`);
    assert(rows.some(([san, n]) => san === 'e4' && Number(n.replace(/\D/g, '')) === e4), `1.e4 in ${e4} games: ${JSON.stringify(rows)}`);
    assert(/Test Base · 342 games/.test(await text(page, '.gdb-foot')), 'the name and size');
    assert(existsSync(ENV.PLYMENTOR_PICK_FILE), 'the database files stay where they are');
    // a move of the table goes on the board and the explorer follows
    await page.click('.gdb .ex-table tbody tr', 'd4');
    await page.waitFor(`[...document.querySelectorAll('.gdb .ex-table tbody tr')].some(r => r.cells[0].innerText === 'd5')`, { what: 'the moves after 1.d4' });
    // a top game opens on the board, at this position, and can be saved to the student's games
    await page.click('.gdb-game');
    await page.waitFor(`location.hash.startsWith('#/analysis?dbgame=') && [...document.querySelectorAll('.tab')].some(t => t.textContent.trim() === 'Game') && document.querySelector('.ml-move.active')?.textContent.includes('d4')`, { timeout: 20000, what: 'the game on the board, at 1.d4' });
    await page.click('.tab', 'Game');
    await page.waitFor(`document.body.innerText.includes('A game from your game database Test Base')`, { what: 'the game tab' });
    await page.click('button', 'Save to my games');
    await page.waitFor(`location.hash.startsWith('#/analysis?game=')`, { timeout: 20000, what: 'the saved game' });
    await go(page, '#/settings');
    await page.waitFor(`/Game database[\\s\\S]*Test Base[\\s\\S]*342 games[\\s\\S]*read from/.test(document.body.innerText)`, { what: 'the database in Settings' });
  });

  await step('the coach takes the student to the Openings screen and plays an opening out from the start; evaluations; the move list scrolls in its own panel', async () => {
    await go(page, '#/analysis');
    await page.waitFor(`[...document.querySelectorAll('.coach-input .quick button')].some(b => b.textContent.includes('Best plan?'))`, { what: 'the coach panel on the board' });
    // every move the Openings board shows from now on (the coach's line is played out one move at a time)
    await page.eval(`(() => { window.ccShown = []; new MutationObserver(() => { const a = document.querySelector('.panel.moves .movelist .active')?.textContent; if (a && window.ccShown.at(-1) !== a) window.ccShown.push(a); }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] }); return true; })()`);
    await page.click('.coach-input .quick button', 'Best plan?');
    await page.waitFor(`location.hash === '#/openings' && [...document.querySelectorAll('.side-col:not(.middle) .tab.active')].some(t => t.textContent === 'Coach')`, { timeout: 30000, what: 'the Openings screen with the coach next to the board (switch_screen)' });
    await page.waitFor(`/The English Attack/.test(document.querySelector('.board-caption')?.innerText || '')`, { timeout: 30000, what: 'the end of the line' });
    try {
      await page.waitFor(`(t => /switched: ok/.test(t) && /opening shown: ok/.test(t))(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 5000, what: 'the answers of switch_screen and set_board' });
    } catch (e) {
      // (the terminal shows the newest lines: it follows the output after moving to the Openings screen's panel)
      throw new Error(`${e.message}; the terminal ends with: ${JSON.stringify((await term(page)).slice(-240))}`);
    }
    const shown = await page.eval('window.ccShown');
    const from = shown.indexOf('e4');
    assert(from >= 0 && shown.at(-1) === 'b4' && shown.length - from >= 20, `played out from 1. e4: ${shown.join(' ')}`);
    assert((await page.eval(`document.querySelectorAll('.panel.moves .movelist .ml-move:not(.empty)').length`)) === 24, 'the 24 moves are the main line');
    // evaluations: the bar next to the board and Stockfish's lines
    await page.waitFor(`document.querySelector('.board-area .eval-bar') && /depth [1-9]/.test(document.querySelector('.side-col.middle .engine')?.innerText || '')`, { timeout: 30000, what: 'the evaluation' });
    // the long move list scrolled inside its panel; the window did not move
    const scroll = await page.eval(`({ main: document.querySelector('main').scrollTop, page: document.scrollingElement.scrollTop, list: document.querySelector('.panel.moves .panel-body').scrollTop, board: document.querySelector('.board-area').getBoundingClientRect().top })`);
    assert(scroll.main === 0 && scroll.page === 0 && scroll.list > 0 && scroll.board > 0, `scrolling: ${JSON.stringify(scroll)}`);
    // back to the starting position, and into another line from there
    await page.click('.board-controls button', '⏮');
    // (and on chessground's board: it takes the position after the screen's render — clicked sooner, the move is lost)
    await page.waitFor(`!document.querySelector('.panel.moves .movelist .active') && /Starting position/.test(document.querySelector('.opening-name')?.innerText || '') && [...document.querySelectorAll('.board-area cg-board piece')].some(p => p.cgKey === 'd2')`, { what: 'the starting position' });
    await page.clickSquare('.board-area .cg-wrap', 'd2');
    await page.clickSquare('.board-area .cg-wrap', 'd4');
    await page.waitFor(`document.querySelector('.panel.moves .movelist .active')?.textContent.includes('d4')`, { what: 'another line' });
    const after = await page.eval(`({ main: document.querySelector('main').scrollTop, moves: document.querySelectorAll('.panel.moves .movelist .ml-move:not(.empty)').length })`);
    assert(after.main === 0 && after.moves === 24, `afterwards: ${JSON.stringify(after)}`);
  });

  await step('openings: groups — a PGN into a new group with its notes read under the moves, a line added to another group (each group with its own notes), one group drilled on its own, a group deleted with its lines; no evaluation bar with Stockfish off', async () => {
    const pgn = `[Event "French Defence"]\n\n1. e4 {The French begins} e6 2. d4 d5 3. Nc3 {The main line} Bb4 {The Winawer} (3... Nf6 {The Classical}) 4. e5 c5 *`;
    const folder = name => `[...document.querySelectorAll('.rep-group')].find(g => g.querySelector('.rep-group-name')?.textContent.includes(${JSON.stringify(name)}))`;
    const moves = name => `(${folder(name)}?.querySelectorAll('.rep-tree .vm').length ?? -1)`;
    await go(page, '#/openings');
    await page.click('.side-col:not(.middle) .tab', 'Repertoire');
    await page.click('button', 'Black repertoire');
    // the PGN into a new group, named from its headers
    await page.click('button', 'Import PGN');
    await page.waitFor(`document.querySelector('.modal textarea')`, { what: 'the import dialog' });
    await page.type('.modal textarea', pgn);
    await page.eval(`(s => { s.value = 'new'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })(document.querySelector('.modal select'))`);
    await page.waitFor(`document.querySelector('.modal input[type=text]')?.placeholder === 'French Defence'`, { what: 'the name suggested from the PGN' });
    await page.click('.modal .btn.primary', 'Import');
    await page.waitFor(`${moves('French Defence')} === 9`, { what: 'the group with its 9 moves' });
    // a move with a note: its line on the board, the note under the moves (a mark in the list), the group chosen
    await page.eval(`[...${folder('French Defence')}.querySelectorAll('.rep-tree .vm')].find(v => v.textContent.startsWith('3. Nc3')).click()`);
    await page.waitFor(`/3\\. Nc3\\s+The main line/.test(document.querySelector('.panel.moves .move-comment')?.innerText || '')`, { what: 'the note of 3. Nc3 under the moves' });
    const here = await page.eval(
      `({ marks: document.querySelectorAll('.panel.moves .movelist .cm').length, text: document.querySelector('.panel.moves .movelist').innerText, target: document.querySelector('.rep-target select')?.selectedOptions[0]?.textContent, chips: [...document.querySelectorAll('.rep-here .chip')].map(c => c.textContent) })`,
    );
    assert(here.marks === 2 && !/main line/.test(here.text) && here.target === 'French Defence' && here.chips.join() === 'French Defence✕', `on the board: ${JSON.stringify(here)}`);
    // another group, and a line into it
    await page.click('.rep-actions button', 'Group');
    await page.waitFor(`document.querySelector('.rep-new input')`, { what: 'the new group’s name' });
    await page.type('.rep-new input', 'Sicilian');
    await page.click('.rep-new button', 'Make the group');
    await page.waitFor(`${folder('Sicilian')} && document.querySelector('.rep-target select')?.selectedOptions[0]?.textContent === 'Sicilian'`, { what: 'the new group, chosen for the next line' });
    await page.click('.board-controls button', 'Reset');
    // (the board takes the position after the screen's render: clicked sooner, the moves go to 3. Nc3's position)
    await page.waitFor(`!document.querySelector('.panel.moves .movelist .active') && [...document.querySelectorAll('.board-area cg-board piece')].some(p => p.cgKey === 'e2')`, { what: 'the starting position on the board' });
    const side = await page.eval(`document.querySelector('.board-area .cg-wrap').classList.contains('orientation-black') ? 'black' : 'white'`);
    for (const sq of ['e2', 'e4', 'c7', 'c5']) await page.clickSquare('.board-area .cg-wrap', sq, side);
    await page.waitFor(`document.querySelector('.panel.moves .movelist .active')?.textContent.includes('c5')`, { what: '1. e4 c5 on the board' });
    await page.click('.rep-actions button', 'Add current line');
    await page.waitFor(`${moves('Sicilian')} === 2 && ${moves('French Defence')} === 9`, { what: 'the line in Sicilian, its 1. e4 in both groups' });
    // each group its own notes: 1. e4's is the French Defence's — not in the Sicilian's lines, nor under them on the board
    const tip = (name, move) => `([...${folder(name)}.querySelectorAll('.rep-tree .vm')].find(v => v.textContent.startsWith(${JSON.stringify(move)}))?.title ?? '?')`;
    const notes = await page.eval(`({ french: ${tip('French Defence', '1. e4')}, sicilian: ${tip('Sicilian', '1. e4')}, board: document.querySelectorAll('.panel.moves .movelist .cm').length })`);
    assert(notes.french === 'The French begins' && notes.sicilian === '' && notes.board === 0, `1. e4's notes: ${JSON.stringify(notes)}`);
    const buttonOf = (name, label) => `[...${folder(name)}.querySelectorAll('.rep-group-head button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
    // Learn and Drill side by side; only learned lines are drilled: nothing to drill yet
    const sideBySide = await page.eval(`(([a, b]) => Math.abs(a.top - b.top) < 2 && Math.abs(a.right - b.left) < 6)(['Learn', 'Drill'].map(l => [...${folder('French Defence')}.querySelectorAll('.rep-group-head button')].find(b => b.textContent.trim() === l).getBoundingClientRect()))`);
    assert(sideBySide, 'Learn and Drill side by side');
    assert(await page.eval(`${buttonOf('French Defence', 'Drill')}.disabled && !${buttonOf('French Defence', 'Learn')}.disabled`), 'no learned lines yet: Drill is off, Learn is on');
    assert(/0\/2 learned/.test(await page.eval(`${folder('French Defence')}.querySelector('.rep-group-count').innerText`)), 'the group’s two lines, none learned');
    // Learn: the app gives the moves one by one, the student repeats them; a wrong move goes back; in-betweens from memory
    await page.eval(`(() => { window.ccPings = 0; const start = OscillatorNode.prototype.start; OscillatorNode.prototype.start = function (...a) { window.ccPings++; return start.apply(this, a); }; return true; })()`);
    await page.eval(`${buttonOf('French Defence', 'Learn')}.click()`);
    await page.waitFor(`/Your move: e6/.test(document.querySelector('.feedback')?.innerText || '')`, { timeout: 8000, what: 'the first move given, after 1. e4' });
    await page.clickSquare('.board-area .cg-wrap', 'a7', 'black');
    await page.clickSquare('.board-area .cg-wrap', 'a6', 'black');
    await page.waitFor(`/Not a6\\. Play e6/.test(document.querySelector('.feedback')?.innerText || '')`, { what: 'a wrong move answered' });
    await sleep(900);
    const pops = await learnToTheEnd(page, 'black');
    assert(pops.length === 2 && pops.every(p => /Line learned/.test(p)) && pops.some(p => /2 of 2/.test(p)), `the pop-ups: ${JSON.stringify(pops)}`);
    assert((await page.eval('window.ccPings')) === 8, `a ping (two notes, each with its overtone) for each line learned: ${await page.eval('window.ccPings')}`);
    await page.click('button', 'Stop learning');
    await page.waitFor(`/2\\/2 learned/.test(${folder('French Defence')}.querySelector('.rep-group-count').innerText) && ${buttonOf('French Defence', 'Learn')}.disabled && !${buttonOf('French Defence', 'Drill')}.disabled`, { what: 'the group learned' });
    assert(await page.eval(`${buttonOf('Sicilian', 'Drill')}.disabled && !${buttonOf('Sicilian', 'Learn')}.disabled`), 'the other group: nothing learned, nothing to drill');
    // the French Defence drilled on its own: the Sicilian's 1...c5 is not one of its moves
    await page.eval(`[...${folder('French Defence')}.querySelectorAll('.rep-group-head button')].find(b => b.textContent.trim() === 'Drill').click()`);
    await page.waitFor(`/Play your repertoire moves: French Defence/.test(document.querySelector('.feedback')?.innerText || '')`, { what: 'the drill of French Defence' });
    await sleep(1200); // (the drill plays 1. e4)
    await page.clickSquare('.board-area .cg-wrap', 'c7', 'black');
    await page.clickSquare('.board-area .cg-wrap', 'c5', 'black');
    await page.waitFor(`/c5 is not in French Defence\\. Play e6/.test(document.querySelector('.feedback')?.innerText || '')`, { what: 'the Sicilian’s move refused' });
    await sleep(900);
    await page.clickSquare('.board-area .cg-wrap', 'e7', 'black');
    await page.clickSquare('.board-area .cg-wrap', 'e6', 'black');
    await page.waitFor(`/French Defence · ✓ 1 · ✗ 1/.test(document.querySelector('.board-controls')?.innerText || '')`, { what: 'the drill’s count' });
    await page.click('button', 'Stop drill');
    // the group's learning progress reset, after asking: cancelled first, then done — the other group untouched
    const resetOf = name => `${folder(name)}.querySelector('.rep-group-head .reset-progress')`;
    await page.waitFor(`!document.querySelector('.feedback') && !${resetOf('French Defence')}.disabled && ${resetOf('Sicilian')}.disabled`, { what: 'the French Defence’s ↺ (the Sicilian has nothing to reset)' });
    await page.eval(`${resetOf('French Defence')}.click()`);
    await page.waitFor(`/Reset the learning progress of French Defence\\?/.test(document.querySelector('.modal h2')?.innerText || '')`, { what: 'the question' });
    const asked = await page.eval(`document.querySelector('.modal').innerText`);
    assert(/2 of its 2 lines are learned/.test(asked) && /Your other groups keep their progress\./.test(asked), `the question: ${asked}`);
    await page.click('.modal button', 'Cancel');
    await page.waitFor(`!document.querySelector('.modal')`, { what: 'the question gone' });
    assert(/2\/2 learned/.test(await page.eval(`${folder('French Defence')}.querySelector('.rep-group-count').innerText`)), 'nothing reset when cancelled');
    await page.eval(`${resetOf('French Defence')}.click()`);
    await page.waitFor(`document.querySelector('.modal')`, { what: 'the question again' });
    await page.click('.modal button', 'Reset progress');
    await page.waitFor(
      `!document.querySelector('.modal') && /0\\/2 learned/.test(${folder('French Defence')}.querySelector('.rep-group-count').innerText) && !${buttonOf('French Defence', 'Learn')}.disabled && ${buttonOf('French Defence', 'Drill')}.disabled && ${resetOf('French Defence')}.disabled`,
      { what: 'the French Defence to learn again: Learn on, Drill off' },
    );
    await page.waitFor(`/Progress reset: French Defence has every line to learn again/.test(document.querySelector('.toasts')?.innerText || '')`, { what: 'the toast' });
    assert(/0\/1 learned/.test(await page.eval(`${folder('Sicilian')}.querySelector('.rep-group-count').innerText`)), 'the Sicilian as it was');
    // a Learn gives its lines from the start again
    await page.eval(`${buttonOf('French Defence', 'Learn')}.click()`);
    await page.waitFor(`/Your move: e6/.test(document.querySelector('.feedback')?.innerText || '')`, { timeout: 8000, what: 'the first line given again' });
    await page.click('button', 'Stop learning');
    await page.waitFor(`!document.querySelector('.feedback')`, { what: 'the Learn stopped' });
    // a move both groups have, deleted from one: the other keeps it, with everything after it
    await page.eval(`[...${folder('Sicilian')}.querySelectorAll('.rep-tree .vm')].find(v => v.textContent.startsWith('1. e4')).click()`);
    await page.waitFor(`[...document.querySelectorAll('.rep-remove')].map(b => b.textContent.trim()).join() === 'Remove e4 from Sicilian'`, { what: 'the button names the group whose line was clicked' });
    await page.click('.rep-remove', 'Remove e4 from Sicilian');
    await page.waitFor(`${moves('Sicilian')} <= 0 && ${moves('French Defence')} === 9 && /Removed e4 from Sicilian \\(2 moves\\)/.test(document.querySelector('.toasts')?.innerText || '')`, { what: 'the Sicilian empty, French Defence whole' });
    // (the drill turned the board to Black's side)
    const turned = await page.eval(`document.querySelector('.board-area .cg-wrap').classList.contains('orientation-black') ? 'black' : 'white'`);
    for (const sq of ['c7', 'c5']) await page.clickSquare('.board-area .cg-wrap', sq, turned);
    await page.waitFor(`document.querySelector('.panel.moves .movelist .active')?.textContent.includes('c5')`, { what: '1...c5 on the board' });
    await page.click('.rep-actions button', 'Add current line');
    await page.waitFor(`${moves('Sicilian')} === 2 && ${moves('French Defence')} === 9`, { what: 'the line in the Sicilian again' });
    // a group deleted with its lines: 1. e4 stays, French Defence has it too
    await page.eval(`${folder('Sicilian')}.querySelector('button[title="Delete the group"]').click()`);
    await page.waitFor(`/Delete the group Sicilian\\?/.test(document.querySelector('.modal h2')?.innerText || '')`, { what: 'the delete dialog' });
    await page.click('.modal button', 'Delete it and its lines');
    await page.waitFor(`!${folder('Sicilian')} && ${moves('French Defence')} === 9 && document.querySelectorAll('.rep-group').length === 1`, { what: 'Sicilian gone, French Defence whole' });
    // Stockfish off on this screen: no evaluation bar; on again
    await page.click('.side-col.middle .engine .switch');
    await page.waitFor(`(b => b && getComputedStyle(b).visibility === 'hidden')(document.querySelector('.board-area .eval-bar.off'))`, { what: 'no bar with Stockfish off' });
    await page.click('.side-col.middle .engine .switch');
    await page.waitFor(`document.querySelector('.board-area .eval-bar') && !document.querySelector('.board-area .eval-bar.off')`, { what: 'the bar back' });
  });

  await step('openings: a very long note stays in a box of its own that scrolls — under the moves, and beside the board in a Learn and a Drill; the board, its controls and the panels do not move', async () => {
    const NAME = 'Long notes';
    const sentences = Array.from({ length: 24 }, (_, i) => `Sentence ${i + 1}: the knight heads for its outpost while the pawns hold the centre.`).join(' '); // (a PGN's note is kept up to 2,000 characters)
    const pgn = `[Event "${NAME}"]\n\n1. e4 {${sentences}} e5 2. Nf3 {${'x'.repeat(1500)}} Nc6 *`;
    const BOX = '.panel.move-note .move-comment';
    const folder = `[...document.querySelectorAll('.rep-group')].find(g => g.querySelector('.rep-group-name')?.textContent.includes('Long notes'))`;
    const groupButton = label => `[...${folder}.querySelectorAll('.rep-group-head button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
    const inTree = move => `[...${folder}.querySelectorAll('.rep-tree .vm')].find(v => v.textContent.startsWith(${JSON.stringify(move)}))`;
    const feedback = `document.querySelector('.feedback')?.innerText || ''`;
    const setSize = async (width, height) => {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await sleep(400); // (the columns and the board follow the window)
    };
    const boardReady = square => page.waitFor(`[...document.querySelectorAll('.board-area cg-board piece')].some(p => p.cgKey === ${JSON.stringify(square)})`, { what: `the piece on ${square}` });
    // what a note must not change, what must stay in the window
    const layout = () =>
      page.eval(`(box => ({ column: box('.board-col').width, board: box('.board-wrap').width, middle: box('.side-col.middle')?.width ?? 0, side: box('.side-col:not(.middle)').width, controls: box('.board-controls').bottom <= innerHeight, scrolled: document.querySelector('main').scrollTop }))(s => document.querySelector(s)?.getBoundingClientRect())`);
    const unmoved = async (plain, where) => {
      const now = await layout();
      assert(JSON.stringify(now) === JSON.stringify(plain), `${where}: ${JSON.stringify(now)} (without a note: ${JSON.stringify(plain)})`);
    };
    const noteFits = async (plain, where, title, body, box = BOX) => {
      await unmoved(plain, where);
      const n = await page.eval(`(n => n && { text: n.innerText, scrolls: n.scrollHeight > n.clientHeight, sideways: n.scrollWidth > n.clientWidth, inWindow: n.getBoundingClientRect().bottom <= innerHeight })(document.querySelector(${JSON.stringify(box)}))`);
      assert(n && n.text.startsWith(title) && body.test(n.text) && n.scrolls && !n.sideways && n.inWindow, `${where}, the note: ${JSON.stringify(n && { ...n, text: n.text.slice(0, 60) })}`);
    };
    await go(page, '#/openings');
    await page.click('.side-col:not(.middle) .tab', 'Repertoire');
    await page.click('button', 'White repertoire');
    await page.click('button', 'Import PGN');
    await page.waitFor(`document.querySelector('.modal textarea')`, { what: 'the import dialog' });
    await page.type('.modal textarea', pgn);
    await page.eval(`(s => { s.value = 'new'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })(document.querySelector('.modal select'))`);
    await page.waitFor(`document.querySelector('.modal input[type=text]')?.placeholder === ${JSON.stringify(NAME)}`, { what: 'the name suggested from the PGN' });
    await page.click('.modal .btn.primary', 'Import');
    await page.waitFor(`${folder}?.querySelectorAll('.rep-tree .vm').length === 4`, { what: 'the line in its group' });
    assert((await page.eval(`${inTree('1. e4')}.title.length`)) <= 601, 'the tooltip of the move in the repertoire is cut short');
    try {
      for (const [width, height] of [[1600, 900], [1200, 640]]) {
        await setSize(width, height);
        await page.click('.side-col:not(.middle) .tab', 'Repertoire');
        await page.click('.board-controls button', 'Reset');
        await boardReady('e2');
        const plain = await layout();
        // whatever is written under the board (a coach's long caption, a long message) scrolls there
        for (const kind of ['board-caption', 'feedback bad']) {
          await page.eval(`(c => { c.className = ${JSON.stringify(kind)}; c.id = 'long-text'; c.textContent = ${JSON.stringify(sentences)}; document.querySelector('.board-col').insertBefore(c, document.querySelector('.board-controls')); return true; })(document.createElement('div'))`);
          await unmoved(plain, `${width} px, a long text in .${kind}`);
          await page.eval(`(document.querySelector('#long-text').remove(), true)`);
        }
        if (width > 1280) {
          // going through the line: the box under the moves; another note starts at its top
          await page.eval(`${inTree('1. e4')}.click()`);
          await page.waitFor(`/Sentence 24/.test(document.querySelector('.panel.moves .move-comment')?.innerText || '')`, { what: 'the note under the moves' });
          await noteFits(plain, 'under the moves', '1. e4', /Sentence 24/, '.panel.moves .move-comment');
          await page.eval(`(document.querySelector('.panel.moves .move-comment').scrollTop = 200, true)`);
          await page.eval(`${inTree('2. Nf3')}.click()`);
          await page.waitFor(`/x{100}/.test(document.querySelector('.panel.moves .move-comment')?.innerText || '')`, { what: 'the next note' });
          assert((await page.eval(`document.querySelector('.panel.moves .move-comment').scrollTop`)) === 0, 'the next note starts at its top');
          await page.click('.board-controls button', 'Reset');
          await boardReady('e2');
        }
        // a Learn: the move given and its note, apart; then a note that is one long word
        await page.eval(`${groupButton('Learn')}.click()`);
        await page.waitFor(`/^Your move: e4$/.test(${feedback})`, { timeout: 8000, what: 'the first move given, without its note' });
        await noteFits(plain, `${width} px, the move given`, '1. e4', /Sentence 24/);
        await boardReady('e2');
        await page.clickSquare('.board-area .cg-wrap', 'e2', 'white');
        await page.clickSquare('.board-area .cg-wrap', 'e4', 'white');
        await page.waitFor(`/^Your move: Nf3$/.test(${feedback})`, { timeout: 8000, what: 'the second move given' });
        await noteFits(plain, `${width} px, one long word`, '2. Nf3', /x{100}/);
        await page.click('button', 'Stop learning');
        await page.waitFor(`!document.querySelector('.feedback') && !document.querySelector('.panel.move-note')`, { what: 'the note gone with the Learn' });
      }
      // (still the small window) the line learned, then a Drill: a wrong move, and the note of the right move
      await page.click('.board-controls button', 'Reset');
      await boardReady('e2');
      const plain = await layout();
      await page.eval(`${groupButton('Learn')}.click()`);
      await page.waitFor(`/^Your move: e4$/.test(${feedback})`, { timeout: 8000, what: 'the Learn again' });
      const fromMemory = page.waitFor(`/Now from memory/.test(${feedback}) && (document.querySelector('.panel.move-note') ? 'a note' : 'none')`, { interval: 50, timeout: 60000, what: 'the in-between' });
      await learnToTheEnd(page, 'white');
      assert((await fromMemory) === 'none', 'an in-between from memory starts without the note of the line before');
      await page.click('button', 'Stop learning');
      await page.waitFor(`${folder} && !${groupButton('Drill')}.disabled`, { what: 'the line learned' });
      await page.eval(`${groupButton('Drill')}.click()`);
      await page.waitFor(`/Play your repertoire moves: Long notes/.test(${feedback})`, { what: 'the drill' });
      await boardReady('d2');
      await page.clickSquare('.board-area .cg-wrap', 'd2', 'white');
      await page.clickSquare('.board-area .cg-wrap', 'd4', 'white');
      await page.waitFor(`/d4 is not in Long notes.*Play e4/.test(${feedback})`, { what: 'the wrong move answered' });
      await sleep(900); // (the wrong move is taken back)
      await boardReady('e2');
      await page.clickSquare('.board-area .cg-wrap', 'e2', 'white');
      await page.clickSquare('.board-area .cg-wrap', 'e4', 'white');
      await page.waitFor(`/^✓ 1\\. e4$/.test(${feedback})`, { what: 'the move answered, without its note' });
      await noteFits(plain, 'a Drill', '1. e4', /Sentence 24/);
      // the end of the line: its last note stays until the next line starts
      await boardReady('e5');
      await sleep(300);
      await page.clickSquare('.board-area .cg-wrap', 'g1', 'white');
      await page.clickSquare('.board-area .cg-wrap', 'f3', 'white');
      await page.waitFor(`/Line complete/.test(${feedback}) && /x{100}/.test(document.querySelector(${JSON.stringify(BOX)})?.innerText || '')`, { what: 'the end of the line, its note' });
      await page.waitFor(`!document.querySelector('.panel.move-note') && [...document.querySelectorAll('.board-area cg-board piece')].some(p => p.cgKey === 'e2')`, { what: 'the next line, without the note' });
      await page.click('button', 'Stop drill');
      // the group goes again, with its lines
      await page.waitFor(`!document.querySelector('.feedback')`, { what: 'the Drill stopped' });
      await page.eval(`${folder}.querySelector('button[title="Delete the group"]').click()`);
      await page.waitFor(`/Delete the group Long notes/.test(document.querySelector('.modal h2')?.innerText || '')`, { what: 'the delete dialog' });
      await page.click('.modal button', 'Delete it and its lines');
      await page.waitFor(`!${folder}`, { what: 'the group gone' });
    } finally {
      await page.send('Emulation.clearDeviceMetricsOverride');
    }
  });

  await step('openings: in a Learn a learned line comes back once at most, however often the in-betweens would take it', async () => {
    const folder = `[...document.querySelectorAll('.rep-group')].find(g => g.querySelector('.rep-group-name')?.textContent.includes('Three lines'))`;
    await go(page, '#/openings');
    await page.click('.side-col:not(.middle) .tab', 'Repertoire');
    await page.click('button', 'Black repertoire'); // (learnToTheEnd tells whose turn it is from the last move: Black's lines)
    await page.click('button', 'Import PGN');
    await page.waitFor(`document.querySelector('.modal textarea')`, { what: 'the import dialog' });
    await page.type('.modal textarea', `[Event "Three lines"]\n\n1. e4 e5 (1... d5) (1... g6) *`);
    await page.eval(`(s => { s.value = 'new'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })(document.querySelector('.modal select'))`);
    await page.waitFor(`document.querySelector('.modal input[type=text]')?.placeholder === 'Three lines'`, { what: 'the name suggested from the PGN' });
    await page.click('.modal .btn.primary', 'Import');
    await page.waitFor(`${folder}?.querySelectorAll('.rep-tree .vm').length === 4`, { what: 'the three lines' });
    // (the random numbers: an in-between takes a learned line whenever one can come; each "you still know it" counted)
    await page.eval(`(() => {
      window.ccStill = 0;
      let last = '';
      window.ccObserver = new MutationObserver(() => {
        const t = document.querySelector('.feedback')?.innerText || '';
        if (t !== last && /still know/.test(t)) window.ccStill++;
        last = t;
      });
      window.ccObserver.observe(document.querySelector('.board-col'), { subtree: true, childList: true, characterData: true });
      window.ccRandom = Math.random;
      Math.random = () => 0.01;
      return true;
    })()`);
    try {
      await page.eval(`[...${folder}.querySelectorAll('.rep-group-head button')].find(b => b.textContent.trim() === 'Learn').click()`);
      await page.waitFor(`/^Your move: /.test(document.querySelector('.feedback')?.innerText || '')`, { timeout: 8000, what: 'the Learn' });
      await learnToTheEnd(page, 'black');
    } finally {
      await page.eval(`(Math.random = window.ccRandom, window.ccObserver.disconnect(), true)`);
    }
    const times = await page.eval('window.ccStill');
    assert(times === 1, `the learned line came back ${times} times`);
    await page.click('button', 'Stop learning');
    await page.waitFor(`!document.querySelector('.feedback')`, { what: 'the Learn stopped' });
    await page.eval(`${folder}.querySelector('button[title="Delete the group"]').click()`);
    await page.waitFor(`/Delete the group Three lines/.test(document.querySelector('.modal h2')?.innerText || '')`, { what: 'the delete dialog' });
    await page.click('.modal button', 'Delete it and its lines');
    await page.waitFor(`!${folder}`, { what: 'the group gone' });
  });

  await step('train: exercises — the one on the board highlighted in the deck, the ones done marked', async () => {
    await go(page, '#/train');
    await page.waitFor(`document.body.innerText.includes('Generate from my games')`, { what: 'exercises' });
    // (the coach's terminal moves into this screen's panel once the screen is there)
    await page.waitFor(`[...document.querySelectorAll('.xterm-helper-textarea')].some(t => t.offsetParent)`, { what: 'the coach panel' });
    await ask(page, 'Please make me two exercises');
    await page.waitFor(`/create_exercise: ok ok/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 30000, what: 'the coach’s answer' });
    const item = name => `[...document.querySelectorAll('.ex-list .item')].find(i => i.innerText.includes(${JSON.stringify(name)}))`;
    await page.waitFor(`document.querySelectorAll('.ex-list .item').length === 2 && ${item('Back rank')}?.classList.contains('active')`, { timeout: 15000, what: 'the first exercise on the board, highlighted' });
    assert((await page.eval(`document.querySelectorAll('.ex-list .item.active, .ex-list .item.done').length`)) === 1, 'one highlighted, none done yet');
    // solved: marked done at once, still highlighted while it is on the board
    await page.clickSquare('.board-area .cg-wrap', 'd1');
    await page.clickSquare('.board-area .cg-wrap', 'd8');
    await page.waitFor(`/Correct/.test(document.querySelector('.feedback')?.innerText || '')`, { timeout: 15000, what: 'the answer checked' });
    await page.waitFor(`(i => i.classList.contains('active') && i.classList.contains('done') && /✓ Done/.test(i.innerText))(${item('Back rank')})`, { what: 'the solved exercise marked done' });
    // the next one: highlighted in its turn
    await page.click('button', 'Next exercise');
    await page.waitFor(`${item('Queen')}.classList.contains('active') && !${item('Back rank')}.classList.contains('active') && /✓ Done/.test(${item('Back rank')}.innerText) && !/Done/.test(${item('Queen')}.innerText)`, { what: 'the second exercise highlighted, the first still done' });
  });

  await step('train: a lesson the coach plays out with the student — its reply played on their board (make_move), a FEN with a slip refused, the board on their side', async () => {
    await page.click('.tabs .tab', 'Lessons');
    await page.waitFor(`[...document.querySelectorAll('.xterm-helper-textarea')].some(t => t.offsetParent)`, { what: 'the coach panel' });
    await ask(page, 'Please play the opposition with me');
    await page.waitFor(`/lesson shown: ok/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 20000, what: 'the lesson position' });
    await page.waitFor(`/The opposition/.test(document.querySelector('.board-caption')?.innerText || '')`, { what: 'the position with its caption' });
    await page.clickSquare('.board-area .cg-wrap', 'e3');
    await page.clickSquare('.board-area .cg-wrap', 'e4');
    await page.waitFor(`/make_move: ok/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 20000, what: 'the coach’s reply' });
    assert(/slip refused: yes/.test(await term(page)), 'the reply written with the wrong side to move was refused');
    await page.waitFor(`[...document.querySelectorAll('.movelist .ml-move:not(.empty)')].map(m => m.querySelector('span')?.textContent).join(' ') === 'Ke4 Kd6'`, { what: 'the student’s move and the coach’s reply in one game' });
    assert(await page.eval(`document.querySelector('.board-area .cg-wrap').classList.contains('orientation-white')`), 'the board still faces the student’s side');
  });

  await step('book reader: an EPUB and a PDF added, read aloud, the board plays the moves, the student’s own move, a move clicked, the place kept', async () => {
    const dir = join(TMP, 'e2e-books');
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    await makeEpub(join(dir, 'test-book.epub'));
    makePdf(join(dir, 'test-book.pdf'));
    await go(page, '#/books');
    await page.waitFor(`document.body.innerText.includes('No books yet')`, { what: 'the empty book list' });
    await page.setFiles('input[type=file][accept*=".epub"]', [join(dir, 'test-book.epub'), join(dir, 'test-book.pdf')]);
    await page.waitFor(`document.querySelectorAll('.book-card').length === 2 && document.querySelector('.book-cover img')`, { timeout: 30000, what: 'the two books, with a cover' });
    // a stand-in for the voice: nothing is said out loud, every part "takes" 100 ms
    await page.eval(`(() => { window.ccSaid = []; speechSynthesis.speak = u => { window.ccSaid.push(u.text); setTimeout(() => u.onend?.(), 100); }; speechSynthesis.cancel = () => {}; return true; })()`);
    const active = `(document.querySelector('.book-side .movelist .active')?.innerText || '')`; // (in brackets: compared with ===)
    await page.click('.book-card', 'EPUB');
    await page.waitFor(`document.querySelectorAll('.bk-flow .bk-m').length === 36`, { timeout: 30000, what: 'the 36 moves marked on the EPUB page' });
    assert(!(await page.eval(`!!document.querySelector('.bk-flow :is(script, style, a, [onclick], [style*="red"])')`)), 'nothing of the book’s own markup on the page');
    await page.click('.book-play');
    await page.waitFor(`window.ccSaid.includes('11. bishop takes f6')`, { timeout: 20000, what: 'the reading' });
    await page.waitFor(`/Bxf6|Nxf6|g5|Nd7|f5/.test(${active})`, { what: 'the board following the reading' });
    await page.waitFor(`window.ccSaid.includes('White wants the d5 square for a knight.')`, { what: 'a sentence with a square in it, said at once' });
    // ← while it reads: the reading pauses, the board one move back; → on again, ← back, the reading still waiting
    await page.press('ArrowLeft');
    await page.waitFor(`!document.querySelector('.book-play').innerText.includes('Pause')`, { what: 'the reading paused by ←' });
    const back = JSON.stringify(await page.eval(active));
    await page.press('ArrowRight');
    await page.waitFor(`${active} !== ${back}`, { what: 'a move on (→)' });
    await page.press('ArrowLeft');
    await page.waitFor(`${active} === ${back}`, { what: 'a move back again (←)' });
    const saidSoFar = await page.eval('window.ccSaid.length');
    await sleep(600);
    assert((await page.eval('window.ccSaid.length')) === saidSoFar && (await page.eval(`document.querySelector('.book-play').innerText`)).includes('Continue'), 'the reading waiting while the student goes through the moves');
    const said = await page.eval('window.ccSaid.slice(0, 6)');
    assert(JSON.stringify(said) === '["The Najdorf","Game 1","1. e4","c5","2. knight to f3","d6"]', `said: ${JSON.stringify(said)}`);
    // Stockfish on the reader's board: its evaluation bar and its lines (the Book reader's own switch)
    await page.waitFor(`document.querySelector('.book-side .board-area .eval-bar') && /depth [1-9]/.test(document.querySelector('.book-side .book-engine')?.innerText || '')`, { timeout: 30000, what: 'Stockfish on the reader’s board' });
    // a move of the student's own on the board: the reading pauses; ▶ Continue reads on, and the board keeps the
    // student's move until the reading plays the book's next one (a part "takes" 1.5 s here, to look in between)
    await page.eval(`([...document.querySelectorAll('.bk-flow .bk-m')].find(e => e.textContent === '12.g5').click(), true)`);
    await page.waitFor(`${active} === 'g5'`, { what: '12.g5 on the board' });
    await page.eval(`(() => { window.ccSaid = []; speechSynthesis.speak = u => { window.ccSaid.push(u.text); setTimeout(() => u.onend?.(), 1500); }; return true; })()`);
    await page.click('.book-play');
    await page.waitFor(`window.ccSaid.length === 1`, { what: 'the reading after 12.g5' });
    await page.clickSquare('.book-side .board-area .cg-wrap', 'b5');
    await page.clickSquare('.book-side .board-area .cg-wrap', 'b4');
    await page.waitFor(`${active} === 'b4' && document.querySelector('.book-play').innerText.includes('Continue')`, { what: 'the student’s move on the board, the reading paused' });
    await sleep(2000);
    assert((await page.eval('window.ccSaid.length')) === 1 && (await page.eval(active)) === 'b4', 'nothing more read, the student’s move still on the board');
    // ← and → through the student's move and the book's before it, then on again to the student's move
    await page.press('ArrowLeft');
    await page.waitFor(`${active} === 'g5'`, { what: 'the book’s move before the student’s (←)' });
    await page.press('ArrowLeft');
    await page.waitFor(`${active} === 'Nxf6'`, { what: 'one more move back (←)' });
    await page.press('ArrowRight');
    await page.press('ArrowRight');
    await page.waitFor(`${active} === 'b4' && document.querySelector('.book-play').innerText.includes('Continue')`, { what: 'on again to the student’s move (→ →)' });
    await page.click('.book-play');
    await page.waitFor(`window.ccSaid.length === 2`, { what: 'the reading going on' });
    assert((await page.eval(active)) === 'b4', 'the student’s move on the board until the book’s next move');
    await page.waitFor(`${active} === 'Nd7'`, { timeout: 5000, what: 'the book’s next move on the board' });
    await page.click('.book-play');
    const again = await page.eval('window.ccSaid.slice(0, 2)');
    assert(again[0] === again[1] && /d7/.test(again[0]), `the part it stopped in, said again: ${JSON.stringify(again)}`);
    await page.eval(`(speechSynthesis.speak = u => { window.ccSaid.push(u.text); setTimeout(() => u.onend?.(), 100); }, true)`);
    // a move clicked on the page: the board shows it; the reading goes on after it (and is kept)
    await page.eval(`([...document.querySelectorAll('.bk-flow .bk-m')].find(e => e.textContent === '10.Bd3').click(), true)`);
    await page.waitFor(`${active} === '10.Bd3'`, { what: 'the variation’s move on the board' }); // (a variation's move: with its number)
    await sleep(500); // (the page marks the new sentence a moment after the board shows the move)
    const at = await page.waitFor(`document.querySelector('.bk-flow .bk-cur')?.textContent`, { what: 'the sentence after it' });
    await go(page, '#/books');
    await page.waitFor(`/EPUB · 3 chapters · \\d+% read/.test(document.querySelector('.book-grid')?.innerText || '')`, { what: 'the share read' });
    await page.click('.book-card', 'EPUB');
    await page.waitFor(`document.querySelector('.bk-flow .bk-cur')?.textContent === ${JSON.stringify(at)}`, { timeout: 20000, what: 'the place kept' });
    // its diagram, a picture of a board (merida pieces on coloured squares): read — the position after 15...Bf8 —, clicked
    await page.waitFor(`document.querySelectorAll('.bk-flow .bk-figure[data-d]').length === 1 && !document.querySelector('.bk-flow .bk-figure.unread')`, { timeout: 30000, what: 'the EPUB’s diagram, read' });
    await page.eval(`(document.querySelector('.bk-flow .bk-figure[data-d]').click(), true)`);
    await page.waitFor(`${active} === 'Bf8' && document.querySelector('.bk-flow .bk-figure.bk-shown')`, { what: 'the diagram’s position on the board, marked on the page' });
    // a game in descriptive notation (chapter 3): its moves marked, read aloud as the board plays them, through its
    // diagram (cburnett pieces on grey squares) to the moves after it
    await page.eval(`(s => (s.value = '2', s.dispatchEvent(new Event('change', { bubbles: true })), true))(document.querySelector('.book-chapters'))`);
    await page.waitFor(`document.querySelectorAll('.bk-flow .bk-m').length === 22 && document.querySelector('.bk-flow .bk-figure[data-d]:not(.unread)')`, { timeout: 30000, what: 'the 22 moves of the old game marked, its diagram read' });
    await page.eval(`(window.ccSaid = [], true)`);
    await page.click('.book-play');
    await page.waitFor(`window.ccSaid.includes('9. h3')`, { timeout: 30000, what: 'the reading past the diagram' });
    await page.waitFor(`/h3|Na5|Bc2|c5|d4|Qc7/.test(${active})`, { what: 'the board playing the moves after the diagram' });
    await page.click('.book-play');
    const old = await page.eval('window.ccSaid.slice(0, 8)');
    assert(JSON.stringify(old) === '["An Old Game","Game 3","1. e4","e5","2. knight to f3","knight to c6","3. bishop to b5","a6"]', `said: ${JSON.stringify(old)}`);
    // the PDF: its text over the page, the moves marked, a sentence clicked
    await go(page, '#/books');
    await page.waitFor(`document.querySelectorAll('.book-card').length === 2`, { what: 'the books' });
    await page.click('.book-card', 'PDF');
    await page.waitFor(`document.querySelectorAll('.bk-pdf .textLayer .bk-m').length === 36`, { timeout: 30000, what: 'the 36 moves marked on the PDF page' });
    await page.eval(`([...document.querySelectorAll('.bk-pdf .textLayer [data-s]')].find(e => e.textContent.includes('White wants')).click(), true)`);
    await page.waitFor(`/White wants/.test([...document.querySelectorAll('.bk-pdf .bk-cur')].map(e => e.textContent).join(''))`, { what: 'the sentence clicked' });
    await page.waitFor(`${active} === 'f5'`, { what: 'the position before it on the board' });
    await page.press('ArrowRight', { shift: true });
    await page.waitFor(`/Black can also consider/.test([...document.querySelectorAll('.bk-pdf .bk-cur')].map(e => e.textContent).join(''))`, { what: 'the next sentence (Shift + →)' });
    await page.click('.book-head button', 'Fit width');
    await page.waitFor(`document.querySelector('.book-page.bk-wide') && document.querySelector('.bk-sheet').offsetWidth > document.querySelector('.book-page').clientWidth * 0.9`, { what: 'the page as wide as the panel' });
    // a size of the student's (the slider: 150% of the panel's width, the page scrolling both ways), then the whole page
    await page.eval(`(s => (s.value = '150', s.dispatchEvent(new Event('input', { bubbles: true })), true))(document.querySelector('.book-zoom input[type=range]'))`);
    await page.waitFor(`document.querySelector('.book-page.bk-zoom') && document.querySelector('.book-zoom-pct')?.textContent === '150%' && document.querySelector('.bk-sheet').offsetWidth > document.querySelector('.book-page').clientWidth * 1.3`, { what: 'the page at 150% of the panel’s width' });
    await page.click('.book-head button', 'Whole page');
    await page.waitFor(`!document.querySelector('.book-page.bk-zoom') && !document.querySelector('.book-page.bk-wide') && document.querySelector('.bk-sheet').offsetHeight <= document.querySelector('.book-page').clientHeight`, { what: 'the whole page again' });
    // a page by its number: g puts the cursor in the page box, the number typed, then Enter
    await page.press('g');
    await page.waitFor(`document.activeElement?.classList.contains('book-page-no')`, { what: 'the page box (g)' });
    await page.keyboard('3', { enter: true });
    await page.waitFor(`document.querySelector('.book-page-no').value === '3' && document.activeElement !== document.querySelector('.book-page-no') && /An Old Game/.test(document.querySelector('.bk-pdf .textLayer')?.textContent || '')`, { timeout: 20000, what: 'page 3, gone to by its number' });
  });

  await step('book reader: a scanned PDF — its words read by OCR, its hatched diagrams found and read, the board showing them', async () => {
    const dir = join(TMP, 'e2e-books');
    await makeScannedPdf(join(dir, 'scanned-book.pdf'));
    await go(page, '#/books');
    await page.waitFor(`document.querySelectorAll('.book-card').length === 2`, { what: 'the books' });
    await page.setFiles('input[type=file][accept*=".epub"]', [join(dir, 'scanned-book.pdf')]);
    await page.waitFor(`document.querySelectorAll('.book-card').length === 3`, { timeout: 30000, what: 'the scanned book' });
    await page.click('.book-card', 'Scanned');
    const active = `(document.querySelector('.book-side .movelist .active')?.innerText || '')`; // (in brackets: compared with ===)
    // its text: Tesseract's words over the picture, the moves marked (read right, though the OCR takes a 5 for an s)
    await page.waitFor(`document.querySelectorAll('.bk-pdf .textLayer.bk-ocr .bk-m').length >= 13`, { timeout: 120000, what: 'the moves of the scanned page, read by OCR' });
    const words = await page.eval(`document.querySelector('.bk-pdf .textLayer.bk-ocr').innerText.replace(/\\s+/g, ' ')`);
    assert(/The pieces stand like this at the start/.test(words) && /Ruy Lopez/.test(words), `the page's words: ${words.slice(0, 200)}`);
    // its two diagrams, read: the second one is the position the moves above it reached
    await page.waitFor(`document.querySelectorAll('.bk-diagram').length === 2 && !document.querySelector('.bk-diagram.unread')`, { timeout: 30000, what: 'the two diagrams, read' });
    await page.eval(`(document.querySelectorAll('.bk-diagram')[1].click(), true)`);
    await page.waitFor(`${active} === 'a6' && document.querySelector('.bk-diagram.bk-shown') === document.querySelectorAll('.bk-diagram')[1]`, { what: 'the diagram’s position on the board, marked on the page' });
    // the diagram set right on the board editor (a piece taken away): the board shows it, and it is kept with the book
    const onBoard = sq => `[...document.querySelectorAll('.book-side .board-area cg-board piece')].some(p => p.cgKey === '${sq}')`;
    await page.click('.book-controls button', 'Fix diagram');
    await page.waitFor(`document.querySelectorAll('.board-editor cg-board piece').length >= 30`, { what: 'the board editor with the diagram’s pieces' });
    await checkRankLabels(page, '.board-editor .cg-wrap', 'the board editor');
    await page.click('.board-editor button', 'Remove');
    await page.clickSquare('.board-editor .cg-wrap', 'h2');
    await page.waitFor(`![...document.querySelectorAll('.board-editor cg-board piece')].some(p => p.cgKey === 'h2')`, { what: 'the h2 pawn taken away' });
    await page.click('.board-editor button', 'Save the position');
    await page.waitFor(`!document.querySelector('.board-editor') && ${onBoard('g2')} && !${onBoard('h2')}`, { timeout: 15000, what: 'the position as set, on the board' });
    await go(page, '#/books');
    await page.waitFor(`document.querySelectorAll('.book-card').length === 3`, { what: 'the books' });
    await page.click('.book-card', 'Scanned');
    await page.waitFor(`document.querySelectorAll('.bk-diagram').length === 2 && !document.querySelector('.bk-diagram.unread')`, { timeout: 60000, what: 'the scanned book again' });
    await page.eval(`(document.querySelectorAll('.bk-diagram')[1].click(), true)`);
    await page.waitFor(`${onBoard('g2')} && !${onBoard('h2')}`, { what: 'the position set right, kept with the book' });
    // read aloud from the start: the board shows the first diagram, then plays the moves (3.Bbs said as bishop to b5)
    await page.eval(`(window.ccSaid = [], true)`);
    await page.eval(`([...document.querySelectorAll('.bk-pdf .textLayer [data-s]')].find(e => e.textContent.includes('Scanned')).click(), true)`);
    await page.click('.book-play');
    await page.waitFor(`window.ccSaid.includes('3. bishop to b5')`, { timeout: 20000, what: 'a move read by OCR, said right' });
    await page.waitFor(`/Bb5|a6|Ba4/.test(${active})`, { what: 'the board playing the moves after the diagram' });
    await page.click('.book-play');
    const said = await page.eval('window.ccSaid.slice(0, 4)');
    assert(JSON.stringify(said) === '["Scanned Test Book","The pieces stand like this at the start:","1. e4","e5"]', `said: ${JSON.stringify(said)}`);
  });

  await step('the coach reads the student’s books (list_books, read_book, search_books): its moves in plain notation, diagrams as FENs, a scanned page read when asked for; the Book reader then opens that book as it is', async () => {
    const dir = join(TMP, 'e2e-books');
    await makeScannedPdf(join(dir, 'second-scan.pdf'), 'Second Scan');
    await go(page, '#/books');
    await page.waitFor(`document.querySelectorAll('.book-card').length === 3`, { what: 'the books' });
    await page.setFiles('input[type=file][accept*=".epub"]', [join(dir, 'second-scan.pdf')]);
    await page.waitFor(`document.querySelectorAll('.book-card').length === 4`, { timeout: 30000, what: 'a scanned book nobody has opened' });
    assert(/only the pages your coach reads go/.test(await page.eval('document.body.innerText')), 'the student is told what the coach’s reading sends');
    await go(page, '#/analysis');
    await page.waitFor(`[...document.querySelectorAll('.xterm-helper-textarea')].some(t => t.offsetParent)`, { what: 'the coach panel' });
    await ask(page, 'Please look in my books');
    await page.waitFor(`/Books done:/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 150000, what: 'the coach going through the books' });
    assert((await term(page)).includes('Books done: all ok'), `what the coach got of the books: ${(await term(page)).slice(-700)}`);
    await page.waitFor(`document.querySelector('.board-caption')?.innerText.includes('From your book')`, { what: 'the book’s diagram shown on the board' });
    // the Book reader opens the book the coach read: what was read of it is there, at once (no OCR again)
    await go(page, '#/books');
    await page.waitFor(`document.querySelectorAll('.book-card').length === 4`, { what: 'the books' });
    await page.click('.book-card', 'Second Scan');
    await page.waitFor(`document.querySelectorAll('.bk-pdf .textLayer.bk-ocr .bk-m').length >= 13 && document.querySelectorAll('.bk-diagram').length === 2`, { timeout: 15000, what: 'the page the coach had read, kept' });
    assert(!(await page.eval(`/scanned pages read/.test(document.querySelector('.book-status')?.innerText || '')`)), 'nothing left to scan of it');
    // the book open in the reader: the coach reads the same copy of it, and the reader goes on after it
    await go(page, '#/books');
    await page.waitFor(`document.querySelectorAll('.book-card').length === 4`, { what: 'the books' });
    await page.click('.book-card', 'PDF · 3 pages');
    await page.waitFor(`document.querySelector('.book-page-no') && document.querySelectorAll('.bk-pdf .textLayer .bk-m').length > 10`, { timeout: 20000, what: 'the PDF in the reader' });
    await page.press('g');
    await page.waitFor(`document.activeElement?.classList.contains('book-page-no')`, { what: 'the page box (g)' });
    await page.keyboard('2', { enter: true });
    await page.waitFor(`document.querySelector('.book-page-no').value === '2' && /Queen's Gambit/.test(document.querySelector('.bk-pdf .textLayer')?.textContent || '')`, { timeout: 20000, what: 'page 2 in the reader' });
    await sleep(1600); // (the place is saved after a second)
    await page.eval(`(location.hash = '#/analysis', true)`);
    await page.waitFor(`[...document.querySelectorAll('.xterm-helper-textarea')].some(t => t.offsetParent)`, { what: 'the coach panel' });
    await ask(page, 'What am I reading?');
    await page.waitFor(`/reading: /.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 20000, what: 'the coach reading where the student is' });
    assert((await term(page)).includes('reading: ok'), `the coach at the student's place: ${(await term(page)).slice(-300)}`);
  });

  await step('going through a line: a sound for every move, back too; holding a key runs through every move, none skipped, and stops when it is let go', async () => {
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
    await go(page, '#/analysis');
    await page.waitFor(`[...document.querySelectorAll('.xterm-helper-textarea')].some(t => t.offsetParent)`, { what: 'the coach panel' });
    await ask(page, 'Please show the long line');
    await page.waitFor(`/long line: ok/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 15000, what: 'the line on the board' });
    await page.click('.side-col.middle .tab', 'Moves');
    await page.waitFor(`document.querySelector('.movelist .active')?.textContent.includes('b4')`, { timeout: 10000, what: 'the end of the line' });
    await sleep(400);
    await page.eval(`(() => {
      window.ccS = { sounds: 0, seen: [], on: true };
      for (const [proto, name] of [[HTMLMediaElement.prototype, 'play'], [AudioBufferSourceNode.prototype, 'start']]) { const f = proto[name]; proto[name] = function (...a) { window.ccS.sounds++; return f.apply(this, a); }; }
      const look = () => { if (!window.ccS.on) return; const k = [...document.querySelectorAll('.board-area cg-board piece:not(.fading)')].map(p => p.cgKey + [...p.classList].filter(c => /^(white|black|pawn|knight|bishop|rook|queen|king)$/.test(c)).sort()).sort().join(); if (window.ccS.seen.at(-1)?.k !== k) window.ccS.seen.push({ k, t: performance.now() }); requestAnimationFrame(look); };
      look();
      return true;
    })()`);
    const seen = `window.ccS.seen.length`;
    await page.eval(`(document.activeElement?.blur(), true)`); // (the keys go to the terminal while it has the focus)
    // a tap back: one move, its sound; a tap on: the same
    await page.press('ArrowLeft');
    await page.waitFor(`document.querySelector('.movelist .active')?.textContent.includes('g5')`, { what: 'one move back' });
    await page.press('ArrowRight');
    await page.waitFor(`document.querySelector('.movelist .active')?.textContent.includes('b4')`, { what: 'one move on' });
    await sleep(300);
    assert((await page.eval('window.ccS.sounds')) === 2, `a sound for each way: ${await page.eval('window.ccS.sounds')}`);
    // held back to the start, then on to the end: all 24 moves, each drawn, each with its sound
    await page.eval(`(window.ccS.seen = window.ccS.seen.slice(-1), window.ccS.sounds = 0, true)`);
    await holdKey(page, 'ArrowLeft', 1500);
    const released = await page.eval('performance.now()');
    await sleep(500);
    const back = await page.eval(`({ n: ${seen}, sounds: window.ccS.sounds, last: window.ccS.seen.at(-1).t, active: !!document.querySelector('.movelist .active') })`);
    assert(back.n === 25 && back.sounds === 24 && !back.active, `held back: ${JSON.stringify(back)}`);
    assert(back.last <= released + 60, `nothing moved after the key was let go (${Math.round(back.last - released)} ms)`);
    await page.eval(`(window.ccS.seen = window.ccS.seen.slice(-1), window.ccS.sounds = 0, true)`);
    await holdKey(page, 'ArrowRight', 1500);
    await sleep(400);
    const on = await page.eval(`({ n: ${seen}, sounds: window.ccS.sounds, text: document.querySelector('.movelist .active')?.textContent })`);
    assert(on.n === 25 && on.sounds === 24 && /b4/.test(on.text), `held on: ${JSON.stringify(on)}`);
    await page.eval(`(window.ccS.on = false, true)`);
  });

  await step('panels resized by pulling on their sides: what grows takes the room of its neighbour, within limits', async () => {
    const widths = `(() => ({ board: document.querySelector('.board-wrap').offsetWidth, mid: document.querySelector('.side-col.middle').offsetWidth, side: document.querySelector('.side-col:not(.middle)').offsetWidth, scroll: document.querySelector('.workspace').scrollWidth - document.querySelector('.workspace').clientWidth }))()`;
    const start = await page.eval(widths);
    assert(start.board > 300 && start.mid >= 270 && start.side >= 340, `the default layout: ${JSON.stringify(start)}`);
    assert((await page.eval(`document.querySelector('.workspace').style.cssText`)) === '', 'nothing set before the student resizes');
    await drag(page, '.board-col > .split', -120);
    const smaller = await page.eval(widths);
    assert(Math.abs(smaller.board - (start.board - 120)) <= 2 && Math.abs(smaller.mid - (start.mid + 120)) <= 2 && smaller.side === start.side, `the board smaller, the column beside it bigger: ${JSON.stringify(smaller)}`);
    await drag(page, '.side-col.middle > .split', -60);
    const mid = await page.eval(widths);
    assert(Math.abs(mid.mid - (smaller.mid - 60)) <= 2 && Math.abs(mid.side - (smaller.side + 60)) <= 2 && mid.board === smaller.board, `the middle column and the side: ${JSON.stringify(mid)}`);
    // the limits: dragged as far as can be, nothing breaks
    await drag(page, '.board-col > .split', -2000);
    const least = await page.eval(widths);
    assert(least.board === 260 && least.scroll <= 0, `the smallest board: ${JSON.stringify(least)}`);
    await drag(page, '.board-col > .split', 2000);
    const most = await page.eval(widths);
    assert(most.mid >= 220 && most.board <= 900 - 50 - 118 && most.scroll <= 0, `the largest board: ${JSON.stringify(most)}`);
    await drag(page, '.side-col.middle > .split', 2000);
    const wide = await page.eval(widths);
    assert(wide.side >= 340 && wide.scroll <= 0, `the middle column at its largest: ${JSON.stringify(wide)}`);
    // in the Book reader: the page and the board's column, and the board and the panel under it
    await go(page, '#/books');
    await page.waitFor(`document.querySelectorAll('.book-card').length === 4`, { what: 'the books' });
    await page.click('.book-card', 'PDF · 3 pages');
    await page.waitFor(`document.querySelector('.book-page-no') && document.querySelector('.bk-pdf .textLayer [data-s]')`, { timeout: 20000, what: 'the book' });
    const book = `(() => ({ page: document.querySelector('.book-main').offsetWidth, side: document.querySelector('.book-side').offsetWidth, board: document.querySelector('.book-side .board-wrap').offsetWidth, panel: document.querySelector('.book-side .panel.grow').offsetHeight, over: document.querySelector('.book-side').scrollHeight - document.querySelector('.book-side').clientHeight }))()`;
    const b0 = await page.eval(book);
    await drag(page, '.book-side > .split', -100);
    const b1 = await page.eval(book);
    assert(Math.abs(b1.side - b0.side - 100) <= 2 && Math.abs(b0.page - b1.page - 100) <= 2, `the column bigger, the page smaller: ${JSON.stringify([b0, b1])}`);
    await drag(page, '.book-side .split-y', -80, -80);
    const b2 = await page.eval(book);
    assert(b2.board < b1.board && b2.panel > b1.panel && b2.over <= 0, `the board smaller, the panel under it bigger: ${JSON.stringify([b1, b2])}`);
    await drag(page, '.book-side .split-y', 0, 2000);
    const b3 = await page.eval(book);
    assert(b3.panel >= 190 && b3.over <= 0, `the largest board: ${JSON.stringify(b3)}`);
    await page.send('Emulation.clearDeviceMetricsOverride');
  });

  await step('book reader: the coach under the board, a toggle with the moves — a quick request for the page, the reading paused by asking, a position it shows and the student’s answer', async () => {
    assert(await page.eval(`!!document.querySelector('.book-side .book-engine') && !document.querySelector('.book-side .term-coach')`), 'the moves first');
    await page.click('.book-side .tab', 'Coach');
    await page.waitFor(`document.querySelector('.book-side .term-coach .xterm-rows') && !document.querySelector('.book-side .book-engine')`, { what: 'the coach’s panel' });
    const head = await page.eval(`[...document.querySelector('.book-side .term-coach .panel-head').querySelectorAll('button')].map(b => b.textContent.trim()).join()`);
    assert(head === 'Moves,Coach,Chat,CLI', `its head: ${head}`);
    assert(/tokens or credits/.test(await page.eval(`document.querySelector('.book-side .coach-disclaimer').innerText`)), 'the disclaimer');
    // the reading pauses when the student goes to ask
    await page.click('.book-play');
    await page.waitFor(`document.querySelector('.book-play').innerText.includes('Pause')`, { what: 'the reading' });
    await page.eval(`(document.querySelector('.book-side .term-box').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })), true)`);
    await page.waitFor(`!document.querySelector('.book-play').innerText.includes('Pause')`, { what: 'the reading paused' });
    // the same in the chat view
    await page.click('.book-side .coach-mode-toggle button', 'Chat');
    await page.waitFor(`document.querySelector('.book-side .harness-compose textarea')`, { what: 'the chat view under the board' });
    await page.click('.book-play');
    await page.waitFor(`document.querySelector('.book-play').innerText.includes('Pause')`, { what: 'the reading again' });
    await page.eval(`(document.querySelector('.book-side .harness-compose textarea').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })), true)`);
    await page.waitFor(`!document.querySelector('.book-play').innerText.includes('Pause')`, { what: 'the reading paused by the chat view' });
    await page.screenshot(join(TMP, 'chat-book.png')).catch(() => {});
    const fits = await page.eval(`(p => Object.fromEntries(['.harness-compose .btn.primary', '.quick .btn', '.coach-disclaimer'].map(s => [s, Math.round(p.getBoundingClientRect().bottom - p.querySelector(s).getBoundingClientRect().bottom)])))(document.querySelector('.book-side .term-coach'))`);
    assert(Object.values(fits).every(d => d >= 0), `Send, the quick buttons and the disclaimer are inside the panel: ${JSON.stringify(fits)}`);
    await page.click('.book-side .coach-mode-toggle button', 'CLI');
    await page.waitFor(`document.querySelector('.book-side .term-coach .xterm-rows')`, { what: 'the terminal under the board' });
    await page.click('.book-side .quick .btn', 'Explain this page');
    await page.waitFor(`/explained: page \\d+ read/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 20000, what: 'the page explained' });
    // a position the coach shows, with its question: the student's move is its answer, its reply goes on from it
    await ask(page, 'Please quiz me from the book');
    await page.waitFor(`/quiz seen: waiting/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 15000, what: 'the question' });
    await page.waitFor(`/Your turn/.test(document.querySelector('.book-side .board-banner')?.innerText || '') && /From your book/.test(document.querySelector('.book-status')?.innerText || '') && document.querySelector('.book-side svg g[cgHash]')`, { what: 'the banner, the caption and the arrow' });
    await sleep(300);
    const orient = await page.eval(`document.querySelector('.book-side .cg-wrap').classList.contains('orientation-black') ? 'black' : 'white'`);
    await page.clickSquare('.book-side .board-area .cg-wrap', 'a7', orient);
    await page.clickSquare('.book-side .board-area .cg-wrap', 'a6', orient);
    await page.waitFor(`/answer heard: 3\\.\\.\\. ?a6/.test(document.querySelector('.xterm-rows')?.innerText || '')`, { timeout: 15000, what: 'the answer at the coach' });
    await page.waitFor(`/reply: played/.test(document.querySelector('.xterm-rows')?.innerText || '') && [...document.querySelectorAll('.book-side .board-area cg-board piece')].some(p => p.cgKey === 'a4')`, { timeout: 15000, what: 'the coach’s reply on the reader’s board' });
    // back to the moves: the student's line with the coach's reply; the choice is kept
    await page.click('.book-side .tab', 'Moves');
    await page.waitFor(`document.querySelector('.book-side .movelist .active')?.textContent.includes('Ba4') && document.querySelector('.book-side .book-engine')`, { what: 'the moves, the reply among them' });
    await page.click('.book-side .tab', 'Coach');
    await go(page, '#/books');
    await page.waitFor(`document.querySelectorAll('.book-card').length === 4`, { what: 'the books' });
    await page.click('.book-card', 'PDF · 3 pages');
    await page.waitFor(`document.querySelector('.book-side .term-coach')`, { timeout: 20000, what: 'the coach’s tab, kept' });
    await page.click('.book-side .tab', 'Moves');
  });

  await step('settings: the coach’s notes, the coach programs, the data folder; no move comments, Lichess token or 1.x import', async () => {
    await go(page, '#/settings');
    await page.waitFor(`[...document.querySelectorAll('textarea')].some(t => /Najdorf/.test(t.value))`, { timeout: 20000, what: 'the notes in Settings' });
    await page.waitFor(`/Installed \\(9\\.9\\.9\\)/.test(document.body.innerText)`, { timeout: 20000, what: 'the CLI status' });
    await sleep(1500); // (the 1.x card, when there was one, came once the coach host had looked for the old data)
    const body = await page.eval('document.body.innerText');
    assert(body.includes(HOME), 'the data folder is shown');
    assert(/Not installed — Plymentor can install Codex CLI with OpenAI's official installer/.test(body), 'the other coaches can be installed');
    assert(/Another model — a model on your computer \(Ollama\)/.test(body), 'another model can be chosen');
    const comments = await page.eval(`[...document.querySelectorAll('label.field')].find(l => l.querySelector('span')?.textContent === 'Automatic move comments')?.querySelector('select')?.value`);
    assert(comments === 'off', `automatic move comments are off by default: ${comments}`);
    assert(!/Chess Coach 1\.x/.test(body) && !/Bring my 1\.x data over/.test(body), 'no 1.x import (although there is 1.x data in the test’s old folder)');
    assert(!/Lichess \(optional\)/.test(body) && !(await page.eval(`!!document.querySelector('input[placeholder="lip_…"]')`)), 'no Lichess token');
    const credit = await page.eval(`(img => img && img.complete && img.naturalWidth > 0)(document.querySelector('.studio-credit img'))`);
    assert(credit, 'the Studio Nox logo is shown');
    assert(new RegExp(`made by[\\s\\S]*Plymentor ${APP_VERSION.replaceAll('.', '\\.')}`, 'i').test(body), 'the credit and the version');
  });

  await step('About Plymentor: its own window with the version and the Studio Nox logo, the licences and the AGPL text', async () => {
    await page.click('.studio-credit a', 'About');
    const about = await app.window('app://plymentor/about.html');
    let licence;
    try {
      await about.waitFor(`document.querySelector('.version')?.textContent === 'Version ${APP_VERSION}'`, { what: 'the version' });
      assert((await about.eval('document.title')) === 'About Plymentor', 'the title');
      await about.waitFor(`(img => img && img.complete && img.naturalWidth > 0)(document.querySelector('img.studio'))`, { what: 'the Studio Nox logo' });
      assert(/no warranty/.test(await about.eval('document.body.innerText')), 'the About window says: no warranty');
      await about.click('a', 'Licences');
      await about.waitFor(`location.pathname.startsWith('/licenses') && document.body.innerText.includes('Studio Nox — is free software') && /without any warranty/.test(document.body.innerText)`, { what: 'the licences page' });
      assert(!/BY-NC|non-commercial/i.test(await about.eval('document.body.innerText')), 'nothing under a non-commercial licence');
      // the licence's full text, shipped with the app
      await about.click('a', 'full text');
      licence = await app.window('app://plymentor/LICENSE.txt');
      await licence.waitFor(`document.body.innerText.includes('GNU AFFERO GENERAL PUBLIC LICENSE') && document.body.innerText.includes('Version 3, 19 November 2007')`, { what: 'the AGPL text' });
      await licence.eval('(window.close(), true)').catch(() => {});
      await about.eval('(window.close(), true)').catch(() => {});
    } finally {
      about.ws?.close();
      licence?.ws?.close();
    }
    assert((await page.eval('document.querySelector(".topbar") ? 1 : 0')) === 1, 'the main window is still there');
  });

  let backup;
  await step('back up the games database, delete games, restore the backup', async () => {
    await go(page, '#/settings');
    await page.click('button', 'Back up my games');
    for (let i = 0; i < 100 && !backup; i++) {
      backup = readdirSync(DOWNLOADS).find(f => /^plymentor-backup-\d{4}-\d{2}-\d{2}\.sqlite$/.test(f));
      await sleep(200);
    }
    assert(backup, 'the backup file was saved');
    await sleep(500); // the download finishes writing
    const bytes = readFileSync(join(DOWNLOADS, backup));
    assert(bytes.subarray(0, 15).toString() === 'SQLite format 3', 'a SQLite file');
    await go(page, '#/games');
    await page.waitFor(`document.querySelectorAll('table.data tbody tr').length === 5`, { what: '4 + 1 (from the database) games' });
    await page.eval(`(window.confirm = () => true, document.querySelector('table.data tbody input[type=checkbox]').click(), true)`);
    await page.click('button.danger', 'Delete');
    await page.waitFor(`document.querySelectorAll('table.data tbody tr').length === 4`, { what: 'one game deleted' });
    await go(page, '#/settings');
    await page.waitFor(`document.querySelector('input[type=file][accept=".sqlite,.db"]')`, { what: 'the restore input' });
    await page.eval(`(window.confirm = () => true, window.ccBeforeRestore = true)`);
    await page.setFiles('input[type=file][accept=".sqlite,.db"]', [join(DOWNLOADS, backup)]);
    // the window reloads with the restored database
    await page.waitFor(`!window.ccBeforeRestore && !!document.querySelector('.topbar .nav')`, { timeout: 60000, what: 'the reloaded window' });
    await go(page, '#/games');
    await page.waitFor(`document.querySelectorAll('table.data tbody tr').length === 5`, { timeout: 30000, what: 'the 5 games of the backup' });
    await page.waitFor(`/Claude Code: (ready|working|starting)/.test(document.querySelector('.status-pills').innerText)`, { timeout: 30000, what: 'the coach after the reload' });
  });

  if (process.env.E2E_VOICE) {
    await step('natural voice: download (~90 MB) and speak', async () => {
      await go(page, '#/settings');
      await page.click('button', 'Download the natural voice');
      await page.waitFor(`document.body.innerText.includes('Downloaded')`, { timeout: 600000, interval: 2000, what: 'the voice download' });
      await page.click('button', 'Test the voice');
      await sleep(4000);
    });
  }

  if (process.env.E2E_ONLINE) {
    await step('download games from Lichess', async () => {
      await go(page, '#/games');
      await page.eval(`(() => { if (!document.querySelector('.card .dropzone')) [...document.querySelectorAll('button')].find(b => b.textContent.includes('Import games')).click(); return true; })()`);
      await page.waitFor(`document.querySelector('.card .dropzone')`, { what: 'the import panel' });
      await page.eval(`(() => { const i = [...document.querySelectorAll('.card input[type=text]')].find(x => x.placeholder === 'Username'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'DrNykterstein'); i.dispatchEvent(new Event('input', { bubbles: true })); const n = document.querySelector('.card input[type=number]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(n, '5'); n.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      const before = await gameRows(page);
      await page.click('button', 'Download');
      await page.waitFor(`document.querySelectorAll('table.data tbody tr').length > ${before}`, { timeout: 60000, what: 'Lichess games more' });
    });
  }

  const errorsOf = p => [...p.console.filter(c => c.type === 'error' || c.type === 'log-error'), ...p.errors.map(e => ({ text: e }))];
  await step('no console errors in the window', async () => {
    const bad = errorsOf(page);
    assert(!bad.length, JSON.stringify(bad.slice(0, 8), null, 1));
  });

  await step('closing the window closes the games database, the coach and Stockfish, and the app ends', async () => {
    await page.eval(`(window.close(), true)`).catch(() => {});
    const code = await app.waitForExit(20000);
    assert(code === 0, `exit code ${code}`);
    const logText = readFileSync(join(HOME, 'logs', 'plymentor.log'), 'utf8');
    assert(/closing the coach sessions/.test(logText), 'the coach sessions were closed');
    let left = stockfishProcesses();
    for (const t0 = Date.now(); left.length && Date.now() - t0 < 5000; left = stockfishProcesses()) await sleep(250);
    assert(!left.length, `Stockfish processes left: ${left.length}`);
    assert(!/\[stockfish\]/.test(logText), `nothing went wrong with Stockfish: ${logText.split('\n').filter(l => l.includes('[stockfish]')).slice(0, 3).join(' / ')}`);
  });

  await step('starting again: the games, the analyses and the settings are still there', async () => {
    app = await launch();
    page = app.page;
    await appReady(page);
    await go(page, '#/games');
    await page.waitFor(`document.querySelectorAll('table.data tbody tr').length === 5`, { timeout: 30000, what: 'the 5 games' });
    await page.waitFor(`[...document.querySelectorAll('td.acc')].filter(td => /\\d/.test(td.innerText)).length === 4`, { what: 'their analyses' });
    const settings = await page.eval(`document.querySelector('.status-pills').innerText`);
    assert(/Claude Code/.test(settings), settings);
    await go(page, '#/openings');
    await page.waitFor(`document.querySelector('.gdb .ex-table tbody tr')`, { timeout: 30000, what: 'the database, still added after the restart' });
  });

  await step('one running copy: starting it again only brings the window to the front', async () => {
    const env = { ...process.env, ...ENV };
    delete env.ELECTRON_RUN_AS_NODE;
    const t0 = Date.now();
    const second = spawn(EXE, ARGS, { env, stdio: 'ignore' });
    // (the portable .exe unpacks itself first: give it time)
    const code = await new Promise(resolve => {
      const t = setTimeout(() => resolve('still running'), 60000);
      second.on('exit', c => (clearTimeout(t), resolve(c)));
    });
    if (code === 'still running') execFileSync('taskkill', ['/PID', String(second.pid), '/T', '/F'], { stdio: 'ignore' });
    assert(code === 0, `the second copy: ${code}`);
    log(`  (the second copy ended after ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    assert((await page.eval('document.querySelector(".topbar") ? 1 : 0')) === 1, 'the first window still works');
  });

  await step('no console errors after the restart', async () => {
    const bad = errorsOf(page);
    assert(!bad.length, JSON.stringify(bad.slice(0, 8), null, 1));
  });

  const bar = () => page.eval(`document.querySelector('.update-bar')?.innerText || ''`);
  await step('updates: Plymentor asks (a stand-in for) GitHub, sends nothing about the student, and is up to date', async () => {
    await go(page, '#/settings');
    await page.waitFor(`[...document.querySelectorAll('.card h2')].some(h => h.textContent === 'Updates')`, { what: 'Settings → Updates' });
    await page.eval(`(() => { window.ccToasts = []; new MutationObserver(() => document.querySelectorAll('.toasts .toast').forEach(t => window.ccToasts.push(t.textContent))).observe(document.querySelector('.toasts'), { childList: true, subtree: true, characterData: true }); return true; })()`);
    await page.click('button', 'Check for updates');
    await page.waitFor(`window.ccToasts.some(t => t.includes('Plymentor ${APP_VERSION} is the newest version'))`, { timeout: 30000, what: 'the "newest version" toast' });
    const asked = updates.github.requests;
    assert(asked.some(r => r.path.endsWith('/releases.atom')) && asked.some(r => r.path.endsWith(`/v${APP_VERSION}/latest.yml`)), `what was asked: ${asked.map(r => r.path).join(', ')}`);
    assert(asked.every(r => !r.headers.authorization && !r.headers.cookie), 'no token, no cookies');
    assert(asked.every(r => !r.headers['x-user-staging-id'] || r.headers['x-user-staging-id'] === '00000000-0000-0000-0000-000000000000'), 'no identifier of this installation');
    assert(!(await bar()), 'no update offered');
  });

  await step('updates: a release signed with another key is not offered', async () => {
    await updates.publish(updates.otherKey);
    await page.click('button', 'Check for updates');
    await page.waitFor(`window.ccToasts.some(t => /could not look for updates: .*Studio Nox’s key/.test(t))`, { timeout: 30000, what: 'the refusal' });
    assert(!(await bar()), 'no update offered');
    assert(!updates.github.sent.has(setupName(NEXT)) && !updates.github.sent.has(portableName(NEXT)), 'nothing downloaded');
  });

  await step(`updates: ${NEXT} is offered; on the student's yes ${PORTABLE ? 'the new .exe' : 'only its changed parts'} downloaded and checked, the games backed up, and the ${PORTABLE ? 'new .exe started' : 'installer started'} as Plymentor closes`, async () => {
    await updates.publish(updates.key);
    await page.click('button', 'Check for updates');
    await page.waitFor(`/Plymentor ${NEXT.replaceAll('.', '\\.')} is available/.test(document.querySelector('.update-bar')?.innerText || '')`, { timeout: 30000, what: 'the update bar' });
    // the notes of the signed release (not the feed's)
    await page.click('.update-bar button', 'What’s new');
    await page.waitFor(`/something better/.test(document.querySelector('.update-notes')?.innerText || '')`, { what: 'the release notes' });
    assert(!updates.github.sent.has(setupName(NEXT)) && !updates.github.sent.has(portableName(NEXT)), 'nothing downloaded before the student says so');
    await page.click('.update-bar button', PORTABLE ? 'Download' : 'Update');
    await page.waitFor(`/is (ready|downloaded)/.test(document.querySelector('.update-bar')?.innerText || '')`, { timeout: 60000, what: 'the downloaded update' });
    const sent = updates.github.sent;
    if (PORTABLE) assert(sent.get(portableName(NEXT)) === statSync(updates.files.portable).size, `the new .exe: ${sent.get(portableName(NEXT))} bytes`);
    else {
      const full = statSync(updates.files.setup).size;
      const got = sent.get(setupName(NEXT)) || 0;
      assert(got > 0 && got < full / 4, `only the changed parts of the installer: ${got} of ${full} bytes`);
      assert(/To download: /.test(readFileSync(join(HOME, 'logs', 'plymentor.log'), 'utf8')), 'a differential download in the log');
    }
    const bad = errorsOf(page);
    assert(!bad.length, JSON.stringify(bad.slice(0, 8), null, 1));
    rmSync(join(HOME, 'update-test-install.json'), { force: true });
    await page.click('.update-bar button', PORTABLE ? 'Start it now' : 'Restart and update');
    const code = await app.waitForExit(30000);
    assert(code === 0, `exit code ${code}`);
    const run = JSON.parse(readFileSync(join(HOME, 'update-test-install.json'), 'utf8'));
    assert(sha256(run.file) === sha256(PORTABLE ? updates.files.portable : updates.files.setup), `the signed file: ${run.file}`);
    if (PORTABLE) assert(run.args.length === 1 && /^--replacing=\d+$/.test(run.args[0]), `the new .exe's arguments: ${run.args}`);
    else assert(JSON.stringify(run.args) === '["--updated","/S","--force-run"]', `the installer's arguments: ${run.args}`);
    const backups = readdirSync(join(HOME, 'backups'));
    assert(backups.length === 1 && new RegExp(`^plymentor-${APP_VERSION}-before-${NEXT}-\\d{4}-\\d{2}-\\d{2}\\.sqlite$`).test(backups[0]), `the backup: ${backups}`);
    assert(readFileSync(join(HOME, 'backups', backups[0])).subarray(0, 15).toString() === 'SQLite format 3', 'a SQLite file');
  });

  await step('starting again: the games are there, and the downloaded update is ready again', async () => {
    app = await launch();
    page = app.page;
    await appReady(page);
    await go(page, '#/games');
    await page.waitFor(`document.querySelectorAll('table.data tbody tr').length === 5`, { timeout: 30000, what: 'the 5 games' });
    // (the check 15 s after the start finds the download of before)
    await page.waitFor(`/is (ready|downloaded)/.test(document.querySelector('.update-bar')?.innerText || '')`, { timeout: 60000, what: 'the update, ready' });
    const bad = errorsOf(page);
    assert(!bad.length, JSON.stringify(bad.slice(0, 8), null, 1));
  });

  if (!PORTABLE)
    await step('the first start after an update, with the installer still finishing: the window opens and says so, and the installer goes once it has quit', async () => {
      // (removing the installer as the app starts, while it still runs, Windows refuses: the start must not stop there
      // and leave no window)
      await page.eval('(window.close(), true)');
      const code = await app.waitForExit(20000);
      assert(code === 0, `Plymentor closed: exit code ${code}`);
      writeFileSync(join(HOME, 'update.json'), JSON.stringify({ auto: true, lastVersion: '0.9.0' }));
      const pending = join(HOME, 'update-cache', 'plymentor-updater', 'pending');
      const installer = join(pending, setupName(APP_VERSION));
      copyFileSync(join(process.env.SystemRoot, 'System32', 'PING.EXE'), installer);
      const running = spawn(installer, ['-n', '60', '127.0.0.1'], { stdio: 'ignore' });
      try {
        app = await launch({ timeout: 30000 });
        page = app.page;
        await appReady(page);
        await page.waitFor(`[...document.querySelectorAll('.toasts .toast')].some(t => t.textContent.includes('Plymentor was updated to ${APP_VERSION}.'))`, { timeout: 15000, what: 'the "updated" toast' });
        await sleep(1500);
        assert(running.exitCode === null && existsSync(installer), 'the installer is left while it runs');
        running.kill(); // it finishes
        for (const t0 = Date.now(); existsSync(pending) && Date.now() - t0 < 30000; ) await sleep(250);
        assert(!existsSync(pending), 'the installer removed once it had quit');
        assert(!/uncaught exception|unhandled rejection/.test(readFileSync(join(HOME, 'logs', 'plymentor.log'), 'utf8')), 'no uncaught error in the log');
        const bad = errorsOf(page);
        assert(!bad.length, JSON.stringify(bad.slice(0, 8), null, 1));
      } finally {
        running.kill();
      }
    });

  await step('Stockfish, the program, cannot start (as when an antivirus blocks it): the window says why and analyses with Stockfish WebAssembly', async () => {
    if (app.exitCode === null) {
      await page.eval('(window.close(), true)').catch(() => {});
      await app.waitForExit(20000);
    }
    // (a file that is not a program: Windows refuses to start it)
    app = await launch({ env: { ...ENV, PLYMENTOR_STOCKFISH_PATH: join(ROOT, 'LICENSE') } });
    page = app.page;
    await appReady(page);
    const p = await page.waitFor(`(t => /Stockfish/.test(t) && t)([...document.querySelectorAll('.status-pills .pill')].map(e => e.innerText).join(' | '))`, { timeout: 60000, what: 'the engine pill' });
    assert(/Stockfish 19 Lite WASM Multithreaded/.test(p), p);
    const title = await page.eval(`[...document.querySelectorAll('.status-pills .pill')].find(e => /Stockfish/.test(e.innerText)).title`);
    assert(/lighter WebAssembly build, multi-threaded, on this computer — the full Stockfish program could not start \(Stockfish could not start: /.test(title), title);
    await go(page, '#/settings');
    await page.waitFor(`[...document.querySelectorAll('.card')].some(c => /Engine \\(Stockfish\\)/.test(c.innerText) && /could not start/.test(c.innerText))`, { what: "Settings' engine card saying why" });
    await go(page, '#/analysis');
    const sf = '.side-col.middle .engine:not(.maia)';
    await page.waitFor(`document.querySelector('${sf} .switch')`, { what: "Stockfish's panel" });
    if (!(await page.eval(`!!document.querySelector('${sf} .switch.on')`))) await page.click(`${sf} .switch`);
    await page.waitFor(`/depth (1[0-9]|[2-9][0-9])/.test(document.querySelector('${sf}')?.innerText || '')`, { timeout: 30000, what: 'WebAssembly Stockfish at depth ≥ 10 on the board' });
    assert(/\[stockfish\] (Stockfish )?could not start/.test(readFileSync(join(HOME, 'logs', 'plymentor.log'), 'utf8')), 'the log says why');
    assert(!stockfishProcesses().length, 'no program running');
  });
}

try {
  mkdirSync(TMP, { recursive: true });
  await main();
} catch (e) {
  failures++;
  log(`✖ aborted: ${e.message}`);
} finally {
  // close the app normally (the portable .exe then removes its temporary folder), force it only when that fails
  for (const a of apps) {
    if (a.exitCode === null) await a.page?.eval('(window.close(), true)').catch(() => {});
    if ((await a.waitForExit(20000)) === null) await a.kill().catch(() => {});
  }
  await updates?.github.close();
  writeFileSync(join(TMP, 'e2e-result.json'), JSON.stringify({ passes, failures, at: new Date().toISOString(), exe: process.env.E2E_EXE || 'build' }));
  log(`${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}
