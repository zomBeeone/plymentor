// Maia's live panel, under Stockfish's lines: the moves players of the chosen rating choose in the position on the
// board, with their share, and how such games go on from here.
import { html } from '../../vendor/preact.js';
import { cls } from '../util.js';
import { MAIA_RATINGS } from '../maia.js';
import { ArrowsButton } from './EnginePanel.js';

const pct = p => (p >= 0.995 ? '99%' : p < 0.01 ? '<1%' : `${Math.round(p * 100)}%`);

/** props: fen, data (from useMaiaLive), enabled, onToggle, arrows (its arrows shown), onArrows, rating, onRating(r), onPlay(uci) */
export function MaiaPanel({ fen, data, enabled, onToggle, arrows, onArrows, rating, onRating, onPlay }) {
  const black = String(fen).split(' ')[1] === 'b';
  const number = String(fen).split(' ')[5] || '1';
  const moves = (data?.moves || []).filter((m, i) => i < 5 && (i === 0 || m.p >= 0.02));
  const odds = data && data.win !== undefined && !data.gameOver ? (black ? [data.loss, data.draw, data.win] : [data.win, data.draw, data.loss]) : null;
  return html`
    <div class="engine maia">
      <div class="engine-head">
        <button class=${cls('switch', enabled && 'on')} title="Toggle Maia (local): the moves human players choose" onClick=${onToggle}></button>
        <div class="maia-name">Maia</div>
        <select class="maia-rating" title="The rating of the players whose moves Maia shows (Lichess)" value=${rating} onChange=${e => onRating(Number(e.currentTarget.value))}>
          ${MAIA_RATINGS.map(r => html`<option value=${r}>${r}</option>`)}
        </select>
        <div class="info grow ellipsis">
          ${!enabled
            ? 'Maia off · what human players choose'
            : data?.error
              ? html`<span style="color:#f0a0a0">${data.error}</span>`
              : data?.gameOver
                ? data.gameOver
                : odds
                  ? html`<span title="How the games of players rated ${rating} go on from here">White ${pct(odds[0])} · draw ${pct(odds[1])} · Black ${pct(odds[2])}</span>`
                  : `What players rated ${rating} choose`}
        </div>
        ${onArrows &&
        html`<${ArrowsButton}
          on=${enabled && arrows}
          title=${!enabled ? 'Maia on, with arrows on the board for its likeliest moves' : arrows ? 'Hide Maia’s arrows (its moves stay)' : 'Show Maia’s likeliest moves as arrows on the board'}
          onClick=${onArrows}
        />`}
      </div>
      ${enabled &&
      moves.map(
        m => html`
          <div class="pv maia-move" data-uci=${m.uci} onClick=${() => onPlay?.(m.uci)} title=${`${pct(m.p)} of players rated ${rating} choose ${m.san} — click to play it`}>
            <span class="maia-pct">${pct(m.p)}</span>
            <span class="maia-bar"><span style=${`width:${Math.max(2, Math.round(m.p * 100))}%`}></span></span>
            <span class="moves-text"><b>${number}${black ? '…' : '.'} ${m.san}</b></span>
          </div>
        `,
      )}
      ${enabled && !moves.length && !data?.gameOver && !data?.error && html`<div class="pv muted">Thinking…</div>`}
    </div>
  `;
}
