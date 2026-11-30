// Maia 3, the human-like engine (the CSSLab of the University of Toronto, AGPL-3.0 — the model maiachess.com runs): for
// a position and a player's rating (Lichess, 600–2600), how likely each legal move is to be the one such a player
// chooses, and how their games go on from there (win, draw or loss for the side to move). It works beside Stockfish,
// never instead of it — Stockfish says what is best, Maia what people play: the coach's maia_moves, the live Maia panel
// of the Board, the Openings screen and the Book reader, and training games against a human-like opponent. Its network
// runs in a worker of its own (js/maia.js, onnxruntime-web); tests run it in Node (setMaiaRunner).
//
// The model's input (maiachess.com's tensor.ts): the board from the side to move's view — mirrored (ranks reversed,
// colours swapped) when Black is to move — as 64 squares (a1 first) × 12 pieces (the mover's P N B R Q K, then the
// other side's), and the two players' ratings as numbers. Its output: 4352 move logits (from × 64 + to; a promotion
// from the 7th rank to the 8th at 4096 + from-file × 32 + to-file × 4 + q/r/b/n) and the mover's loss/draw/win logits.
import { Emitter } from '../emitter.js';
import { posFromFen, fenOf, keyOf, legalMoves, uciOf, outcomeText, square } from '../chess/core.js';
import { makeSan } from 'chessops/san';
import { getSettings } from '../settings.js';

export const MAIA_NAME = 'Maia 3';
export const MAIA_MIN = 600;
export const MAIA_MAX = 2600;
export const MAIA_MODEL_URL = '/engine/maia3.onnx';
const MOVES = 4352;
const ROLES = ['pawn', 'knight', 'bishop', 'rook', 'queen', 'king'];
const PROMOTION = { queen: 0, rook: 1, bishop: 2, knight: 3 };

/** A rating as Maia takes it: a whole number from 600 to 2600 (the ratings of the games it learnt from). */
export const maiaRating = r => Math.max(MAIA_MIN, Math.min(MAIA_MAX, Math.round(Number(r) || 1500)));

/** The student's rating as their settings give it ("1500", "about 1650 lichess blitz"), for Maia; null without one. */
export function studentRating() {
  const m = /\b\d{3,4}\b/.exec(String(getSettings().profile?.rating || ''));
  return m && Number(m[0]) >= 400 && Number(m[0]) <= 3400 ? maiaRating(m[0]) : null;
}

/** The rating Maia plays or predicts at when none is given: the student's, else 1500. */
export const defaultMaiaRating = () => studentRating() ?? 1500;

/**
 * The model's input for a position, and its legal moves with their places in the model's output: { tokens
 * (Float32Array, 64 × 12), moves: [{ move, uci, index }] }. Black to move: the board mirrored, as the model learnt.
 */
export function maiaInputs(pos) {
  const black = pos.turn === 'black';
  const flip = sq => (black ? sq ^ 56 : sq);
  const tokens = new Float32Array(64 * 12);
  for (const [sq, piece] of pos.board) tokens[flip(sq) * 12 + ROLES.indexOf(piece.role) + (piece.color === pos.turn ? 0 : 6)] = 1;
  const moves = legalMoves(pos).map(move => {
    const uci = uciOf(pos, move); // (castling as the king's move, e1g1: as the model has it)
    const from = flip(square(uci.slice(0, 2)));
    const to = flip(square(uci.slice(2, 4)));
    return { move, uci, index: move.promotion ? 4096 + (from & 7) * 32 + (to & 7) * 4 + PROMOTION[move.promotion] : from * 64 + to };
  });
  return { tokens, moves };
}

/** Item `i` of a batch's output: each legal move's probability (a softmax over the legal ones) and the mover's chances. */
export function maiaOutput(out, i, moves) {
  const logits = moves.map(m => out.move[i * MOVES + m.index]);
  const top = Math.max(...logits);
  const ex = logits.map(l => Math.exp(l - top));
  const sum = ex.reduce((a, b) => a + b, 0);
  const v = [out.value[i * 3], out.value[i * 3 + 1], out.value[i * 3 + 2]]; // loss, draw, win
  const vt = Math.max(...v);
  const [l, d, w] = v.map(x => Math.exp(x - vt));
  return { probs: ex.map(x => x / sum), loss: l / (l + d + w), draw: d / (l + d + w), win: w / (l + d + w) };
}

// ---------------------------------------------------------------------------------------------
// The network: in its worker (one, started when Maia is first asked; its threads from the settings), one batch at a
// time. A runner: { ready: Promise, run(tokens, eloSelf, eloOppo) -> Promise<{ move, value }>, close() }.

export const maiaThreads = () => getSettings().engine.maiaThreads || 1;

function workerRunner() {
  const worker = new Worker('/js/maia.js', { type: 'module', name: 'plymentor-maia' });
  const waiting = new Map();
  let seq = 0;
  let started;
  let refused;
  const ready = new Promise((resolve, reject) => ((started = resolve), (refused = reject)));
  const runner = { ready, dead: false };
  // (a worker that failed, or hangs, is not asked again: the next request starts a new one)
  const fail = err => {
    runner.dead = true;
    refused(err);
    for (const w of waiting.values()) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    waiting.clear();
    worker.terminate();
  };
  worker.onmessage = e => {
    const m = e.data || {};
    if (m.type === 'ready') return started();
    if (m.id === undefined) return m.type === 'error' && fail(new Error(`Maia could not start: ${m.message}`));
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    clearTimeout(w?.timer);
    if (m.type === 'result') w?.resolve({ move: m.move, value: m.value });
    else w?.reject(new Error(`Maia failed: ${m.message}`));
  };
  worker.onerror = e => {
    e.preventDefault?.();
    fail(new Error(`Maia stopped working${e.message ? `: ${e.message}` : ''}`));
  };
  worker.postMessage({ type: 'init', url: MAIA_MODEL_URL, threads: maiaThreads() });
  runner.run = (tokens, eloSelf, eloOppo) =>
    new Promise((resolve, reject) => {
      if (runner.dead) return reject(new Error('Maia stopped working'));
      const id = ++seq;
      // (a position takes a tenth of a second; a batch of ratings a few)
      const timer = setTimeout(() => fail(new Error('Maia did not answer in time')), 60_000);
      waiting.set(id, { resolve, reject, timer });
      worker.postMessage({ type: 'run', id, tokens, eloSelf, eloOppo }, [tokens.buffer, eloSelf.buffer, eloOppo.buffer]);
    });
  runner.close = () => {
    runner.dead = true;
    worker.terminate();
  };
  return runner;
}

let runnerFactory = workerRunner;
let current = null; // { runner, loaded }
let lastError = null;
let queue = Promise.resolve();

/** Tests: Maia's network in Node (a factory of runners). */
export function setMaiaRunner(factory) {
  stopMaia();
  runnerFactory = factory;
}

/** Ends Maia's worker (the window is closing, or its threads changed: the next request starts it again). */
export function stopMaia() {
  current?.runner.close();
  current = null;
}

/** Runs one batch through the network; batches go one after the other. */
function runModel(tokens, eloSelf, eloOppo) {
  const job = async () => {
    if (current?.runner.dead) stopMaia(); // (its worker failed: a new one)
    if (!current) {
      const entry = { runner: runnerFactory(), loaded: false };
      current = entry;
      try {
        await entry.runner.ready;
        entry.loaded = true;
        lastError = null;
      } catch (err) {
        if (current === entry) current = null; // (tried again with the next request)
        entry.runner.close();
        lastError = err.message;
        throw err;
      }
    }
    return current.runner.run(tokens, eloSelf, eloOppo);
  };
  const p = queue.then(job, job);
  queue = p.catch(() => {});
  return p;
}

export const maiaInfo = () => ({ name: MAIA_NAME, loaded: !!current?.loaded, threads: maiaThreads(), error: lastError });

// ---------------------------------------------------------------------------------------------
// Predictions

// The last 500 answers (a position at a rating against a rating), so that the live panel, the coach and a game asking
// for the same position again get it at once.
const kept = new Map();

function remembered(k) {
  const r = kept.get(k);
  if (r) {
    kept.delete(k);
    kept.set(k, r);
  }
  return r;
}

function keep(k, r) {
  kept.set(k, r);
  if (kept.size > 500) kept.delete(kept.keys().next().value);
}

/**
 * What players of each of `ratings` choose in a position, and how their games go on from there: { fen, turn, results:
 * [{ rating, opponent, moves: [{ uci, san, p }] (all the legal moves, the most likely first), win, draw, loss (the side
 * to move's chances, 0–1) }] } — or { gameOver } when the game is over. opponent: the other player's rating (default:
 * the same as each rating). One batch for all the ratings not kept from before.
 */
export async function maiaPredict(fen, { ratings, opponent } = {}) {
  const pos = posFromFen(fen);
  const over = outcomeText(pos);
  if (over) return { fen: fenOf(pos), turn: pos.turn, gameOver: over, results: [] };
  const list = [...new Set((ratings?.length ? ratings : [defaultMaiaRating()]).map(maiaRating))];
  const opp = r => (opponent ? maiaRating(opponent) : r);
  const key = keyOf(pos);
  const results = list.map(r => remembered(`${key}|${r}|${opp(r)}`) || null);
  const todo = list.map((_, i) => i).filter(i => !results[i]);
  if (todo.length) {
    const { tokens, moves } = maiaInputs(pos);
    const batch = new Float32Array(todo.length * tokens.length);
    todo.forEach((_, b) => batch.set(tokens, b * tokens.length));
    const out = await runModel(batch, Float32Array.from(todo.map(i => list[i])), Float32Array.from(todo.map(i => opp(list[i]))));
    const sans = moves.map(m => makeSan(pos, m.move));
    todo.forEach((i, b) => {
      const { probs, win, draw, loss } = maiaOutput(out, b, moves);
      const ranked = moves.map((m, j) => ({ uci: m.uci, san: sans[j], p: probs[j] })).sort((x, y) => y.p - x.p);
      results[i] = { rating: list[i], opponent: opp(list[i]), moves: ranked, win, draw, loss };
      keep(`${key}|${list[i]}|${opp(list[i])}`, results[i]);
    });
  }
  return { fen: fenOf(pos), turn: pos.turn, results };
}

/**
 * Maia's move in a training game: one of the moves players of `rating` choose here, each picked as often as they choose
 * it — their mistakes too, which is what makes it play like them — leaving out the rarest (under 5%: one player's
 * slip, not their level's). opponent: the student's rating, when known. rnd: tests.
 */
export async function maiaMove(fen, rating, { opponent, rnd = Math.random } = {}) {
  const r = await maiaPredict(fen, { ratings: [rating], opponent });
  if (r.gameOver) return { uci: null, gameOver: r.gameOver };
  const { moves } = r.results[0];
  const usual = moves.filter(m => m.p >= 0.05);
  const pool = usual.length ? usual : moves.slice(0, 3);
  let x = rnd() * pool.reduce((a, m) => a + m.p, 0);
  const pick = pool.find(m => (x -= m.p) < 0) || pool[0];
  return { uci: pick.uci, san: pick.san, p: pick.p, level: `Maia ${r.results[0].rating}` };
}

/**
 * Maia's lines for the coach: per rating, its most likely moves with their share (with move numbers) and the mover's
 * chances. `count`: how many moves (those under 1% left out).
 */
export function describeMaia(pred, count = 5) {
  if (pred.gameOver) return `Game over: ${pred.gameOver}`;
  const pos = posFromFen(pred.fen);
  const side = pred.turn === 'white' ? 'White' : 'Black';
  const pct = p => (p >= 0.995 ? '99%+' : p < 0.01 ? '<1%' : `${Math.round(p * 100)}%`);
  return pred.results
    .map(r => {
      const shown = r.moves.slice(0, count).filter((m, i) => i === 0 || m.p >= 0.01);
      const first = `${pos.fullmoves}${pred.turn === 'white' ? '.' : '...'}`;
      const rest = r.moves.length - shown.length;
      return [
        `Players rated ${r.rating}${r.opponent !== r.rating ? ` (against ${r.opponent})` : ''}: ${shown.map(m => `${first} ${m.san} ${pct(m.p)}`).join(', ')}${rest ? ` (${rest} other move${rest === 1 ? '' : 's'}: ${pct(1 - shown.reduce((a, m) => a + m.p, 0))})` : ''}.`,
        `  Their games from here: ${side} wins ${pct(r.win)}, draws ${pct(r.draw)}, loses ${pct(r.loss)}.`,
      ].join('\n');
    })
    .join('\n');
}

// ---------------------------------------------------------------------------------------------
// The live Maia panel (the Board, the Openings screen, the Book reader): one position at a time, the latest request wins.

class MaiaLive extends Emitter {
  constructor() {
    super();
    this.pending = null;
    this.running = false;
  }

  analyze({ id, fen, rating }) {
    this.pending = { id, fen, rating };
    if (!this.running) this.loop();
  }

  stop() {
    this.pending = null;
  }

  async loop() {
    this.running = true;
    try {
      while (this.pending) {
        const req = this.pending;
        this.pending = null;
        try {
          const r = await maiaPredict(req.fen, { ratings: [req.rating] });
          if (this.pending) continue; // (a newer position was asked for meanwhile)
          const res = r.results[0];
          this.emit('event', {
            type: 'info',
            id: req.id,
            fen: req.fen,
            rating: res?.rating ?? maiaRating(req.rating),
            gameOver: r.gameOver || null,
            moves: res ? res.moves.slice(0, 8) : [],
            win: res?.win,
            draw: res?.draw,
            loss: res?.loss,
          });
        } catch (err) {
          this.emit('event', { type: 'error', id: req.id, message: err.message });
        }
      }
    } finally {
      this.running = false;
    }
  }
}

export const maiaLive = new MaiaLive();
