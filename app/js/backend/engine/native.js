// Stockfish, the program — the official Stockfish 19 with its full neural network, at the processor's own speed —, run
// by the app's main process (desktop/engines.js) and reached over the message port the page hands the backend at its
// start: { op: 'start' | 'send' | 'close', id, line } out, { op: 'lines' | 'exit', id, lines, message } back.
// Without that port, and once the program could not start — or stopped working twice — (until the window reloads), the
// engines are Stockfish WebAssembly (pool.js).
let port = null;
let nextId = 0;
const running = new Map(); // id → { onLine, onExit }
let failure = null; // why the program could not start
let crashes = 0; // processes that ended without being asked to

/** The port to the main process's Stockfish (a MessagePort: onmessage, postMessage). */
export function connectNative(p) {
  port = p;
  failure = null;
  crashes = 0;
  port.onmessage = e => {
    const m = e.data || {};
    const t = running.get(m.id);
    if (!t) return; // (one that was closed: its end was asked for)
    if (m.op === 'lines' && Array.isArray(m.lines)) for (const line of m.lines) t.onLine(String(line));
    else if (m.op === 'exit') {
      running.delete(m.id);
      const err = new Error(m.message || 'Stockfish ended.');
      if (++crashes >= 2) nativeFailed(new Error(`Stockfish stopped working twice (${err.message})`));
      t.onExit(err);
    }
  };
}

/** Whether new engines are the program. */
export const nativeAvailable = () => !!port && !failure;

/** Why the program could not start (null: it could, or it was never there). */
export const nativeFailure = () => failure;

/** The program could not start: the engines started from now on are WebAssembly. */
export function nativeFailed(err) {
  failure ||= err?.message || String(err || 'unknown');
}

/** A transport (see uci.js) to a new Stockfish process. */
export function nativeTransport() {
  return () => {
    if (!port) throw new Error('Stockfish (the program) is not connected.');
    const id = ++nextId;
    const t = { onLine: () => {}, onExit: () => {} };
    running.set(id, t);
    port.postMessage({ op: 'start', id });
    return {
      kind: 'native',
      send: line => running.has(id) && port.postMessage({ op: 'send', id, line }),
      onLine: fn => (t.onLine = fn),
      onExit: fn => (t.onExit = fn),
      close: () => running.delete(id) && port.postMessage({ op: 'close', id }),
    };
  };
}
