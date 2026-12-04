// Maia, the human-like engine, in the window: the student's Maia switches — one a screen (the Board, the Openings
// screen, the Book reader), as Stockfish's, each kept across starts, off at first —, the rating whose moves it shows,
// and its live predictions for the position on the board (made in the backend worker; the latest position wins). The
// screens show them beside Stockfish's lines; the coach reads them (get_board_state) and turns them (set_engine).
import { useEffect, useState } from '../vendor/preact.js';
import { send, subscribe } from './local.js';
import { stored, store } from './util.js';
import { state } from './store.js';

export const MAIA_RATINGS = Array.from({ length: 21 }, (_, i) => 600 + i * 100);
const SWITCH_KEYS = { board: 'analysis.maia', openings: 'openings.maia', books: 'books.maia' };
const switches = Object.fromEntries(Object.entries(SWITCH_KEYS).map(([screen, key]) => [screen, stored(key, false)]));
let chosen = stored('maia.rating', null); // (null: the student's rating, until they choose one)
const subs = new Set();
const changed = () => {
  for (const fn of [...subs]) fn();
};

/** A rating as Maia shows it: the nearest of 600, 700 … 2600. */
export const nearestMaiaRating = r => Math.max(600, Math.min(2600, Math.round((Number(r) || 1500) / 100) * 100));

/** The student's rating from their settings ("1500", "about 1650 lichess blitz"), as Maia's, or null. */
export function profileMaiaRating() {
  const m = /\b\d{3,4}\b/.exec(String(state.settings?.profile?.rating || ''));
  return m && Number(m[0]) >= 400 && Number(m[0]) <= 3400 ? nearestMaiaRating(m[0]) : null;
}

/** The rating Maia's panels show: the one the student (or the coach) chose, else the student's own, else 1500. */
export const maiaRating = () => chosen ?? profileMaiaRating() ?? 1500;

export function setMaiaRating(r) {
  const v = nearestMaiaRating(r);
  if (v === chosen) return false;
  chosen = v;
  store('maia.rating', v);
  changed();
  return true;
}

export const maiaSwitches = () => ({ ...switches });

/** Turns Maia's switch of `screen` (board, openings or books); returns whether it changed. */
export function setMaiaSwitch(screen, on) {
  if (!Object.hasOwn(switches, screen) || switches[screen] === on) return false;
  switches[screen] = on;
  store(SWITCH_KEYS[screen], on);
  changed();
  return true;
}

// Maia's arrows on each screen, apart from its moves in the panel (the student's, kept across starts): the moves can
// show without them, never they without the moves (the arrow button turns Maia on too). Not chosen yet (null): as
// Settings' "Best-move arrow" was, which Maia's arrows followed until these buttons.
const ARROW_KEYS = { board: 'analysis.maiaArrows', openings: 'openings.maiaArrows', books: 'books.maiaArrows' };
const arrowChoices = Object.fromEntries(Object.entries(ARROW_KEYS).map(([screen, key]) => [screen, stored(key, null)]));

/** Whether the student wants Maia's arrows on `screen` (shown while Maia is on there). */
export const maiaArrows = screen => arrowChoices[screen] ?? state.settings?.board?.bestArrow !== false;

/** Maia's arrow choice of every screen: { board, openings, books } (what the coach is told with the switches). */
export const maiaArrowChoices = () => Object.fromEntries(Object.keys(ARROW_KEYS).map(s => [s, maiaArrows(s)]));

/** The arrow button of Maia's panel on `screen`: with Maia off, Maia and its arrows on; else the arrows on or off. */
export function toggleMaiaArrows(screen) {
  if (!Object.hasOwn(arrowChoices, screen)) return;
  const on = !switches[screen] || !maiaArrows(screen);
  arrowChoices[screen] = on;
  store(ARROW_KEYS[screen], on);
  if (!setMaiaSwitch(screen, true)) changed();
}

/**
 * Maia on `screen`: { on, rating, arrows (shown: on and chosen) }; the calling component re-renders when one changes
 * (the student's or the coach's doing).
 */
export function useMaia(screen) {
  const [, force] = useState(0);
  useEffect(() => {
    const fn = () => force(x => x + 1);
    subs.add(fn);
    return () => subs.delete(fn);
  }, []);
  return { on: switches[screen], rating: maiaRating(), arrows: switches[screen] && maiaArrows(screen) };
}

class MaiaLive {
  constructor() {
    this.id = 0;
    this.key = null;
    this.data = null;
    this.subs = new Set();
    this.timer = null;
    this.listening = false;
  }

  listen() {
    if (this.listening) return;
    this.listening = true;
    subscribe('maia', d => {
      if (d.id !== this.id) return;
      this.data = d.type === 'error' ? { ...(this.data || {}), error: d.message, pending: false } : d;
      this.emit();
    });
  }

  analyze(fen, rating) {
    this.listen();
    const key = `${fen}|${rating}`;
    if (this.key === key && this.data && !this.data.error) return;
    const id = ++this.id;
    this.key = key;
    this.data = { id, fen, rating, moves: [], pending: true };
    this.emit();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => id === this.id && send({ type: 'maia', id, fen, rating }), 60);
  }

  stop() {
    if (!this.key && !this.data) return;
    this.id++;
    this.key = null;
    this.data = null;
    clearTimeout(this.timer);
    this.emit();
    send({ type: 'maia-stop' });
  }

  subscribe(fn) {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  emit() {
    for (const s of [...this.subs]) s(this.data);
  }
}

const live = new MaiaLive();

/** Maia's live predictions for `fen` as they are now (what the coach is told the student sees), or null. */
export const maiaLiveData = fen => (live.data && live.data.fen === fen && !live.data.pending && !live.data.error ? live.data : null);

/**
 * Maia's live predictions for `fen` at `rating` while `on` (null otherwise, or while it predicts another position):
 * { fen, rating, moves: [{ uci, san, p }], win, draw, loss (the side to move's), gameOver, pending, error }.
 */
export function useMaiaLive(fen, rating, on) {
  const [data, setData] = useState(null);
  useEffect(() => {
    if (!on) {
      live.stop();
      setData(null);
      return;
    }
    let raf = 0;
    const un = live.subscribe(d => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => setData(d && d.fen === fen && d.rating === rating ? { ...d } : null));
    });
    live.analyze(fen, rating);
    setData(live.data && live.data.fen === fen && live.data.rating === rating ? { ...live.data } : null);
    return () => {
      cancelAnimationFrame(raf);
      un();
    };
  }, [fen, rating, on]);
  useEffect(() => () => live.stop(), []);
  return on ? data : null;
}

/** The arrows of Maia's most likely moves (up to three, 10% or more), wider the likelier, in Maia's orange. */
export function maiaShapes(data) {
  return (data?.moves || [])
    .filter((m, i) => i < 3 && m.p >= 0.1)
    .map(m => ({ orig: m.uci.slice(0, 2), dest: m.uci.slice(2, 4), brush: 'maia', modifiers: { lineWidth: Math.round(5 + 11 * m.p) } }));
}

/** What the coach sees of Maia on this screen (get_board_state): its rating and its most likely moves. */
export function maiaContext(data) {
  if (!data?.moves?.length) return undefined;
  return { rating: data.rating, moves: data.moves.slice(0, 6).map(m => ({ uci: m.uci, p: Math.round(m.p * 1000) / 1000 })), win: data.win, draw: data.draw, loss: data.loss };
}
