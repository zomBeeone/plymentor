// Repertoire trees and their groups, spaced repetition, and exercises generated from the student's mistakes.
import { parsePgn, parseComment, startingPosition } from 'chessops/pgn';
import { parseSan, makeSan } from 'chessops/san';
import { run, get, all, tx, now, json, lineSteps } from './db.js';
import { initialPos, fenOf, keyOf, playLine, formatLine, moveFromUci, uciOf, posFromFen, INITIAL_FEN } from './chess/core.js';
import { evaluate, evaluateMove } from './engine/pool.js';
import { winningChances } from './chess/evalmath.js';
import { playerStats } from './analysis/stats.js';

const DAY = 86_400_000;

/** SM-2 style scheduling. grade: 0 = wrong, 1 = hard, 2 = good, 3 = easy. */
export function schedule(item, grade) {
  let { interval = 0, ease = 2.5, reps = 0, lapses = 0 } = item;
  let due;
  if (grade <= 0) {
    reps = 0;
    lapses++;
    interval = 0;
    ease = Math.max(1.3, ease - 0.2);
    due = now() + 10 * 60_000;
  } else {
    reps++;
    if (reps === 1) interval = 1;
    else if (reps === 2) interval = 3;
    else interval = Math.max(interval + 1, Math.round(interval * ease * (grade === 1 ? 0.8 : grade === 3 ? 1.3 : 1)));
    ease = Math.max(1.3, ease + (grade === 3 ? 0.15 : grade === 1 ? -0.15 : 0));
    due = now() + interval * DAY;
  }
  return { interval, ease, reps, lapses, due };
}

// ---------------------------------------------------------------------------------------------
// Repertoire

const badRequest = message => Object.assign(new Error(message), { status: 400 });

function checkColor(color) {
  if (color !== 'white' && color !== 'black') throw badRequest('color must be white or black');
}

/** Moves by the position they are played in. */
function byPosition(entries) {
  const m = new Map();
  for (const e of entries) {
    if (!m.has(e.key)) m.set(e.key, []);
    m.get(e.key).push(e);
  }
  return m;
}

/**
 * The ids of the moves of `entries` that `keep` takes and of the moves that lead to them from the initial position (a
 * move no line from the initial position reaches is in neither).
 */
function movesLeadingTo(entries, keep) {
  const at = byPosition(entries);
  const known = new Map(); // position key -> whether a kept move is reached from it
  const ids = new Set();
  const visit = (pos, way) => {
    const k = keyOf(pos);
    if (known.has(k)) return known.get(k);
    if (way.has(k)) return false; // (a repetition: nothing new that way)
    way.add(k);
    let any = false;
    for (const e of at.get(k) || []) {
      const move = moveFromUci(pos, e.uci);
      if (!move) continue;
      const next = pos.clone();
      next.play(move);
      if (visit(next, way) || keep(e)) {
        ids.add(e.id);
        any = true;
      }
    }
    way.delete(k);
    known.set(k, any);
    return any;
  };
  visit(initialPos(), new Set());
  return ids;
}

/** Removes the moves of a repertoire that no line from the initial position reaches any more. */
function pruneUnreachable(color) {
  const entries = repertoire(color);
  const reachable = movesLeadingTo(entries, () => true);
  for (const e of entries) if (!reachable.has(e.id)) run('DELETE FROM repertoire WHERE id = ?', e.id);
}

// Each group is its own: a move's note and drill schedule there (repertoire_group_moves), how far its lines are learned
// (repertoire_lines.group_id), and what is deleted from it. The lines in no group have theirs (repertoire's own columns,
// group_id 0). A move that goes from no group into its first group brings its note, its schedule and its lines' progress
// into it (and keeps the note outside, for the lines in no group it may lead to); another group's it never gets. One that
// leaves its last group for no group (taken out, its group deleted keeping its lines) takes the group's back: the
// schedule, the progress, and the note when it has none of its own.

const SCHEDULE = ['due', 'interval', 'ease', 'reps', 'lapses'];

/** Sets the note of a move in a group (`groupId`), or outside the groups (null), when it has none there. */
function noteWhereNone(moveId, groupId, note) {
  if (!note) return;
  if (groupId) run(`UPDATE repertoire_group_moves SET comment = ? WHERE group_id = ? AND move_id = ? AND (comment IS NULL OR comment = '')`, note, groupId, moveId);
  else run(`UPDATE repertoire SET comment = ? WHERE id = ? AND (comment IS NULL OR comment = '')`, note, moveId);
}

const inAnyGroup = moveId => !!get('SELECT 1 AS one FROM repertoire_group_moves WHERE move_id = ? LIMIT 1', moveId);

/**
 * How far the lines of a place (a group's id, 0: no group) are learned, carried to another: the lines that are whole
 * there (`moves`: its moves) and go through one of the moves that changed place (`ids`). What the other has stays,
 * unless `replace`.
 */
function carryProgress(color, from, to, moves, ids, { replace = false } = {}) {
  if (!ids.size) return;
  const there = new Map(moves.map(e => [`${e.key} ${e.uci}`, e.id]));
  for (const l of all('SELECT * FROM repertoire_lines WHERE color = ? AND group_id = ?', color, from)) {
    const steps = lineSteps(l.line)?.map(s => there.get(s));
    if (!steps?.every(Boolean) || !steps.some(id => ids.has(id))) continue;
    run(`INSERT OR ${replace ? 'REPLACE' : 'IGNORE'} INTO repertoire_lines (color, group_id, line, shown, drilled, learned_at) VALUES (?, ?, ?, ?, ?, ?)`, color, to, l.line, l.shown, l.drilled, l.learned_at);
  }
}

/** Moves into a group; one in no group until now brings what it has there (see above), any other begins anew in it. */
function joinGroup(groupId, moveIds) {
  const { color } = repertoireGroup(groupId);
  const loose = new Set();
  for (const id of moveIds) {
    const first = !inAnyGroup(id);
    if (!run('INSERT OR IGNORE INTO repertoire_group_moves (group_id, move_id, due) VALUES (?, ?, ?)', groupId, id, now()).changes || !first) continue;
    loose.add(id);
    run(
      `UPDATE repertoire_group_moves SET (comment, ${SCHEDULE.join(', ')}) = (SELECT comment, ${SCHEDULE.join(', ')} FROM repertoire WHERE id = ?) WHERE group_id = ? AND move_id = ?`,
      id,
      groupId,
      id,
    );
  }
  carryProgress(color, 0, groupId, repertoire(color).filter(e => e.groups.includes(groupId)), loose);
}

/** The moves (`links`: their rows of repertoire_group_moves) left group `g`: those now in no group take what they had in it. */
function leftGroup(g, links) {
  const loose = new Set();
  for (const l of links) {
    if (inAnyGroup(l.move_id)) continue;
    loose.add(l.move_id);
    noteWhereNone(l.move_id, null, l.comment);
    run(`UPDATE repertoire SET ${SCHEDULE.map(c => `${c} = ?`).join(', ')} WHERE id = ?`, ...SCHEDULE.map(c => l[c]), l.move_id);
  }
  carryProgress(g.color, g.id, 0, otherRepertoireMoves(repertoire(g.color)), loose, { replace: true });
}

/** A PGN move's notes: the comments before and after it, without their [%…] commands (clocks, arrows). */
function pgnNote(data) {
  const text = [...(data.startingComments || []), ...(data.comments || [])]
    .map(c => parseComment(c).text.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ');
  return text ? text.slice(0, 2000) : null;
}

/**
 * Adds a line from the initial position (SAN), into a group (its id) or none; `comment`: a note on its last move — the
 * group's note, or its note outside the groups —, when it has none there.
 */
export function addLineToRepertoire(color, moves, comment, { group = null } = {}) {
  checkColor(color);
  const r = playLine(INITIAL_FEN, moves);
  if (r.error) throw badRequest(r.error);
  const g = group ? repertoireGroup(group) : null;
  if (group && g?.color !== color) throw badRequest('There is no such group.');
  let added = 0;
  let lastKey = null;
  const pos = initialPos();
  tx(() => {
    for (const s of r.steps) {
      lastKey = keyOf(pos);
      const res = run(
        'INSERT OR IGNORE INTO repertoire (color, key, fen, uci, san, comment, due, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)',
        color,
        lastKey,
        fenOf(pos),
        s.uci,
        s.san,
        now(),
        now(),
      );
      added += res.changes;
      pos.play(moveFromUci(pos, s.uci));
    }
    if (g) putInGroup(g.id, color, r.steps.map(s => s.uci));
    const last = comment && r.steps.length ? get('SELECT id FROM repertoire WHERE color = ? AND key = ? AND uci = ?', color, lastKey, r.steps.at(-1).uci) : null;
    if (last) noteWhereNone(last.id, g?.id || null, comment);
  });
  return { added, line: formatLine(initialPos(), r.steps.map(s => s.san)), group: g };
}

/** Adds a single move at a position (used when building the repertoire on the board). */
export function addMoveToRepertoire(color, fen, uci, comment) {
  const pos = posFromFen(fen);
  const move = moveFromUci(pos, uci);
  if (!move) throw new Error('Illegal move');
  run(
    'INSERT OR IGNORE INTO repertoire (color, key, fen, uci, san, comment, due, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    color,
    keyOf(pos),
    fenOf(pos),
    uciOf(pos, move),
    makeSan(pos, move),
    comment || null,
    now(),
    now(),
  );
}

/**
 * A repertoire's moves, each with `groups` (the ids of the groups it is in), `notes` ({ group id: its note in that
 * group }) and `schedules` ({ group id: its drill schedule there }); `comment`, `due`, `reps` … are its note and its
 * schedule outside the groups, for the lines in no group.
 */
export function repertoire(color) {
  const links = new Map();
  for (const l of all('SELECT m.* FROM repertoire_group_moves m JOIN repertoire r ON r.id = m.move_id WHERE r.color = ? ORDER BY m.group_id', color)) {
    if (!links.has(l.move_id)) links.set(l.move_id, { groups: [], notes: {}, schedules: {} });
    const e = links.get(l.move_id);
    e.groups.push(l.group_id);
    if (l.comment) e.notes[l.group_id] = l.comment;
    e.schedules[l.group_id] = Object.fromEntries(SCHEDULE.map(c => [c, l[c]]));
  }
  return all('SELECT * FROM repertoire WHERE color = ? ORDER BY id', color).map(e => ({ ...e, ...(links.get(e.id) || { groups: [], notes: {}, schedules: {} }) }));
}

/** The moves of a group with their notes and schedules there as their own (a repertoire's lines as the group has them). */
export const groupMoves = (entries, groupId) => entries.filter(e => e.groups.includes(groupId)).map(e => ({ ...e, ...e.schedules[groupId], comment: e.notes[groupId] || null }));

/** Of `moves` (a group's, or those of the lines in no group), the ones no line has any more without the move `target`: it, and what only it led to. */
function cutAt(moves, target) {
  const before = movesLeadingTo(moves, () => true);
  const after = movesLeadingTo(moves.filter(e => e !== target), () => true);
  return moves.filter(e => e === target || (before.has(e.id) && !after.has(e.id)));
}

/**
 * Deletes a move, with what follows it, from one place only: a group (its id), or the lines in no group (0). The other
 * groups keep it, and so do the lines in no group that go through it. Returns { removed } (moves gone from there).
 */
export function removeFromRepertoire(color, key, uci, group = 0) {
  checkColor(color);
  const g = groupOf(color, group);
  return tx(() => {
    const entries = repertoire(color);
    const moves = g ? entries.filter(e => e.groups.includes(g.id)) : otherRepertoireMoves(entries);
    const target = moves.find(e => e.key === key && e.uci === uci);
    if (!target) throw badRequest(g ? `That move is not in the group “${g.name}”.` : 'That move is not in your lines in no group.');
    const gone = cutAt(moves, target);
    // (a move also in a group, or that lines in no group need, stays in the repertoire for them)
    const needed = g ? movesLeadingTo(entries, e => !e.groups.length) : new Set();
    for (const e of gone) {
      if (g) run('DELETE FROM repertoire_group_moves WHERE group_id = ? AND move_id = ?', g.id, e.id);
      if (e.groups.length === (g ? 1 : 0) && !needed.has(e.id)) run('DELETE FROM repertoire WHERE id = ?', e.id);
    }
    return { removed: gone.length };
  });
}

/**
 * The repertoire's lines from the initial position, each a list of its rows (move, notes): { lines, truncated } — at
 * most `limit` lines (a transposition ends a line). entries: the moves to follow (a group's, say; default all).
 */
export function repertoireLines(color, limit = 80, entries = repertoire(color)) {
  const byKey = byPosition(entries);
  const lines = [];
  let truncated = false;
  const walk = (pos, path, seen) => {
    if (lines.length >= limit) return void (truncated = true);
    const k = keyOf(pos);
    const here = seen.has(k) ? [] : byKey.get(k) || [];
    if (!here.length) return void (path.length && lines.push(path));
    const next = new Set(seen).add(k);
    for (const e of here) {
      const move = moveFromUci(pos, e.uci);
      if (!move) continue;
      const p = pos.clone();
      p.play(move);
      walk(p, [...path, e], next);
    }
  };
  walk(initialPos(), [], new Set());
  return { lines, truncated };
}

/**
 * Imports every line (variations included) of a PGN into a repertoire, its comments as the moves' notes — into a group
 * (`group`: its id), the group's notes —; a move already there keeps its note (in that group, or outside the groups),
 * or takes this one when it had none.
 */
export function importRepertoirePgn(color, text, { group = null } = {}) {
  checkColor(color);
  const g = group ? repertoireGroup(group) : null;
  if (group && g?.color !== color) throw badRequest('There is no such group.');
  let added = 0;
  const read = new Map(); // "key uci" of every move of the PGN → its note (the first one written)
  tx(() => {
    for (const game of parsePgn(text)) {
      const start = startingPosition(game.headers);
      if (start.isErr) continue;
      const walk = (node, pos) => {
        for (const child of node.children) {
          const move = parseSan(pos, child.data.san);
          if (!move) continue;
          const key = keyOf(pos);
          const uci = uciOf(pos, move);
          const note = pgnNote(child.data);
          const res = run(
            'INSERT OR IGNORE INTO repertoire (color, key, fen, uci, san, comment, due, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)',
            color,
            key,
            fenOf(pos),
            uci,
            makeSan(pos, move),
            now(),
            now(),
          );
          added += res.changes;
          if (!read.get(`${key} ${uci}`)) read.set(`${key} ${uci}`, note);
          const next = pos.clone();
          next.play(move);
          walk(child, next);
        }
      };
      walk(game.moves, start.value);
    }
    if (!read.size) throw badRequest('No moves could be read from that PGN.');
    const moves = repertoire(color).filter(e => read.has(`${e.key} ${e.uci}`));
    if (g) joinGroup(g.id, moves.map(e => e.id));
    for (const e of moves) noteWhereNone(e.id, g?.id || null, read.get(`${e.key} ${e.uci}`));
  });
  return { added, moves: read.size, group: g };
}

// ---------------------------------------------------------------------------------------------
// Repertoire groups: the student's folders of lines ("French", "Against the Sicilian"…). A group's lines start at the
// initial position; a move can be in several groups, and the lines in none are the repertoire's other lines.

function cleanGroupName(name) {
  const n = String(name ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!n) throw badRequest('Give the group a name.');
  if (n.length > 60) throw badRequest('A group’s name can have at most 60 characters.');
  return n;
}

/** The group a request names for the repertoire of `color` (its id), or null for none (0). */
function groupOf(color, id) {
  if (!Number(id)) return null;
  const g = repertoireGroup(id);
  if (g?.color !== color) throw badRequest('There is no such group.');
  return g;
}

export function repertoireGroup(id) {
  return get('SELECT id, color, name FROM repertoire_groups WHERE id = ?', Number(id)) || null;
}

/** A group by its name (any case). */
export function findRepertoireGroup(color, name) {
  return get('SELECT id, color, name FROM repertoire_groups WHERE color = ? AND name = ?', color, String(name ?? '').replace(/\s+/g, ' ').trim()) || null;
}

/** A repertoire's groups by name, each with its numbers: { id, name, moves, studentMoves, due }. */
export function repertoireGroups(color, entries = repertoire(color)) {
  const t = now();
  return all('SELECT id, name FROM repertoire_groups WHERE color = ? ORDER BY name COLLATE NOCASE, id', color).map(g => {
    const moves = entries.filter(e => e.groups.includes(g.id));
    const mine = moves.filter(e => e.fen.split(' ')[1] === color[0]);
    return { id: g.id, name: g.name, moves: moves.length, studentMoves: mine.length, due: mine.filter(e => (e.schedules[g.id].due || 0) <= t).length };
  });
}

/** The moves of the lines in no group: those moves, and the ones (of any group) that lead to them. */
export function otherRepertoireMoves(entries) {
  const ids = movesLeadingTo(entries, e => !e.groups.length);
  return entries.filter(e => ids.has(e.id));
}

export function createRepertoireGroup(color, name) {
  checkColor(color);
  const n = cleanGroupName(name);
  if (findRepertoireGroup(color, n)) throw badRequest(`There is already a group called “${n}”.`);
  const { id } = run('INSERT INTO repertoire_groups (color, name, created_at) VALUES (?, ?, ?)', color, n, now());
  return { id, color, name: n };
}

export function renameRepertoireGroup(id, name) {
  const g = repertoireGroup(id);
  if (!g) throw badRequest('There is no such group.');
  const n = cleanGroupName(name);
  const other = findRepertoireGroup(g.color, n);
  if (other && other.id !== g.id) throw badRequest(`There is already a group called “${n}”.`);
  run('UPDATE repertoire_groups SET name = ? WHERE id = ?', n, g.id);
  return { ...g, name: n };
}

/**
 * Deletes a group. keepLines: its lines stay in the repertoire (in their other groups, or in none — with the group's
 * notes and progress); otherwise the moves only this group had go too — except those the lines in no group need (a
 * deleted French's 1. e4 stays when Sicilian lines in no group begin with it). Returns { removed } (moves).
 */
export function deleteRepertoireGroup(id, { keepLines = false } = {}) {
  const g = repertoireGroup(id);
  if (!g) throw badRequest('There is no such group.');
  return tx(() => {
    const before = repertoire(g.color);
    const only = new Set(before.filter(e => e.groups.length === 1 && e.groups[0] === g.id).map(e => e.id));
    const links = all('SELECT * FROM repertoire_group_moves WHERE group_id = ?', g.id);
    run('DELETE FROM repertoire_groups WHERE id = ?', g.id); // (its moves leave it with it)
    if (keepLines) leftGroup(g, links);
    run('DELETE FROM repertoire_lines WHERE group_id = ?', g.id); // (a new group may get its number)
    if (keepLines || !only.size) return { removed: 0 };
    const stay = movesLeadingTo(before, e => !e.groups.length);
    for (const e of before) if (only.has(e.id) && !stay.has(e.id)) run('DELETE FROM repertoire WHERE id = ?', e.id);
    pruneUnreachable(g.color);
    return { removed: before.length - repertoire(g.color).length };
  });
}

/**
 * Puts a line into a group: its moves from the initial position, and the moves after its last one that are in no group
 * yet ("this line" is what the student plays from there on, too) — never another group's. The moves must be in the
 * repertoire already.
 */
function putInGroup(groupId, color, ucis) {
  const entries = repertoire(color);
  const at = byPosition(entries);
  const ids = new Set();
  const pos = initialPos();
  for (const u of ucis) {
    const e = (at.get(keyOf(pos)) || []).find(x => x.uci === u);
    const move = moveFromUci(pos, u);
    if (!e || !move) break;
    ids.add(e.id);
    pos.play(move);
  }
  const seen = new Set();
  const after = p => {
    const k = keyOf(p);
    if (seen.has(k)) return;
    seen.add(k);
    for (const e of at.get(k) || []) {
      const move = e.groups.length && !e.groups.includes(groupId) ? null : moveFromUci(p, e.uci);
      if (!move) continue;
      ids.add(e.id);
      const next = p.clone();
      next.play(move);
      after(next);
    }
  };
  after(pos);
  joinGroup(groupId, ids);
}

/**
 * Takes a line out of a group: the move, the group's moves after it that no other line of the group reaches, and the
 * moves before it that led only there. They stay in the repertoire (in their other groups, or in none — with the
 * group's notes). Returns { taken } (moves).
 */
export function removeFromRepertoireGroup(id, key, uci) {
  const g = repertoireGroup(id);
  if (!g) throw badRequest('There is no such group.');
  return tx(() => {
    const inGroup = repertoire(g.color).filter(e => e.groups.includes(g.id));
    const target = inGroup.find(e => e.key === key && e.uci === uci);
    if (!target) throw badRequest(`That move is not in the group “${g.name}”.`);
    const at = byPosition(inGroup);
    const afterKey = e => {
      const p = posFromFen(e.fen);
      const move = moveFromUci(p, e.uci);
      if (move) p.play(move);
      return keyOf(p);
    };
    const ends = new Set(inGroup.filter(e => !at.has(afterKey(e))).map(e => e.id)); // the group's lines end there
    const keep = movesLeadingTo(
      inGroup.filter(e => e !== target),
      e => ends.has(e.id),
    );
    const left = inGroup.filter(e => !keep.has(e.id));
    for (const e of left) run('DELETE FROM repertoire_group_moves WHERE group_id = ? AND move_id = ?', g.id, e.id);
    leftGroup(g, left.map(e => ({ move_id: e.id, comment: e.notes[g.id], ...e.schedules[g.id] })));
    return { taken: left.length };
  });
}

/** A move drilled in a group (its id), or in the lines in no group (0): its schedule there. */
export function reviewRepertoireMove(id, grade, group = 0) {
  const g = Number(group) || 0;
  const e = g ? get('SELECT * FROM repertoire_group_moves WHERE group_id = ? AND move_id = ?', g, Number(id)) : get('SELECT * FROM repertoire WHERE id = ?', Number(id));
  if (!e) throw new Error('Unknown repertoire move');
  const s = schedule(e, grade);
  const values = SCHEDULE.map(c => s[c]);
  const set = SCHEDULE.map(c => `${c} = ?`).join(', ');
  if (g) run(`UPDATE repertoire_group_moves SET ${set} WHERE group_id = ? AND move_id = ?`, ...values, g, e.move_id);
  else run(`UPDATE repertoire SET ${set} WHERE id = ?`, ...values, e.id);
  return s;
}

export function repertoireStats(color) {
  const rows = repertoire(color);
  const mine = rows.filter(r => r.fen.split(' ')[1] === color[0]);
  return { moves: rows.length, studentMoves: mine.length, due: mine.filter(r => (r.groups.length ? Object.values(r.schedules) : [r]).some(s => (s.due || 0) <= now())).length };
}

// ---------------------------------------------------------------------------------------------
// How far a repertoire's lines are learned (Openings → Learn; which lines there are: js/learn.js)

const DRILLS_TO_LEARN = 2;
const LINE = /^[a-h][1-8][a-h][1-8][qrbn]?(?: [a-h][1-8][a-h][1-8][qrbn]?)*$/;
const validLine = line => typeof line === 'string' && line.length <= 4000 && LINE.test(line);

/** { group id (0: no group): { line (its moves, uci): { shown, drilled, learned } } } of a repertoire. */
export function repertoireProgress(color) {
  const out = { 0: {} };
  for (const r of all('SELECT * FROM repertoire_lines WHERE color = ?', color)) (out[r.group_id] ||= {})[r.line] = { shown: r.shown, drilled: r.drilled, learned: r.learned_at !== null };
  return out;
}

/**
 * A line gone through in Learn (event 'shown') or drilled right in an in-between ('drilled'): once it has been gone
 * through and drilled right twice, it is learned — in that group (its id; 0: no group). Returns { shown, drilled,
 * learned, justLearned }.
 */
export function recordLineProgress(color, line, event, group = 0) {
  if (color !== 'white' && color !== 'black') throw badRequest('color must be white or black');
  if (!validLine(line)) throw badRequest('Invalid line');
  if (event !== 'shown' && event !== 'drilled') throw badRequest('Unknown event');
  const here = [color, groupOf(color, group)?.id || 0, line];
  return tx(() => {
    run('INSERT OR IGNORE INTO repertoire_lines (color, group_id, line) VALUES (?, ?, ?)', ...here);
    const before = get('SELECT learned_at FROM repertoire_lines WHERE color = ? AND group_id = ? AND line = ?', ...here);
    if (before.learned_at === null) run(`UPDATE repertoire_lines SET ${event} = ${event} + 1 WHERE color = ? AND group_id = ? AND line = ?`, ...here);
    const r = get('SELECT shown, drilled, learned_at FROM repertoire_lines WHERE color = ? AND group_id = ? AND line = ?', ...here);
    const justLearned = r.learned_at === null && r.shown >= 1 && r.drilled >= DRILLS_TO_LEARN;
    if (justLearned) run('UPDATE repertoire_lines SET learned_at = ? WHERE color = ? AND group_id = ? AND line = ?', now(), ...here);
    return { shown: r.shown, drilled: r.drilled, learned: justLearned || r.learned_at !== null, justLearned };
  });
}

/**
 * Lines of a group (its id; 0: in no group) to learn again from the start (Openings → ↺): each of `lines` back to
 * nothing done — a row of its own, not deleted: a line with no row whose moves were all drilled counts as learned
 * (learn.js learningLines) —, and the drill schedule of the repertoire's `moves` (ids, of `color`) started again, as a
 * move just added has it. Which lines and moves: learn.js resetOf. Returns how many: { lines, moves }.
 */
export function resetLineProgress(color, lines, moves = [], group = 0) {
  checkColor(color);
  const g = groupOf(color, group)?.id || 0;
  if (!Array.isArray(lines) || !Array.isArray(moves) || lines.length > 20000 || moves.length > 50000) throw badRequest('Invalid lines');
  if (!lines.every(validLine)) throw badRequest('Invalid line');
  const ids = new Set(moves.map(Number));
  if (![...ids].every(id => Number.isInteger(id) && id > 0)) throw badRequest('Invalid moves');
  return tx(() => {
    const unique = new Set(lines);
    for (const line of unique) run('INSERT INTO repertoire_lines (color, group_id, line) VALUES (?, ?, ?) ON CONFLICT (color, group_id, line) DO UPDATE SET shown = 0, drilled = 0, learned_at = NULL', color, g, line);
    const t = now();
    let n = 0;
    const fresh = 'interval = 0, ease = 2.5, reps = 0, lapses = 0, due = ?';
    for (const id of ids)
      n += (g ? run(`UPDATE repertoire_group_moves SET ${fresh} WHERE move_id = ? AND group_id = ?`, t, id, g) : run(`UPDATE repertoire SET ${fresh} WHERE id = ? AND color = ?`, t, id, color)).changes;
    return { lines: unique.size, moves: n };
  });
}

// ---------------------------------------------------------------------------------------------
// Exercises

export function listExercises({ dueOnly = false } = {}) {
  const rows = all(`SELECT * FROM exercises ${dueOnly ? 'WHERE due IS NULL OR due <= ?' : ''} ORDER BY due IS NOT NULL, due, id`, ...(dueOnly ? [now()] : []));
  return rows.map(r => ({ ...r, solution: json(r.solution, {}), themes: json(r.themes, []), data: json(r.data, null) }));
}

export function deleteExercise(id) {
  run('DELETE FROM exercises WHERE id = ?', Number(id));
}

export function reviewExercise(id, grade) {
  const e = get('SELECT * FROM exercises WHERE id = ?', Number(id));
  if (!e) throw new Error('Unknown exercise');
  const s = schedule(e, grade);
  run('UPDATE exercises SET interval = ?, ease = ?, reps = ?, lapses = ?, due = ? WHERE id = ?', s.interval, s.ease, s.reps, s.lapses, s.due, e.id);
  return s;
}

/** Checks an answer: the solution move, or any move that keeps (almost) all of the advantage. */
export async function checkExercise(id, uci) {
  const e = get('SELECT * FROM exercises WHERE id = ?', Number(id));
  if (!e) throw new Error('Unknown exercise');
  const sol = json(e.solution, {});
  const pos = posFromFen(e.fen);
  const move = moveFromUci(pos, uci);
  if (!move) return { correct: false, illegal: true };
  const played = uciOf(pos, move);
  if (played === sol.ucis?.[0]) return { correct: true, exact: true, san: makeSan(pos, move), solution: sol };
  const m = await evaluateMove(e.fen, played, { depth: 18 });
  const correct = m.chanceLoss <= 0.03 && !['inaccuracy', 'mistake', 'blunder'].includes(m.classification);
  return { correct, exact: false, san: m.san, solution: sol, evaluation: { classification: m.classification, reply: m.reply, best: m.best } };
}

/**
 * Turns the student's worst analysed moments into puzzles. A position qualifies when the best move is
 * clearly better than the second best (a single good answer), checked with a MultiPV search.
 */
export async function generateExercises({ names, gameIds, max = 20, onProgress }) {
  const st = playerStats({ names, gameIds });
  const candidates = st.critical.filter(c => c.judgement !== 'inaccuracy' && c.best && c.fen);
  let created = 0;
  let checked = 0;
  const seen = new Set();
  const todo = candidates.filter(c => !seen.has(c.fen) && seen.add(c.fen) && !get('SELECT id FROM exercises WHERE fen = ?', c.fen));
  // (four at a time: the agent engine and its helpers check them side by side)
  for (let i = 0; i < todo.length && created < max; i += 4) {
    const batch = todo.slice(i, i + 4);
    const evs = await Promise.all(batch.map(c => evaluate(c.fen, { depth: 18, multipv: 2 })));
    for (const [k, c] of batch.entries()) {
      if (created >= max) break;
      checked++;
      onProgress?.({ checked, created });
      const [l1, l2] = evs[k].lines;
      if (!l1?.pv?.length) continue;
      const pos = posFromFen(c.fen);
      const sign = pos.turn === 'white' ? 1 : -1;
      const gap = l2 ? (sign * (winningChances(l1.score) - winningChances(l2.score))) / 2 : 1;
      if (gap < 0.12) continue;
      const pv = l1.pv.slice(0, 5);
      const sans = l1.san.slice(0, 5);
      const side = pos.turn === 'white' ? 'White' : 'Black';
      const goal = l1.score.mate !== undefined && l1.score.mate * sign > 0 ? 'and mate' : winningChances(l1.score) * sign > 0.5 ? 'and win' : 'and find the best move';
      run(
        `INSERT OR IGNORE INTO exercises (fen, solution, prompt, themes, source, game_id, ply, data, due, created_at) VALUES (?, ?, ?, ?, 'mistake', ?, ?, ?, ?, ?)`,
        c.fen,
        JSON.stringify({ ucis: pv, sans }),
        `${side} to move ${goal}. (In the game you played ${c.san}.)`,
        JSON.stringify(c.motifs.filter(t => t !== 'positional')),
        c.gameId,
        c.ply,
        JSON.stringify({ played: c.san, judgement: c.judgement, game: c.game, phase: c.phase }),
        now(),
        now(),
      );
      created++;
    }
  }
  return { created, checked };
}
