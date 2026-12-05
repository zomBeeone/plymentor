// Live Stockfish analysis client: Stockfish runs in the backend worker; the latest position always wins.
import { useEffect, useState } from '../vendor/preact.js';
import { send, subscribe } from './local.js';
import { stored, store } from './util.js';
import { state } from './store.js';

// The student's Stockfish switches: the live analysis on the Board, on the Openings screen and on the Book reader's
// board, each kept across starts. The screens show them; the coach reads them (get_board_state) and turns them
// (set_engine).
const SWITCH_KEYS = { board: 'analysis.engine', openings: 'openings.engine', books: 'books.engine' };
const switches = Object.fromEntries(Object.entries(SWITCH_KEYS).map(([screen, key]) => [screen, stored(key, true)]));
const switchSubs = new Set();
const switched = () => {
  for (const fn of [...switchSubs]) fn();
};

export const engineSwitches = () => ({ ...switches });

/** What runs as Stockfish (the status's `engine`), in words: the top bar's tooltip and Settings' engine card. */
export function engineDescription(e) {
  if (e.native) return 'the official Stockfish program with its full neural network, multi-threaded, on this computer';
  const how = `the lighter WebAssembly build, ${e.threaded ? 'multi-threaded' : 'single-threaded'}, on this computer`;
  return e.nativeError ? `${how} — the full Stockfish program could not start (${e.nativeError})` : how;
}

/** Turns the switch of `screen` (board, openings or books); returns whether it changed. */
export function setEngineSwitch(screen, on) {
  if (!Object.hasOwn(switches, screen) || switches[screen] === on) return false;
  switches[screen] = on;
  store(SWITCH_KEYS[screen], on);
  switched();
  return true;
}

// Stockfish's best-move arrow on each screen, apart from its lines (the student's, kept across starts): the lines can
// show without it, never it without them (its panel's arrow button turns the lines on too). Not chosen yet (null): as
// Settings' "Best-move arrow" was, which these buttons replaced — on unless it was turned off there.
const ARROW_KEYS = { board: 'analysis.engineArrows', openings: 'openings.engineArrows', books: 'books.engineArrows' };
const arrowChoices = Object.fromEntries(Object.entries(ARROW_KEYS).map(([screen, key]) => [screen, stored(key, null)]));

/** Whether the student wants Stockfish's best-move arrow on `screen` (shown while its lines are on). */
export const engineArrows = screen => arrowChoices[screen] ?? state.settings?.board?.bestArrow !== false;

/** The arrow choice of every screen: { board, openings, books } (what the coach is told with the switches). */
export const engineArrowChoices = () => Object.fromEntries(Object.keys(ARROW_KEYS).map(s => [s, engineArrows(s)]));

/** The arrow button of Stockfish's panel on `screen`: with its lines off, lines and arrow on; else the arrow on or off. */
export function toggleEngineArrows(screen) {
  if (!Object.hasOwn(arrowChoices, screen)) return;
  const on = !switches[screen] || !engineArrows(screen);
  arrowChoices[screen] = on;
  store(ARROW_KEYS[screen], on);
  if (!setEngineSwitch(screen, true)) switched();
}

/** The switch of `screen`; the calling component re-renders when it changes (the student's doing or the coach's), or its arrow choice does. */
export function useEngineSwitch(screen) {
  const [, force] = useState(0);
  useEffect(() => {
    const fn = () => force(x => x + 1);
    switchSubs.add(fn);
    return () => switchSubs.delete(fn);
  }, []);
  return switches[screen];
}

class LiveEngine {
  constructor() {
    this.id = 0;
    this.fen = null;
    this.data = null;
    this.subs = new Set();
    this.timer = null;
    this.listening = false;
  }

  listen() {
    if (this.listening) return;
    this.listening = true;
    subscribe('live', d => {
      if (d.id !== this.id) return;
      this.data = d.type === 'error' ? { ...(this.data || {}), error: d.message, pending: false } : d;
      this.emit();
    });
  }

  analyze(fen, multipv = 3) {
    this.listen();
    if (this.fen === fen && this.multipv === multipv && this.data && !this.data.error) return;
    this.id++;
    const id = this.id;
    this.fen = fen;
    this.multipv = multipv;
    this.data = { id, fen, lines: [], depth: 0, pending: true };
    this.emit();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (id === this.id) send({ type: 'live', id, fen, multipv });
    }, 60);
  }

  stop() {
    if (!this.fen && !this.data) return;
    this.id++;
    this.fen = null;
    this.data = null;
    clearTimeout(this.timer);
    this.emit();
    send({ type: 'live-stop' });
  }

  subscribe(fn) {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  emit() {
    for (const s of [...this.subs]) s(this.data);
  }
}

export const engine = new LiveEngine();

/** Current live analysis for `fen` (null when the engine is analysing something else). */
export function useLiveEval(fen) {
  const [data, setData] = useState(engine.fen === fen ? engine.data : null);
  useEffect(() => {
    let raf = 0;
    const un = engine.subscribe(d => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => setData(d && d.fen === fen ? { ...d } : null));
    });
    setData(engine.fen === fen ? engine.data : null);
    return () => {
      cancelAnimationFrame(raf);
      un();
    };
  }, [fen]);
  return data;
}
