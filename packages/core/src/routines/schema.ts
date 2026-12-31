/**
 * What core keeps of the owner's routines (ADR 0028).
 * `routine_list`: the last list the gate gave, so the morning brief comes while the gate is down.
 * `routine_runs`: one row per run, written before anything of it happens, so that no restart makes
 *     a second one. `routine_json` is the routine as it was then. `done_at` is when its last step
 *     had an outcome, and `left_out` why a skipped one never began.
 * `routine_run_steps`: a step without an outcome was begun and not finished. `memories_json` names
 *     the memories an answer was written with, each with a hash of its words (ADR 0027).
 * `routine_watch`: from when on things start a routine (`since`), how far the mail was looked
 *     through for it, when it ended, and when the owner was last told that more came in a day than
 *     it may run for. `gap_from` is when the last date of one that ended by its date was over, and
 *     `gap_to` when the owner gave it another end: what came in between starts nothing.
 * The briefs made before routines are runs of the first one, so an update on the day repeats none.
 */
export const ROUTINES_SCHEMA_SQL = `
CREATE TABLE routine_list (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  routines_json TEXT NOT NULL CHECK (json_valid(routines_json))
);
CREATE TABLE routine_runs (
  routine_id TEXT NOT NULL CHECK (length(routine_id) > 0),
  slot TEXT NOT NULL CHECK (length(slot) > 0),
  state TEXT NOT NULL CHECK (state IN ('running', 'done', 'skipped')),
  at TEXT NOT NULL,
  late INTEGER NOT NULL DEFAULT 0 CHECK (late IN (0, 1)),
  done_at TEXT,
  left_out TEXT CHECK (left_out IN ('asleep', 'ended', 'newer', 'overdue')),
  routine_json TEXT NOT NULL CHECK (json_valid(routine_json)),
  CHECK ((state = 'skipped') = (left_out IS NOT NULL)),
  PRIMARY KEY (routine_id, slot)
);
CREATE INDEX routine_runs_at ON routine_runs(routine_id, at);
CREATE INDEX routine_runs_running ON routine_runs(at) WHERE state = 'running';
CREATE TABLE routine_run_steps (
  routine_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  step INTEGER NOT NULL CHECK (step >= 0),
  tries INTEGER NOT NULL DEFAULT 0,
  outcome TEXT CHECK (outcome IN ('done', 'proposed', 'nothing', 'not_run')),
  why TEXT,
  answer TEXT,
  documents_json TEXT CHECK (documents_json IS NULL OR json_valid(documents_json)),
  memories_json TEXT CHECK (memories_json IS NULL OR json_valid(memories_json)),
  PRIMARY KEY (routine_id, slot, step),
  FOREIGN KEY (routine_id, slot) REFERENCES routine_runs(routine_id, slot)
);
CREATE TABLE routine_watch (
  routine_id TEXT PRIMARY KEY,
  since TEXT NOT NULL,
  scanned INTEGER NOT NULL DEFAULT 0,
  ended_at TEXT,
  gap_from TEXT,
  gap_to TEXT,
  told_at TEXT
);
INSERT INTO routine_runs (routine_id, slot, state, at, routine_json)
  SELECT 'morning-brief', for_date, 'done', generated_at,
    '{"id":"morning-brief","name":"Morning brief","on":true,"when":{"type":"time","time":"07:00","repeat":{"every":"week","days":[1,2,3,4,5,6,7],"step":1},"missed":"once"},"steps":[{"do":"brief"}],"alert":false}'
  FROM briefs;
INSERT INTO routine_run_steps (routine_id, slot, step, tries, outcome)
  SELECT 'morning-brief', for_date, 0, 1, 'done' FROM briefs;
`
