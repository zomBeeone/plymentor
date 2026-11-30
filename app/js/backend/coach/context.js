// Builds the <board_context> block sent with every student message: what is on the student's screen.
import { posFromFen, fenOf, keyOf, moveFromUci, asciiBoard, pieceList, formatLine, ucisToSans, outcomeText, INITIAL_FEN } from '../chess/core.js';
import { makeSan } from 'chessops/san';
import { lookup } from '../chess/openings.js';
import { getGame, gameSummary, studentColor } from '../games.js';
import { formatScore } from '../chess/evalmath.js';

const MODES = {
  analysis: 'analysis board',
  play: 'training game against the engine',
  openings: 'opening explorer / repertoire',
  drill: 'repertoire drill',
  exercise: 'training exercise',
  lesson: 'lesson',
  report: 'report',
  book: 'book reader',
};

/**
 * ctx: { mode, startFen, ucis (moves from startFen to the current position), fen (fallback), gameId,
 *        engine: { depth, lines: [{ score, pv }] }, maia: { rating, moves: [{ uci, p }], win, draw, loss } (Maia's live
 *        panel), lastMove: { san, classification, best, ... }, comment (the note on the move the student sees),
 *        commentFrom ('pgn' | 'repertoire'), lastComment, play: { opponent, level, rating, color, byCoach, goal },
 *        drill: { color, group }, exercise: { prompt }, orientation, note }
 */
export function buildBoardContext(ctx = {}) {
  const L = ['<board_context>'];
  L.push(`Screen: ${MODES[ctx.mode] || 'analysis board'}`);
  let start;
  try {
    start = posFromFen(ctx.startFen || INITIAL_FEN);
  } catch {
    start = posFromFen(INITIAL_FEN);
  }
  let pos = start.clone();
  const sans = [];
  let lastLabel = null;
  if (Array.isArray(ctx.ucis) && ctx.ucis.length) {
    for (const uci of ctx.ucis.slice(0, 600)) {
      const m = moveFromUci(pos, uci);
      if (!m) break;
      const san = makeSan(pos, m);
      lastLabel = pos.turn === 'white' ? `${pos.fullmoves}. ${san}` : `${pos.fullmoves}... ${san}`;
      sans.push(san);
      pos.play(m);
    }
  } else if (ctx.fen) {
    try {
      pos = posFromFen(ctx.fen);
    } catch {
      /* keep start */
    }
  }
  if (ctx.gameId) {
    const g = getGame(ctx.gameId);
    if (g) {
      const color = studentColor(g);
      L.push(`Loaded game: ${gameSummary(g)}${color ? ` — the student played ${color}` : ''}${g.analysis ? ' (engine-analysed)' : ''}`);
    }
  }
  if (ctx.play)
    L.push(
      `Training game vs ${ctx.play.opponent === 'maia' ? `Maia, which plays like people rated ${ctx.play.rating ?? '?'}` : `Stockfish (${ctx.play.level || 'engine'})`}; the student plays ${ctx.play.color}.${ctx.play.byCoach ? ` You started it (start_training_game)${ctx.play.goal ? ` with the goal: ${String(ctx.play.goal).slice(0, 200)}` : ''}.` : ''}`,
    );
  if (ctx.exercise?.prompt) L.push(`Exercise: ${ctx.exercise.prompt}`);
  if (ctx.drill) L.push(`${ctx.drill.learn ? 'Learning repertoire lines' : 'Repertoire drill'} (${ctx.drill.color}${ctx.drill.group ? `, the group "${String(ctx.drill.group).slice(0, 60)}"` : ', all its lines'}).`);
  if (sans.length) {
    const shown = sans.length > 120 ? `… (${sans.length - 120} earlier plies omitted) ` : '';
    let p = start.clone();
    let tail = sans;
    if (sans.length > 120) {
      for (let i = 0; i < sans.length - 120; i++) p.play(moveFromUci(p, ctx.ucis[i]));
      tail = sans.slice(-120);
    }
    L.push(`Moves${ctx.startFen ? ` from the position ${fenOf(start)}` : ''}: ${shown}${formatLine(p, tail)}`);
  } else if (ctx.startFen) L.push(`Starting position: ${fenOf(start)}`);
  const op = lookup(keyOf(pos));
  L.push(`Current position${lastLabel ? ` (after ${lastLabel})` : ''}: ${fenOf(pos)}`);
  L.push(`${pos.turn === 'white' ? 'White' : 'Black'} to move.${op ? ` Opening: ${op.eco} ${op.name}.` : ''}`);
  const over = outcomeText(pos);
  if (over) L.push(`Game over: ${over}.`);
  L.push(asciiBoard(pos));
  L.push(`White: ${pieceList(pos, 'white')}`);
  L.push(`Black: ${pieceList(pos, 'black')}`);
  const lines = ctx.engine?.lines;
  if (Array.isArray(lines) && lines.length && !over) {
    L.push(`Live engine analysis (Stockfish, depth ${ctx.engine.depth ?? '?'}):`);
    lines.slice(0, 5).forEach((l, i) => {
      const s = ucisToSans(pos, (l.pv || []).slice(0, 12));
      if (s.length) L.push(`  ${i + 1}) ${formatScore(l.score)}: ${formatLine(pos, s)}`);
    });
  }
  const maia = ctx.maia?.moves;
  if (Array.isArray(maia) && maia.length && !over) {
    const pct = p => `${p < 0.01 ? '<1' : Math.round(p * 100)}%`;
    const named = maia.map(m => ({ m, move: moveFromUci(pos, m.uci) })).filter(x => x.move);
    const side = pos.turn === 'white' ? 'White' : 'Black';
    L.push(
      `Live Maia (the moves players rated ${ctx.maia.rating} choose here, as the student sees them): ${named.map(x => `${makeSan(pos, x.move)} ${pct(x.m.p)}`).join(', ')}${ctx.maia.win !== undefined ? `; their games from here: ${side} wins ${pct(ctx.maia.win)}, draws ${pct(ctx.maia.draw)}, loses ${pct(ctx.maia.loss)}` : ''}.`,
    );
  }
  if (ctx.lastMove?.san) {
    const lm = ctx.lastMove;
    L.push(
      `Judgement of the last move ${lm.san}: ${lm.classification}${lm.best && lm.best.san !== lm.san ? `; engine preferred ${lm.best.san} (${lm.best.line})` : ''}${lm.scoreAfter ? `; eval after ${formatScore(lm.scoreAfter)}` : ''}.`,
    );
  }
  if (ctx.lastComment) L.push(`Your previous short comment to the student: "${String(ctx.lastComment).slice(0, 600)}"`);
  if (ctx.comment)
    L.push(`The note on this move that the student sees (${ctx.commentFrom === 'repertoire' ? 'in their repertoire' : "from the game's PGN"}, not written by you): "${String(ctx.comment).slice(0, 1000)}"`);
  if (ctx.note) L.push(String(ctx.note).slice(0, 1000));
  L.push('</board_context>');
  return L.join('\n');
}
