// Stockfish, the program, which the main process runs for the window's backend (desktop/engines.js) over a message port
// (app/js/backend/engine/native.js): the UCI commands the window may send, the fallback to WebAssembly when the program
// cannot start (uci.js fallbackTransport), and the whole way — the backend's engine, the port, the main process's
// process — with the program the app ships (skipped without it: `npm run build` downloads it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowedCommand, NativeEngines } from '../../desktop/engines.js';
import { connectNative, nativeAvailable, nativeFailed, nativeFailure, nativeTransport } from '../../app/js/backend/engine/native.js';
import { UciEngine, fallbackTransport } from '../../app/js/backend/engine/uci.js';
import { STOCKFISH, ROOT } from './setup.mjs';

const skip = STOCKFISH && /stockfish/i.test(STOCKFISH) ? false : 'Stockfish (native) not found';
const sleep = ms => new Promise(r => setTimeout(r, ms));
/** Waits until cond() (a fixed pause races with setImmediate when the computer is busy, e.g. the whole suite running). */
async function until(cond, what, ms = 5000) {
  for (const t0 = Date.now(); !cond(); await sleep(5)) if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
}

/** A message channel like the app's: the main process's end (MessagePortMain-like) and the backend's (MessagePort-like). */
function channel() {
  const main = new EventEmitter();
  const page = { onmessage: null };
  main.postMessage = data => setImmediate(() => page.onmessage?.({ data }));
  main.start = () => {};
  main.close = () => {};
  page.postMessage = data => setImmediate(() => main.emit('message', { data }));
  page.close = () => setImmediate(() => main.emit('close'));
  return { main, page };
}

/** A fake transport: records what it is sent, answers `uci` (unless told not to), can die. */
function fake(kind, { answer = true, idName = `Fake ${kind}` } = {}) {
  const made = [];
  const factory = () => {
    const t = { kind, sent: [], closed: false, line: () => {}, exit: () => {} };
    t.send = cmd => {
      t.sent.push(cmd);
      if (cmd === 'uci' && answer) setImmediate(() => ['id name ' + idName, 'option name Threads type spin default 1 min 1 max 4', 'uciok'].forEach(l => t.line(l)));
      if (cmd === 'isready') setImmediate(() => t.line('readyok'));
    };
    t.onLine = fn => (t.line = fn);
    t.onExit = fn => (t.exit = fn);
    t.close = () => (t.closed = true);
    made.push(t);
    return t;
  };
  factory.made = made;
  return factory;
}

test('the UCI commands the window may send to the program: what the app sends — nothing that reads or writes a file', () => {
  for (const ok of [
    'uci',
    'isready',
    'ucinewgame',
    'stop',
    'quit',
    'setoption name Threads value 6',
    'setoption name Hash value 64',
    'setoption name MultiPV value 3',
    'setoption name UCI_ShowWDL value true',
    'setoption name UCI_LimitStrength value false',
    'setoption name UCI_Elo value 1500',
    'setoption name Skill Level value 20',
    'setoption name Clear Hash',
    'position startpos',
    'position fen rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1',
    'position fen r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1 moves e1g1 e8c8 a1a8',
    'position fen 8/P7/8/8/8/8/8/k6K w - - 0 1 moves a7a8q',
    'go infinite',
    'go depth 18',
    'go depth 18 movetime 20000',
    'go nodes 400000',
    'go depth 1 movetime 50',
  ])
    assert.ok(allowedCommand(ok), ok);
  for (const no of [
    'setoption name Debug Log File value C:\\Users\\x\\evil.bat',
    'setoption name Debug Log File value evil.txt',
    'setoption name EvalFile value C:\\x.nnue',
    'setoption name EvalFileSmall value x.nnue',
    'setoption name SyzygyPath value C:\\tb',
    'setoption name NumaPolicy value none',
    'setoption name Threads value 1 value 2',
    'setoption name Threads',
    'export_net C:\\x.nnue',
    'bench',
    'eval',
    'd',
    'flip',
    'speedtest',
    'go perft 5',
    'go depth 18\nsetoption name Debug Log File value x',
    'position fen ../../x',
    'position startpos moves e2e4 ; del',
    `position startpos moves ${'e2e4 '.repeat(5000)}e2e4`,
    '',
    42,
    null,
  ])
    assert.ok(!allowedCommand(no), JSON.stringify(no));
});

test('the fallback: the program answering is used, its lines held until its uciok; one that ends or does not answer first gives way to WebAssembly, which is sent the same commands', async () => {
  // the program answers: its lines, in order, nothing to the fallback
  const native = fake('native');
  const wasm = fake('wasm');
  const why = [];
  const t = fallbackTransport(native, wasm, e => why.push(e.message))();
  const lines = [];
  t.onLine(l => lines.push(l));
  t.send('uci');
  await until(() => lines.includes('uciok'), "the program's uciok");
  assert.deepEqual(lines, ['id name Fake native', 'option name Threads type spin default 1 min 1 max 4', 'uciok']);
  assert.equal(t.kind, 'native');
  assert.equal(wasm.made.length, 0);
  // …and when it ends after that, the engine is told (no fallback in the middle of its work)
  let ended = null;
  t.onExit(e => (ended = e.message));
  native.made[0].exit(new Error('Stockfish ended (exit code 3).'));
  assert.equal(ended, 'Stockfish ended (exit code 3).');
  assert.deepEqual(why, []);

  // the program ends before it has answered (missing, blocked): its first lines are dropped, the commands sent again
  const native2 = fake('native', { answer: false });
  const wasm2 = fake('wasm');
  const t2 = fallbackTransport(native2, wasm2, e => why.push(e.message))();
  const lines2 = [];
  t2.onLine(l => lines2.push(l));
  t2.send('uci');
  native2.made[0].line('Stockfish 19 by the Stockfish developers (see AUTHORS file)');
  native2.made[0].exit(new Error('Stockfish could not start: spawn UNKNOWN'));
  await until(() => lines2.includes('uciok'), "WebAssembly's uciok");
  assert.deepEqual(why, ['Stockfish could not start: spawn UNKNOWN']);
  assert.ok(native2.made[0].closed);
  assert.deepEqual(wasm2.made[0].sent, ['uci']);
  assert.deepEqual(lines2, ['id name Fake wasm', 'option name Threads type spin default 1 min 1 max 4', 'uciok']);
  assert.equal(t2.kind, 'wasm');
  t2.send('isready');
  assert.deepEqual(wasm2.made[0].sent, ['uci', 'isready']);

  // the program does not answer in time: WebAssembly, and the program's late answer is not heard
  const native3 = fake('native', { answer: false });
  const wasm3 = fake('wasm');
  const t3 = fallbackTransport(native3, wasm3, e => why.push(e.message), 30)();
  const lines3 = [];
  t3.onLine(l => lines3.push(l));
  t3.send('uci');
  await until(() => lines3.includes('uciok'), "WebAssembly's uciok after the wait");
  native3.made[0].line('uciok');
  assert.match(why.at(-1), /did not answer/);
  assert.equal(t3.kind, 'wasm');
  assert.deepEqual(lines3.at(-1), 'uciok');
  assert.equal(lines3.filter(l => l === 'uciok').length, 1);

  // no program at all (it throws): WebAssembly from the start
  const t4 = fallbackTransport(
    () => {
      throw new Error('not connected');
    },
    fake('wasm'),
    e => why.push(e.message),
  )();
  assert.equal(t4.kind, 'wasm');
  assert.equal(why.at(-1), 'not connected');
});

test('the program, the whole way: the backend starts Stockfish 19 through the port, searches, cannot make it write a file, and its processes end with the engine and with the port', { skip }, async () => {
  const log = [];
  const children = [];
  const spawnProcess = (...args) => {
    const c = spawn(...args);
    children.push(c);
    return c;
  };
  const alive = () => children.filter(c => c.exitCode === null && c.signalCode === null).length;
  const allEnded = async () => {
    for (let i = 0; i < 80 && alive(); i++) await sleep(50);
    return alive() === 0;
  };
  const engines = new NativeEngines({ exe: STOCKFISH, log: l => log.push(l), spawnProcess });
  assert.ok(engines.available);
  const { main, page } = channel();
  engines.serve(main);
  connectNative(page);
  assert.ok(nativeAvailable());

  const engine = new UciEngine(fallbackTransport(nativeTransport(), fake('wasm'), nativeFailed), 'test');
  await engine.start();
  assert.match(engine.idName, /^Stockfish \d+/);
  assert.doesNotMatch(engine.idName, /WASM|Lite/);
  assert.equal(engine.transport.kind, 'native');
  assert.equal(engines.running, 1);
  await engine.setOptions({ Threads: 2, Hash: 32, UCI_ShowWDL: 'true' });
  const r = await engine.search({ fen: 'r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 2 3', multipv: 2, depth: 12 });
  assert.equal(r.bestmove, 'h5f7'); // the scholar's mate
  assert.deepEqual(r.lines[0].score, { mate: 1 });
  assert.equal(r.lines.length, 2);

  // a command off the list does not reach the program: no log file
  const dir = mkdtempSync(join(tmpdir(), 'plymentor-sf-'));
  const file = join(dir, 'written.txt');
  engine.send(`setoption name Debug Log File value ${file}`);
  await engine.isReady();
  await engine.search({ fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', depth: 6 });
  assert.ok(!existsSync(file), 'no file written');
  assert.ok(log.some(l => /refused a command from the window: "setoption name Debug Log File/.test(l)), log.join('\n'));
  rmSync(dir, { recursive: true, force: true });

  // the engine quits: its process ends
  engine.quit();
  assert.ok(await allEnded(), 'the process ended');
  assert.equal(engines.running, 0);

  // two more, one in an endless search, then the port closes (the window reloads): both processes end
  const a = new UciEngine(nativeTransport(), 'a');
  const b = new UciEngine(nativeTransport(), 'b');
  await Promise.all([a.start(), b.start()]);
  assert.equal(engines.running, 2);
  assert.equal(alive(), 2);
  a.search({ fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', infinite: true }).catch(() => {});
  await sleep(300);
  page.close();
  assert.ok(await allEnded(), 'both processes ended');
  assert.equal(engines.connections.size, 0);
  assert.equal(children.length, 3);
  assert.ok(!log.some(l => /Stockfish ended/.test(l)), 'stopped, not crashed: nothing in the log');
  a.quit();
  b.quit();
});

test('a program that stops working twice (killed, crashed): the engines started after that are WebAssembly', { skip }, async () => {
  const log = [];
  const children = [];
  const spawnProcess = (...args) => {
    const c = spawn(...args);
    children.push(c);
    return c;
  };
  const engines = new NativeEngines({ exe: STOCKFISH, log: l => log.push(l), spawnProcess });
  const { main, page } = channel();
  engines.serve(main);
  connectNative(page);
  const crashOnce = async () => {
    const e = new UciEngine(fallbackTransport(nativeTransport(), fake('wasm'), nativeFailed), 'crash');
    await e.start();
    assert.equal(e.transport.kind, 'native');
    const dead = new Promise(resolve => e.on('dead', resolve));
    children.at(-1).kill();
    return (await dead).message;
  };
  assert.match(await crashOnce(), /Stockfish ended/);
  assert.ok(nativeAvailable(), 'once: the program still');
  await crashOnce();
  assert.ok(!nativeAvailable(), 'twice: WebAssembly from now on');
  assert.match(nativeFailure(), /stopped working twice/);
  assert.equal(log.filter(l => /\[stockfish\] Stockfish ended/.test(l)).length, 2, 'both in the log');
  engines.closeAll({ now: true });
});

test('a program that cannot start: the backend says why and goes on with WebAssembly; later engines start there at once', async () => {
  const log = [];
  // (a file that is not a program: Windows refuses to start it, as when an antivirus blocks one)
  const engines = new NativeEngines({ exe: join(ROOT, 'LICENSE'), log: l => log.push(l) });
  const { main, page } = channel();
  engines.serve(main);
  connectNative(page);
  const wasm = fake('wasm', { idName: 'Stockfish 19 Lite WASM' });
  const engine = new UciEngine(fallbackTransport(nativeTransport(), wasm, nativeFailed), 'test');
  await engine.start();
  assert.equal(engine.idName, 'Stockfish 19 Lite WASM');
  assert.equal(engine.transport.kind, 'wasm');
  assert.match(nativeFailure(), /could not start/i);
  assert.ok(!nativeAvailable(), 'later engines: WebAssembly at once');
  assert.ok(log.some(l => /\[stockfish\] .*could not start/i.test(l)), log.join('\n'));
  assert.equal(engines.running, 0);
  engine.quit();
  engines.closeAll({ now: true });

  // no program in the app at all: nothing is served, nothing fails
  assert.equal(new NativeEngines({ exe: join(ROOT, 'no-such-stockfish.exe') }).available, false);
});
