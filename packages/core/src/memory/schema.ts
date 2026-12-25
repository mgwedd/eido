import { CONVERSATION_LEFT_OUT_SQL } from "../conversation/schema"

/**
 * What the owner told eido about how they like things (ADR 0026), and which stored turns said each
 * memory or were written with it. Applied once by the ledger migration chain.
 *
 * `memory_turns.turn_id` has no foreign key, since a turn is linked before it is stored. Its
 * `memory_id` has one that does not cascade, and the trigger on `text` asks the same of a change: a
 * memory cannot go or say something else while turns made with its old words are linked to it. So
 * no write can forget one without having dealt with those turns first.
 */
export const MEMORIES_SCHEMA_SQL = `${CONVERSATION_LEFT_OUT_SQL}
CREATE TABLE memories (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  text TEXT NOT NULL CHECK (
    length(text) BETWEEN 1 AND 300 AND trim(text) = text
    AND instr(text, char(10)) = 0 AND instr(text, char(13)) = 0
  ),
  origin TEXT NOT NULL CHECK (origin IN ('chat', 'list')),
  saved_at TEXT NOT NULL,
  changed_at TEXT
);
CREATE TRIGGER memories_identity_immutable BEFORE UPDATE OF id, origin, saved_at ON memories
BEGIN SELECT RAISE(ABORT, 'a memory keeps where it came from'); END;

CREATE TABLE memory_turns (
  memory_id TEXT NOT NULL REFERENCES memories(id),
  turn_id TEXT NOT NULL CHECK (length(turn_id) > 0),
  PRIMARY KEY (memory_id, turn_id)
);
CREATE INDEX memory_turns_turn ON memory_turns(turn_id);
CREATE TRIGGER memories_change_after_turns BEFORE UPDATE OF text ON memories
WHEN EXISTS (SELECT 1 FROM memory_turns WHERE memory_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'turns made with the old words are still linked'); END;
`
