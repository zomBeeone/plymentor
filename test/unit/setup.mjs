// Runs the in-browser backend in Node for tests: the same SQLite build (in memory), the opening book from data/,
// native Stockfish as the engine — the program the app ships, which the build downloaded (in the app, the main process
// runs it for the backend; the UCI protocol is the same) —, and Maia with the window's own runtime (onnxruntime-web's
// WebAssembly, in Node) on the model the build downloaded.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { openDatabase, closeDatabase } from '../../app/js/backend/db.js';
import { loadSettings } from '../../app/js/backend/settings.js';
import { loadOpenings } from '../../app/js/backend/chess/openings.js';
import { setEngineFactory, stopAllEngines } from '../../app/js/backend/engine/pool.js';
import { setMaiaRunner, stopMaia } from '../../app/js/backend/engine/maia.js';
import { maiaModelPath } from '../../scripts/maia-model.mjs';
import { stockfishNativeDir } from '../../scripts/stockfish-native.mjs';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function findStockfish() {
  if (process.env.STOCKFISH_PATH && existsSync(process.env.STOCKFISH_PATH)) return process.env.STOCKFISH_PATH;
  if (existsSync(join(stockfishNativeDir, 'stockfish.exe'))) return join(stockfishNativeDir, 'stockfish.exe'); // the app's
  const dir = join(process.env.LOCALAPPDATA || '', 'ChessCoach', 'engine'); // the native Stockfish of Chess Coach 1.x
  const walk = d => {
    if (!existsSync(d)) return null;
    for (const n of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, n.name);
      if (n.isFile() && /^stockfish.*\.exe$/i.test(n.name)) return p;
      if (n.isDirectory()) {
        const f = walk(p);
        if (f) return f;
      }
    }
    return null;
  };
  return walk(dir);
}

export const STOCKFISH = findStockfish();

export const processTransport = path => () => {
  const proc = spawn(path, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let onLine = () => {};
  let onExit = () => {};
  createInterface({ input: proc.stdout }).on('line', l => onLine(l));
  proc.stderr.on('data', () => {});
  proc.stdin.on('error', () => {});
  proc.on('exit', code => onExit(new Error(`stockfish exited (${code})`)));
  proc.on('error', err => onExit(err));
  return {
    send: cmd => proc.stdin.writable && proc.stdin.write(`${cmd}\n`),
    onLine: fn => (onLine = fn),
    onExit: fn => (onExit = fn),
    close: () => {
      try {
        proc.kill();
      } catch {
        /* gone */
      }
    },
  };
};

/** Maia's model (downloaded by `npm run build`, or `node scripts/maia-model.mjs`), or null: its tests are skipped. */
export const MAIA = existsSync(maiaModelPath) ? maiaModelPath : null;

/** Maia's network in Node, as the window's worker runs it (backend/engine/maia.js's runner). */
export function nodeMaiaRunner() {
  const ort = import('onnxruntime-web'); // (its Node build: the same WebAssembly runtime)
  const ready = ort.then(o => {
    o.env.wasm.numThreads = 2;
    return o.InferenceSession.create(readFileSync(MAIA), { graphOptimizationLevel: 'basic' });
  });
  return {
    ready,
    run: async (tokens, eloSelf, eloOppo) => {
      const [o, session] = await Promise.all([ort, ready]);
      const batch = eloSelf.length;
      const out = await session.run({
        tokens: new o.Tensor('float32', tokens, [batch, 64, 12]),
        elo_self: new o.Tensor('float32', eloSelf, [batch]),
        elo_oppo: new o.Tensor('float32', eloOppo, [batch]),
      });
      return { move: out.logits_move.data, value: out.logits_value.data };
    },
    close: () => ready.then(session => session.release()).catch(() => {}),
  };
}

let openingsLoaded = false;
export async function openBackend() {
  if (!openingsLoaded) {
    loadOpenings(['a', 'b', 'c', 'd', 'e'].map(f => readFileSync(join(ROOT, 'data', 'openings', `${f}.tsv`), 'utf8')));
    openingsLoaded = true;
  }
  await openDatabase({ memory: true });
  loadSettings();
  // engineFactory() returns a transport creator (as workerTransport(url) does in the browser)
  if (STOCKFISH) setEngineFactory(() => processTransport(STOCKFISH));
  if (MAIA) setMaiaRunner(nodeMaiaRunner);
}

export function closeBackend() {
  stopAllEngines();
  stopMaia();
  closeDatabase();
}

export const fixture = name => readFileSync(join(ROOT, 'test', 'fixtures', name), 'utf8');
