// Focused unit tests for the coach panel's chat-style harness vs direct CLI mode:
// persistent mode preference, provider capability & visible CLI fallback, bounded chat message path,
// and coachTerm store/protocol handling.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'cc-harness-'));
process.env.PLYMENTOR_HOME = home;
process.env.PLYMENTOR_LEGACY_HOME = home;

const USER = '44444444-2222-4333-8444-555555555555';

let store;
let cli;

before(async () => {
  store = await import('../../desktop/store.js');
  cli = await import('../../desktop/cli.js');
});

after(() => {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('coachMode persistent preference defaults to the terminal and persists cli/harness', () => {
  assert.equal(store.readSettings(USER).coachMode, 'cli', 'nobody is moved to the chat view by an update');
  assert.equal(store.normalizeSettings({ coachMode: 'cli' }).coachMode, 'cli');
  assert.equal(store.normalizeSettings({ coachMode: 'invalid' }).coachMode, 'cli');
  const updated = store.updateSettings(USER, { coachMode: 'cli' });
  assert.equal(updated.coachMode, 'cli');
  assert.equal(store.readSettings(USER).coachMode, 'cli');
  assert.equal(store.updateSettings(USER, { coachMode: 'harness' }).coachMode, 'harness');
});

test('all existing providers declare harness support', () => {
  for (const id of ['claude-code', 'codex', 'gemini', 'other']) {
    assert.equal(cli.PROVIDERS[id]?.harness, true, `${id} should support harness mode`);
  }
});

test('resolveCoachView falls back visibly to CLI when sign-in is required or provider lacks harness support', async () => {
  const { resolveCoachView } = await import('../../shared/coachHarness.js');
  assert.deepEqual(
    resolveCoachView({ preferredMode: 'harness', status: { state: 'running', signIn: false }, providerInfo: { harness: true } }),
    { mode: 'harness', fallbackReason: null },
  );
  assert.deepEqual(
    resolveCoachView({ preferredMode: 'cli', status: { state: 'running', signIn: false }, providerInfo: { harness: true } }),
    { mode: 'cli', fallbackReason: null },
  );
  assert.deepEqual(
    resolveCoachView({ preferredMode: 'harness', status: { state: 'running', signIn: true }, providerInfo: { harness: true } }),
    { mode: 'cli', fallbackReason: 'sign-in' },
  );
  assert.deepEqual(
    resolveCoachView({ preferredMode: 'harness', status: { state: 'running', signIn: false }, providerInfo: { harness: false } }),
    { mode: 'cli', fallbackReason: 'unsupported-provider' },
  );
});

test('appendBoundedChat bounds message count, per-message chars, and total chars', async () => {
  const { appendBoundedChat, MAX_CHAT_MESSAGES, MAX_CHAT_MESSAGE_CHARS, MAX_CHAT_TOTAL_CHARS } = await import('../../shared/coachHarness.js');
  let list = [];
  for (let i = 0; i < MAX_CHAT_MESSAGES + 15; i++) {
    list = appendBoundedChat(list, { id: i + 1, role: 'user', text: `msg ${i}` });
  }
  assert.equal(list.length, MAX_CHAT_MESSAGES);
  assert.equal(list[0].id, 16);

  const huge = 'a'.repeat(MAX_CHAT_MESSAGE_CHARS + 500);
  const capped = appendBoundedChat([], { id: 1, role: 'assistant', text: huge });
  assert.equal(capped[0].text.length, MAX_CHAT_MESSAGE_CHARS);

  // Total character budget evicts oldest entries
  const chunk = 'b'.repeat(Math.floor(MAX_CHAT_MESSAGE_CHARS / 2));
  let totalList = [];
  const count = Math.ceil((MAX_CHAT_TOTAL_CHARS + 1000) / chunk.length) + 1;
  for (let i = 0; i < count; i++) {
    totalList = appendBoundedChat(totalList, { id: i + 1, role: 'assistant', text: chunk });
  }
  const totalChars = totalList.reduce((acc, m) => acc + m.text.length, 0);
  assert.ok(totalChars <= MAX_CHAT_TOTAL_CHARS, `totalChars ${totalChars} <= ${MAX_CHAT_TOTAL_CHARS}`);
  assert.ok(totalList.length >= 1);
});

test('normalizeChatSnapshot bounds, sanitizes, and drops malformed entries while preserving metadata', async () => {
  const { normalizeChatSnapshot, MAX_CHAT_MESSAGES, MAX_CHAT_MESSAGE_CHARS, MAX_CHAT_TOTAL_CHARS } = await import('../../shared/coachHarness.js');
  assert.deepEqual(normalizeChatSnapshot(null), []);
  assert.deepEqual(normalizeChatSnapshot('invalid'), []);
  assert.deepEqual(normalizeChatSnapshot({}), []);

  const normalized = normalizeChatSnapshot([
    null,
    undefined,
    'raw-string',
    42,
    ['nested'],
    { id: 10, role: 'assistant', text: 'Hello\u200B \x1b[31mworld\x1b[0m', kind: 'chat', provider: 'claude-code', ts: 5000 },
    { id: 11, role: 'weird-role', text: 'x'.repeat(MAX_CHAT_MESSAGE_CHARS + 50), ts: 6000 },
  ]);
  assert.equal(normalized.length, 2);
  assert.deepEqual(normalized[0], {
    id: 10,
    role: 'assistant',
    text: 'Hello [31mworld[0m',
    kind: 'chat',
    provider: 'claude-code',
    ts: 5000,
  });
  assert.equal(normalized[1].role, 'user');
  assert.equal(normalized[1].text.length, MAX_CHAT_MESSAGE_CHARS);

  const many = Array.from({ length: MAX_CHAT_MESSAGES + 10 }, (_, i) => ({ id: i + 1, role: 'user', text: `m${i}`, ts: i }));
  const cappedCount = normalizeChatSnapshot(many);
  assert.equal(cappedCount.length, MAX_CHAT_MESSAGES);
  assert.equal(cappedCount[0].id, 11);

  const chunk = 'c'.repeat(Math.floor(MAX_CHAT_MESSAGE_CHARS / 2));
  const count = Math.ceil((MAX_CHAT_TOTAL_CHARS + 1000) / chunk.length) + 1;
  const manyLarge = Array.from({ length: count }, (_, i) => ({ id: i + 1, role: 'assistant', text: chunk, ts: i }));
  const cappedTotal = normalizeChatSnapshot(manyLarge);
  const totalChars = cappedTotal.reduce((acc, m) => acc + m.text.length, 0);
  assert.ok(totalChars <= MAX_CHAT_TOTAL_CHARS, `totalChars ${totalChars} <= ${MAX_CHAT_TOTAL_CHARS}`);
});

test('codex assistant replies and user messages are preserved with safe role handling', async () => {
  if (!globalThis.document) globalThis.document = { hidden: false, addEventListener: () => {} };
  if (!globalThis.window) globalThis.window = { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {} };
  const harness = await import('../../shared/coachHarness.js');
  assert.equal('CHAT_FALLBACK_HINT' in harness, false);

  const coachTerm = await import('../../app/js/coachTerm.js');
  const { state } = await import('../../app/js/store.js');

  coachTerm.handleCoachMessage({ t: 'chat-reset' });
  coachTerm.handleCoachMessage({
    t: 'chat',
    message: { id: 1, role: 'user', text: 'What is the plan here?', ts: 1000 },
  });
  coachTerm.handleCoachMessage({
    t: 'chat',
    message: { id: 2, role: 'assistant', text: 'Control the d-file with **Rd1**.', provider: 'codex', ts: 1001 },
  });
  coachTerm.handleCoachMessage({
    t: 'chat',
    message: { id: 3, role: 'unknown-role', text: 'Fallback role check', ts: 1002 },
  });

  assert.equal(state.coachChat.length, 3);
  assert.equal(state.coachChat[0].role, 'user');
  assert.equal(state.coachChat[1].role, 'assistant');
  assert.equal(state.coachChat[1].provider, 'codex');
  assert.equal(state.coachChat[1].text, 'Control the d-file with **Rd1**.');
  assert.equal(state.coachChat[2].role, 'user');
});

test('the coach is told to use coach_reply only while the chat view is on, and to write a reply once', async () => {
  const { buildCliInstructions } = await import('../../shared/prompts.js');
  const off = buildCliInstructions({ language: 'English', profile: {} });
  assert.match(off, /the chat view is OFF/);
  assert.match(off, /While it is off, never call coach_reply/);
  const on = buildCliInstructions({ language: 'English', profile: {}, chatOn: true });
  assert.match(on, /the chat view is ON/);
  assert.match(on, /Do not write the reply in the terminal as well/);
  assert.match(on, /```board block/);
  assert.match(on, /Never call speak while the chat view is on/);
});

test('the chat view sends nothing while the coach works, but does while it starts (the message waits)', async () => {
  const { canSendHarnessInput } = await import('../../shared/coachHarness.js');
  assert.equal(canSendHarnessInput({ cantAsk: false, busy: false, starting: false }), true);
  assert.equal(canSendHarnessInput({ cantAsk: true, busy: false, starting: false }), false);
  assert.equal(canSendHarnessInput({ cantAsk: false, busy: true, starting: false }), false);
  assert.equal(canSendHarnessInput({ cantAsk: false, busy: false, starting: true }), true);
});

test('coachTerm handles chat-snapshot, chat, tool-activity, chat-reset, and setCoachMode', async () => {
  // Minimal browser-like globals for coachTerm/voice imports in Node
  if (!globalThis.document) globalThis.document = { hidden: false, addEventListener: () => {} };
  if (!globalThis.window) globalThis.window = { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {} };
  const coachTerm = await import('../../app/js/coachTerm.js');
  const { state } = await import('../../app/js/store.js');

  coachTerm.handleCoachMessage({
    t: 'chat-snapshot',
    messages: [{ id: 1, role: 'user', text: 'Explain this position', ts: 1000 }],
  });
  assert.equal(state.coachChat.length, 1);
  assert.equal(state.coachChat[0].text, 'Explain this position');

  coachTerm.handleCoachMessage({ t: 'tool-activity', name: 'analyze_position', label: 'Analysing the position with Stockfish', ts: 1001 });
  assert.equal(state.coachActivity?.label, 'Analysing the position with Stockfish');

  coachTerm.handleCoachMessage({
    t: 'chat',
    message: { id: 2, role: 'assistant', text: '## Plan\nPlay **12. Nf3**.', ts: 1002 },
  });
  assert.equal(state.coachChat.length, 2);
  assert.equal(state.coachChat[1].role, 'assistant');
  assert.equal(state.coachActivity, null);

  coachTerm.handleCoachMessage({ t: 'chat-reset' });
  assert.deepEqual(state.coachChat, []);
  assert.equal(state.coachActivity, null);
});

test('coachTerm bounds and sanitizes oversized/invalid chat-snapshot messages', async () => {
  if (!globalThis.document) globalThis.document = { hidden: false, addEventListener: () => {} };
  if (!globalThis.window) globalThis.window = { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {} };
  const coachTerm = await import('../../app/js/coachTerm.js');
  const { state } = await import('../../app/js/store.js');
  const { MAX_CHAT_MESSAGES, MAX_CHAT_MESSAGE_CHARS } = await import('../../shared/coachHarness.js');

  const oversized = [
    null,
    'bad-entry',
    ...Array.from({ length: MAX_CHAT_MESSAGES + 5 }, (_, i) => ({
      id: i + 1,
      role: i === MAX_CHAT_MESSAGES + 4 ? 'assistant' : 'user',
      text: i === MAX_CHAT_MESSAGES + 4 ? 'z'.repeat(MAX_CHAT_MESSAGE_CHARS + 100) : `msg\u200B-${i}`,
      kind: 'chat',
      ts: 1000 + i,
    })),
  ];

  coachTerm.handleCoachMessage({ t: 'chat-snapshot', messages: oversized });
  assert.equal(state.coachChat.length, MAX_CHAT_MESSAGES);
  assert.equal(state.coachChat[0].id, 6);
  assert.equal(state.coachChat[0].text, 'msg-5');
  assert.equal(state.coachChat.at(-1).text.length, MAX_CHAT_MESSAGE_CHARS);

  coachTerm.handleCoachMessage({ t: 'chat-snapshot', messages: 'not-an-array' });
  assert.deepEqual(state.coachChat, []);
});

test('a diagram in a reply keeps its caption, orientation, arrows and highlights', async () => {
  if (!globalThis.document) globalThis.document = { hidden: false, addEventListener: () => {} };
  if (!globalThis.window) globalThis.window = { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {} };
  const { parseDiagram } = await import('../../app/js/components/Markdown.js');
  const d = parseDiagram('fen: rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1\narrows: e7e5 g\nhighlight: e4 d4\ncaption: After 1. e4\norientation: white');
  assert.equal(d.caption, 'After 1. e4');
  assert.equal(d.orientation, 'white');
  assert.equal(d.shapes.length, 3);
});

test('TerminalCoach module imports cleanly and exposes TerminalCoach component', async () => {
  if (!globalThis.document) globalThis.document = { hidden: false, addEventListener: () => {} };
  if (!globalThis.window) globalThis.window = { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {} };
  const mod = await import('../../app/js/components/TerminalCoach.js');
  assert.equal(typeof mod.TerminalCoach, 'function');
});
