// Tables of the data plane (`eido-data.db`) for conversations. This schema is applied by the
// ledger migration chain so data-db opens have one authoritative migration path.

export const CONVERSATION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS conversations_identity_immutable BEFORE UPDATE OF id, created_at ON conversations
BEGIN SELECT RAISE(ABORT, 'conversations are immutable apart from last activity'); END;
CREATE TRIGGER IF NOT EXISTS conversations_no_delete BEFORE DELETE ON conversations
BEGIN SELECT RAISE(ABORT, 'conversations are immutable'); END;

CREATE TABLE IF NOT EXISTS conversation_turns (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  seq INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  text TEXT NOT NULL,
  at TEXT NOT NULL,
  sources_json TEXT NOT NULL,
  UNIQUE (conversation_id, seq)
);
CREATE TRIGGER IF NOT EXISTS conversation_turns_no_update BEFORE UPDATE ON conversation_turns
BEGIN SELECT RAISE(ABORT, 'conversation turns are immutable'); END;
CREATE TRIGGER IF NOT EXISTS conversation_turns_no_delete BEFORE DELETE ON conversation_turns
BEGIN SELECT RAISE(ABORT, 'conversation turns are immutable'); END;

CREATE TABLE IF NOT EXISTS conversation_digests (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
  fingerprint TEXT NOT NULL UNIQUE,
  parent_raw_fingerprint TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- The model's summary before references were appended, and how many turns it covers, so the
  -- next build after a resume folds in only the new turns.
  summary TEXT NOT NULL,
  covered_turns INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_source_tags (
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  tag TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  PRIMARY KEY (conversation_id, tag),
  UNIQUE (conversation_id, source_ref)
);
CREATE TRIGGER IF NOT EXISTS conversation_source_tags_no_update BEFORE UPDATE ON conversation_source_tags
BEGIN SELECT RAISE(ABORT, 'source tags are never reassigned'); END;
CREATE TRIGGER IF NOT EXISTS conversation_source_tags_no_delete BEFORE DELETE ON conversation_source_tags
BEGIN SELECT RAISE(ABORT, 'source tags are never reused'); END;
`

// A conversation may be bound to one collection when it is created (#1303); search, counts and
// citations then cover that collection's members only. The binding never changes afterwards, so
// a thread's earlier answers stay consistent with its later ones. The title is set at creation.
export const CONVERSATION_COLLECTION_SQL = `
ALTER TABLE conversations ADD COLUMN collection_id TEXT REFERENCES collections(id);
ALTER TABLE conversations ADD COLUMN title TEXT CHECK (title IS NULL OR length(title) > 0);
CREATE TRIGGER conversations_collection_fixed BEFORE UPDATE OF collection_id ON conversations
WHEN NEW.collection_id IS NOT OLD.collection_id
BEGIN SELECT RAISE(ABORT, 'a conversation keeps the collection it was created with'); END;
`

// The route Ask took for an assistant turn (#1293), so a reloaded transcript can tell a chat reply
// from a search answer and the router can see what it chose before. Turns stored earlier, and the
// owner's own turns, have none. The values are the schema's `AskRoute`.
export const CONVERSATION_TURN_ROUTE_SQL = `
ALTER TABLE conversation_turns ADD COLUMN route TEXT CHECK (route IS NULL OR route IN ('search', 'read', 'propose', 'chat'));
`

// When the owner last reset Ask's leanings (#1298): one row, rewritten on each reset. Turns are
// never deleted; counting starts again after this moment.
export const ASK_LEANINGS_RESET_SQL = `
CREATE TABLE ask_leanings_reset (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  reset_at TEXT NOT NULL
);
`

// Turns that said a memory the owner has since deleted or changed, or were written with it (ADR
// 0026). The transcript keeps them, since it is the owner's own record; no prompt, digest or chat
// search uses one again. There is no foreign key: a memory can go while the answer written with it
// is still on its way to the transcript, and that answer must be left out from its first moment.
export const CONVERSATION_LEFT_OUT_SQL = `
CREATE TABLE conversation_turns_left_out (
  turn_id TEXT PRIMARY KEY CHECK (length(turn_id) > 0)
);
CREATE TRIGGER conversation_turns_left_out_no_update BEFORE UPDATE ON conversation_turns_left_out
BEGIN SELECT RAISE(ABORT, 'a turn that was left out stays left out'); END;
CREATE TRIGGER conversation_turns_left_out_no_delete BEFORE DELETE ON conversation_turns_left_out
BEGIN SELECT RAISE(ABORT, 'a turn that was left out stays left out'); END;
`
