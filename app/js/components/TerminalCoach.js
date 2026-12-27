// The coach panel: the live terminal of the coach session (Claude Code, Codex or Antigravity CLI, run by the app on the
// student's computer; the default), or the chat view, which shows the replies the coach sends with coach_reply as
// formatted text. The terminal shows by itself for signing in, and the chat view points to it when no reply came. The coach's voice has
// its panel under the terminal (CoachVoice.js); in the chat view it is in the replies themselves (ChatReply.js).
import { html, useEffect, useRef, useState } from '../../vendor/preact.js';
import { useStore, toast } from '../store.js';
import { cls } from '../util.js';
import {
  initCoach,
  attachTerminal,
  detachTerminal,
  coachRequest,
  interruptCoach,
  restartCoach,
  compactMoveEval,
  focusTerminal,
  installCoachCli,
  reconnectNow,
  startTraining,
  setCoachMode,
  onCoachUi,
} from '../coachTerm.js';
import { setVoiceEnabled } from '../voice.js';
import { resolveCoachView, canSendHarnessInput } from '../../../shared/coachHarness.js';
import { CoachVoice } from './CoachVoice.js';
import { ChatReply, ChatVoiceButton } from './ChatReply.js';
import { defaultLinkHandler } from './coachHandle.js';

/** Fills the handle the views use (send, note, stop…) with coach-host versions. */
function fillHandle(handle, busy) {
  Object.assign(handle, {
    busy,
    // task: a request template (shared/prompts.js); otherwise the text is typed as is (e.g. "My answer: 12. Nf3").
    send: (text, { task, taskArgs, displayText } = {}) => coachRequest(task ? { task, taskArgs, displayText } : { text, displayText }),
    // automatic move comment: only when the coach is free, so it never piles up
    note: ({ moveEval, mode }) =>
      coachRequest({
        task: 'moveComment',
        taskArgs: { moveEval: compactMoveEval(moveEval), mode },
        displayText: `Comment on ${moveEval?.moveNumber || ''}${moveEval?.color === 'black' ? '...' : '.'} ${moveEval?.san || 'move'}`,
        ifIdle: true,
      }).then(() => null),
    run: () => null,
    stop: interruptCoach,
    newThread: () => {},
    ensureThread: async () => null,
    lastNote: () => null,
    threadId: null,
  });
}

const STATE_TEXT = {
  connecting: 'Connecting…',
  offline: 'Not connected',
  outdated: 'Restart the app',
  running: 'Ready',
  exited: 'Ended',
  missing: 'Not installed',
  error: 'Error',
  idle: 'Not started',
};

export function TerminalCoach(props) {
  // (small: a panel sharing its place with others — props.tabs, in place of the title — on a screen where the coach does
  // not talk, the Book reader's)
  const { small, tabs } = props;
  const s = useStore();
  const st = s.coachStatus || { state: 'connecting' };
  const box = useRef(null);
  const chatScroll = useRef(null);
  const followChat = useRef(true);
  const scrolled = useRef(0); // (when the student last scrolled the chat)
  const handlers = useRef({});
  const [installLog, setInstallLog] = useState(null);
  const [draft, setDraft] = useState('');
  if (props.handle) fillHandle(props.handle, !!st.busy);

  const label = st.label || s.host?.providers?.[s.host?.settings?.provider]?.label || 'Coach';
  const name = st.name || s.host?.providers?.[st.provider]?.name || label;
  const providerInfo = s.host?.providers?.[st.provider] || s.host?.providers?.[s.host?.settings?.provider] || null;
  const preferredMode = s.host?.settings?.coachMode || 'cli';
  const { mode: effectiveMode, fallbackReason } = resolveCoachView({ preferredMode, status: st, providerInfo });
  const harnessSupported = providerInfo?.harness !== false;

  useEffect(() => {
    if (effectiveMode === 'cli') {
      const el = box.current;
      attachTerminal(el);
      return () => detachTerminal(el);
    }
    initCoach();
  }, [effectiveMode]);

  const messages = Array.isArray(s.coachChat) ? s.coachChat : [];
  useEffect(() => {
    if (effectiveMode !== 'harness') return;
    const el = chatScroll.current;
    if (!el) return;
    // the student's own message, or what is new at the end — a long reply from its beginning
    const mine = messages.at(-1)?.role === 'user';
    if (!mine && !followChat.current) return;
    const reply = messages.at(-1)?.role === 'assistant' ? [...el.querySelectorAll('.msg.coach')].at(-1) : null;
    el.scrollTop = reply ? Math.min(reply.offsetTop - 8, el.scrollHeight) : el.scrollHeight;
  }, [effectiveMode, messages.length, st.busy, s.coachActivity?.label]);

  const pill = st.state === 'running' ? (st.signIn ? 'Sign in' : st.starting ? 'Starting…' : st.busy ? 'Working…' : 'Ready') : STATE_TEXT[st.state] || st.state;
  const pillKind = st.state === 'running' ? (st.signIn ? 'warn' : st.busy || st.starting ? 'busy' : 'ok') : st.state === 'connecting' ? 'busy' : 'warn';
  // The coach has not started working yet: signing in for the first time, or its start-up prompt went astray.
  const offerStart = st.state === 'running' && (st.signIn || st.offerStart) && !st.busy;

  const install = async () => {
    setInstallLog('');
    try {
      await installCoachCli(st.provider, text => setInstallLog(l => ((l || '') + text).slice(-4000)));
      setInstallLog(null);
      restartCoach();
    } catch (e) {
      setInstallLog(null);
      toast(e.message, 'error', 8000);
    }
  };

  const quick = (props.quick || []).filter(Boolean);
  const blocked = st.state !== 'running';
  const cantAsk = ['missing', 'connecting', 'offline', 'outdated'].includes(st.state); // otherwise a request (re)starts the session
  const harnessInputDisabled = !canSendHarnessInput({ cantAsk, busy: st.busy });
  const voiceOn = !!s.settings?.voice?.enabled;

  const handlePosition = d => {
    if (props.onPosition) return props.onPosition(d);
    onCoachUi({ type: 'ui', action: 'set_board', fen: d.fen, shapes: d.shapes, caption: d.caption, orientation: d.orientation, line: [] });
  };
  handlers.current = { position: handlePosition, link: href => defaultLinkHandler(href, handlePosition) };

  const sendDraft = async () => {
    const text = draft.trim();
    if (!text || harnessInputDisabled) return;
    setDraft('');
    followChat.current = true;
    const r = await coachRequest({ text });
    if (!r?.sent) setDraft(text);
  };

  const onChatScroll = () => {
    const el = chatScroll.current;
    if (!el) return;
    followChat.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
  };

  let overlay = null;
  if (st.state === 'offline')
    overlay = html`<div class="card"><h3>The coach is not connected</h3><p class="muted">${st.message || ''}</p><button class="btn" onClick=${reconnectNow}>Connect again</button></div>`;
  else if (st.state === 'outdated') overlay = html`<div class="card"><h3>Restart Plymentor</h3><p>${st.message}</p></div>`;
  else if (st.state === 'missing')
    overlay = html`<div class="card">
      <h3>${label} is not installed</h3>
      <p class="muted">Plymentor can install it for you with its maker's official installer. You can also pick another coach in <a href="#/settings">Settings</a>.</p>
      ${installLog !== null ? html`<pre class="install-log">${installLog || 'Starting the installer…'}</pre>` : html`<button class="btn primary" onClick=${install}>Install ${label}</button>`}
    </div>`;
  else if (st.state === 'connecting') overlay = null;
  else if (blocked)
    overlay = html`<div class="card">
      <p>${st.message || 'The coach session is not running.'}</p>
      <button class="btn primary" onClick=${restartCoach}>Start the coach</button>
    </div>`;

  const fallbackText =
    fallbackReason === 'sign-in'
      ? `Sign in to ${name} in the terminal below — chat view resumes automatically once signed in.`
      : fallbackReason === 'unsupported-provider'
        ? `Chat view is not supported by ${label}; showing direct CLI terminal.`
        : null;

  return html`
    <div class=${cls('panel coach term-coach', small && 'small')}>
      <div class="panel-head">
        ${tabs
          ? html`${tabs}<span class="spacer"></span>`
          : html`<span class="coach-title grow ellipsis">${props.title || 'Coach'} <span class="muted">· ${label}</span></span>`}
        <div class="coach-mode-toggle" role="group" aria-label="Coach view mode">
          <button
            class=${cls('btn small', effectiveMode === 'harness' ? 'active' : 'ghost')}
            aria-pressed=${effectiveMode === 'harness'}
            disabled=${!harnessSupported}
            title=${harnessSupported ? 'Chat view (formatted replies and diagrams)' : `${label} does not support chat view`}
            onClick=${() => setCoachMode('harness')}
          >Chat</button>
          <button
            class=${cls('btn small', effectiveMode === 'cli' ? 'active' : 'ghost')}
            aria-pressed=${effectiveMode === 'cli'}
            title="Direct CLI terminal (sign-in, native controls, troubleshooting)"
            onClick=${() => setCoachMode('cli')}
          >CLI</button>
        </div>
        <span class=${cls('pill', pillKind)}>${pill}</span>
        ${!small &&
        html`<button
          class=${cls('btn small voice-toggle', voiceOn ? 'on' : 'ghost', s.coachSpeaking && 'speaking')}
          title=${voiceOn ? 'Coach voice is on — click to mute' : 'Coach voice is off — click to hear your coach talk'}
          aria-pressed=${voiceOn}
          onClick=${() => setVoiceEnabled(!voiceOn)}
        >${voiceOn ? '🔊' : '🔇'}</button>`}
        ${st.busy && html`<button class="btn small" title="Interrupt the coach (Esc)" onClick=${interruptCoach}>Stop</button>`}
        ${!small &&
        html`<button class="btn small ghost" disabled=${cantAsk} title="Start a fresh coaching session (the coach keeps its notes about you)" onClick=${() => confirm('Start a new coaching session? The conversation is reset; the coach keeps its notes about you.') && restartCoach()}>
          Restart
        </button>`}
      </div>
      ${fallbackText && html`<div class="coach-fallback-banner" role="status">${fallbackText}</div>`}
      ${effectiveMode === 'harness' &&
      st.chatWaiting &&
      html`<div class="coach-fallback-banner" role="status">
        <span class="grow">${name} answered in the terminal, or is waiting for you there.</span>
        <button class="btn small" onClick=${() => setCoachMode('cli')}>Open the terminal</button>
      </div>`}
      ${effectiveMode === 'cli'
        ? html`<div class="term-wrap">
            <div class="term-box" ref=${box} onClick=${focusTerminal}></div>
            ${overlay && html`<div class="term-overlay">${overlay}</div>`}
          </div>`
        : html`<div class="harness-wrap">
            <div class="harness-scroll" ref=${chatScroll} onScroll=${onChatScroll} onWheel=${() => (scrolled.current = Date.now())} onTouchMove=${() => (scrolled.current = Date.now())}>
              ${messages.length === 0 && !st.busy
                ? props.intro ||
                  html`<div class="coach-empty">
                    <h3>Chat with ${name}</h3>
                    <p class="muted">Ask a question below or use a quick action. Switch to <b>CLI</b> in the header anytime for direct terminal controls.</p>
                  </div>`
                : html`<div class="coach-msgs">
                    ${messages.map(m =>
                      m.role === 'user'
                        ? html`<div key=${m.id} class="msg user">${m.text}</div>`
                        : m.role === 'system'
                          ? html`<div key=${m.id} class="msg note">${m.text}</div>`
                          : html`<${ChatReply} key=${m.id} m=${m} name=${name} voice=${voiceOn && !small} handlers=${handlers} scrolled=${scrolled} />`,
                    )}
                    ${st.busy &&
                    html`<div class="progress-note">
                      <span class="spinner small"></span>
                      <span>${s.coachActivity?.label || `${name} is thinking…`}</span>
                    </div>`}
                  </div>`}
            </div>
            ${overlay && html`<div class="term-overlay">${overlay}</div>`}
          </div>`}
      ${!small && voiceOn && effectiveMode === 'cli' && html`<${CoachVoice} />`}
      <div class="coach-input">
        ${offerStart &&
        html`<div class="start-training">
          <button class="btn primary" title="Your coach greets you, recalls what it knows about you and looks at your board" onClick=${startTraining}>▶ Start training with ${name}</button>
          ${st.signIn && html`<span>Sign in to ${name} in the terminal above — it opens your browser. Training then starts by itself.</span>`}
        </div>`}
        ${effectiveMode === 'harness' &&
        html`<div class="harness-compose">
          <textarea
            value=${draft}
            disabled=${cantAsk}
            placeholder=${cantAsk ? 'Coach is not ready…' : `Message ${name}…`}
            onInput=${e => setDraft(e.target.value)}
            onKeyDown=${e => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                sendDraft();
              }
            }}
          ></textarea>
          <div class="harness-compose-actions">
            ${voiceOn && !small && html`<${ChatVoiceButton} />`}
            ${st.busy && html`<button class="btn small" title="Stop the coach" onClick=${interruptCoach}>Stop</button>`}
            <button class="btn primary small" disabled=${harnessInputDisabled || !draft.trim()} onClick=${sendDraft}>Send</button>
          </div>
        </div>`}
        ${quick.length
          ? html`<div class="quick">${quick.map(
              q =>
                html`<button
                  class="btn"
                  disabled=${effectiveMode === 'harness' ? harnessInputDisabled : cantAsk}
                  onClick=${() =>
                    coachRequest(
                      q.task
                        ? { task: q.task, taskArgs: q.taskArgs?.(), displayText: q.label }
                        : { text: `[App] ${q.text || q.label}`, displayText: q.label },
                    )}
                >${q.label}</button>`,
            )}</div>`
          : null}
        ${effectiveMode === 'cli' &&
        !small &&
        html`<div class="coach-foot" title=${s.host?.providers?.[st.provider]?.account ? `Runs on ${s.host.providers[st.provider].account}` : ''}>
          <span>Click the terminal to type · Ctrl+C copies a selection</span>
        </div>`}
        <div class="coach-disclaimer">Your coach uses your AI account's tokens or credits. Studio Nox takes no responsibility for any costs.</div>
      </div>
    </div>
  `;
}
