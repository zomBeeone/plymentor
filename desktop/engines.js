// Stockfish, the program, for the window's backend (app/js/backend/engine/native.js): the official Stockfish 19 for
// Windows with its full neural network (build/desktop/stockfish/stockfish.exe — outside app.asar when packaged), one
// process for each engine the backend starts, over the message port the window gets at its start:
//   { op: 'start', id } | { op: 'send', id, line } | { op: 'close', id }   from the window
//   { op: 'lines', id, lines } | { op: 'exit', id, message }                to the window
// The window can only start this one program, send it UCI commands of a fixed list — none that reads or writes a file —
// and stop it. Its processes end with the port (the window reloaded or closed, the backend stopped) and when Plymentor
// quits; they run below normal priority, so that the window and the voice stay smooth while Stockfish thinks.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants, setPriority } from 'node:os';
import { dirname } from 'node:path';

// live, agent and its three helpers, up to eight batch workers, play — and room for engines restarting
const MAX_PROCESSES = 24;
const MAX_LINE = 20_000; // (a position with a whole game's moves is a few thousand characters)

// The options the app sets, and a few more that do no harm — not Debug Log File (it writes a file), EvalFile,
// EvalFileSmall, SyzygyPath (they read files) or NumaPolicy.
const OPTIONS = new Set(['Threads', 'Hash', 'Clear Hash', 'Ponder', 'MultiPV', 'Skill Level', 'Move Overhead', 'UCI_Chess960', 'UCI_LimitStrength', 'UCI_Elo', 'UCI_ShowWDL']);
const FEN = '[pnbrqkPNBRQK1-8]+(?:/[pnbrqkPNBRQK1-8]+){7} [wb] (?:-|[KQkqA-Ha-h]{1,4}) (?:-|[a-h][1-8]) \\d+ \\d+';
const MOVES = '(?: moves(?: [a-h][1-8][a-h][1-8][qrbn]?)+)?';
const POSITION = new RegExp(`^position (?:startpos|fen ${FEN})${MOVES}$`);
const GO = /^go(?: (?:infinite|ponder)| (?:depth|nodes|movetime|mate|wtime|btime|winc|binc|movestogo) \d{1,12})*$/;
const SETOPTION = /^setoption name (.+?)(?: value (.*))?$/;

/** Whether the window may send `line` to Stockfish. */
export function allowedCommand(line) {
  if (typeof line !== 'string' || line.length > MAX_LINE || /[\r\n\0]/.test(line)) return false;
  if (/^(?:uci|isready|ucinewgame|stop|ponderhit|quit)$/.test(line) || POSITION.test(line) || GO.test(line)) return true;
  const m = SETOPTION.exec(line);
  if (!m || !OPTIONS.has(m[1])) return false;
  return m[2] === undefined ? m[1] === 'Clear Hash' : /^[A-Za-z0-9_.-]{1,32}$/.test(m[2]);
}

export class NativeEngines {
  /** exe: the program; log(text); spawnProcess: child_process.spawn (tests may replace it). */
  constructor({ exe, log = () => {}, spawnProcess = spawn }) {
    this.exe = exe;
    this.log = log;
    this.spawn = spawnProcess;
    this.connections = new Set();
    this.refused = new Set(); // (each refused command is logged once)
  }

  get available() {
    return !!this.exe && existsSync(this.exe);
  }

  /** The processes running now, in all connections. */
  get running() {
    let n = 0;
    for (const c of this.connections) n += c.procs.size;
    return n;
  }

  /** Serves one backend over `port` (an Electron MessagePortMain: on('message' | 'close'), postMessage, start, close). */
  serve(port) {
    const conn = { port, procs: new Map() };
    this.connections.add(conn);
    port.on('message', e => this.onMessage(conn, e?.data));
    port.on('close', () => this.disconnect(conn));
    port.start?.();
    return conn;
  }

  onMessage(conn, m) {
    if (!m || typeof m !== 'object' || !Number.isSafeInteger(m.id) || m.id <= 0 || !this.connections.has(conn)) return;
    if (m.op === 'start') this.startProcess(conn, m.id);
    else if (m.op === 'send') this.sendLine(conn.procs.get(m.id), m.line);
    else if (m.op === 'close') this.stopProcess(conn.procs.get(m.id));
  }

  startProcess(conn, id) {
    const post = msg => {
      if (!this.connections.has(conn)) return; // (its port is closed: the window reloaded or is gone)
      try {
        conn.port.postMessage(msg);
      } catch {
        /* the window is gone */
      }
    };
    if (conn.procs.has(id)) return;
    if (conn.procs.size >= MAX_PROCESSES) return post({ op: 'exit', id, message: 'Too many Stockfish processes are running.' });
    let child;
    try {
      child = this.spawn(this.exe, [], { cwd: dirname(this.exe), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch (err) {
      this.log(`[stockfish] could not start ${this.exe}: ${err.message}`);
      return post({ op: 'exit', id, message: `Stockfish could not start: ${err.message}` });
    }
    const p = { child, stopping: false, ended: false, timer: null };
    conn.procs.set(id, p);
    if (child.pid)
      try {
        setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        /* it runs at normal priority */
      }
    let rest = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      const parts = (rest + chunk).split('\n');
      rest = parts.pop();
      const lines = parts.map(l => (l.endsWith('\r') ? l.slice(0, -1) : l)).filter(Boolean);
      if (lines.length) post({ op: 'lines', id, lines });
    });
    child.stdin.on('error', () => {}); // (a write just as it ends)
    const ended = (message, clean = false) => {
      if (p.ended) return;
      p.ended = true;
      clearTimeout(p.timer);
      if (conn.procs.get(id) === p) conn.procs.delete(id);
      if (!p.stopping && !clean) this.log(`[stockfish] ${message}`);
      post({ op: 'exit', id, message });
    };
    child.on('error', err => ended(`Stockfish could not start: ${err.message}`));
    child.on('exit', (code, signal) => ended(`Stockfish ended (${signal || `exit code ${code}`}).`, code === 0));
  }

  sendLine(p, line) {
    if (!p || p.ended || p.stopping) return;
    if (!allowedCommand(line)) {
      const shown = String(line).slice(0, 80);
      if (this.refused.size < 50 && !this.refused.has(shown)) {
        this.refused.add(shown);
        this.log(`[stockfish] refused a command from the window: ${JSON.stringify(shown)}`);
      }
      return;
    }
    if (p.child.stdin.writable) p.child.stdin.write(`${line}\n`);
  }

  /** Asks the process to quit (the end of its input), and ends it if it has not after two seconds. */
  stopProcess(p, { now = false } = {}) {
    if (!p || p.ended) return;
    if (now) {
      p.stopping = true;
      try {
        p.child.kill();
      } catch {
        /* gone */
      }
      return;
    }
    if (p.stopping) return;
    p.stopping = true;
    try {
      p.child.stdin.end('quit\n');
    } catch {
      /* gone */
    }
    p.timer = setTimeout(() => this.stopProcess(p, { now: true }), 2000);
    p.timer.unref?.();
  }

  disconnect(conn, options) {
    if (!this.connections.delete(conn)) return;
    for (const p of conn.procs.values()) this.stopProcess(p, options);
    try {
      conn.port.close();
    } catch {
      /* closed */
    }
  }

  /** Ends every process (the window reloads or has gone: now = false; Plymentor quits: now = true). */
  closeAll(options) {
    for (const conn of [...this.connections]) this.disconnect(conn, options);
  }
}
