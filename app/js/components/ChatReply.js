// A reply of the coach in the chat view: its formatted text — and, while the coach's voice is on, the voice in it: the
// app reads the reply itself aloud (coachReading.js), the sentence being said and its move marked in the text, the board
// playing each move once it has been said; a click on a sentence reads from there; ▶/⏸, a sentence back or on and the
// speed stand at the reply's head, which stays in sight while the reply is on the screen. Keys while the reply has the
// focus (a click gives it): Space, ← →.
//
// The text stays as Markdown made it: the sentences are found in it by their letters (coachSpeech.js placeSentences) and
// marked with the browser's highlights (CSS.highlights: nothing in the text's elements changes).
import { html, useEffect, useMemo, useRef } from '../../vendor/preact.js';
import { cls } from '../util.js';
import { placeSentences, withoutMarks } from '../coachSpeech.js';
import { useCoachReading, SPEEDS } from '../coachReading.js';
import { coachBoard } from '../coachTerm.js';
import { Markdown } from './Markdown.js';

let marker = null; // the reply whose marks are on the page (one is read at a time)
const LETTER = /[\p{L}\p{N}]/u;
const marks = () => globalThis.CSS?.highlights;
function highlight(name, ranges) {
  const all = marks();
  if (!all) return;
  if (ranges.length) all.set(name, new Highlight(...ranges));
  else all.delete(name);
}

/** The letters and digits of an element's text, each with its place (not those of diagrams and code, which are not read). */
function lettersOf(root) {
  const at = [];
  let letters = '';
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    if (node.parentElement.closest('.diagram, pre')) continue;
    for (let i = 0; i < node.data.length; ) {
      const c = String.fromCodePoint(node.data.codePointAt(i));
      if (LETTER.test(c)) {
        for (let k = 0; k < c.length; k++) at.push({ node, start: i, end: i + c.length });
        letters += c;
      }
      i += c.length;
    }
  }
  return { at, letters };
}

/** Letters `a` to `b` as a range of the page, with the punctuation after them. */
function rangeOf(at, a, b) {
  if (!(b > a) || !at[a] || !at[b - 1]) return null;
  const r = document.createRange();
  const last = at[b - 1];
  let end = last.end;
  while (end < last.node.data.length && /[^\s\p{L}\p{N}]/u.test(last.node.data[end])) end++;
  r.setStart(at[a].node, at[a].start);
  r.setEnd(last.node, end);
  return r;
}

const inside = (range, x, y) => !!range && [...range.getClientRects()].some(b => x >= b.left - 3 && x <= b.right + 3 && y >= b.top - 2 && y <= b.bottom + 2);

/**
 * props: m (the message), name, voice (the coach's voice is on, and may talk here), handlers (a ref: { position, link }),
 * scrolled (a ref: when the student last scrolled the chat — the reading leaves it where they put it a while).
 */
export function ChatReply({ m, name, voice, handlers, scrolled }) {
  const r = useCoachReading();
  const body = useRef(null);
  const placed = useRef(null); // { t, at, sentences }: where the text's sentences are on the page
  const t = voice ? r.textOf(m) : null;
  const here = !!t && r.text === t;
  const cur = here && t.at.s < t.sentences.length ? t.at.s : -1;
  const part = cur >= 0 ? t.at.p : 0;
  // (kept as it is while the reading goes on: only its marks change)
  const text = useMemo(() => html`<${Markdown} text=${withoutMarks(m.text)} onPosition=${d => handlers.current.position(d)} onLink=${href => handlers.current.link(href)} />`, [m.text]);

  const places = of => {
    const p = placed.current;
    if (p?.t === of && (!p.at.length || p.at[0].node.isConnected)) return p;
    const { at, letters } = lettersOf(body.current);
    return (placed.current = { t: of, at, sentences: placeSentences(of, letters) });
  };
  const sentenceRange = (of, s) => {
    const p = places(of);
    const place = p.sentences[s];
    return place && rangeOf(p.at, place.start, place.end);
  };

  // the sentence being said and its move marked; the sentence stays in sight
  useEffect(() => {
    if (cur < 0) return;
    const mine = (marker = {});
    const range = sentenceRange(t, cur);
    const move = t.sentences[cur].parts[part]?.move;
    const place = move && places(t).sentences[cur];
    const said = place && rangeOf(places(t).at, place.place(move.start), place.place(move.end));
    highlight('chat-said', range ? [range] : []);
    highlight('chat-move', said ? [said] : []);
    const box = body.current.closest('.harness-scroll');
    if (range && box && Date.now() - scrolled.current > 4000) {
      const a = range.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      if (a.top < b.top + 38 || a.bottom > b.bottom - 6) box.scrollTo({ top: Math.max(0, box.scrollTop + a.top - b.top - Math.max(44, b.height / 4)), behavior: 'smooth' });
    }
    return () => {
      if (marker !== mine) return; // (another reply is being read: its marks)
      highlight('chat-said', []);
      highlight('chat-move', []);
    };
  }, [t?.id, cur, part]);

  /** The sentence at a point of the page: its number, or -1. */
  const sentenceAt = (of, x, y) => {
    for (let s = 0; s < of.sentences.length; s++) if (of.sentences[s].parts.length && inside(sentenceRange(of, s), x, y)) return s;
    return -1;
  };
  const click = e => {
    if (!voice || e.target.closest?.('a, button, .diagram')) return;
    const sel = globalThis.getSelection?.();
    if (sel && !sel.isCollapsed) return; // (a selection being made is for copying, not for listening)
    const of = r.textOf(m, coachBoard);
    const s = of ? sentenceAt(of, e.clientX, e.clientY) : -1;
    if (s >= 0) r.seek(r.texts.indexOf(of), s, true);
  };
  const over = e => {
    if (!voice || e.buttons) return;
    const s = t && !e.target.closest?.('a, .diagram') ? sentenceAt(t, e.clientX, e.clientY) : -1;
    const range = s >= 0 && s !== cur ? sentenceRange(t, s) : null;
    highlight('chat-over', range ? [range] : []);
    body.current.style.cursor = s >= 0 ? 'pointer' : '';
  };
  const listen = () => {
    const of = r.textOf(m, coachBoard);
    if (of) r.show(r.texts.indexOf(of), true);
  };
  const keys = e => {
    if (!here || e.ctrlKey || e.metaKey || e.altKey) return;
    const button = e.target.closest?.('button');
    if (e.key === ' ' && !button) r.toggle();
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') r.step(e.key === 'ArrowRight' ? 1 : -1);
    else {
      // (a button's own Space or Enter: not the screen's — the Board's Space switches Stockfish)
      if (button && (e.key === ' ' || e.key === 'Enter')) e.stopPropagation();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  };
  const nextSpeed = SPEEDS[(SPEEDS.indexOf(r.speed) + 1) % SPEEDS.length];

  return html`<div class=${cls('msg coach', voice && 'voiced', here && 'reading')} tabindex=${voice ? 0 : undefined} onKeyDown=${keys}>
    <div class="who">
      <span class="grow ellipsis">${name}</span>
      ${voice &&
      (here
        ? html`<span class="chat-voice">
            <button class="btn icon" title="Previous sentence (←)" onClick=${() => r.step(-1)}>⏮</button>
            <button class="btn small primary chat-play" title="Listen / pause (Space)" onClick=${() => r.toggle()}>${r.playing ? '⏸ Pause' : r.held ? '▶ Continue' : '▶ Listen'}</button>
            <button class="btn icon" title="Next sentence (→)" onClick=${() => r.step(1)}>⏭</button>
            <button class="btn small chat-speed" title=${`Reading speed — click for ${nextSpeed}×`} onClick=${() => r.setSpeed(nextSpeed)}>${r.speed}×</button>
          </span>`
        : html`<span class="chat-voice"><button class="btn small ghost chat-play" title="Listen to this reply — or click a sentence to listen from there" onClick=${listen}>▶ Listen</button></span>`)}
    </div>
    <div class="chat-text" ref=${body} onClick=${click} onPointerMove=${over} onPointerLeave=${() => highlight('chat-over', [])}>${text}</div>
  </div>`;
}

/** Beside Send: stops what the coach is saying, and goes on — in reach wherever the chat is scrolled to. */
export function ChatVoiceButton() {
  const r = useCoachReading();
  if (!r.playing && !(r.held && r.text?.msg)) return null;
  return html`<button class="btn small chat-stop" title=${r.playing ? 'Stop the voice (it can go on from there)' : 'Go on listening'} onClick=${() => r.toggle()}>${r.playing ? '⏸ Stop voice' : '▶ Continue voice'}</button>`;
}
