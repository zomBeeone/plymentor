// Shared helpers for the coach chat-style harness and direct CLI mode:
// mode resolution with visible CLI fallback, and bounded chat message history.
import { untrustedText } from './untrusted.js';

export const COACH_MODES = ['harness', 'cli'];
export const MAX_CHAT_MESSAGES = 200;
export const MAX_CHAT_MESSAGE_CHARS = 100_000;
export const MAX_CHAT_TOTAL_CHARS = 400_000;

/**
 * Resolves which coach view to show (`harness` or `cli`) and why a fallback occurred if any.
 * Falls back visibly to CLI when the provider cannot support the harness or when interactive
 * terminal sign-in is required.
 */
export function resolveCoachView({ preferredMode = 'cli', status = {}, providerInfo = null } = {}) {
  const mode = COACH_MODES.includes(preferredMode) ? preferredMode : 'cli';
  if (mode === 'cli') return { mode: 'cli', fallbackReason: null };
  if (providerInfo && providerInfo.harness === false) return { mode: 'cli', fallbackReason: 'unsupported-provider' };
  if (status?.signIn) return { mode: 'cli', fallbackReason: 'sign-in' };
  return { mode: 'harness', fallbackReason: null };
}

/**
 * Appends a chat message to a bounded list, capping per-message length, total characters,
 * and total message count so neither the host nor the renderer can grow unboundedly.
 */
export function appendBoundedChat(list, message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return Array.isArray(list) ? list : [];
  const raw = String(message.text ?? '');
  const text = untrustedText(raw).slice(0, MAX_CHAT_MESSAGE_CHARS);
  const entry = {
    id: message.id,
    role: message.role === 'assistant' || message.role === 'system' ? message.role : 'user',
    text,
    ...(message.kind ? { kind: message.kind } : {}),
    ...(message.provider ? { provider: message.provider } : {}),
    ts: Number.isFinite(message.ts) ? message.ts : Date.now(),
  };
  const next = [...(Array.isArray(list) ? list : []), entry];
  while (next.length > MAX_CHAT_MESSAGES) next.shift();
  let total = next.reduce((sum, m) => sum + (m.text?.length || 0), 0);
  while (next.length > 1 && total > MAX_CHAT_TOTAL_CHARS) {
    const removed = next.shift();
    total -= removed.text?.length || 0;
  }
  return next;
}

/**
 * Normalizes a chat-snapshot array through appendBoundedChat so snapshots are sanitized,
 * capped to MAX_CHAT_MESSAGES and MAX_CHAT_TOTAL_CHARS, and free of malformed entries.
 */
export function normalizeChatSnapshot(messages) {
  if (!Array.isArray(messages)) return [];
  let list = [];
  for (const message of messages) list = appendBoundedChat(list, message);
  return list;
}

/** Whether the chat view may send now. (While the coach starts, yes: the message waits for it. While it works, no: what
 *  is typed then could answer a question of its program that the chat view does not show.) */
export function canSendHarnessInput({ cantAsk = false, busy = false } = {}) {
  return !cantAsk && !busy;
}
