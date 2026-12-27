// The coach's voice in the window: what its speak tool says is read like a book — sentence by sentence, the moves in
// words, paused, gone on, a sentence back or on, from any sentence, faster, the coach's earlier texts kept —, and where
// it says nothing (the Book reader, where the book's voice reads). The system voice is a stand-in here: nothing is said
// out loud.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const said = []; // the utterances given to the system voice
let speaking = null; // the one being said (the stand-in ends it when a test says so: next())
globalThis.window = {
  plymentor: {}, // (the desktop window may play sound before the first click)
  speechSynthesis: {
    speak: u => {
      said.push(u);
      speaking = u;
    },
    // (as Chrome does: the utterance being said ends with an error)
    cancel() {
      const u = speaking;
      speaking = null;
      if (u) queueMicrotask(() => u.onerror?.());
    },
    getVoices: () => [],
  },
  addEventListener() {},
  removeEventListener() {},
};
globalThis.SpeechSynthesisUtterance = class {
  constructor(text) {
    this.text = text;
  }
};
globalThis.location = { hash: '#/books/1a2b3c' };

const { setState, state } = await import('../../app/js/store.js');
const { coachSays, coachTurn, coachShowed, coachReading, marksHere, coachWrites, studentPlayed } = await import('../../app/js/coachReading.js');
const { speechDoc, placeSentences, withoutMarks } = await import('../../app/js/coachSpeech.js');

const { Tree } = await import('../../app/js/tree.js');
const { sanToUci } = await import('../../app/js/chess.js');
const { reconcileNaturalVoice, voiceEngine } = await import('../../app/js/voice.js');

const texts = () => said.map(u => u.text);
const flush = () => new Promise(r => setTimeout(r, 0));
/** The sentence being said ends: the reading goes on. */
async function next() {
  const u = speaking;
  speaking = null;
  u?.onend?.();
  await flush();
}
function reset() {
  coachReading.clear();
  said.length = 0;
  speaking = null;
  coachTurn();
}
setState({ settings: { language: 'English', voice: { enabled: true, engine: 'browser', rate: 1 } } });

test('the coach does not talk in the Book reader; elsewhere it does', async () => {
  coachSays({ text: 'A word from your coach.' });
  location.hash = '#/books';
  coachSays({ text: 'Another word.' });
  assert.deepEqual(texts(), [], 'nothing said in the Book reader (a book, or the list of books)');
  assert.equal(coachReading.texts.length, 2, 'what it said is kept, to be heard elsewhere');
  location.hash = '#/analysis';
  coachSays({ text: 'Knight to f3.' });
  assert.deepEqual(texts(), ['Knight to f3.']);
  // (a screen whose name only begins like it is not the Book reader; the student asked something new meanwhile)
  location.hash = '#/bookshelf';
  coachTurn();
  coachSays({ text: 'Still talking.' });
  await flush();
  assert.deepEqual(texts(), ['Knight to f3.', 'Still talking.']);
});

test('what the voice says: the moves in words, as a coach says them; Markdown, links and FENs left out', () => {
  const say = text => speechDoc(text).sentences.map(s => s.said);
  assert.deepEqual(say('After 14...Nd7 15.f4 exf4 16.Bxf4 White attacks. Instead 14...Rad8! Black is fine.'), [
    'After 14... knight to d7, 15. f4, e takes f4, 16. bishop takes f4, White attacks.',
    'Instead 14... a-rook to d8. Black is fine.',
  ]);
  assert.deepEqual(say('1. e4 e5 2. Nf3 Nc6 3. Bb5 is the Ruy Lopez; 5. O-O Be7 6. Re1 and O-O-O are castling.'), [
    '1. e4, e5, 2. knight to f3, knight to c6, 3. bishop to b5, is the Ruy Lopez; 5. castles kingside, bishop to e7, 6. rook to e1, and castles queenside are castling.',
  ]);
  // (the file a is said as a letter, not as the word "a"; checks, mates, promotions, long algebraic, figurines)
  assert.deepEqual(say('With axb5 the file opens, then Qxf7+ Kxf7 and e8=Q#. The moves e2-e4 and ♘f3.'), [
    'With a-pawn takes b5 the file opens, then queen takes f7, check, king takes f7, and e8, promoting to a queen, checkmate.',
    'The moves e2 to e4 and knight to f3.',
  ]);
  // (evaluations, Stockfish's mates, results, scores, en passant)
  assert.deepEqual(say('Stockfish says +1.4 (or −0.5), #3 here and #-2 there. It ended ½-½, 6½/9; exd6 e.p. was legal.'), [
    'Stockfish says plus 1.4, or minus 0.5, mate in 3 here and mate in 2 for Black there.',
    'It ended a draw, 6 and a half out of 9; e takes d6 en passant was legal.',
  ]);
  // a heading, list items (their bullets and numbers shown, not said), emphasis, a link, code, a table, a FEN
  const doc = speechDoc(
    '## The plan\n\n- Play **Nf3** first.\n1. Then [castle](https://example.com/a) early.\n2) See https://lichess.org/x.\n\n```\nr . . k\n```\nThe position 8/8/4k3/8/8/4K3/4P3/8 w - - 0 1 is a draw 🙂.\n| Move | Eval |\n|---|---|\n| Nf3 | +0.3 |',
  );
  assert.deepEqual(
    doc.blocks.map(b => [b.kind, b.mark ?? '', b.text]),
    [
      ['h', '', 'The plan'],
      ['li', '•', 'Play Nf3 first.'],
      ['li', '1.', 'Then castle early.'],
      ['li', '2)', 'See https://lichess.org/x.'],
      ['p', '', 'The position 8/8/4k3/8/8/4K3/4P3/8 w - - 0 1 is a draw 🙂.'],
      ['p', '', 'Move, Eval'],
      ['p', '', 'Nf3, +0.3'],
    ],
  );
  assert.deepEqual(
    doc.sentences.map(s => s.said),
    ['The plan', 'Play knight to f3 first.', 'Then castle early.', 'See.', 'The position is a draw.', 'Move, Eval', 'knight to f3, plus 0.3'],
  );
  // "1. e4 e5" at a line's start is a move number, not a list
  assert.deepEqual(
    speechDoc('1. e4 e5 2. Nf3\n\n1. Develop first.').blocks.map(b => b.kind),
    ['p', 'li'],
  );
  // the moves marked in the text — not a square named alone
  const marked = speechDoc('The knight on d5 is strong after 12. Nd5 Bxd5 13. exd5.').blocks[0];
  assert.deepEqual(
    marked.marks.map(m => marked.text.slice(m.start, m.end)),
    ['12. Nd5', 'Bxd5', '13. exd5'],
  );
});

test('what the coach draws: its marks neither shown nor said, each with the sentence it stands in', () => {
  const doc = speechDoc('The knight on f3 [piece f3] is strong [square d4 red]. [arrows c3-d5-f6 b, e2e4] Then d5.\n\n[square h7]\n\nThe last [clear] one [lines g1 f3 yellow] [square].');
  assert.deepEqual(
    doc.blocks.map(b => b.text),
    ['The knight on f3 is strong. Then d5.', 'The last one.'],
    'the marks out of the text (a paragraph of marks alone, out too)',
  );
  assert.deepEqual(doc.sentences.map(s => s.said), ['The knight on f3 is strong.', 'Then d5.', 'The last one.']);
  const draws = doc.sentences.map(s => s.spans.flatMap(sp => sp.draw));
  assert.deepEqual(draws, [
    // (a mark between two sentences goes with the one it follows)
    [{ piece: 'f3', color: 'green' }, { square: 'd4', color: 'red' }, { arrow: 'c3d5', color: 'blue' }, { arrow: 'd5f6', color: 'blue' }, { arrow: 'e2e4', color: 'blue' }],
    [],
    // (the paragraph of marks alone: drawn as the next begins; squares yellow unless named; [clear] where it stands)
    [{ square: 'h7', color: 'yellow' }, { clear: true }, { arrow: 'g1f3', color: 'yellow' }],
  ]);
  // brackets that are no mark stay as they are; a [clear] between two sentences goes with the next
  assert.deepEqual(speechDoc('Look [here]. [clear] Then.').sentences.map(s => [s.said, s.spans.flatMap(sp => sp.draw)]), [
    ['Look, here.', []],
    ['Then.', [{ clear: true }]],
  ]);
});

test('a long text is read whole, sentence by sentence: paused, gone on, a sentence back and on, from any sentence, faster', async () => {
  reset();
  location.hash = '#/analysis';
  const lines = Array.from({ length: 120 }, (_, i) => `Idea ${i + 1}: after ${i + 1}. Nf3 the knight watches e5 and d4.`);
  coachSays({ text: lines.join(' ') });
  assert.ok(lines.join(' ').split(/\s+/).length > 1000, 'far more than 80 words');
  assert.deepEqual(texts(), ['Idea 1: after 1. knight to f3 the knight watches e5 and d4.']);
  await next();
  await next();
  await next();
  assert.deepEqual(texts().slice(1), [2, 3, 4].map(i => `Idea ${i}: after ${i}. knight to f3 the knight watches e5 and d4.`));
  // paused: nothing more is said; ▶ goes on with the sentence it stopped in
  coachReading.pause();
  await flush();
  assert.equal(said.length, 4);
  assert.deepEqual([coachReading.playing, coachReading.held, coachReading.text.at.s], [false, true, 3]);
  coachReading.play();
  assert.equal(texts().at(-1), 'Idea 4: after 4. knight to f3 the knight watches e5 and d4.');
  // a sentence on, a sentence back
  coachReading.step(1);
  assert.match(texts().at(-1), /^Idea 5:/);
  coachReading.step(-1);
  assert.match(texts().at(-1), /^Idea 4:/);
  // a sentence clicked (or the slider): read from there
  coachReading.seek(coachReading.cur, 116, true);
  assert.match(texts().at(-1), /^Idea 117:/);
  // faster: the next sentence at 1.5× the voice's rate
  coachReading.setSpeed(1.5);
  await next();
  assert.deepEqual([texts().at(-1).slice(0, 9), said.at(-1).rate], ['Idea 118:', 1.5]);
  coachReading.setSpeed(1);
  // to the end, then from its start again
  await next();
  await next();
  await next();
  assert.match(texts().at(-1), /^Idea 120:/);
  assert.equal(coachReading.playing, false, 'the end of the text');
  coachReading.play();
  assert.match(texts().at(-1), /^Idea 1:/);
});

test('what the coach says in one turn is read one part after the other; a new turn’s at once; the earlier texts stay, each where it was left', async () => {
  reset();
  location.hash = '#/analysis';
  coachSays({ text: 'Part one. It has two sentences.' });
  coachSays({ text: 'Part two follows.' }); // (the same turn, while part one is read: after it)
  assert.deepEqual(texts(), ['Part one.']);
  await next();
  await next();
  assert.deepEqual(texts(), ['Part one.', 'It has two sentences.', 'Part two follows.']);
  assert.equal(coachReading.cur, 1);
  // paused in a part: the turn's next part waits for ▶, which goes on with both
  reset();
  coachSays({ text: 'A lesson. Its second sentence.' });
  coachReading.pause();
  coachSays({ text: 'The lesson goes on.' });
  await flush();
  assert.deepEqual(texts(), ['A lesson.']);
  coachReading.play();
  await next();
  await next();
  assert.deepEqual(texts(), ['A lesson.', 'A lesson.', 'Its second sentence.', 'The lesson goes on.']);
  // a new turn (the student asked something): its answer at once, the lesson kept where it was
  reset();
  coachSays({ text: 'A long lesson. Second. Third. Fourth.' });
  await next();
  coachTurn();
  coachSays({ text: 'Your answer.' });
  await flush();
  assert.deepEqual(texts(), ['A long lesson.', 'Second.', 'Your answer.']);
  await next();
  assert.equal(coachReading.playing, false);
  coachReading.show(0, true);
  assert.equal(texts().at(-1), 'Second.', 'the lesson goes on where it was left');
});

/** A screen's board (coachTerm.js coachBoard) with `sans` played: what it was made to show, in `shown` ("♪" with the move's sound). */
function boardWith(sans) {
  const tree = new Tree();
  let node = tree.root;
  for (const san of sans) node = tree.addMove(node, sanToUci(node.fen, san)).node;
  const b = { tree, node, shown: [] };
  b.show = (n, sound) => {
    b.shown.push(`${sound ? '♪' : ''}${n.san || 'start'}`);
    b.node = n;
  };
  return b;
}

test('the board plays each move once it has been said; a sentence gone to puts it where the text is there', async () => {
  reset();
  location.hash = '#/analysis';
  const b = boardWith(['e4']);
  coachSays({ text: 'After 1. e4 c5 2. Nf3 d6 Black is fine. White wants Nd5 later. Instead 2...Nc6 is classical.' }, () => b);
  // each part ends with a move the board plays: said, then played
  assert.deepEqual(texts(), ['After 1. e4']);
  assert.deepEqual(b.shown, [], 'nothing played before it is said');
  await next();
  assert.deepEqual(b.shown, ['♪e4'], 'the move on the board: it stays there');
  assert.deepEqual(texts().at(-1), 'c5');
  await next();
  await next();
  await next();
  assert.deepEqual(texts().slice(1), ['c5', '2. knight to f3', 'd6', 'Black is fine.']);
  assert.deepEqual(b.shown, ['♪e4', '♪c5', '♪Nf3', '♪d6']);
  assert.deepEqual(b.tree.mainline().map(n => n.san).slice(1), ['e4', 'c5', 'Nf3', 'd6'], 'the moves are on the board’s game');
  // ("Nd5" named on its own: no knight can go there from the position the line is at — only said)
  await next();
  assert.deepEqual(texts().at(-1), 'White wants knight to d5 later.');
  await next();
  assert.deepEqual(texts().at(-1), 'Instead 2... knight to c6');
  assert.equal(b.shown.length, 4);
  await next();
  assert.deepEqual(b.shown.at(-1), '♪Nc6');
  assert.deepEqual(b.tree.path(b.node).map(n => n.san).slice(1), ['e4', 'c5', 'Nf3', 'Nc6'], 'the other move there: a variation');
  // a sentence clicked: the board where the text is there — after the last move of its line said before it
  coachReading.seek(coachReading.cur, 1);
  assert.deepEqual(b.shown.at(-1), 'd6');
  coachReading.seek(coachReading.cur, 0);
  assert.deepEqual(b.shown.at(-1), 'e4', 'where the board was when the coach said it');
  coachReading.pause();
  // another game on the board: nothing played on it
  const other = boardWith(['d4']);
  coachTurn();
  coachSays({ text: 'After 1. d4 d5 2. c4 the Queen’s Gambit.' }, () => other);
  const shown = other.shown.length;
  other.tree = new Tree();
  await next();
  await next();
  assert.equal(other.shown.length, shown, 'the board shows another game now');
  // no board (a screen without one): the sentences as they were, one part each
  reset();
  coachSays({ text: 'After 1. e4 c5 2. Nf3 Black is fine.' });
  assert.deepEqual(texts(), ['After 1. e4, c5, 2. knight to f3, Black is fine.']);
});

test('a reply said in parts while its first part is read: the voice stays on it, then each part after the one before, none skipped; the end of one goes on into the next, heard before or not', async () => {
  reset();
  location.hash = '#/analysis';
  coachSays({ text: 'Part one. It has two sentences.' });
  // (the coach goes on with its reply while the first part is read)
  coachSays({ text: 'Part two.' });
  coachSays({ text: 'Part three.' });
  coachSays({ text: 'Part four.' });
  await flush();
  assert.deepEqual(texts(), ['Part one.'], 'the voice stays on the part being read');
  assert.equal(coachReading.cur, 0);
  await next();
  await next();
  await next();
  await next();
  assert.deepEqual(texts(), ['Part one.', 'It has two sentences.', 'Part two.', 'Part three.', 'Part four.']);
  await next();
  assert.equal(coachReading.playing, false, 'the end of the reply');
  // a part listened to again goes on into the next ones of its reply, heard before
  coachReading.show(1, true);
  assert.equal(texts().at(-1), 'Part two.');
  await next();
  await next();
  assert.deepEqual(texts().slice(-3), ['Part two.', 'Part three.', 'Part four.']);
  await next();
  assert.equal(coachReading.playing, false);
  // the next part said after the one before was read to its end: at once
  coachSays({ text: 'Part five.' });
  assert.equal(texts().at(-1), 'Part five.');
  await next();
  // another reply heard (a new turn): the reply listened to again ends where it ends
  coachTurn();
  coachSays({ text: 'Your answer.' });
  await next();
  coachReading.show(4, true);
  assert.equal(texts().at(-1), 'Part five.');
  await next();
  assert.deepEqual([coachReading.playing, texts().at(-1)], [false, 'Part five.'], 'not on into the answer heard before');
  // paused in a part: the reply's next parts wait for ▶, then come one after the other
  reset();
  coachSays({ text: 'A lesson.' });
  coachReading.pause();
  coachSays({ text: 'Its second part.' });
  coachSays({ text: 'Its third part.' });
  await flush();
  assert.deepEqual(texts(), ['A lesson.']);
  coachReading.play();
  await next();
  await next();
  assert.deepEqual(texts(), ['A lesson.', 'A lesson.', 'Its second part.', 'Its third part.']);
});

test('a reply’s next part goes on from where the part before left the board — not back where the board was when the coach said it', async () => {
  reset();
  location.hash = '#/analysis';
  const b = boardWith([]);
  // (the coach says its next parts while the first is read: the board is still at the start then)
  coachSays({ text: 'After 1. e4 e5 2. Nf3 Black defends with 2...Nc6.' }, () => b);
  coachSays({ text: 'Now 3. Bb5 is the Ruy Lopez, and Black answers 3...a6.' }, () => b);
  coachSays({ text: 'The bishop goes back with 4. Ba4.' }, () => b);
  for (let i = 0; i < 12 && coachReading.playing; i++) await next();
  assert.deepEqual(b.shown, ['♪e4', '♪e5', '♪Nf3', '♪Nc6', '♪Bb5', '♪a6', '♪Ba4']);
  assert.deepEqual(b.tree.path(b.node).map(n => n.san).slice(1), ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4']);
  // a part gone to (‹ ›, ⏮ ⏭, a sentence clicked): the board where the part before it left it
  coachReading.show(1);
  assert.equal(b.shown.at(-1), 'Nc6');
  coachReading.show(2);
  assert.equal(b.shown.at(-1), 'a6');
  coachReading.show(0);
  assert.equal(b.shown.at(-1), 'start', 'the reply’s first part: where the board was when the coach said it');
  // the coach shows something on the board itself between two parts (set_board): the next part from the board then
  reset();
  const c = boardWith(['e4', 'e5', 'Nf3']);
  coachSays({ text: 'After 2...Nc6 3. Bb5 we have the Ruy Lopez.' }, () => c);
  coachShowed();
  c.node = c.tree.mainline()[1]; // (the coach's set_board: 1. e4 on the same game)
  // (no knight can go to c6 where the first part left the board)
  coachSays({ text: 'Here Black can play Nc6 too.' }, () => c);
  for (let i = 0; i < 8 && coachReading.playing; i++) await next();
  assert.deepEqual(c.shown.slice(-1), ['♪Nc6'], 'from 1. e4: the position the coach showed');
  assert.deepEqual(c.tree.path(c.node).map(n => n.san).slice(1), ['e4', 'Nc6']);
});

/** A board (boardWith) that also keeps what is drawn on it: `drawn`, [k (the parts said before), "arrow f3e5 green, …" or "—"]. */
function drawingBoard(sans) {
  const b = boardWith(sans);
  b.drawn = [];
  b.draw = m => {
    const what = m ? [...m.shapes.map(s => (s.dest ? `arrow ${s.orig}${s.dest}` : `piece ${s.orig}`) + ` ${s.brush}`), ...Object.entries(m.squares).map(([sq, c]) => `square ${sq} ${c.slice(3)}`)].join(', ') : '—';
    b.drawn.push([said.length, what]);
    b.marks = m;
  };
  return b;
}

/** What was said and drawn on board `b`, in order: "say …", "draw …" ("draw —": the marks off). */
function timeline(b) {
  const out = [];
  for (let i = 0; i <= said.length; i++) {
    for (const [k, what] of b.drawn) if (k === i) out.push(`draw ${what}`);
    if (i < said.length) out.push(`say ${said[i].text}`);
  }
  return out;
}

test('what the coach draws comes on the board as its part of the sentence is read, and goes at the right time: other marks, a move played, the paragraph’s end, a moment after the reading', async () => {
  reset();
  location.hash = '#/analysis';
  coachReading.markMin = 0;
  const b = drawingBoard([]);
  coachSays({ text: 'After 1. e4 e5 2. Nf3 [arrow f3e5] Black must defend e5. 2...Nc6 [piece c6] does it. The pin comes next [square e5 red].\n\nA new paragraph without marks.' }, () => b);
  for (let i = 0; i < 12 && coachReading.playing; i++) await next();
  assert.deepEqual(timeline(b), [
    'say After 1. e4',
    'say e5',
    'say 2. knight to f3',
    // (after the move it follows: on the position after 2. Nf3, as its sentence's part is read)
    'draw arrow f3e5 green',
    'say Black must defend e5.',
    // (a sentence that draws nothing: the marks stay — until the board plays a move)
    'say 2... knight to c6',
    'draw —',
    'draw piece c6 green',
    'say does it.',
    // (a sentence that draws marks of its own: they replace the others)
    'draw square e5 red',
    'say The pin comes next.',
    // (another paragraph: off)
    'draw —',
    'say A new paragraph without marks.',
  ]);
  assert.equal(b.marks, null);
  assert.equal(b.shown.length, 4, 'the moves played as before');
  // a sentence gone to: the marks there, at once
  coachReading.seek(coachReading.cur, 2);
  assert.deepEqual(b.drawn.at(-1)[1], 'square e5 red');
  assert.equal(b.marks.fen, b.node.fen, 'for the position the board shows there');
  coachReading.seek(coachReading.cur, 0);
  assert.deepEqual(b.drawn.at(-1)[1], '—');
  // the last marks of a paragraph — after its last move — and of the reading stay a moment, then go
  reset();
  coachReading.markMin = 60;
  const c = drawingBoard(['e4']);
  coachSays({ text: 'Black replies 1...e5 [arrow e5d4].\n\nAnother paragraph [clear]. The square d4 [square d4] matters.' }, () => c);
  await next();
  assert.deepEqual(timeline(c), ['say Black replies 1... e5', 'draw arrow e5d4 green', 'say Another paragraph.'], 'still there as the next paragraph begins');
  await new Promise(r => setTimeout(r, 90));
  assert.deepEqual(c.drawn.at(-1)[1], '—', 'and off a moment after it came');
  await next();
  await next();
  assert.equal(coachReading.playing, false);
  assert.deepEqual(c.drawn.at(-1)[1], 'square d4 yellow', 'the end of the reading: still there');
  await new Promise(r => setTimeout(r, 90));
  assert.deepEqual(c.drawn.at(-1)[1], '—', 'then off');
  // a question on the board: the moves it names not played, its marks drawn
  reset();
  coachReading.markMin = 0;
  const q = drawingBoard(['e4']);
  q.moves = false;
  coachSays({ text: 'Find the best reply to 1. e4 [square e4 red]: is 1...c5 good?' }, () => q);
  await next();
  assert.deepEqual([q.shown, q.drawn.map(([, what]) => what)], [[], ['square e4 red', '—']]);
  // what a screen shows of them: on its game, at their position, while the voice is on
  const m = { fen: q.node.fen, shapes: [], squares: {}, tree: q.tree };
  assert.equal(marksHere(m, q.tree, q.node.fen), m);
  assert.equal(marksHere(m, q.tree, q.tree.root.fen), null, 'another position');
  assert.equal(marksHere(m, new Tree(), q.node.fen), null, 'another game');
  setState({ settings: { language: 'English', voice: { enabled: false, engine: 'browser', rate: 1 } } });
  assert.equal(marksHere(m, q.tree, q.node.fen), null, 'the voice off');
  setState({ settings: { language: 'English', voice: { enabled: true, engine: 'browser', rate: 1 } } });
  coachReading.markMin = 2000;
});

test('reconcileNaturalVoice restores naturalDownloaded when fp32 or q8 ONNX model is in transformers-cache', async () => {
  const FP32 = 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/onnx/model.onnx';
  const Q8 = 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/onnx/model_quantized.onnx';
  const makeCacheStorage = urls => ({
    async open(name) {
      assert.equal(name, 'transformers-cache');
      return {
        async match(url) {
          return urls.includes(url) ? { ok: true } : undefined;
        },
      };
    },
  });

  for (const modelUrl of [FP32, Q8]) {
    setState({ settings: { language: 'English', voice: { enabled: false, engine: 'natural', naturalDownloaded: false } } });
    const posted = [];
    const postImpl = async (path, body) => {
      posted.push([path, body]);
      return { ...state.settings, voice: { ...state.settings.voice, ...body.voice } };
    };
    const restored = await reconcileNaturalVoice({ cacheStorage: makeCacheStorage([modelUrl]), postImpl });
    assert.equal(restored, true);
    assert.deepEqual(posted, [['/api/settings', { voice: { naturalDownloaded: true } }]]);
    assert.equal(state.settings.voice.naturalDownloaded, true);
    assert.equal(voiceEngine(), 'natural');
  }
});

test('reconcileNaturalVoice ignores tokenizer/config-only cache and fails closed on Cache API errors', async () => {
  const TOKENIZER = 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/tokenizer.json';
  const CONFIG = 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/config.json';

  const cases = [
    {
      name: 'tokenizer and config only',
      cacheStorage: {
        async open() {
          return {
            async match(url) {
              return [TOKENIZER, CONFIG].includes(url) ? { ok: true } : undefined;
            },
          };
        },
      },
    },
    {
      name: 'caches.open rejects',
      cacheStorage: {
        async open() {
          throw new Error('CacheStorage unavailable');
        },
      },
    },
    {
      name: 'cache.match rejects',
      cacheStorage: {
        async open() {
          return {
            async match() {
              throw new Error('Cache match failed');
            },
          };
        },
      },
    },
    {
      name: 'caches missing',
      cacheStorage: null,
    },
  ];

  for (const c of cases) {
    setState({ settings: { language: 'English', voice: { enabled: false, engine: 'natural', naturalDownloaded: false } } });
    let called = false;
    const postImpl = async () => {
      called = true;
      return state.settings;
    };
    const restored = await reconcileNaturalVoice({ cacheStorage: c.cacheStorage, postImpl });
    assert.equal(restored, false, c.name);
    assert.equal(called, false, `${c.name}: must not change settings`);
    assert.equal(state.settings.voice.naturalDownloaded, false, c.name);
    assert.equal(voiceEngine(), 'browser', c.name);
  }
});

test('the chat view: a reply is read as it is; the student’s move stops the voice; a sentence clicked goes on; with the voice off it is kept', async () => {
  setState({ settings: { language: 'English', voice: { enabled: true, engine: 'browser', rate: 1 } } });
  reset();
  globalThis.location.hash = '#/analysis';
  const tree = new Tree();
  let node = tree.root;
  const board = () => ({ tree, node, show: n => (node = n), draw: null, moves: true });
  const m = { id: 7, ts: 100, text: '## Plan\n\nPlay **1. e4** e5 [arrow e2e4] now.\n\nThen develop. And castle.' };
  coachWrites(m, board);
  assert.deepEqual(texts(), ['Plan']);
  const t = coachReading.textOf(m);
  assert.equal(coachReading.text, t);
  await next();
  assert.equal(texts().at(-1), 'Play 1. e4');
  await next();
  assert.equal(node.san, 'e4', 'the board plays the move once it has been said');
  studentPlayed();
  await flush();
  const n = said.length;
  assert.equal(coachReading.playing, false);
  assert.equal(coachReading.held, true, '▶ Continue');
  await next();
  assert.equal(said.length, n, 'nothing more is said');
  coachReading.seek(coachReading.texts.indexOf(t), 2, true);
  await flush();
  assert.equal(texts().at(-1), 'Then develop.');

  // voice off: nothing said, but there to be listened to later — on its own
  reset();
  setState({ settings: { language: 'English', voice: { enabled: false, engine: 'browser', rate: 1 } } });
  coachWrites({ id: 8, ts: 1, text: 'First reply.' }, board);
  coachTurn();
  coachWrites({ id: 9, ts: 1, text: 'Second reply.' }, board);
  assert.equal(said.length, 0);
  setState({ settings: { language: 'English', voice: { enabled: true, engine: 'browser', rate: 1 } } });
  coachReading.show(coachReading.texts.indexOf(coachReading.textOf({ id: 8, ts: 1 })), true);
  await flush();
  await next();
  assert.deepEqual(texts(), ['First reply.'], 'it does not run on into the next reply');
  // a message from before the window was loaded has no text yet: made when it is clicked
  assert.equal(coachReading.textOf({ id: 3, ts: 5, text: 'Older.' }), null);
  assert.ok(coachReading.textOf({ id: 3, ts: 5, text: 'Older.' }, board));
  reset();
});

test('the chat view: the coach’s marks are not shown, and each sentence is found in the formatted text', () => {
  assert.equal(withoutMarks('One [arrow c3d5].\n\n[square d5 red] Two [lines of play](lesson:x).\n```board\nx [piece g7]\n```'), 'One.\n\n Two [lines of play](lesson:x).\n```board\nx [piece g7]\n```');
  const raw = '## The Spanish\n\n1. e4 e5 2. Nf3 is the start.\n\n- **Black** defends [piece c6] with *2...Nc6*. Good!\n\n| Side | Plan |\n|---|---|\n| White | 3. Bb5 |\n\nGood! The end.';
  const doc = speechDoc(raw);
  // (as the page has it: the first line a list to Markdown, its "1." gone; the table's cells without commas)
  const page = 'The Spanish e4 e5 2. Nf3 is the start. Black defends with 2...Nc6. Good! Side Plan White 3. Bb5 Good! The end.';
  const letters = page.replace(/[^\p{L}\p{N}]+/gu, '');
  const places = placeSentences(doc, letters);
  assert.deepEqual(places.map(p => p && letters.slice(p.start, p.end)), ['TheSpanish', 'e4e52Nf3isthestart', 'Blackdefendswith2Nc6', 'Good', 'SidePlan', 'White3Bb5', 'Good', 'Theend']);
  assert.ok(places[6].start > places[5].start, 'the second "Good!" is the later one');
  const s = doc.sentences[1];
  const move = doc.blocks[s.block].marks[2];
  assert.equal(letters.slice(places[1].place(move.start), places[1].place(move.end)), '2Nf3', 'a move’s place in it');
  assert.equal(placeSentences(doc, 'nothing of it').every(p => p === null), true);
});
