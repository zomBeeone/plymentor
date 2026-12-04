// A game played over beside the cursor while it rests on the game in the Games list — a moving picture of the game,
// like a GIF: after a moment's hover its moves go by quickly from its first position, the last position stays a while
// and it starts again; leaving the game ends it, and coming back to it starts it from the beginning.
//
// Drawn outside Preact (one chessground in an element of the page's body, moved with the mouse), so the mouse moving
// over the list never renders the list again.
import { Chessground } from '../../vendor/chessground.js';
import { get } from '../api.js';
import { playUci, moveLabel, INITIAL_FEN } from '../chess.js';

export const PREVIEW = {
  delay: 500, // ms the mouse rests on a game before it shows
  ply: 300, // ms a move
  hold: 2500, // ms on the last position before it starts again
  first: 600, // ms on the first position
  gap: 16, // px from the cursor
};

/**
 * A game's frames, from /api/games/:id/moves ({ startFen, moves, result }): [{ fen, lastMove ([from, to]), label (the
 * first: "40 moves", then "12. Nf3", "12... Nf6"), end (on the last: its result, "1-0", "½-½", or '') }].
 */
export function previewFrames(g) {
  let fen = g.startFen || INITIAL_FEN;
  const [, turn, , , , number] = fen.split(' ');
  const startPly = (Number(number) || 1) * 2 - (turn === 'b' ? 1 : 2); // (the half-moves before the first position)
  const out = [{ fen, label: '' }];
  for (const uci of g.moves) {
    const r = playUci(fen, uci);
    if (!r) break;
    fen = r.fen;
    out.push({ fen, lastMove: [uci.slice(0, 2), uci.slice(2, 4)], label: moveLabel(out.length, r.san, startPly) });
  }
  const n = Math.ceil((out.length - 1 + (startPly % 2)) / 2); // (the move numbers it goes through)
  out[0].label = `${n} move${n === 1 ? '' : 's'}`;
  out.at(-1).end = g.result && g.result !== '*' ? (g.result === '1/2-1/2' ? '½-½' : g.result) : '';
  return out;
}

const frames = new Map(); // game id → its frames (a promise), the latest few dozen

function framesOf(id) {
  let p = frames.get(id);
  if (p) return p;
  p = get(`/api/games/${id}/moves`).then(previewFrames);
  p.catch(() => frames.delete(id));
  frames.set(id, p);
  if (frames.size > 40) frames.delete(frames.keys().next().value);
  return p;
}

class Preview {
  constructor() {
    this.cur = null; // the game under the mouse: { id, x, y, orientation, timer, shown }
    this.el = null;
    this.cg = null;
  }

  /** The mouse came onto a game of the list (orientation: the side shown at the bottom). */
  enter(game, ev, orientation = 'white') {
    this.leave();
    if (!game?.ply_count) return;
    const c = { id: game.id, x: ev.clientX, y: ev.clientY, orientation, timer: 0, shown: false };
    this.cur = c;
    const ready = framesOf(game.id); // (fetched while the mouse rests)
    c.timer = setTimeout(
      () =>
        ready.then(
          f => this.cur === c && this.show(c, f),
          () => {},
        ),
      PREVIEW.delay,
    );
  }

  /** The mouse moved on the game: the picture goes with it. */
  move(ev) {
    const c = this.cur;
    if (!c) return;
    c.x = ev.clientX;
    c.y = ev.clientY;
    if (c.shown) this.place();
  }

  /** The mouse left the game (or the list changed, or the window lost the focus): the picture goes, and starts afresh next time. */
  leave() {
    const c = this.cur;
    if (!c) return;
    clearTimeout(c.timer);
    this.cur = null;
    this.el?.classList.remove('on');
  }

  show(c, f) {
    if (f.length < 2) return;
    const el = this.element();
    el.classList.add('on');
    c.shown = true;
    this.place();
    if (!this.cg) {
      this.cg = Chessground(el.querySelector('.gp-board'), {
        viewOnly: true,
        coordinates: false,
        animation: { enabled: true, duration: 150 },
        highlight: { lastMove: true, check: false },
        drawable: { enabled: false, visible: false },
      });
    } else this.cg.redrawAll(); // (its size measured again: it was hidden)
    const caption = el.querySelector('.gp-caption');
    let i = 0;
    const draw = animate => {
      const fr = f[i];
      this.cg.set({ fen: fr.fen, lastMove: fr.lastMove, orientation: c.orientation, animation: { enabled: animate } });
      el.dataset.ply = String(i);
      caption.textContent = fr.label;
      caption.dataset.end = fr.end || '';
    };
    draw(false);
    const next = () => {
      if (this.cur !== c) return;
      i = i === f.length - 1 ? 0 : i + 1;
      draw(i > 0); // (back to the start: at once, as a GIF does)
      c.timer = setTimeout(next, i === f.length - 1 ? PREVIEW.hold : i === 0 ? PREVIEW.first : PREVIEW.ply);
    };
    c.timer = setTimeout(next, PREVIEW.first);
  }

  /** Beside the cursor, below and to the right where there is room, else on the other side. */
  place() {
    const c = this.cur;
    const el = this.el;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let x = c.x + PREVIEW.gap;
    let y = c.y + PREVIEW.gap;
    if (x + w > innerWidth - 6) x = c.x - PREVIEW.gap - w;
    if (y + h > innerHeight - 6) y = c.y - PREVIEW.gap - h;
    el.style.transform = `translate(${Math.round(Math.max(6, x))}px, ${Math.round(Math.max(6, y))}px)`;
  }

  element() {
    if (this.el) return this.el;
    const el = document.createElement('div');
    el.className = 'game-preview';
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = '<div class="gp-board"></div><div class="gp-caption"></div>';
    document.body.append(el);
    window.addEventListener('blur', () => this.leave());
    this.el = el;
    return el;
  }
}

/** The one moving picture of the Games list. */
export const gamePreview = new Preview();
