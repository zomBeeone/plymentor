// The tools the coach (Claude Code, Codex or Antigravity CLI) can call through the "plymentor" MCP server.
// Definitions live here because both sides need them: the coach host (desktop/host.js) lists them to the coach, the
// window runs them.
// - Most tools run in the window (Stockfish, Maia, chess logic, the student's games — app/js/backend/coach/tools.js).
// - BOOK_TOOLS run in the window's own thread (app/js/books/coach.js): only it can read a PDF or an EPUB.
// - HOST_TOOLS run in the coach host itself: the coach's notes about the student (a file on the student's computer) and
//   the game database the student added (a Scid 5 database, kept by the main process).
// `readOnly` becomes the MCP readOnlyHint annotation.
import { MOTIF_LABELS } from './motifs.js';

const fenProp = { type: 'string', description: 'Full FEN of the position (6 fields).' };
// Maia's ratings: those of the Lichess games it learnt from
const maiaRatingProp = description => ({ type: 'integer', minimum: 600, maximum: 2600, description });
const bookProp = { type: 'string', description: 'The book: its id from list_books, or words of its title. Left out: the book the student opened last.' };

/**
 * The app's screens (the tabs at the top) for switch_screen: the window's route (view), the tabs inside a screen, and
 * whether the coach panel is on it (where the student reads the coach).
 */
export const SCREENS = {
  board: { view: 'analysis', label: 'Board', tabs: ['moves', 'explorer', 'game'], coach: true },
  openings: { view: 'openings', label: 'Openings', tabs: ['coach', 'repertoire'], defaultTab: 'coach', coach: true },
  games: { view: 'games', label: 'Games', tabs: [], coach: false },
  reports: { view: 'reports', label: 'Reports', tabs: [], coach: true },
  train: { view: 'train', label: 'Train', tabs: ['exercises', 'lessons'], coach: true },
  settings: { view: 'settings', label: 'Settings', tabs: [], coach: false },
};

/** The student's live Stockfish and Maia switches (engine.js, maia.js), each a screen's, as the coach's tools name them. */
export const ENGINE_LABELS = { board: 'Board', openings: 'Openings', books: 'Book reader' };

export const TOOL_DEFS = [
  {
    name: 'get_board_state',
    readOnly: true,
    description:
      "What the student sees in the app right now: the active screen, the loaded game, the moves played, the current position (FEN, ASCII board, pieces), whether their live Stockfish analysis and their live Maia (the moves human players choose) are on (with what they show when they are) and the judgement of the last move. Call it before talking about \"this position\" or \"my move\" — the student may have moved since you last looked; its answer then begins with what changed (the moves played since, a step back, another line). The position it gives is the one to talk about, never one you saw earlier.",
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'analyze_position',
    readOnly: true,
    description:
      "Run Stockfish on a position and return the evaluation (White's point of view) and the best lines in SAN with move numbers. Call this before stating any concrete line or evaluation that is not already in the board context, to find the best moves, or to compare candidate plans.",
    input_schema: {
      type: 'object',
      properties: {
        fen: fenProp,
        multipv: { type: 'integer', minimum: 1, maximum: 5, description: 'Number of best lines (default 3).' },
        depth: { type: 'integer', minimum: 8, maximum: 28, description: 'Search depth (default 20). Higher is slower.' },
      },
      required: ['fen'],
      additionalProperties: false,
    },
  },
  {
    name: 'evaluate_move',
    readOnly: true,
    description:
      "Judge one move in a position: classification (great/best/excellent/good/inaccuracy/mistake/blunder, lichess thresholds), evaluation before and after, the engine's better move with its line, and the best reply (refutation) after the move. Use it to explain why a move is good or bad.",
    input_schema: {
      type: 'object',
      properties: { fen: fenProp, move: { type: 'string', description: 'The move in SAN (e.g. "Nf3", "O-O") or UCI (e.g. "g1f3").' } },
      required: ['fen', 'move'],
      additionalProperties: false,
    },
  },
  {
    name: 'maia_moves',
    readOnly: true,
    description:
      "Ask Maia — Maia 3, a neural network of the University of Toronto trained on millions of Lichess games to play like people of a given rating — which moves players of that rating choose in a position, with how often each is chosen, and how such players' games go on from there (win/draw/loss for the side to move). It predicts what people play, not what is best: check its moves with analyze_position or evaluate_move. Use it to see a position through the student's eyes: the natural move at their level, the tempting mistake most of them make (and so what to warn them about), whether a trap works at a level, why a good move is hard to find (few players see it), what their opponents will most likely reply in their openings, or how a choice changes with the rating (several ratings at once, e.g. 1100, 1500 and 1900). Ratings are Lichess ratings, 600–2600.",
    input_schema: {
      type: 'object',
      properties: {
        fen: fenProp,
        ratings: {
          type: 'array',
          items: maiaRatingProp('A rating of the player to move.'),
          minItems: 1,
          maxItems: 6,
          description: "The ratings (Lichess) of the player to move, e.g. [1500], or [1100, 1500, 1900] to compare levels. Default: the student's rating (from their settings), else 1500.",
        },
        opponent_rating: maiaRatingProp("The rating of the opponent (the side not to move). Default: the same as each rating."),
        moves: { type: 'integer', minimum: 1, maximum: 10, description: 'How many of the most likely moves to list per rating (default 5).' },
      },
      required: ['fen'],
      additionalProperties: false,
    },
  },
  {
    name: 'play_moves',
    readOnly: true,
    description:
      'Play a sequence of moves from a position and get the FEN after each move (with check/mate flags). Use it to verify that a line is legal before you show it, and to obtain exact FENs for diagrams. Stops at the first illegal move and lists the legal moves there.',
    input_schema: {
      type: 'object',
      properties: {
        fen: { type: 'string', description: 'Starting FEN; use "startpos" for the initial position.' },
        moves: { type: 'array', items: { type: 'string' }, maxItems: 60, description: 'Moves in SAN or UCI, in order.' },
      },
      required: ['fen', 'moves'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_position_features',
    readOnly: true,
    description:
      'Static description of a position: ASCII board, piece lists, material balance, pawn structure (isolated/doubled/backward/passed pawns, islands), open files, king safety, development, rook activity, mobility, centre, pieces en prise (static exchange evaluation), pins, multi-target attacks, available checks and captures. Use it to ground strategic explanations.',
    input_schema: { type: 'object', properties: { fen: fenProp }, required: ['fen'], additionalProperties: false },
  },
  {
    name: 'opening_info',
    readOnly: true,
    description:
      "Opening information for a position: its name and ECO code (lichess open database, transpositions recognised), named book continuations, how the student's own games went from here, and — if the student configured a Lichess token — Masters database statistics with top games.",
    input_schema: { type: 'object', properties: { fen: fenProp }, required: ['fen'], additionalProperties: false },
  },
  {
    name: 'database_explorer',
    readOnly: true,
    description:
      "Practice from the student's game database (a Scid 5 database they added in Openings → Explorer → Database, often millions of master and over-the-board games): for a position, the moves played there with the number of games, the results (White/draw/Black), the average rating and the year last played, and the strongest games that reached it (with ids for get_database_game). Its opening index covers positions reached in at least 10 games within the first 20 moves; give `moves` (the line from the initial position) to follow a rarer or deeper line through the games themselves.",
    input_schema: {
      type: 'object',
      properties: {
        fen: fenProp,
        moves: { type: 'array', items: { type: 'string' }, maxItems: 200, description: 'Optional: the moves from the initial position to this one, in SAN or UCI.' },
      },
      required: ['fen'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_database_game',
    readOnly: true,
    description: "One game of the student's game database by its id (from database_explorer): players, ratings, event, date, result and all the moves as PGN.",
    input_schema: { type: 'object', properties: { game_id: { type: 'integer', minimum: 0 } }, required: ['game_id'], additionalProperties: false },
  },
  {
    name: 'search_openings',
    readOnly: true,
    description: 'Find openings by name or ECO code (e.g. "Caro-Kann Advance", "B90", "Queen\'s Gambit Declined"). Returns name, ECO, moves and the final FEN.',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 30 } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_games',
    readOnly: true,
    description:
      "Search the student's imported games. By default only games played by the student (their configured usernames) are returned. Each result shows the game id, players, result, date, opening and engine accuracy if analysed.",
    input_schema: {
      type: 'object',
      properties: {
        player: { type: 'string', description: 'Player name to filter by (default: the student).' },
        color: { type: 'string', enum: ['white', 'black', 'any'] },
        result: { type: 'string', enum: ['win', 'loss', 'draw', 'any'], description: "Result from the player's point of view." },
        opening: { type: 'string', description: 'Opening name or ECO prefix.' },
        analyzed_only: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_game',
    readOnly: true,
    description:
      'Full moves of one imported game with engine evaluations and judgements (if analysed), the critical moments with FENs, phase boundaries and clock times. Use it to review a game or to cite a moment precisely.',
    input_schema: {
      type: 'object',
      properties: { game_id: { type: 'integer' }, from_ply: { type: 'integer', minimum: 0 }, to_ply: { type: 'integer', minimum: 1 } },
      required: ['game_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_mistakes',
    readOnly: true,
    description:
      "List the student's errors from their analysed games, worst first, with the position (FEN before the move), the move played, the better move and line, the phase and pattern tags (" +
      Object.keys(MOTIF_LABELS).join(', ') +
      '). Filter to find examples for a theme.',
    input_schema: {
      type: 'object',
      properties: {
        game_ids: { type: 'array', items: { type: 'integer' }, maxItems: 500, description: 'Restrict to these games (default: all analysed games of the student).' },
        phase: { type: 'string', enum: ['opening', 'middlegame', 'endgame', 'any'] },
        motif: { type: 'string', description: 'Pattern tag to filter by.' },
        min_judgement: { type: 'string', enum: ['inaccuracy', 'mistake', 'blunder'] },
        include_missed_punishments: { type: 'boolean', description: 'Also list moments where the opponent erred and the student failed to punish it.' },
        limit: { type: 'integer', minimum: 1, maximum: 40 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_player_stats',
    readOnly: true,
    description:
      'Aggregate statistics of the student over analysed games: results, accuracy, errors per phase, tactical awareness, conversion, resourcefulness, clock usage, openings by colour, error patterns, accuracy by piece, and the worst moments.',
    input_schema: {
      type: 'object',
      properties: { game_ids: { type: 'array', items: { type: 'integer' }, maxItems: 1000 } },
      additionalProperties: false,
    },
  },
  {
    name: 'get_account_profile',
    readOnly: true,
    description:
      "Read the student's connected public chess accounts (Lichess and/or Chess.com) saved in Settings: normalized usernames, current/best ratings by time control, Lichess rating history summary (or note when Chess.com lacks a historical endpoint), and when the data was last refreshed. Read-only; use search_games, get_game, set_board, or start_training_game for games and training.",
    input_schema: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['lichess', 'chesscom', 'all'], description: 'Which connected account to inspect (default "all").' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'analyze_games',
    description:
      "Runs Stockfish over the student's imported games — the same batch analysis as the Games screen: an evaluation of every position, the judgement of every move and each side's accuracy, which get_game, find_mistakes, get_player_stats and reports use. Without game_ids it takes the student's newest games that are not analysed yet. Waits up to wait_seconds for the result (the student sees the progress in the app) and then lists the analysed games; a bigger batch keeps running after that — check it with get_analysis_status. One analysis runs at a time; it takes a few seconds per game and keeps the computer's processor busy, so tell the student before analysing more than about 20 games.",
    input_schema: {
      type: 'object',
      properties: {
        game_ids: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 200, description: 'The games to analyse (ids from search_games).' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: "Without game_ids: how many of the student's newest unanalysed games (default 10)." },
        depth: { type: 'string', enum: ['fast', 'standard', 'deep'], description: "Stockfish's effort per position: fast 150k, standard 400k, deep 1.2M nodes (default: the student's setting)." },
        reanalyse: { type: 'boolean', description: 'Analyse games again that are already analysed at this depth (default false: they are skipped).' },
        wait_seconds: { type: 'integer', minimum: 0, maximum: 240, description: 'How long to wait for the result (default 240; 0 starts it and returns at once).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_analysis_status',
    readOnly: true,
    description:
      'Progress or result of a Stockfish analysis of games (started with analyze_games, or by the student on the Games screen): games done, time left, and once finished the analysed games with their accuracy. Can wait for it to finish.',
    input_schema: {
      type: 'object',
      properties: {
        job_id: { type: 'integer', description: 'The analysis (default: the latest one).' },
        wait_seconds: { type: 'integer', minimum: 0, maximum: 240, description: 'Wait up to this long for it to finish (default 0).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'set_board',
    description:
      "Show a position on the student's board (on the screen they are on: the analysis board, the Openings board or a lesson), optionally with a line they can step through, arrows and highlighted squares. To show an opening or a position from one, give moves_from_start — the moves from the initial position — instead of (or with) fen: the board plays them out move by move, so the student sees the opening unfold and can step back through it and branch off into other lines. Set ask_move to true to ask the student to find a move there: their move will arrive as their next message, so end your turn after asking. To play a move on the position the student sees, use make_move instead.",
    input_schema: {
      type: 'object',
      properties: {
        fen: { type: 'string', description: 'Full FEN of the position (6 fields). Can be left out when moves_from_start is given.' },
        moves_from_start: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 200,
          description: "The moves from the initial position that lead to the position (SAN or UCI), e.g. an opening's move order.",
        },
        moves: { type: 'array', items: { type: 'string' }, maxItems: 40, description: 'Optional line from the position (SAN) the student can step through.' },
        arrows: { type: 'array', items: { type: 'string' }, maxItems: 12, description: 'Arrows like "e2e4 g" (colour g/r/b/y, optional).' },
        highlights: { type: 'array', items: { type: 'string' }, maxItems: 16, description: 'Squares to highlight, e.g. "d5".' },
        caption: { type: 'string' },
        orientation: { type: 'string', enum: ['white', 'black'] },
        ask_move: { type: 'boolean' },
        new_position: {
          type: 'boolean',
          description: "true for a position of your own that is not the student's position after a move (a fen a few squares off theirs is otherwise refused as a slip).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'make_move',
    description:
      "Play your move (or a few moves) on the student's board, from the position they see: your reply when you play a game, an exercise or a lesson position out with them. The app checks the moves there, adds them to the board's moves and keeps the board on the student's side. Use it for every move you make on their board, instead of writing the position's FEN. Set ask_move to true when the student answers with a move: it arrives as their next message, so end your turn after.",
    input_schema: {
      type: 'object',
      properties: {
        moves: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20, description: 'The moves in order, SAN or UCI, e.g. ["Nh6"].' },
        arrows: { type: 'array', items: { type: 'string' }, maxItems: 12, description: 'Arrows like "e2e4 g" (colour g/r/b/y, optional).' },
        highlights: { type: 'array', items: { type: 'string' }, maxItems: 16, description: 'Squares to highlight, e.g. "d5".' },
        caption: { type: 'string' },
        ask_move: { type: 'boolean' },
      },
      required: ['moves'],
      additionalProperties: false,
    },
  },
  {
    name: 'switch_screen',
    description:
      "Switch the app to another screen — the tabs at the top: board (the analysis board), openings (the opening explorer, the repertoire and the opening coach), games (the student's games), reports, train (exercises and lessons) or settings — and optionally to a tab inside it: on board moves, explorer or game; on openings coach (the default: your panel next to the board) or repertoire; on train exercises or lessons. Use it to take the student where you want to work with them, e.g. to the Openings screen before you show an opening there with set_board. The student reads your messages only on screens with the coach panel: board, openings (coach tab), reports and train.",
    input_schema: {
      type: 'object',
      properties: {
        screen: { type: 'string', enum: Object.keys(SCREENS) },
        tab: { type: 'string', enum: [...new Set(Object.values(SCREENS).flatMap(s => s.tabs))] },
      },
      required: ['screen'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_engine',
    description:
      "Switch the student's live Stockfish analysis on or off: the evaluation bar, the engine lines and the best-move arrow they see on the Board, on the Openings screen and on the Book reader's board (each screen has its own switch; get_board_state says whether it is on) — or, with engine \"maia\", their live Maia: under Stockfish's lines, the moves players of a rating choose in the position on the board, with their share, and orange arrows on the board for the likeliest (its own switch on each of those screens; rating sets the rating it shows, on all of them). Both can be on at once. Without screen: the screen the student is on — on a screen without live analysis, the Board's and the Openings screen's. Stockfish's lines and arrow give the best move away, and Maia's the move most players would choose: when you ask the student to find a move (set_board with ask_move, a quiz) while one is on, switch it off first and back on once they have answered. Switch them when they ask, too. It only changes what the student sees: your own Stockfish and Maia tools always work.",
    input_schema: {
      type: 'object',
      properties: {
        on: { type: 'boolean', description: 'true switches it on, false off.' },
        engine: { type: 'string', enum: ['stockfish', 'maia'], description: 'Which: Stockfish (the default) or Maia.' },
        rating: maiaRatingProp('With engine "maia": the rating (Lichess) whose moves Maia shows the student (default: the one they chose).'),
        screen: {
          type: 'string',
          enum: ['board', 'openings', 'books', 'both'],
          description: "Which switch: the Board screen's, the Openings screen's, the Book reader's, or both the Board's and the Openings screen's (default: the screen the student is on).",
        },
      },
      required: ['on'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_exercise',
    description:
      'Save a "find the best move" exercise to the student\'s training deck (spaced repetition). Use positions from their own games where they went wrong, with the engine\'s best move as the solution. Verify the solution with evaluate_move or analyze_position first.',
    input_schema: {
      type: 'object',
      properties: {
        fen: fenProp,
        solution: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 9, description: 'Solution line in SAN, starting with the move the student must find.' },
        prompt: { type: 'string', description: 'Short task text, e.g. "White to move and win material".' },
        themes: { type: 'array', items: { type: 'string' }, maxItems: 6 },
        game_id: { type: 'integer' },
        ply: { type: 'integer' },
      },
      required: ['fen', 'solution', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_repertoire',
    readOnly: true,
    description:
      "The student's White or Black opening repertoire (the tree they drill in Openings → Repertoire): its groups — the student's folders of lines, e.g. \"French\", each drilled on its own or with the rest —, every line from the initial position (group by group, then the lines in no group) with the notes on its moves — each group is separate: its own lines, notes and learning progress, also for a move two groups have —, and how many of their moves are due for review. Read it before you suggest changes to it.",
    input_schema: {
      type: 'object',
      properties: {
        color: { type: 'string', enum: ['white', 'black'], description: 'Which repertoire (the side the student plays).' },
        group: { type: 'string', description: 'Only the lines of this group (its name).' },
      },
      required: ['color'],
      additionalProperties: false,
    },
  },
  {
    name: 'add_to_repertoire',
    description:
      "Add an opening line to the student's repertoire (their White or Black repertoire tree) so they can drill it. The line is given in SAN from the initial position. With group, the line — and the student's lines in no group that go on from its last move — goes into that group of the student's (made when there is none of that name): keep an opening's lines together, e.g. in \"French\". A line already in the repertoire is put into a group the same way. Only use it when the student wants the line.",
    input_schema: {
      type: 'object',
      properties: {
        color: { type: 'string', enum: ['white', 'black'], description: 'Which repertoire (the side the student plays).' },
        moves: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 40 },
        comment: { type: 'string', description: "A note on the line's last move, which the student reads as they learn and drill it: the group's own note with group (each group has its own notes), else the move's note in no group. A note already there stays." },
        group: { type: 'string', description: 'The group it goes into, by name (e.g. "French"); made when the student has none of that name.' },
      },
      required: ['color', 'moves'],
      additionalProperties: false,
    },
  },
  {
    name: 'remove_from_repertoire',
    description:
      'Remove a move from the student\'s White or Black repertoire, with everything that follows it (the moves no other line leads to). Give the line from the initial position up to and including the move to remove, in SAN: ["e4", "e5", "f4"] removes 2. f4 and its continuations, ["e4"] the whole 1. e4 part. Each group is separate: with group, only that group loses it, and the other groups and the lines in no group keep theirs; without, it goes from the lines in no group (or from the only group that has it). Only use it when the student wants it.',
    input_schema: {
      type: 'object',
      properties: {
        color: { type: 'string', enum: ['white', 'black'], description: 'Which repertoire.' },
        moves: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 40, description: 'The line from the initial position; its last move is removed.' },
        group: { type: 'string', description: 'The group to remove it from (its name).' },
      },
      required: ['color', 'moves'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_repertoire_group',
    description:
      "Make, rename or delete a group of the student's White or Black repertoire (their folders of lines, e.g. \"French\"). Each group is separate: deleting one deletes its lines, never another group's, unless keep_lines is true: then they stay in the repertoire, in no group. Lines go into a group with add_to_repertoire. Only use it when the student wants it.",
    input_schema: {
      type: 'object',
      properties: {
        color: { type: 'string', enum: ['white', 'black'], description: 'Which repertoire.' },
        action: { type: 'string', enum: ['create', 'rename', 'delete'] },
        group: { type: 'string', description: "The group's name (to create: the new group's)." },
        new_name: { type: 'string', description: 'To rename: its new name.' },
        keep_lines: { type: 'boolean', description: 'To delete: keep its lines in the repertoire, in no group (default false).' },
      },
      required: ['color', 'action', 'group'],
      additionalProperties: false,
    },
  },
  {
    name: 'start_training_game',
    description:
      "Make the student play it out against Stockfish or against Maia: starts a training game on their Board screen (the app goes there) — a whole game from the initial position, an opening from its moves, or any position: an endgame to win or to hold, a middlegame plan to carry out, a defence to find. Stockfish plays at one of its strengths (level); Maia (opponent \"maia\") plays like a person of the rating you choose — the moves players of that rating choose, their typical mistakes too —, the most natural sparring partner for practising against people of a level, e.g. the student's own or a little above. Their moves are judged by Stockfish as they play, the engines' analysis stays hidden, and a game in progress is paused (they can go back to it). You are asked to comment on their mistakes (or on every move, or on none — comments), and you get a message with the result when the game ends: review it then. Use it when playing a position out teaches more than talking about it, and tell the student what to aim for (goal).",
    input_schema: {
      type: 'object',
      properties: {
        fen: { type: 'string', description: 'The starting position (full FEN, 6 fields). Leave out, with moves_from_start, for the initial position.' },
        moves_from_start: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 200,
          description: 'Or the moves from the initial position that lead to the starting position (SAN or UCI), e.g. an opening line to play on from.',
        },
        color: { type: 'string', enum: ['white', 'black'], description: "The student's side (default: the side to move)." },
        opponent: { type: 'string', enum: ['stockfish', 'maia'], description: 'Who the student plays against: Stockfish (the default) or Maia, which plays like a person of a rating.' },
        rating: maiaRatingProp("With opponent \"maia\": the rating (Lichess) Maia plays at (default: the one the student last chose for a game against it, else their own rating, else 1500)."),
        level: {
          type: 'integer',
          minimum: 1,
          maximum: 11,
          description:
            "With Stockfish: its strength, 1 Beginner, 2 Novice, 3 Casual (~1300), 4 Club 1500, 5 Club 1700, 6 Strong 1900, 7 Expert 2100, 8 Master 2300, 9 IM 2500, 10 Super GM 2800, 11 Full strength (default: the strength the student last chose for a game).",
        },
        comments: {
          type: 'string',
          enum: ['mistakes', 'all', 'off'],
          description: "Which of the student's moves you are asked to comment on while they play: their mistakes (default), every move, or none (you review the game at the end).",
        },
        goal: { type: 'string', description: 'What the student should aim for, shown under the board during the game, e.g. "Win with the extra pawn" or "Hold the draw".' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'open_game',
    description: "Open one of the student's imported games on the analysis board at a given moment, so you can go through it together.",
    input_schema: {
      type: 'object',
      properties: {
        game_id: { type: 'integer' },
        ply: { type: 'integer', minimum: 0, description: 'Half-moves played before the position to show (0 = the start).' },
      },
      required: ['game_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_report',
    description:
      "Add a new report to the Reports screen, where the student can read it any time: the statistics over the student's analysed games — results, accuracy, phases, tactical awareness, conversion, clock use, openings, error patterns and their costliest moments — over all of them, or over the games you choose (e.g. their last 20, one opening or one time control; analyse games that are not analysed yet with analyze_games first). Give it a title that says what it covers, and your written report as markdown (as in save_report) — or save that later with save_report. Returns the report's id and its statistics; the Reports screen shows the new report (switch_screen takes the student there).",
    input_schema: {
      type: 'object',
      properties: {
        game_ids: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 1000, description: "The games it covers (ids from search_games); only the student's analysed games count. Default: all of them." },
        title: { type: 'string', description: 'Its title on the Reports screen, e.g. "My last 20 blitz games" (default: the username and the number of games).' },
        markdown: { type: 'string', description: 'Your written report (Markdown, as in save_report), when it is ready.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_report',
    readOnly: true,
    description:
      "Read a report from the Reports screen: the statistics computed over the student's analysed games (results, accuracy, phases, tactical awareness, conversion, clock use, openings, error patterns), their costliest moments with FENs, and your saved written report if there is one. Without report_id: the newest report.",
    input_schema: { type: 'object', properties: { report_id: { type: 'integer' } }, additionalProperties: false },
  },
  {
    name: 'save_report',
    description:
      'Save your written training report (Markdown) to a report on the Reports screen — one the student made there or one you added with create_report —, where the student can read it any time; replaces the earlier text. There, fenced code blocks with the language `board` (lines "fen: …", optional "arrows: e2e4 g, g8f6 r", "caption: …") are drawn as boards, and [text](game:ID@PLY) links open a game at a moment.',
    input_schema: {
      type: 'object',
      properties: { report_id: { type: 'integer' }, markdown: { type: 'string' } },
      required: ['report_id', 'markdown'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_books',
    readOnly: true,
    description: "The chess books the student added to the app's Book reader (PDF or EPUB): id, title, author, length, and how far they have read. With `book`, also that book's table of contents.",
    input_schema: { type: 'object', properties: { book: bookProp }, additionalProperties: false },
  },
  {
    name: 'read_book',
    readOnly: true,
    description:
      "Reads pages of one of the student's books, as the Book reader has them: the text, the moves in plain notation wherever the app could follow them, and each diagram at its place as a FEN to show with set_board. A scanned page the app has not read yet is read now, which can take a minute or two.",
    input_schema: {
      type: 'object',
      properties: {
        book: bookProp,
        page: { type: 'integer', minimum: 1, description: "The page as the Book reader numbers it (the PDF's own count: the number printed on a page can differ); in an EPUB, the chapter. Left out: where the student is in the book." },
        pages: { type: 'integer', minimum: 1, maximum: 10, description: 'How many pages from there (default 1).' },
        part: { type: 'integer', minimum: 1, description: 'A long chapter comes in parts: which one (default 1).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_books',
    readOnly: true,
    description: "Finds words in the student's books — in all of them or in one (`book`) — and answers with the pages and a snippet of each, the best first, to read with read_book. The answer says what could not be searched (a scanned page is searched once the app has read it).",
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The words to find together on a page (isolated queen pawn), or a "phrase in quotes".' },
        book: { type: 'string', description: 'One book: its id from list_books, or words of its title. Left out: all their books.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'speak',
    readOnly: true,
    description:
      "Say something out loud to the student in the app's natural voice. Only while the student has your voice switched on, and not while the chat view is on (there the app reads your coach_reply aloud itself): end each reply with a speak call that says the whole reply the way you would say it to them in person, however long — the app reads it like an audiobook (the student can pause it, skip and choose where to listen from), plays each move it says on the student's board, from the position on it, and draws the marks in the text ([arrow c3d5], [piece g7], [square d5 red]) on the board while it reads there. A long reply may be said in parts, one speak call after each: they are read one after the other, each going on from where the one before left the board.",
    input_schema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description:
            'What to say — all of the reply, as long as it is: plain sentences (a heading or list item may stand on a line of its own), moves in standard notation, each line from its move number as on the board (14...Nd7 15. f4, Bxe5+, O-O: the app says them in words and plays them on the board), evaluations in words; no tables, ASCII boards, FENs, code, links or emojis. Marks where the words they go with are draw on the board, neither shown nor said: [arrow c3d5] (several: [arrows c3d5 f3e5]), [piece g7] (circled), [square d5] (coloured), a colour if you like (green, red, blue, yellow); each stays until a later sentence draws its own, the board plays a move, the paragraph ends, or [clear].',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'coach_reply',
    readOnly: true,
    description:
      "Your reply to the student in the app's chat view, as Markdown — only while the chat view is on (your instructions and the app say so): then every reply goes here, once and whole, and not into the terminal as well. While it is off, never call this.",
    input_schema: {
      type: 'object',
      properties: {
        markdown: {
          type: 'string',
          description: 'Your complete reply in Markdown. Supports ```board diagrams and game:ID@PLY, lesson:topic, and fen:... links.',
        },
      },
      required: ['markdown'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_player_memory',
    readOnly: true,
    description: 'Your long-term notes about the student (Markdown), kept on their computer across sessions and shared by every coach they use in the app.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'update_player_memory',
    description:
      'Save to your long-term notes about the student. mode "append" (default) adds a dated note; mode "replace" rewrites the whole document — use it to reorganise or condense, keeping everything that is still relevant.',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The note (append) or the complete new document (replace), in Markdown.' },
        mode: { type: 'string', enum: ['append', 'replace'] },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
];

/** Tools the coach host answers itself: the coach's notes and the game database (both kept by the main process). */
export const HOST_TOOLS = new Set(['get_player_memory', 'update_player_memory', 'database_explorer', 'get_database_game']);

/** The student's books. */
export const BOOK_TOOLS = new Set(['list_books', 'read_book', 'search_books']);

/** Tool definitions in MCP form. */
export const MCP_TOOLS = TOOL_DEFS.map(t => ({
  name: t.name,
  description: t.description,
  inputSchema: t.input_schema,
  annotations: t.readOnly ? { readOnlyHint: true } : { readOnlyHint: false, destructiveHint: ['save_report', 'update_player_memory', 'remove_from_repertoire', 'edit_repertoire_group'].includes(t.name) },
}));

export const toolDef = name => TOOL_DEFS.find(t => t.name === name) || null;

/**
 * Minimal JSON-schema validation for the subset used above. Returns a list of problems (empty when valid).
 * Strings are additionally capped at 200k characters so a runaway tool call cannot flood the app.
 */
export function validate(schema, value, path = 'input') {
  const errs = [];
  const check = (s, v, p) => {
    if (s.type === 'object') {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return errs.push(`${p} must be an object`);
      for (const r of s.required || []) if (v[r] === undefined) errs.push(`${p}.${r} is required`);
      for (const [k, val] of Object.entries(v)) {
        if (!Object.hasOwn(s.properties || {}, k)) {
          if (s.additionalProperties === false) errs.push(`${p}.${k} is not allowed`);
          continue;
        }
        check(s.properties[k], val, `${p}.${k}`);
      }
    } else if (s.type === 'array') {
      if (!Array.isArray(v)) return errs.push(`${p} must be an array`);
      if (s.minItems !== undefined && v.length < s.minItems) errs.push(`${p} needs at least ${s.minItems} items`);
      if (s.maxItems !== undefined && v.length > s.maxItems) errs.push(`${p} has more than ${s.maxItems} items`);
      v.forEach((x, i) => check(s.items, x, `${p}[${i}]`));
    } else if (s.type === 'string') {
      if (typeof v !== 'string') return errs.push(`${p} must be a string`);
      if (v.length > 200_000) errs.push(`${p} is too long`);
      if (s.enum && !s.enum.includes(v)) errs.push(`${p} must be one of ${s.enum.join(', ')}`);
    } else if (s.type === 'integer' || s.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v) || (s.type === 'integer' && !Number.isInteger(v)))
        return errs.push(`${p} must be ${s.type === 'integer' ? 'an integer' : 'a number'}`);
      if (s.minimum !== undefined && v < s.minimum) errs.push(`${p} must be ≥ ${s.minimum}`);
      if (s.maximum !== undefined && v > s.maximum) errs.push(`${p} must be ≤ ${s.maximum}`);
    } else if (s.type === 'boolean') {
      if (typeof v !== 'boolean') errs.push(`${p} must be a boolean`);
    }
  };
  check(schema, value, path);
  return errs;
}

/** Short human label for a tool call (written to the app's log). */
export function toolLabel(name, input) {
  switch (name) {
    case 'analyze_position':
      return 'Analysing the position with Stockfish';
    case 'evaluate_move':
      return `Checking the move ${input?.move ?? ''}`;
    case 'maia_moves':
      return `Asking Maia what players${input?.ratings?.length ? ` rated ${input.ratings.join(', ')}` : ''} play here`;
    case 'play_moves':
      return `Verifying a line (${(input?.moves || []).slice(0, 4).join(' ')}${(input?.moves || []).length > 4 ? ' …' : ''})`;
    case 'get_position_features':
      return 'Reading the position’s features';
    case 'opening_info':
      return 'Looking up the opening';
    case 'search_openings':
      return `Searching openings: ${input?.query ?? ''}`;
    case 'database_explorer':
      return 'Looking in your game database';
    case 'get_database_game':
      return `Reading game #${input?.game_id ?? ''} of your database`;
    case 'search_games':
      return 'Searching your games';
    case 'get_game':
      return `Reading game #${input?.game_id ?? ''}`;
    case 'find_mistakes':
      return 'Collecting your mistakes';
    case 'get_player_stats':
      return 'Computing your statistics';
    case 'analyze_games':
      return input?.game_ids?.length ? `Analysing ${input.game_ids.length} game${input.game_ids.length === 1 ? '' : 's'} with Stockfish` : 'Analysing your newest games with Stockfish';
    case 'get_analysis_status':
      return 'Checking the analysis of your games';
    case 'set_board':
      return input?.ask_move ? 'Setting up a question on the board' : 'Showing a position on the board';
    case 'make_move':
      return `Playing ${(input?.moves || []).slice(0, 4).join(' ')}${(input?.moves || []).length > 4 ? ' …' : ''} on your board`;
    case 'switch_screen':
      return SCREENS[input?.screen] ? `Switching to the ${SCREENS[input.screen].label} screen` : 'Switching screens';
    case 'set_engine':
      return `Switching ${input?.engine === 'maia' ? 'Maia' : 'Stockfish'} ${input?.on ? 'on' : 'off'}`;
    case 'create_exercise':
      return 'Saving an exercise';
    case 'get_repertoire':
      return `Reading your ${input?.color === 'black' ? 'Black' : 'White'} repertoire`;
    case 'add_to_repertoire':
    case 'remove_from_repertoire':
    case 'edit_repertoire_group':
      return 'Updating your repertoire';
    case 'start_training_game':
      return `Starting a game against ${input?.opponent === 'maia' ? `Maia${input?.rating ? ` ${input.rating}` : ''}` : 'Stockfish'}`;
    case 'list_books':
      return 'Looking at your books';
    case 'read_book':
      return input?.page ? `Reading your book, page ${input.page}` : 'Reading your book';
    case 'search_books':
      return `Looking in your books: ${input?.query ?? ''}`;
    case 'get_player_memory':
      return 'Reading my notes about you';
    case 'update_player_memory':
      return 'Updating my notes about you';
    case 'speak':
      return 'Speaking';
    case 'coach_reply':
      return 'Replying in chat';
    case 'get_board_state':
      return 'Looking at your board';
    case 'open_game':
      return 'Opening a game';
    case 'create_report':
      return 'Adding a report';
    case 'get_report':
      return 'Reading your report';
    case 'save_report':
      return 'Saving your report';
    default:
      return name;
  }
}
