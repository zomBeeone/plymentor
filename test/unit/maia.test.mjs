// Maia, the human-like engine beside Stockfish: the model's input (the board from the mover's side, each legal move's
// place in its output — checked against maiachess.com's own list of moves), its predictions with the real model
// (onnxruntime-web's WebAssembly in Node, as in the window; skipped until the build has downloaded the model), its moves
// in training games, the live panel, and the coach's tools: maia_moves, set_engine and start_training_game with Maia,
// and what get_board_state says of it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openBackend, closeBackend, MAIA, nodeMaiaRunner } from './setup.mjs';
import { maiaInputs, maiaPredict, maiaMove, maiaRating, maiaLive, studentRating, maiaInfo, setMaiaRunner } from '../../app/js/backend/engine/maia.js';
import { posFromFen, playLine, legalMoves, fenOf, INITIAL_FEN } from '../../app/js/backend/chess/core.js';
import { executeTool } from '../../app/js/backend/coach/tools.js';
import { describeAppState } from '../../app/js/backend/coach/state.js';
import { buildBoardContext } from '../../app/js/backend/coach/context.js';
import { updateSettings } from '../../app/js/backend/settings.js';
import { handle } from '../../app/js/backend/router.js';

const skip = MAIA ? false : "Maia's model not downloaded (npm run build, or node scripts/maia-model.mjs)";
before(openBackend);
after(closeBackend);

const fenAfter = moves => playLine(INITIAL_FEN, moves.split(' ')).fen;
const indexOf = (fen, uci) => maiaInputs(posFromFen(fen)).moves.find(m => m.uci === uci)?.index;

test("Maia's input: the board from the side to move, and each legal move's place in the output", () => {
  // the initial position: White's pieces in channels 0-5, Black's in 6-11, a1 first
  const start = maiaInputs(posFromFen(INITIAL_FEN));
  const on = (tokens, sq, ch) => tokens[sq * 12 + ch] === 1;
  assert.equal(start.tokens.reduce((a, b) => a + b, 0), 32);
  assert.ok(on(start.tokens, 0, 3) && on(start.tokens, 4, 5) && on(start.tokens, 12, 0) && on(start.tokens, 60, 11) && on(start.tokens, 59, 10));
  assert.equal(start.moves.length, 20);
  // places from maiachess.com's all_moves_maia3.json
  assert.equal(indexOf(INITIAL_FEN, 'e2e4'), 796);
  assert.equal(indexOf(INITIAL_FEN, 'g1f3'), 405);
  // Black to move: the board mirrored and its colours swapped — Black's e7 pawn is the mover's e2 pawn, so ...e5 has
  // 1. e4's place; White's e4 pawn is the other side's, on e5
  const e4 = fenAfter('e4');
  const black = maiaInputs(posFromFen(e4));
  assert.ok(on(black.tokens, 12, 0) && on(black.tokens, 36, 6) && on(black.tokens, 4, 5) && on(black.tokens, 60, 11), 'mirrored');
  assert.equal(indexOf(e4, 'e7e5'), 796);
  assert.equal(indexOf(e4, 'g8f6'), 405);
  // castling as the king's move, both sides; promotions (under- too, capturing too); en passant
  const castles = 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1';
  assert.equal(indexOf(castles, 'e1g1'), 262);
  assert.equal(indexOf(castles, 'e1c1'), 258);
  assert.equal(indexOf(castles.replace(' w ', ' b '), 'e8g8'), 262);
  assert.equal(indexOf(castles.replace(' w ', ' b '), 'e8c8'), 258);
  const promo = 'rn2k3/P6P/8/8/8/8/p6p/4K1NR w - - 0 1';
  assert.equal(indexOf(promo, 'a7a8q'), undefined, 'a blocked pawn');
  assert.equal(indexOf(promo, 'a7b8n'), 4103);
  assert.equal(indexOf(promo, 'h7h8q'), 4348);
  assert.equal(indexOf('rn2k1r1/P6P/8/8/8/8/8/4K3 w - - 0 1', 'h7g8r'), 4345);
  assert.equal(indexOf('rn2k1r1/P6P/8/8/8/8/8/4K3 w - - 0 1', 'h7h8q'), 4348);
  const blackPromo = 'r3k3/8/8/8/8/8/p6p/1N2K2R b - - 0 1';
  assert.equal(indexOf(blackPromo, 'a2a1q'), 4096, "Black's a2-a1 is the mover's a7-a8");
  assert.equal(indexOf(blackPromo, 'a2b1b'), 4096 + 4 + 2);
  assert.equal(indexOf('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 2', 'e5d6'), 2347);
  // every legal move of positions met in real play has a place of its own
  const line = 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3 Be7 Qd2 O-O O-O-O Nbd7 g4 b5 g5 b4 Ne2 Ne8 f4 a5 f5 a4 Nbd4 exd4 Nxd4 b3 Kb1 bxc2+ Nxc2 Bb3 axb3 axb3 Na3';
  let pos = posFromFen(INITIAL_FEN);
  for (const san of line.split(' ')) {
    const { moves } = maiaInputs(pos);
    const places = moves.map(m => m.index);
    assert.equal(new Set(places).size, places.length, `${fenOf(pos)}: two moves in one place`);
    assert.ok(places.every(i => i >= 0 && i < 4352));
    assert.equal(moves.length, legalMoves(pos).length);
    pos = playLine(fenOf(pos), [san]).pos;
  }
});

test('ratings: Maia takes 600 to 2600; the student’s comes from their settings', () => {
  assert.deepEqual([maiaRating(300), maiaRating(1234), maiaRating(3100), maiaRating('x')], [600, 1234, 2600, 1500]);
  updateSettings({ profile: { rating: 'about 1650 lichess blitz' } });
  assert.equal(studentRating(), 1650);
  updateSettings({ profile: { rating: 'not sure' } });
  assert.equal(studentRating(), null);
  updateSettings({ profile: { rating: '' } });
});

test('what players of a rating choose: the real model, its probabilities and the mover’s chances', { skip }, async () => {
  const start = await maiaPredict(INITIAL_FEN, { ratings: [1500] });
  const [r] = start.results;
  assert.equal(r.rating, 1500);
  assert.equal(r.moves.length, 20, 'every legal move');
  assert.ok(['e2e4', 'd2d4'].includes(r.moves[0].uci), r.moves[0].uci);
  assert.ok(Math.abs(r.moves.reduce((a, m) => a + m.p, 0) - 1) < 1e-6);
  assert.ok(r.moves.every((m, i) => i === 0 || m.p <= r.moves[i - 1].p), 'the likeliest first');
  assert.ok(Math.abs(r.win + r.draw + r.loss - 1) < 1e-6);
  assert.equal(r.moves[0].san, r.moves[0].uci === 'e2e4' ? 'e4' : 'd4');
  // Black to move (the mirrored board): 1... e5 at 800, the Sicilian at 2200
  const [low, high] = (await maiaPredict(fenAfter('e4'), { ratings: [800, 2200] })).results;
  assert.equal(low.moves[0].uci, 'e7e5');
  assert.equal(high.moves[0].uci, 'c7c5');
  // a mate in one is found at every level
  const mate = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4';
  for (const res of (await maiaPredict(mate, { ratings: [600, 1500, 2600] })).results) assert.equal(res.moves[0].san, 'Qxf7#', String(res.rating));
  // one batch for several ratings gives what each alone gives; asked again, the answer comes from what was kept
  const fen = fenAfter('e4 e5 Nf3 Nc6');
  const together = (await maiaPredict(fen, { ratings: [1100, 1900], opponent: 1500 })).results;
  const alone = (await maiaPredict(fen, { ratings: [1900], opponent: 1500 })).results[0];
  assert.equal(together[1], alone, 'kept');
  const fresh = await maiaPredict(fenAfter('e4 e5 Nf3 Nc6 Bc4'), { ratings: [1900] });
  const solo = fresh.results[0].moves.find(m => m.uci === 'g8f6').p;
  const both = (await maiaPredict(fenAfter('e4 e5 Nf3 Nc6 Bc4'), { ratings: [1100, 1901] })).results[1].moves.find(m => m.uci === 'g8f6').p;
  assert.ok(Math.abs(solo - both) < 0.002, `${solo} ${both}`);
  // the game is over
  assert.match((await maiaPredict('rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3')).gameOver, /checkmate/);
});

test("Maia's move in a training game: one of the moves players choose, as often as they choose it", { skip }, async () => {
  const fen = fenAfter('e4');
  const [r] = (await maiaPredict(fen, { ratings: [1500] })).results;
  const pool = r.moves.filter(m => m.p >= 0.05);
  assert.equal((await maiaMove(fen, 1500, { rnd: () => 0 })).uci, pool[0].uci, 'the likeliest');
  assert.equal((await maiaMove(fen, 1500, { rnd: () => 0.9999 })).uci, pool.at(-1).uci, 'the least likely of the usual ones');
  const seen = new Set();
  let x = 0.13;
  for (let i = 0; i < 40; i++) {
    const m = await maiaMove(fen, 1500, { rnd: () => (x = (x * 7.31) % 1) });
    assert.ok(pool.some(p => p.uci === m.uci), m.uci);
    assert.equal(m.level, 'Maia 1500');
    seen.add(m.uci);
  }
  assert.ok(seen.size >= 3, 'not always the same move');
  // through the app's request, with the student's rating as Maia's opponent
  updateSettings({ profile: { rating: '1300' } });
  const played = await handle('POST', '/api/maia/play', { fen: INITIAL_FEN, rating: 1800 });
  assert.ok(legalMoves(posFromFen(INITIAL_FEN)).length && /^[a-h][1-8][a-h][1-8]$/.test(played.uci), JSON.stringify(played));
  updateSettings({ profile: { rating: '' } });
  assert.deepEqual(await maiaMove('rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3', 1500), { uci: null, gameOver: 'checkmate — Black wins' });
});

test("the live panel: the latest position asked for is the one answered", { skip }, async () => {
  const events = [];
  const fn = e => events.push(e);
  maiaLive.on('event', fn);
  try {
    maiaLive.analyze({ id: 1, fen: INITIAL_FEN, rating: 1500 });
    maiaLive.analyze({ id: 2, fen: fenAfter('d4'), rating: 1500 });
    maiaLive.analyze({ id: 3, fen: fenAfter('d4 d5'), rating: 1900 });
    for (let i = 0; i < 200 && !events.some(e => e.id === 3); i++) await new Promise(r => setTimeout(r, 25));
    const last = events.at(-1);
    assert.equal(last.id, 3);
    assert.equal(last.rating, 1900);
    assert.ok(last.moves.length > 0 && last.moves.length <= 8 && last.moves[0].san);
    assert.ok(!events.some(e => e.id === 2), 'a position no longer on the board is not answered');
  } finally {
    maiaLive.off('event', fn);
  }
});

test('the coach: maia_moves at the student’s rating or at those it asks for', { skip }, async () => {
  const t = input => executeTool('maia_moves', input, { emit: () => {}, screen: null });
  const plain = await t({ fen: INITIAL_FEN });
  assert.equal(plain.isError, false, plain.content);
  assert.match(plain.content, /^Maia 3 — what human players choose in rnbqkbnr\/pppppppp\/8\/8\/8\/8\/PPPPPPPP\/RNBQKBNR w KQkq - 0 1, White to move \(the student gave no rating in their settings: 1500\):\nPlayers rated 1500: 1\. (e4|d4) \d+%, 1\. /);
  assert.match(plain.content, /\n {2}Their games from here: White wins \d+%, draws \d+%, loses \d+%\.\n\(What people play, not what is best/);
  updateSettings({ profile: { rating: '1720 rapid' } });
  assert.match((await t({ fen: INITIAL_FEN })).content, /White to move \(the student's rating, from their settings\):\nPlayers rated 1720: /);
  updateSettings({ profile: { rating: '' } });
  const levels = await t({ fen: fenAfter('e4'), ratings: [800, 2200], opponent_rating: 1500, moves: 3 });
  assert.match(levels.content, /\nPlayers rated 800 \(against 1500\): 1\.\.\. e5 \d+%, 1\.\.\. [^,]+, 1\.\.\. [^,(]+ \(17 other moves: \d+%\)\.\n {2}Their games from here: Black wins /);
  assert.match(levels.content, /\nPlayers rated 2200 \(against 1500\): 1\.\.\. c5 \d+%/);
  for (const bad of [{}, { fen: INITIAL_FEN, ratings: [500] }, { fen: INITIAL_FEN, ratings: [] }, { fen: INITIAL_FEN, moves: 11 }, { fen: INITIAL_FEN, rating: 1500 }])
    assert.equal((await t(bad)).isError, true, JSON.stringify(bad));
  assert.match((await t({ fen: 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3' })).content, /^Game over: checkmate/);
});

test('the coach turns the student’s Maia on and off, and sets its rating (set_engine with engine "maia")', async () => {
  const ui = [];
  const at = (view, maia, rating = 1500) => ({ view, context: null, engines: { board: true, openings: false, books: false }, maia, maiaRating: rating });
  const t = (input, screen) => executeTool('set_engine', input, { emit: e => ui.push(e), screen });
  const on = await t({ on: true, engine: 'maia' }, at('analysis', { board: false, openings: false, books: false }));
  assert.deepEqual(ui.at(-1), { type: 'ui', action: 'set_engine', engine: 'maia', screens: ['board'], on: true });
  assert.equal(on.content, "Switched on the student's live Maia on the Board screen: under Stockfish's lines they see the moves players rated 1500 choose in the position on the board, with their share, and orange arrows on the board for the likeliest.");
  // a rating: the nearest the screens offer
  const rated = await t({ on: true, engine: 'maia', rating: 1234, screen: 'openings' }, at('analysis', { board: true, openings: false, books: false }));
  assert.deepEqual(ui.at(-1), { type: 'ui', action: 'set_engine', engine: 'maia', screens: ['openings'], on: true, rating: 1200 });
  assert.match(rated.content, /on the Openings screen: under Stockfish's lines they see the moves players rated 1200 choose/);
  assert.equal((await t({ on: true, engine: 'maia' }, at('analysis', { board: true, openings: false, books: false }, 1900))).content, "The student's live Maia on the Board screen was already on (at 1900).");
  assert.match((await t({ on: true, engine: 'maia', rating: 1100 }, at('analysis', { board: true, openings: false, books: false }, 1900))).content, /^Switched on .* players rated 1100 choose/, 'the same switch at another rating');
  const off = await t({ on: false, engine: 'maia', screen: 'books' }, at('openings', { board: true, openings: true, books: true }));
  assert.deepEqual(ui.at(-1), { type: 'ui', action: 'set_engine', engine: 'maia', screens: ['books'], on: false });
  assert.match(off.content, /^Switched off the student's live Maia on the Book reader screen: .* your own maia_moves works as always\.$/);
  assert.match((await t({ on: true, engine: 'maia' }, at('play', { board: false, openings: false, books: false }))).content, /It stays hidden while their training game is on the board/);
  // Stockfish's switches as they were
  await t({ on: false }, at('analysis', { board: false, openings: false, books: false }));
  assert.deepEqual(ui.at(-1), { type: 'ui', action: 'set_engine', screens: ['board'], on: false });
  for (const bad of [{ on: true, engine: 'lc0' }, { on: true, engine: 'maia', rating: 3000 }]) assert.equal((await t(bad, null)).isError, true, JSON.stringify(bad));
});

test('the arrow buttons: Maia’s arrows apart from its moves — never the arrows without them —, each screen its own; the coach is told', async () => {
  const { maiaSwitches, setMaiaSwitch, maiaArrows, maiaArrowChoices, toggleMaiaArrows } = await import('../../app/js/maia.js');
  const { state: store } = await import('../../app/js/store.js');
  assert.deepEqual(maiaArrowChoices(), { board: true, openings: true, books: true }, 'not chosen yet: as the old "Best-move arrow" setting');
  store.settings = { board: { bestArrow: false } };
  assert.equal(maiaArrows('books'), false);
  store.settings = null;
  // Maia off (as at first): the button turns it on with its arrows; on, it turns the arrows off and on
  assert.equal(maiaSwitches().books, false);
  toggleMaiaArrows('books');
  assert.deepEqual([maiaSwitches().books, maiaArrows('books')], [true, true]);
  toggleMaiaArrows('books');
  assert.deepEqual([maiaSwitches().books, maiaArrows('books')], [true, false], 'only its moves');
  setMaiaSwitch('books', false);
  toggleMaiaArrows('books');
  assert.deepEqual([maiaSwitches().books, maiaArrows('books')], [true, true], 'the arrows bring its moves');
  assert.deepEqual(maiaArrowChoices(), { board: true, openings: true, books: true });

  // the coach: the moves without arrows where the student turned them off
  const plain = { board: false, openings: true, books: true };
  const screen = (view, maia) => ({ view, context: null, engines: { board: true, openings: false, books: false }, maia, maiaRating: 1500, maiaArrows: plain });
  assert.match(
    describeAppState(screen('analysis', { board: true, openings: true, books: false })),
    /\nLive Maia \(what human players choose\) on this screen: on — under Stockfish's lines the student sees the moves players rated 1500 choose here, but no arrows on the board \(they turned Maia’s arrows off\); on the Openings screen: on, on the Book reader screen: off\.\n/,
  );
  assert.match(describeAppState(screen('openings', { board: true, openings: true, books: false })), /on this screen: on — .* choose here, and orange arrows for the likeliest;/, 'another screen’s arrows off');
  const set = input => executeTool('set_engine', input, { emit: () => {}, screen: screen('analysis', { board: false, openings: false, books: false }) });
  assert.equal(
    (await set({ on: true, engine: 'maia' })).content,
    "Switched on the student's live Maia on the Board screen: under Stockfish's lines they see the moves players rated 1500 choose in the position on the board, with their share, but no arrows on the board (they turned Maia’s arrows off).",
  );
  assert.match((await set({ on: true, engine: 'maia', screen: 'both' })).content, /with their share, and orange arrows on the board for the likeliest\. The student has turned Maia’s arrows off on the Board screen: they see its moves in the panel, with no arrows on the board there\.$/);
});

test('the coach makes the student play against Maia at a rating (start_training_game with opponent "maia")', async () => {
  const ui = [];
  const t = input => executeTool('start_training_game', input, { emit: e => ui.push(e), screen: null });
  const r = await t({ opponent: 'maia', rating: 1449, color: 'white', comments: 'off', goal: 'Beat a 1400' });
  assert.equal(r.isError, false, r.content);
  assert.deepEqual(ui.at(-1), { type: 'ui', action: 'start_game', fen: INITIAL_FEN, path: null, color: 'white', opponent: 'maia', rating: 1400, level: null, comments: 'off', goal: 'Beat a 1400' });
  assert.match(r.content, /^Started a training game on the student's Board screen: they play white against Maia, which plays like people rated 1400 from the initial position; the goal shown to them: Beat a 1400\. It is their move\./);
  assert.match((await t({ opponent: 'maia', color: 'black' })).content, /against Maia, which plays like people rated the rating they last chose for a game against it .* Maia moves first\./);
  assert.match((await t({ opponent: 'maia', rating: 1500, level: 3 })).content, /\(level is Stockfish’s: Maia plays at a rating\.\)/);
  assert.equal((await t({ opponent: 'maia', rating: 599 })).isError, true);
  // what the coach sees of the game
  assert.match(
    buildBoardContext({ mode: 'play', ucis: [], play: { opponent: 'maia', level: 'Maia 1400', rating: 1400, color: 'white', byCoach: true, goal: 'Win' } }),
    /\nTraining game vs Maia, which plays like people rated 1400; the student plays white\. You started it/,
  );
});

test('get_board_state: Maia’s switches, its rating, and the moves the student sees', () => {
  const state = (view, maia, context = null) => ({ view, context, engines: { board: true, openings: false, books: false }, maia, maiaRating: 1600 });
  const all = describeAppState(state('analysis', { board: true, openings: false, books: true }, { mode: 'analysis', ucis: ['e2e4'], maia: { rating: 1600, moves: [{ uci: 'c7c5', p: 0.31 }, { uci: 'e7e5', p: 0.29 }, { uci: 'e7e6', p: 0.004 }], win: 0.47, draw: 0.05, loss: 0.48 } }));
  assert.match(all, /\nLive Maia \(what human players choose\) on this screen: on — under Stockfish's lines the student sees the moves players rated 1600 choose here, and orange arrows for the likeliest; on the Openings screen: off, on the Book reader screen: on\.\n/);
  assert.match(all, /\nLive Maia \(the moves players rated 1600 choose here, as the student sees them\): c5 31%, e5 29%, e6 <1%; their games from here: Black wins 47%, draws 5%, loses 48%\.\n/);
  assert.match(describeAppState(state('play', { board: true, openings: false, books: false })), /Live Maia \(what human players choose\) on this screen: hidden while the training game is on the board \(the switch is on\)/);
  assert.match(describeAppState(state('reports', { board: false, openings: true, books: false })), /Live Maia \(players rated 1600; the student's switches\): Board screen off, Openings screen on, Book reader off \(none on this screen\)\./);
  assert.doesNotMatch(describeAppState({ view: 'analysis', context: null, engines: { board: true, openings: true, books: true } }), /Maia/, 'a window that says nothing of Maia');
});

test('a Maia that could not start, or stopped working, is started again for the next request', async () => {
  // stand-ins for its worker: the first cannot start; the next answers once and then stops working
  let made = 0;
  setMaiaRunner(() => {
    const n = ++made;
    let runs = 0;
    const r = { dead: false, ready: n === 1 ? Promise.reject(new Error('its model could not be read')) : Promise.resolve() };
    r.ready.catch(() => {});
    r.close = () => (r.dead = true);
    r.run = async (tokens, eloSelf) => {
      if (n === 2 && ++runs > 1) {
        r.dead = true;
        throw new Error('Maia stopped working');
      }
      return { move: new Float32Array(4352 * eloSelf.length), value: new Float32Array(3 * eloSelf.length) };
    };
    return r;
  });
  try {
    await assert.rejects(maiaPredict(fenAfter('a3'), { ratings: [1000] }), /could not be read/);
    assert.equal(maiaInfo().error, 'its model could not be read');
    const even = (await maiaPredict(fenAfter('a3 a6'), { ratings: [1000] })).results[0];
    assert.equal(made, 2);
    assert.ok(even.moves.every(m => Math.abs(m.p - 1 / even.moves.length) < 1e-9), 'equal logits: every move as likely');
    assert.equal(maiaInfo().error, null);
    await assert.rejects(maiaPredict(fenAfter('a3 a6 b3'), { ratings: [1000] }), /stopped working/);
    assert.ok((await maiaPredict(fenAfter('a3 a6 b3 b6'), { ratings: [1000] })).results[0].moves.length > 0);
    assert.equal(made, 3, 'a new one after it stopped');
  } finally {
    setMaiaRunner(MAIA ? nodeMaiaRunner : () => ({ dead: true, ready: Promise.reject(new Error('no model')), run: async () => ({}), close() {} }));
  }
});
