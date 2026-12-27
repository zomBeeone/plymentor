// The coach's voice, read like a book: what the coach says with its speak tool — a whole reply, however long — is a
// text the student listens to as in the Book reader (components/CoachVoice.js shows it in the coach panel; in the chat
// view the reply itself is read, in its message: components/ChatReply.js): the
// sentence being said is marked; the reading pauses and goes on, goes a sentence back or on, starts from any sentence
// clicked or from anywhere on its slider, at 1–2×; the coach's earlier texts stay, to be heard again from where they
// were left. A reply the coach says in parts — its texts of one turn — is read part after part: a part said while one
// of its turn is being read (or paused in) goes after the turn's parts before it, and the end of a part goes on into the
// next at once, heard before or not; a new turn's text is read at once. The voices are voice.js's: the natural one makes
// the parts ahead of the one being said, as for a book. And as in the Book reader the board plays each move once it has
// been said: the moves are followed from the board the student had when the coach said the text (coachMoves.js) — a
// reply's next part from where the part before left them, as one text —, and played on it while it still shows that
// game; a sentence the reading goes to (clicked, a step back or on) puts the board where the text is there.
//
// What the coach draws as it talks — its marks: arrows, pieces circled, squares coloured (coachSpeech.js) — comes on the
// board when the reading gets to the part of the sentence it stands in (after the move before it, when the board plays
// one there), and goes when a later sentence draws marks of its own, the board plays a move (the marks after it are the
// new position's), the paragraph ends, or [clear] — and when the reading ends: always a moment after they came, so that
// the last marks of a paragraph are seen too (`markMin`).
import { useEffect, useState } from '../vendor/preact.js';
import { state, setState, toast } from './store.js';
import { stored, store } from './util.js';
import { speechDoc } from './coachSpeech.js';
import { coachFollower, nodeOn } from './coachMoves.js';
import { repKey } from './chess.js';
import { startReading, prepareReading, cancelReading, readAloud, stopSpeaking, pieces, langOf } from './voice.js';

export const SPEEDS = [1, 1.25, 1.5, 2];
const KEEP = 30; // texts kept to be heard again
const KEEP_CHARS = 400_000;
const AHEAD = 4; // parts the natural voice makes ahead of the one being said (and 600 characters at most)
const WORDS_A_MINUTE = 160; // (how long the rest takes, roughly: the voices at 1×)
const MARK_MIN = 2000; // (ms the coach's marks stay at least, unless the board plays a move or others replace them)

let ids = 0;
let turn = 0; // the coach's turns: the student asked something, or the coach started working again
let shown = 0; // the coach's own changes of the board (set_board, make_move …)

/** The coach began another turn: what it says next is read at once. */
export function coachTurn() {
  turn++;
}

/** The coach put something on the board itself (coachTerm.js): what it says next goes on from the board as it is then. */
export function coachShowed() {
  shown++;
}

const lang = () => langOf(state.settings?.language);
const speaking = on => state.coachSpeaking !== on && setState({ coachSpeaking: on });
const key = p => `${p.t.id}/${p.s}/${p.p}`;

/** In the Book reader the book's voice reads: the coach does not talk there (its texts wait in its panel elsewhere). */
const quietHere = () => /^#\/books(?:[/?]|$)/.test(globalThis.location?.hash || '');

/**
 * A text's sentences in parts (`parts`): what the voice says, in pieces — [{ text, move (the move the board plays once
 * it has been said, or null), draw (the coach's drawings put on the board as it begins), after (those once it has been
 * said, its move played) }] — each of a sentence's spans (coachSpeech.js spoken) cut after a clause where it is long, so
 * that no utterance of a system voice runs too long. A sentence with nothing to say draws its marks with the next part.
 */
function partsOf(doc) {
  let carried = [];
  let last = null;
  for (const s of doc.sentences) {
    s.parts = [];
    for (const sp of s.spans) {
      const texts = sp.text ? pieces(sp.text, 220) : [];
      if (!texts.length) {
        carried.push(...(sp.draw || []), ...(sp.after || []));
        continue;
      }
      texts.forEach((text, i) => {
        const end = i === texts.length - 1;
        s.parts.push({ text, move: end ? sp.move : null, draw: i ? [] : [...carried, ...(sp.draw || [])], after: end ? sp.after || [] : [] });
        carried = [];
      });
      last = s.parts.at(-1);
    }
  }
  if (carried.length && last) last.after = [...last.after, ...carried];
}

const sameMark = (a, b) => a.arrow === b.arrow && a.piece === b.piece && a.square === b.square && a.color === b.color;

/** The drawings `list` with `items` drawn after them ([clear] takes off those before it). */
function drawn(list, items) {
  let out = list;
  for (const it of items) {
    if (it.clear) out = [];
    else if (!out.some(x => sameMark(x, it))) out = [...out, it];
  }
  return out;
}

/**
 * The coach's drawings on the board at part `p` of sentence `s` of text `t` — as it begins ('begin'), or once it has
 * been said and its move played ('end'): from its paragraph's start, a sentence's first marks replace those on the
 * board, its later ones join them, a move played takes them off (the marks after it are the new position's).
 */
export function marksAt(t, s, p, phase = 'begin') {
  const sentences = t?.sentences || [];
  if (!sentences[s]) return [];
  let k = s;
  while (k > 0 && sentences[k - 1].block === sentences[s].block) k--;
  let on = [];
  for (; k <= s; k++) {
    let fresh = true; // (the sentence has drawn nothing yet)
    const parts = sentences[k].parts || [];
    for (let q = 0; q < parts.length && (k < s || q <= p); q++) {
      const part = parts[q];
      if (part.draw.length) {
        on = drawn(fresh ? [] : on, part.draw);
        fresh = false;
      }
      if (k === s && q === p && phase === 'begin') return on;
      if (part.move) on = drawn([], part.after);
      else if (part.after.length) on = drawn(on, part.after);
    }
  }
  return on;
}

/** The coach's drawings as a board draws them: chessground's shapes (arrows, circles) and the squares' classes. */
function shapesOf(items) {
  const shapes = [];
  const squares = {};
  for (const it of items) {
    if (it.arrow) shapes.push({ orig: it.arrow.slice(0, 2), dest: it.arrow.slice(2, 4), brush: it.color });
    else if (it.piece) shapes.push({ orig: it.piece, brush: it.color });
    else if (it.square) squares[it.square] = `hl-${it.color}`;
  }
  return { shapes, squares };
}

/**
 * What a screen shows of the coach's marks (`m`, which its board's `draw` was given and kept with the board's `tree`):
 * them, while the voice is on and the board shows that game at their position — else null.
 */
export const marksHere = (m, tree, fen) => (m && state.settings?.voice?.enabled && m.tree === tree && !!fen && repKey(m.fen) === repKey(fen) ? m : null);

/**
 * The coach's texts and their reading. A text: speechDoc's { blocks, sentences (each with its parts: see partsOf),
 * chars } with { id, turn, heard (its reading began), at: { s, p } (where it is: sentence, part), board (the screen's
 * board, see coachSays), from ({ tree, node }: the board when the coach said it — its reply's first part's — or null),
 * follower (coachMoves.js: its moves followed, the reply's next part's after them), prior (the reply's part before it),
 * node (where the reading has put the board in it), fen (the position on the board when the coach said it) }.
 */
export class CoachReading {
  constructor() {
    this.texts = [];
    this.cur = -1; // the text shown (and read)
    this.playing = false;
    this.held = false; // stopped in a text before its end (paused by the student, or by another voice)
    const speed = stored('coach.voice.speed', 1);
    this.speed = SPEEDS.includes(speed) ? speed : 1;
    this.run = 0;
    this.audio = new Map(); // key → { speed, text, prepared } (the natural voice's parts made in advance)
    this.listeners = new Set();
    this.failNoted = false;
    this.marked = { draw: null, key: '', since: 0 }; // the marks on a board: its draw, what they are, since when
    this.markTimer = 0;
    this.markMin = MARK_MIN;
  }

  emit() {
    for (const l of [...this.listeners]) l();
  }

  get text() {
    return this.texts[this.cur] || null;
  }

  /**
   * The text of a chat message (see coachWrites) — made now for one that has none (from before the window was loaded, or
   * too old to be kept), its moves followed from the board as it is: with `board` —, or null.
   */
  textOf(m, board = null) {
    const msg = msgKey(m);
    const t = this.texts.find(x => x.msg === msg);
    return t || (board && this.add(m.text, { play: false, board, msg, alone: true })) || null;
  }

  /**
   * What the coach said: a text of its own, read now — or, said in the turn of the text being read (or paused in), after
   * the turn's texts before it (a long reply said in parts: the reading goes on into it; ▶ after a pause). play false:
   * kept and shown, not read (the Book reader). board: the screen's board the moves are played on (see coachSays).
   * msg: the chat message it is; alone: no part of a turn. Returns the text, or null when there is nothing to say in it.
   */
  add(raw, { play = true, board = null, msg = null, alone = false } = {}) {
    const b = board?.() || null;
    const prev = this.texts.at(-1) || null;
    // (the next part of a reply, the coach having put nothing on the board since, on the same game: its moves go on from
    // where the part before left them, as in one text — another turn's, or after a set_board, from the board as it is)
    const chained = !alone && !!prev?.follower && prev.turn === turn && prev.shown === shown && b?.moves !== false && b?.tree === prev.from.tree;
    const from = chained ? prev.from : b?.tree && b.node && b.moves !== false ? { tree: b.tree, node: b.node } : null;
    const follower = chained ? prev.follower : from ? coachFollower(from) : null;
    const doc = speechDoc(raw, { follow: follower && (blocks => follower.follow(blocks)) });
    partsOf(doc);
    if (!doc.sentences.some(s => s.parts.length)) return null;
    const t = { ...doc, id: ++ids, msg, turn: alone ? -ids : turn, shown, heard: alone, at: { s: 0, p: 0 }, board, from, follower, prior: chained ? prev : null, node: chained ? null : from?.node || null, fen: b?.node?.fen || null };
    const now = this.text;
    this.texts.push(t);
    this.trim();
    const queued = !!now && now.turn === t.turn && (this.playing || this.held);
    if (play && queued) {
      this.ahead();
      this.emit();
    }
    // (read at once from the board as it is: the text's moves go on from there)
    else if (play) this.seek(this.texts.length - 1, 0, true, { board: false });
    else if (!this.playing) {
      this.cur = this.texts.length - 1;
      this.held = false;
      this.emit();
    } else this.emit();
    return t;
  }

  /** The oldest texts go (never the one shown) once there are too many. */
  trim() {
    let chars = this.texts.reduce((n, t) => n + t.chars, 0);
    while (this.texts.length > KEEP || (this.texts.length > 2 && chars > KEEP_CHARS)) {
      const i = this.cur === 0 ? 1 : 0;
      const [old] = this.texts.splice(i, 1);
      chars -= old.chars;
      if (this.cur > i) this.cur--;
      for (const [id, a] of this.audio)
        if (id.startsWith(`${old.id}/`)) {
          cancelReading(a.prepared);
          this.audio.delete(id);
        }
    }
  }

  /**
   * The first part to say at sentence `s`, part `p` of text `t`, or after it there — onward: in the texts after it too,
   * from their start: the next parts of its reply (its turn's), heard before or not, and a text not heard yet —, or null.
   */
  find(t, s, p, onward = true) {
    for (;;) {
      for (; s < t.sentences.length; s++, p = 0) if (p < t.sentences[s].parts.length) return { t, s, p };
      const next = onward && this.texts[this.texts.indexOf(t) + 1];
      if (!next || (next.heard && next.turn !== t.turn)) return null;
      t = next;
      s = 0;
      p = 0;
    }
  }

  after(pos) {
    return this.find(pos.t, pos.s, pos.p + 1);
  }

  /** A text queued while one is being said: the natural voice makes its first parts now, if they come soon. */
  ahead() {
    const t = this.text;
    const next = this.playing && t && this.find(t, t.at.s, t.at.p + 1);
    if (next) this.prefetch(next);
  }

  play() {
    const t = this.text;
    if (this.playing || !t) return;
    // (heard to its end: from its start again, the board where the text began)
    if (!this.find(t, t.at.s, t.at.p, false)) {
      t.at = { s: 0, p: 0 };
      this.showAt(t, 0);
    }
    this.playing = true;
    this.held = false;
    t.heard = true;
    this.loop(++this.run);
    this.emit();
  }

  /** Stops the reading (no "paused" of its own: a seek, or the student's pause). */
  halt() {
    this.playing = false;
    this.run++;
    stopSpeaking();
    this.release();
  }

  pause() {
    if (!this.playing) return;
    this.halt();
    this.held = true;
    this.emit();
    this.warm();
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  /**
   * Goes to sentence `s` of text `i` — and reads from there if it was reading, or `play`; the board shows the position
   * of the text there (unless `board` is false).
   */
  seek(i, s = 0, play = this.playing, { board = true } = {}) {
    const t = this.texts[i];
    if (!t) return;
    if (this.playing) this.halt();
    this.cur = i;
    t.at = { s: Math.max(0, Math.min(s, t.sentences.length - 1)), p: 0 };
    if (board) this.showAt(t, t.at.s);
    // (and what the coach draws there)
    if (!quietHere()) this.mark(t, marksAt(t, t.at.s, 0), { now: true });
    if (play) return this.play();
    this.held = true;
    this.emit();
    this.warm();
  }

  /** The next or the previous sentence (dir 1 or -1) with something to say — into the next or the previous text at its end. */
  step(dir) {
    if (!this.text) return;
    let i = this.cur;
    let s = this.text.at.s + dir;
    while (this.texts[i]) {
      const t = this.texts[i];
      for (; s >= 0 && s < t.sentences.length; s += dir) if (t.sentences[s].parts.length) return this.seek(i, s);
      i += dir;
      s = dir > 0 ? 0 : (this.texts[i]?.sentences.length ?? 0) - 1;
    }
  }

  /** Text `i`, where it was left (or from its start, heard to its end) — read if it was reading, or `play`. */
  show(i, play = this.playing, opts) {
    const t = this.texts[i];
    if (!t) return;
    this.seek(i, this.find(t, t.at.s, t.at.p, false) ? t.at.s : 0, play, opts);
  }

  /**
   * The board of text `t` its moves are played on, while the screen's board still shows the game the coach said it on
   * (and may play them: not in a training game being played, nor at a question) — or null.
   */
  boardOf(t) {
    const b = t?.from && t.board?.();
    return b && b.moves !== false && b.tree === t.from.tree ? b : null;
  }

  /** The board plays `move`, which the reading of text `t` has just said. */
  played(t, move) {
    const b = this.boardOf(t);
    const node = b && nodeOn(b.tree, move.line);
    if (!node) return;
    t.node = node;
    b.show(node, true);
  }

  /**
   * The board shows the position of text `t` at its sentence `s`: after the last move of the text's line said before
   * it (not a move named on its own, which was only shown) — of the parts of its reply before it, when none —, or
   * where the board was when the coach said the reply.
   */
  showAt(t, s) {
    const b = this.boardOf(t);
    if (!b) return;
    let line = null;
    for (let x = t, upto = s; x && !line; x = x.prior, upto = Infinity)
      for (const sentence of x.sentences.slice(0, upto)) for (const p of sentence.parts) if (p.move && !p.move.shown) line = p.move.line;
    const node = line ? nodeOn(b.tree, line) : t.from.node;
    if (!node) return;
    t.node = node;
    b.show(node, false);
  }

  /** Where the reading has put the board in text `t` — where the part of its reply before it left it, when nowhere yet. */
  placeOf(t) {
    for (let x = t; x; x = x.prior) if (x.node) return x.node;
    return t.from?.node || null;
  }

  /** The screen's board the coach's marks in text `t` are drawn on: while it shows the game of the text's moves. */
  drawBoard(t) {
    const b = t?.board?.();
    return b?.draw && (!t.from || b.tree === t.from.tree) ? b : null;
  }

  /**
   * Puts the coach's drawings `items` (see marksAt) on the board of text `t`, for the position the reading is at there
   * (none: takes them off — `now`, or once they have been there `markMin` ms: the last marks of a paragraph, the end of
   * the reading; a move played takes them off at once, other marks replace them at once).
   */
  mark(t, items, { now = false } = {}) {
    clearTimeout(this.markTimer);
    this.markTimer = 0;
    const b = items.length ? this.drawBoard(t) : null;
    const fen = b && (this.placeOf(t)?.fen || t.fen);
    const want = fen ? { fen, ...shapesOf(items) } : null;
    const key = want ? JSON.stringify(want) : '';
    const was = this.marked;
    if (key === was.key && (!want || b.draw === was.draw)) return;
    if (!want && !now) {
      const left = was.since + this.markMin - Date.now();
      if (left > 0) {
        this.markTimer = setTimeout(() => this.mark(null, [], { now: true }), left);
        return;
      }
    }
    if (was.draw && was.draw !== b?.draw) was.draw(null);
    b?.draw(want);
    this.marked = { draw: b?.draw || null, key, since: key === was.key ? was.since : Date.now() };
  }

  /** The marks of the place the reading is at: part `p` of sentence `s` of text `t`, as it begins or once said (marksAt). */
  drawAt(t, s, p, phase = 'begin') {
    this.mark(t, marksAt(t, s, p, phase), { now: phase === 'end' && !!t.sentences[s]?.parts[p]?.move });
  }

  setSpeed(speed) {
    if (!SPEEDS.includes(speed)) return;
    this.speed = speed;
    store('coach.voice.speed', speed);
    this.emit();
    this.warm();
  }

  /** Roughly how many minutes the rest of the text takes to say. */
  minutesLeft() {
    const t = this.text;
    if (!t) return 0;
    let words = 0;
    for (let s = t.at.s; s < t.sentences.length; s++) words += t.sentences[s].said.split(/\s+/).filter(Boolean).length;
    return words / (WORDS_A_MINUTE * (state.settings?.voice?.rate || 1) * this.speed);
  }

  /**
   * Has the natural voice make the parts from `from` on in advance (AHEAD of them, `n`), in the reading's order: a part
   * missing before others makes them again after it; the parts made for other places, or at another speed, go.
   */
  prefetch(from, n = AHEAD) {
    const want = new Set();
    let chars = 0;
    let missing = false;
    for (let p = from, k = 0; p && k < n; p = this.after(p), k++) {
      const id = key(p);
      const { text } = p.t.sentences[p.s].parts[p.p];
      const have = this.audio.get(id);
      if (have && (have.speed !== this.speed || have.text !== text || (missing && !have.prepared.done))) {
        cancelReading(have.prepared);
        this.audio.delete(id);
      }
      if (!this.audio.has(id)) {
        const prepared = prepareReading(text, { speed: this.speed, lang: lang() });
        if (!prepared) return; // (the system voice: nothing is made in advance)
        this.audio.set(id, { speed: this.speed, text, prepared });
        missing = true;
      }
      want.add(id);
      if ((chars += text.length) > 600) break;
    }
    for (const [id, a] of this.audio)
      if (!want.has(id)) {
        cancelReading(a.prepared);
        this.audio.delete(id);
      }
  }

  /** The parts being made but not made yet are not made (the reading stopped: the voice is free for others). */
  release() {
    for (const [id, a] of this.audio)
      if (!a.prepared.done) {
        cancelReading(a.prepared);
        this.audio.delete(id);
      }
  }

  /** Waiting at a place: the natural voice makes the part there, so that ▶ speaks at once. */
  warm() {
    const t = this.text;
    if (this.playing || !t || quietHere() || !state.settings?.voice?.enabled) return;
    const here = this.find(t, t.at.s, t.at.p, false);
    if (here) this.prefetch(here, 1);
  }

  /** All texts gone, nothing being said or drawn (tests). */
  clear() {
    if (this.playing) this.halt();
    for (const a of this.audio.values()) cancelReading(a.prepared);
    this.audio.clear();
    this.mark(null, [], { now: true });
    this.texts = [];
    this.cur = -1;
    this.held = false;
    this.emit();
  }

  async loop(run) {
    const reading = startReading();
    speaking(true);
    let first = true; // (the first part said starts at once; then a pause before each part — longer for a sentence)
    while (this.playing && run === this.run) {
      const t = this.text;
      const here = t && this.find(t, t.at.s, t.at.p);
      if (!here) {
        // the end (▶ reads it again from its start); the marks go a moment after the last came
        if (t) t.at = { s: t.sentences.length, p: 0 };
        this.playing = false;
        this.mark(t, []);
        this.emit();
        break;
      }
      if (here.t !== t) {
        // on to what the coach said after it — its reply's next part from where the part before left the board
        t.at = { s: t.sentences.length, p: 0 };
        this.cur = this.texts.indexOf(here.t);
        here.t.heard = true;
        if (here.t.prior === t) here.t.node = null;
      }
      here.t.at = { s: here.s, p: here.p };
      this.drawAt(here.t, here.s, here.p);
      this.emit();
      // the part's audio (taken: it is said now), the ones after it being made meanwhile
      this.prefetch(here);
      const made = this.audio.get(key(here));
      this.audio.delete(key(here));
      const next = this.after(here);
      if (next) this.prefetch(next);
      const { text, move } = here.t.sentences[here.s].parts[here.p];
      try {
        await readAloud(text, { reading, speed: this.speed, lang: lang(), prepared: made?.text === text ? made.prepared : null, pause: first ? 0 : here.p === 0 ? 0.35 : 0.15 });
        first = false;
      } catch (e) {
        if (e.name !== 'AbortError') {
          console.warn('reading the coach’s text aloud failed:', e);
          if (!this.failNoted) {
            this.failNoted = true;
            toast(`Your coach's text could not be read aloud: ${e.message}`, 'error', 7000);
          }
        }
        if (run === this.run && this.playing) {
          // stopped from outside (another reading, the voice switched off, the coach interrupted), or no voice: paused
          this.playing = false;
          this.held = true;
          this.release();
          this.emit();
        }
        break;
      }
      if (run !== this.run || !this.playing) break;
      // (said: the board plays its move — and has the marks after it)
      if (move) this.played(here.t, move);
      this.drawAt(here.t, here.s, here.p, 'end');
      here.t.at = { s: here.s, p: here.p + 1 };
    }
    if (run === this.run && !this.playing) speaking(false);
  }
}

export const coachReading = new CoachReading();

/** The student played a move: the voice stops, so that the board stays theirs (▶ goes on from there). */
export function studentPlayed() {
  coachReading.pause();
}

/** (a message's number begins again with the app: its time too) */
const msgKey = m => `${m.id}/${m.ts}`;

/** Re-renders the calling component whenever the coach's reading changes. */
export function useCoachReading() {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force(x => x + 1);
    coachReading.listeners.add(l);
    return () => coachReading.listeners.delete(l);
  }, []);
  return coachReading;
}

// ---------------------------------------------------------------------------------------------
// The coach's speak tool

/** The desktop window may play sound before the first click (its autoplay policy, see desktop/main.js). */
const mayPlay = () => !!globalThis.window?.plymentor || !globalThis.navigator?.userActivation || navigator.userActivation.hasBeenActive;

let blocked = null; // the text said before the page could play sound: read after the first click
let blockedNoted = false;

function unlock() {
  window.removeEventListener('pointerdown', unlock, true);
  window.removeEventListener('keydown', unlock, true);
  const b = blocked;
  blocked = null;
  const i = b ? coachReading.texts.indexOf(b.t) : -1;
  if (i >= 0 && Date.now() - b.at < 90_000 && state.settings?.voice?.enabled && !quietHere() && !coachReading.playing) setTimeout(() => coachReading.show(i, true, { board: false }), 0);
}

/**
 * The coach's speak tool: what it says is read (kept, not read, in the Book reader — or until the first click). board:
 * the board of the screen the student is on — () => { tree, node, show(node, sound) } or null (coachTerm.js coachBoard):
 * the moves said are played on it.
 */
export function coachSays(ev, board = null) {
  if (state.settings?.voice?.enabled && ev.text) deliver(ev.text, board);
}

/**
 * A reply in the chat view (`m`: its message), read aloud as it is while the voice is on. (Off: kept, with the board it
 * was written on, for the student who switches the voice on and clicks a sentence.)
 */
export function coachWrites(m, board = null) {
  if (!m?.text) return;
  if (state.settings?.voice?.enabled) return deliver(m.text, board, msgKey(m));
  const t = coachReading.add(m.text, { play: false, board, msg: msgKey(m) });
  if (t) t.heard = true; // (a reading of an earlier reply does not go on into it)
}

function deliver(text, board, msg = null) {
  const quiet = quietHere();
  const wait = !quiet && !mayPlay();
  const t = coachReading.add(text, { play: !quiet && !wait, board, msg });
  if (!wait || !t) return;
  if (!blocked) {
    window.addEventListener('pointerdown', unlock, true);
    window.addEventListener('keydown', unlock, true);
  }
  blocked = { t, at: Date.now() };
  if (!blockedNoted) {
    blockedNoted = true;
    toast('Your coach is talking — click anywhere on the page to hear it.', 'info', 8000);
  }
}
