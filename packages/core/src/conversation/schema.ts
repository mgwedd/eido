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

// An answer that cites a text goes when that text is removed or edited, for it may quote it, a
// one-time code included. The digest of its conversation goes too and is written again. No other turn
// can be deleted. The statements at the end do this for what was removed or edited earlier: an answer
// written after the last edit read the text as it is, and stays.
export const CONVERSATION_REMOVED_TEXTS_SQL = `
DROP TRIGGER conversation_turns_no_delete;
CREATE TRIGGER conversation_turns_no_delete BEFORE DELETE ON conversation_turns
WHEN NOT EXISTS (
  SELECT 1 FROM json_each(OLD.sources_json) s
  JOIN conversation_source_tags t ON t.conversation_id = OLD.conversation_id AND t.tag = s.value
  JOIN document_heads h ON h.source = 'messages' AND h.source_ref = t.source_ref
  WHERE h.sha256 IS NULL OR EXISTS (
    SELECT 1 FROM documents d
    WHERE d.source = 'messages' AND d.source_ref = h.source_ref AND d.sha256 <> h.sha256)
)
BEGIN SELECT RAISE(ABORT, 'conversation turns are immutable'); END;
CREATE TRIGGER document_heads_removed_text AFTER UPDATE OF sha256 ON document_heads
WHEN NEW.source = 'messages' AND (NEW.sha256 IS NULL OR NEW.sha256 IS NOT OLD.sha256)
BEGIN
  DELETE FROM conversation_digests WHERE conversation_id IN (
    SELECT conversation_id FROM conversation_source_tags WHERE source_ref = NEW.source_ref);
  DELETE FROM conversation_turns WHERE id IN (
    SELECT c.id FROM conversation_source_tags t
    JOIN conversation_turns c ON c.conversation_id = t.conversation_id
    JOIN json_each(c.sources_json) s ON s.value = t.tag
    WHERE t.source_ref = NEW.source_ref);
END;
UPDATE document_heads SET sha256 = NULL WHERE source = 'messages' AND sha256 IS NULL;
CREATE TEMP TABLE edited_citations AS
  SELECT t.conversation_id, t.tag, h.updated_at FROM conversation_source_tags t
  JOIN document_heads h ON h.source = 'messages' AND h.source_ref = t.source_ref
  WHERE h.sha256 IS NOT NULL AND EXISTS (
    SELECT 1 FROM documents d
    WHERE d.source = 'messages' AND d.source_ref = h.source_ref AND d.sha256 <> h.sha256);
DELETE FROM conversation_digests WHERE EXISTS (
  SELECT 1 FROM edited_citations e
  WHERE e.conversation_id = conversation_digests.conversation_id
    AND e.updated_at > conversation_digests.created_at);
DELETE FROM conversation_turns WHERE EXISTS (
  SELECT 1 FROM edited_citations e
  JOIN json_each(conversation_turns.sources_json) s ON s.value = e.tag
  WHERE e.conversation_id = conversation_turns.conversation_id
    AND e.updated_at > conversation_turns.at);
DROP TABLE edited_citations;
`

// The AIs outside eido that were sent items for an assistant turn, as the schema's `AskReader` in
// JSON (ADR 0012): the one that wrote it, or null when a model on this Mac did, and a list of the
// others, or null when there were none.
export const CONVERSATION_TURN_READERS_SQL = `
ALTER TABLE conversation_turns ADD COLUMN read_by_json TEXT;
ALTER TABLE conversation_turns ADD COLUMN also_asked_json TEXT;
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
