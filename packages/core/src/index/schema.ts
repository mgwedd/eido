import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import {
  DEFAULT_ENTITY_MIGRATION_SQL,
  PROFILE_MIGRATION_SQL,
} from "../profile/migration"

export const DEFAULT_DB_PATH = "eido-data.db"
export const SCHEMA_VERSION = 36

export const MIGRATIONS: readonly string[] = [
  // v1: documents, FTS5 index, name keys, sync cursors
  `
CREATE TABLE documents (
  sha256 TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  mime TEXT NOT NULL,
  entity_id TEXT NULL,
  ingested_at TEXT NOT NULL,
  blob_path TEXT NULL
);
CREATE TRIGGER documents_no_update BEFORE UPDATE ON documents
BEGIN SELECT RAISE(ABORT, 'documents are immutable'); END;
CREATE TRIGGER documents_no_delete BEFORE DELETE ON documents
BEGIN SELECT RAISE(ABORT, 'documents are immutable'); END;

CREATE TABLE document_text (
  sha256 TEXT PRIMARY KEY REFERENCES documents(sha256),
  title TEXT,
  body TEXT NOT NULL,
  occurred_at TEXT,
  message_id TEXT,
  in_reply_to TEXT,
  references_json TEXT,
  thread_id TEXT,
  attachment_of TEXT
);
CREATE VIRTUAL TABLE document_fts USING fts5(
  title, body, content='document_text', content_rowid='rowid'
);
CREATE TRIGGER document_text_ai AFTER INSERT ON document_text
BEGIN INSERT INTO document_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body); END;
CREATE TRIGGER document_text_no_update BEFORE UPDATE ON document_text
BEGIN SELECT RAISE(ABORT, 'document text is immutable'); END;
CREATE TRIGGER document_text_no_delete BEFORE DELETE ON document_text
BEGIN SELECT RAISE(ABORT, 'document text is immutable'); END;
CREATE VIRTUAL TABLE document_vocab USING fts5vocab(document_fts, row);

CREATE TABLE name_keys (
  sha256 TEXT NOT NULL REFERENCES documents(sha256),
  role TEXT NOT NULL,
  name TEXT NOT NULL,
  phonetic_key TEXT NOT NULL
);
CREATE INDEX name_keys_phonetic ON name_keys(phonetic_key);

CREATE TABLE cursors (
  connector TEXT NOT NULL,
  stream TEXT NOT NULL,
  cursor TEXT NOT NULL,
  uidvalidity TEXT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (connector, stream)
);
`,
  // v2: owner profile and entities
  PROFILE_MIGRATION_SQL,
  // v3: the addresses of each mail message, so a reply's recipients are computed from the stored headers
  `
CREATE TABLE mail_addresses (
  sha256 TEXT NOT NULL REFERENCES documents(sha256),
  role TEXT NOT NULL,
  position INTEGER NOT NULL,
  address TEXT NOT NULL,
  PRIMARY KEY (sha256, role, position)
);
CREATE TRIGGER mail_addresses_no_update BEFORE UPDATE ON mail_addresses
BEGIN SELECT RAISE(ABORT, 'mail addresses are immutable'); END;
CREATE TRIGGER mail_addresses_no_delete BEFORE DELETE ON mail_addresses
BEGIN SELECT RAISE(ABORT, 'mail addresses are immutable'); END;
`,
  // v4: the default entity of documents whose account has no assignment
  DEFAULT_ENTITY_MIGRATION_SQL,
  // v5: invalidate pre-migration Drive visibility and force a full listing. Old change
  // cursors did not record removals, so even a sole stored version may be stale.
  `
CREATE TABLE document_heads (
  source TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  sha256 TEXT REFERENCES documents(sha256),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (source, source_ref)
);
CREATE TRIGGER document_heads_source_on_insert BEFORE INSERT ON document_heads
WHEN NEW.sha256 IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM documents d WHERE d.sha256 = NEW.sha256
    AND d.source = NEW.source AND d.source_ref = NEW.source_ref
)
BEGIN SELECT RAISE(ABORT, 'document head source mismatch'); END;
CREATE TRIGGER document_heads_source_on_update BEFORE UPDATE ON document_heads
WHEN NEW.sha256 IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM documents d WHERE d.sha256 = NEW.sha256
    AND d.source = NEW.source AND d.source_ref = NEW.source_ref
)
BEGIN SELECT RAISE(ABORT, 'document head source mismatch'); END;
INSERT INTO document_heads (source, source_ref, sha256, updated_at)
SELECT d.source, d.source_ref, NULL, max(d.ingested_at)
FROM documents d
WHERE d.source = 'drive' GROUP BY d.source, d.source_ref;
DELETE FROM cursors WHERE connector = 'drive' AND stream = 'files';
`,
  // v6: retain parser-confirmed pages for source-cited document digests. Existing documents have
  // no page rows until reparsed; no page number is inferred from flattened text.
  `
CREATE TABLE document_pages (
  sha256 TEXT NOT NULL REFERENCES documents(sha256),
  page INTEGER NOT NULL CHECK (page >= 1),
  text TEXT NOT NULL,
  PRIMARY KEY (sha256, page)
);
CREATE TRIGGER document_pages_no_update BEFORE UPDATE ON document_pages
BEGIN SELECT RAISE(ABORT, 'document pages are immutable'); END;
CREATE TRIGGER document_pages_no_delete BEFORE DELETE ON document_pages
BEGIN SELECT RAISE(ABORT, 'document pages are immutable'); END;
`,
  // v7: stored delivery headers distinguish automated messages from legacy mail with unknown facts.
  `
CREATE TABLE mail_message_facts (
  sha256 TEXT PRIMARY KEY REFERENCES documents(sha256),
  list_unsubscribe INTEGER NOT NULL CHECK (list_unsubscribe IN (0, 1)),
  auto_submitted TEXT,
  precedence TEXT
);
CREATE TRIGGER mail_message_facts_no_update BEFORE UPDATE ON mail_message_facts
BEGIN SELECT RAISE(ABORT, 'mail message facts are immutable'); END;
CREATE TRIGGER mail_message_facts_no_delete BEFORE DELETE ON mail_message_facts
BEGIN SELECT RAISE(ABORT, 'mail message facts are immutable'); END;
`,
  // v8: connector-native thread IDs are only unique within a mailbox. Keep that identity beside
  // each stored message so equal IDs in different accounts cannot merge unrelated conversations.
  `
CREATE TABLE mail_message_mailboxes (
  sha256 TEXT NOT NULL REFERENCES documents(sha256),
  mailbox_id TEXT NOT NULL CHECK (length(mailbox_id) > 0),
  PRIMARY KEY (sha256, mailbox_id)
);
CREATE TRIGGER mail_message_mailboxes_no_update BEFORE UPDATE ON mail_message_mailboxes
BEGIN SELECT RAISE(ABORT, 'mail message mailbox identities are immutable'); END;
CREATE TRIGGER mail_message_mailboxes_no_delete BEFORE DELETE ON mail_message_mailboxes
BEGIN SELECT RAISE(ABORT, 'mail message mailbox identities are immutable'); END;
`,
  // v9: the semantic type of a classified document (Quote, Tax bill) and who set it. Kept beside
  // `documents`, which is immutable. A document with no row here is untyped; nothing is inferred.
  `
CREATE TABLE document_types (
  sha256 TEXT PRIMARY KEY REFERENCES documents(sha256),
  type TEXT NOT NULL CHECK (length(trim(type)) > 0 AND length(type) <= 100),
  source TEXT NOT NULL CHECK (source IN ('model', 'user')),
  set_at TEXT NOT NULL CHECK (length(set_at) > 0)
);
CREATE INDEX document_types_type ON document_types(type);
CREATE TRIGGER document_types_no_delete BEFORE DELETE ON document_types
BEGIN SELECT RAISE(ABORT, 'document types are never deleted'); END;
CREATE TRIGGER document_types_user_wins BEFORE UPDATE ON document_types
WHEN OLD.source = 'user' AND NEW.source = 'model'
BEGIN SELECT RAISE(ABORT, 'a user label is not replaced by a model label'); END;
`,
  // v10: phishing signals computed from a mail message's headers and links when it is parsed. A
  // message with no row here has no signal; nothing is inferred for mail stored before this.
  `
CREATE TABLE mail_message_signals (
  sha256 TEXT NOT NULL REFERENCES documents(sha256),
  kind TEXT NOT NULL CHECK (kind IN (
    'spf_fail', 'dkim_fail', 'dmarc_fail', 'display_name_address', 'reply_to_domain',
    'punycode_domain', 'mixed_script_domain', 'lookalike_domain', 'link_mismatch'
  )),
  detail TEXT NOT NULL CHECK (length(detail) <= 300),
  PRIMARY KEY (sha256, kind, detail)
);
CREATE TRIGGER mail_message_signals_no_update BEFORE UPDATE ON mail_message_signals
BEGIN SELECT RAISE(ABORT, 'mail message signals are immutable'); END;
CREATE TRIGGER mail_message_signals_no_delete BEFORE DELETE ON mail_message_signals
BEGIN SELECT RAISE(ABORT, 'mail message signals are immutable'); END;
`,
  // v11: where each stored page sits in `document_text.body`, so a page is a verified range of the
  // body. Pages stored before this have no offsets (NULL); nothing is inferred for them.
  `
ALTER TABLE document_pages ADD COLUMN start_offset INTEGER CHECK (start_offset >= 0);
ALTER TABLE document_pages ADD COLUMN end_offset INTEGER;
CREATE TRIGGER document_pages_offsets_valid BEFORE INSERT ON document_pages
WHEN (NEW.start_offset IS NULL) <> (NEW.end_offset IS NULL)
  OR NEW.end_offset <= NEW.start_offset
BEGIN SELECT RAISE(ABORT, 'document page offsets must be a non-empty range'); END;
`,
  // v12: bank accounts and transactions (#51)
  `
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  connector TEXT NOT NULL,
  name TEXT NOT NULL,
  currency TEXT NOT NULL,
  entity_id TEXT REFERENCES entities(id),
  balance_cents INTEGER,
  balance_at TEXT
);
CREATE TABLE transactions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  entity_id TEXT NOT NULL REFERENCES entities(id),
  posted_at TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT,
  raw_json TEXT NOT NULL,
  ingested_at TEXT NOT NULL
);
CREATE INDEX transactions_account ON transactions(account_id);
CREATE INDEX transactions_entity ON transactions(entity_id);
CREATE INDEX transactions_posted ON transactions(posted_at);
`,
  // v13: SimpleFIN accounts assigned an entity after their transactions were first read wait for
  // a backfill of their older transactions (#545). The assignment itself is accounts.entity_id.
  `
ALTER TABLE accounts ADD COLUMN backfill_pending INTEGER NOT NULL DEFAULT 0
  CHECK (backfill_pending IN (0, 1));
`,
  // v14: status and due date of each indexed Things to-do version, so the proposal path can list
  // the open ones (#744). A to-do version with no row here has unknown status and is never listed.
  `
CREATE TABLE things_todo_facts (
  sha256 TEXT PRIMARY KEY REFERENCES documents(sha256),
  todo_id TEXT NOT NULL CHECK (length(todo_id) > 0),
  status TEXT NOT NULL CHECK (status IN ('open', 'completed', 'canceled')),
  due_date TEXT
);
CREATE TRIGGER things_todo_facts_no_update BEFORE UPDATE ON things_todo_facts
BEGIN SELECT RAISE(ABORT, 'things to-do facts are immutable'); END;
CREATE TRIGGER things_todo_facts_no_delete BEFORE DELETE ON things_todo_facts
BEGIN SELECT RAISE(ABORT, 'things to-do facts are immutable'); END;
`,
  // v15: the calendar identity and times of each indexed calendar event version (#746, #751), so
  // a snapshot can retire only the events of its own calendar and read interval. Event ids are
  // opaque and scoped by source and calendar: an Apple id is never a Proton invitation UID.
  `
CREATE TABLE calendar_event_facts (
  sha256 TEXT PRIMARY KEY REFERENCES documents(sha256),
  source TEXT NOT NULL CHECK (length(source) > 0),
  calendar_id TEXT NOT NULL CHECK (length(calendar_id) > 0),
  event_id TEXT NOT NULL CHECK (length(event_id) > 0),
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  all_day INTEGER NOT NULL CHECK (all_day IN (0, 1))
);
CREATE INDEX calendar_event_facts_calendar ON calendar_event_facts(source, calendar_id);
CREATE INDEX calendar_event_facts_event ON calendar_event_facts(source, event_id);
CREATE TRIGGER calendar_event_facts_no_update BEFORE UPDATE ON calendar_event_facts
BEGIN SELECT RAISE(ABORT, 'calendar event facts are immutable'); END;
CREATE TRIGGER calendar_event_facts_no_delete BEFORE DELETE ON calendar_event_facts
BEGIN SELECT RAISE(ABORT, 'calendar event facts are immutable'); END;
`,
  // v16: the location and notes of each indexed Apple event version as separate values (#815), so
  // core can propose an `apple.event_update` that keeps them: the Helper clears an omitted field.
  // `location` and `notes` are NULL when the calendar has none (an empty string is kept as empty).
  // `details_known` is 0 for a row written before this version: its two values were never stored,
  // so they are unknown, not absent. The next sync that reads the event fills them in; that
  // one-way step (unknown to known, nothing else changed) is the only update the trigger allows.
  `
ALTER TABLE calendar_event_facts ADD COLUMN details_known INTEGER NOT NULL DEFAULT 0
  CHECK (details_known IN (0, 1));
ALTER TABLE calendar_event_facts ADD COLUMN location TEXT;
ALTER TABLE calendar_event_facts ADD COLUMN notes TEXT;
DROP TRIGGER calendar_event_facts_no_update;
CREATE TRIGGER calendar_event_facts_no_update BEFORE UPDATE ON calendar_event_facts
WHEN NOT (
  OLD.details_known = 0 AND NEW.details_known = 1
  AND NEW.sha256 IS OLD.sha256 AND NEW.source IS OLD.source
  AND NEW.calendar_id IS OLD.calendar_id AND NEW.event_id IS OLD.event_id
  AND NEW.start_at IS OLD.start_at AND NEW.end_at IS OLD.end_at AND NEW.all_day IS OLD.all_day
)
BEGIN SELECT RAISE(ABORT, 'calendar event facts are immutable'); END;
`,
  // v17: whether each indexed Apple event has attendees and whether it belongs to a series (#872),
  // so the proposal path can skip `apple.event_update` for an event the Helper would refuse. Both
  // are NULL for a row written before this version (unknown, not false) and for an event of a
  // source that has no such flags. Unlike the rest of a fact row they describe the event as it is
  // now, not a version of its content: an attendee can be added without the event's digest
  // changing, so each sync that reads the event rewrites them. The trigger allows that and nothing
  // else beyond the v16 fill-in of location and notes.
  `
ALTER TABLE calendar_event_facts ADD COLUMN has_attendees INTEGER
  CHECK (has_attendees IN (0, 1));
ALTER TABLE calendar_event_facts ADD COLUMN recurring INTEGER
  CHECK (recurring IN (0, 1));
DROP TRIGGER calendar_event_facts_no_update;
CREATE TRIGGER calendar_event_facts_no_update BEFORE UPDATE ON calendar_event_facts
WHEN NOT (
  NEW.sha256 IS OLD.sha256 AND NEW.source IS OLD.source
  AND NEW.calendar_id IS OLD.calendar_id AND NEW.event_id IS OLD.event_id
  AND NEW.start_at IS OLD.start_at AND NEW.end_at IS OLD.end_at AND NEW.all_day IS OLD.all_day
  AND (
    (OLD.details_known = 0 AND NEW.details_known = 1)
    OR (NEW.details_known IS OLD.details_known AND NEW.location IS OLD.location
        AND NEW.notes IS OLD.notes)
  )
)
BEGIN SELECT RAISE(ABORT, 'calendar event facts are immutable'); END;
`,
  // v18: fill the empty body of a legacy PDF attachment (#1036). A PDF indexed before PDF parsing
  // keeps `body = ''`, and the reparse that reads it later can store its pages but not its text,
  // so full-text search cannot find it. The text row stays immutable except for one step: an
  // EMPTY body becomes a non-empty one, with every other column unchanged. A non-empty body is
  // never rewritten, and nothing is ever filled twice (the second fill finds a non-empty body).
  // The trigger below keeps the external-content FTS index in step: it drops the old (empty)
  // entry and adds the new one. Pages stored by an earlier reparse have NULL offsets because
  // there was no body to locate them in; the same one-way step is allowed for them: NULL
  // offsets become a valid range, and the page number and text stay as stored.
  `
DROP TRIGGER document_text_no_update;
CREATE TRIGGER document_text_no_update BEFORE UPDATE ON document_text
WHEN NOT (
  OLD.body = '' AND NEW.body <> ''
  AND NEW.sha256 IS OLD.sha256 AND NEW.title IS OLD.title
  AND NEW.occurred_at IS OLD.occurred_at AND NEW.message_id IS OLD.message_id
  AND NEW.in_reply_to IS OLD.in_reply_to AND NEW.references_json IS OLD.references_json
  AND NEW.thread_id IS OLD.thread_id AND NEW.attachment_of IS OLD.attachment_of
)
BEGIN SELECT RAISE(ABORT, 'document text is immutable'); END;
CREATE TRIGGER document_text_au AFTER UPDATE ON document_text
BEGIN
  INSERT INTO document_fts(document_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
  INSERT INTO document_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
END;
DROP TRIGGER document_pages_no_update;
CREATE TRIGGER document_pages_no_update BEFORE UPDATE ON document_pages
WHEN NOT (
  OLD.start_offset IS NULL AND OLD.end_offset IS NULL
  AND NEW.start_offset IS NOT NULL AND NEW.end_offset > NEW.start_offset
  AND NEW.sha256 IS OLD.sha256 AND NEW.page IS OLD.page AND NEW.text IS OLD.text
)
BEGIN SELECT RAISE(ABORT, 'document pages are immutable'); END;
`,
  // v19: Messages (ADR 0017, decision 6). Each indexed message version gets its conversation,
  // sender and attachment metadata. When the owner unsends or deletes a message, or drops its
  // conversation from the allowlist, core removes Eido's copy of its text: the one other step
  // the text row allows, for a `messages` document only, clears every text column at once. The
  // FTS trigger then drops its search row. The v18 empty-body fill is closed to `messages`, so a
  // removed body can never be written back.
  `
CREATE TABLE message_facts (
  sha256 TEXT PRIMARY KEY REFERENCES documents(sha256),
  guid TEXT NOT NULL CHECK (length(guid) > 0),
  chat TEXT NOT NULL CHECK (length(chat) > 0),
  service TEXT NOT NULL CHECK (service IN ('iMessage', 'SMS', 'RCS', 'other')),
  sender TEXT,
  from_me INTEGER NOT NULL CHECK (from_me IN (0, 1)),
  edited_at TEXT,
  reply_to TEXT,
  attachments_json TEXT NOT NULL
);
CREATE INDEX message_facts_chat ON message_facts(chat);
CREATE TRIGGER message_facts_no_update BEFORE UPDATE ON message_facts
BEGIN SELECT RAISE(ABORT, 'message facts are immutable'); END;
DROP TRIGGER document_text_no_update;
CREATE TRIGGER document_text_no_update BEFORE UPDATE ON document_text
WHEN NOT (
  (
    OLD.body = '' AND NEW.body <> ''
    AND NEW.sha256 IS OLD.sha256 AND NEW.title IS OLD.title
    AND NEW.occurred_at IS OLD.occurred_at AND NEW.message_id IS OLD.message_id
    AND NEW.in_reply_to IS OLD.in_reply_to AND NEW.references_json IS OLD.references_json
    AND NEW.thread_id IS OLD.thread_id AND NEW.attachment_of IS OLD.attachment_of
    AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.sha256 = OLD.sha256 AND d.source = 'messages')
  ) OR (
    NEW.sha256 IS OLD.sha256 AND NEW.body = '' AND NEW.title IS NULL
    AND NEW.occurred_at IS NULL AND NEW.message_id IS NULL AND NEW.in_reply_to IS NULL
    AND NEW.references_json IS NULL AND NEW.thread_id IS NULL AND NEW.attachment_of IS NULL
    AND EXISTS (SELECT 1 FROM documents d WHERE d.sha256 = OLD.sha256 AND d.source = 'messages')
  )
)
BEGIN SELECT RAISE(ABORT, 'document text is immutable'); END;
`,
  // v20: collections of documents (#1287). A collection is a named set the owner groups documents
  // in; a conversation bound to one searches only its members. Membership is live: a document
  // added later is found by threads already open. Removal hides a document from the collection
  // (`removed_at` set) and never deletes it: documents are immutable and their bytes stay. Adding
  // a removed document again clears `removed_at`. Names are unique ignoring case; an archived
  // collection keeps its members.
  `
CREATE TABLE collections (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  name TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(trim(name)) > 0),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  archived_at TEXT
);
CREATE TABLE collection_members (
  collection_id TEXT NOT NULL REFERENCES collections(id),
  sha256 TEXT NOT NULL REFERENCES documents(sha256),
  added_at TEXT NOT NULL CHECK (length(added_at) > 0),
  removed_at TEXT,
  PRIMARY KEY (collection_id, sha256)
);
CREATE INDEX collection_members_sha256 ON collection_members(sha256);
`,
  // v21: uploads (#1302). One row per file the owner uploaded, whatever became of it: `parsed`
  // (a new document, source `upload`), `duplicate` (the hash was already indexed) or `failed`
  // (the parser refused it; no document row). The filename is display text only, never a path.
  // `entity_id` is the entity the upload asked for, kept without a foreign key so a failed upload
  // never holds an entity in use; the document row carries the real reference.
  `
CREATE TABLE uploads (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  filename TEXT NOT NULL CHECK (length(filename) BETWEEN 1 AND 255),
  declared_mime TEXT NOT NULL CHECK (length(declared_mime) > 0),
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  status TEXT NOT NULL CHECK (status IN ('parsed', 'failed', 'duplicate')),
  failure_reason TEXT CHECK ((status = 'failed') = (failure_reason IS NOT NULL)),
  entity_id TEXT NOT NULL CHECK (length(entity_id) > 0),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0)
);
CREATE INDEX uploads_created ON uploads(created_at);
`,
  // v22: the last-modified time of each indexed Apple event version, as EventKit reported it. An
  // `apple.event_update` carries it, and the Helper refuses the update (event_changed) when the
  // event was edited since, so an approved full replacement never overwrites a later edit. It is
  // in the event's digest, so it belongs to the version; NULL is a row written before this version
  // (unknown) or an event EventKit gave none. The sync that next reads the event fills it in; that
  // one-way step (NULL to a value) is the only change to it the trigger allows.
  `
ALTER TABLE calendar_event_facts ADD COLUMN modified_at TEXT;
DROP TRIGGER calendar_event_facts_no_update;
CREATE TRIGGER calendar_event_facts_no_update BEFORE UPDATE ON calendar_event_facts
WHEN NOT (
  NEW.sha256 IS OLD.sha256 AND NEW.source IS OLD.source
  AND NEW.calendar_id IS OLD.calendar_id AND NEW.event_id IS OLD.event_id
  AND NEW.start_at IS OLD.start_at AND NEW.end_at IS OLD.end_at AND NEW.all_day IS OLD.all_day
  AND (
    (OLD.details_known = 0 AND NEW.details_known = 1)
    OR (NEW.details_known IS OLD.details_known AND NEW.location IS OLD.location
        AND NEW.notes IS OLD.notes)
  )
  AND (NEW.modified_at IS OLD.modified_at OR OLD.modified_at IS NULL)
)
BEGIN SELECT RAISE(ABORT, 'calendar event facts are immutable'); END;
`,
  // v23: what Drive last said about each file that has text to read, and which revision of it the
  // index holds, so a file is downloaded only when its content changed. `revision` is the content's
  // checksum, or the modified time of a Google Doc, which has none. `listed` is cleared when a full
  // listing starts and set as it names each file; what stays 0 at the end is gone from Drive. A
  // listing in progress starts over: its page token belongs to the old query.
  `
CREATE TABLE drive_files (
  file_id TEXT PRIMARY KEY CHECK (length(file_id) > 0),
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  modified_at TEXT NOT NULL,
  revision TEXT NOT NULL,
  read_revision TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at TEXT,
  listed INTEGER NOT NULL DEFAULT 1 CHECK (listed IN (0, 1))
);
CREATE INDEX drive_files_unread ON drive_files(modified_at) WHERE read_revision IS NOT revision;
UPDATE cursors SET cursor = json_object('phase', 'list', 'token', json_extract(cursor, '$.token'))
WHERE connector = 'drive' AND stream = 'files'
  AND CASE WHEN json_valid(cursor) THEN json_extract(cursor, '$.phase') = 'list' ELSE 0 END;
`,
  // v24: the owner's messages that have no text to index (#1420): a photo, or a message whose code
  // was redacted. They still answer a conversation, so only that they were sent, and when, is kept.
  `
CREATE TABLE message_answers (
  guid TEXT PRIMARY KEY,
  chat TEXT NOT NULL CHECK (length(chat) > 0),
  sent_at TEXT NOT NULL
);
`,
  // v25: the lookups mail sync and extraction run once per message (#1422). Without these each one
  // reads every document (or, for Gmail's "already indexed" check, every mailbox row). The
  // `document_text` ones are partial, since most documents have none of those values. `source_ref`
  // stands alone: do not add `source` to it, or SQLite drives the Proton "already indexed" lookup,
  // which names a source and no ref, from it and reads every Proton document again.
  `
CREATE INDEX document_text_message_id ON document_text(message_id) WHERE message_id IS NOT NULL;
CREATE INDEX document_text_attachment_of ON document_text(attachment_of)
  WHERE attachment_of IS NOT NULL;
CREATE INDEX document_text_thread_id ON document_text(thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX documents_source_ref ON documents(source_ref);
`,
  // v26: which mail is still in the inbox, and which of it is unread (#1424). Unlike the documents
  // this is mutable: each read replaces the account's rows, so a message archived or deleted loses
  // its row. `mailbox_id` has the form it has in `mail_message_mailboxes`. An account with no
  // `mail_inbox_reads` row has an unknown state, which is not the same as read.
  `
CREATE TABLE mail_inbox_state (
  source TEXT NOT NULL,
  mailbox_id TEXT NOT NULL,
  source_ref TEXT NOT NULL,          -- documents.source_ref: Gmail id, Proton Message-ID
  unread INTEGER NOT NULL CHECK (unread IN (0, 1)),
  PRIMARY KEY (source, mailbox_id, source_ref)
);
CREATE TABLE mail_inbox_reads (
  source TEXT NOT NULL,
  mailbox_id TEXT NOT NULL,
  since TEXT NOT NULL,               -- first day the state covers
  read_at TEXT NOT NULL,
  PRIMARY KEY (source, mailbox_id)
);
`,
  // v27: the senders the owner marked as not important (#1425), in lower case, and what the mail
  // list reads: messages by date without their text (a date sits behind the body, and the body is
  // long), the names on a message, and the mail of an address. That last index is on the trimmed
  // address so that only queries written for it use it: context assembly compares lower(address),
  // and would read all of a sender's mail once per candidate.
  `
CREATE TABLE mail_sender_marks (
  address TEXT PRIMARY KEY CHECK (length(address) > 0),
  marked_at TEXT NOT NULL
);
CREATE INDEX document_text_by_date ON document_text(occurred_at, sha256);
CREATE INDEX name_keys_sha256 ON name_keys(sha256);
CREATE INDEX mail_addresses_address ON mail_addresses(lower(trim(address)), role);
`,
  // v28: what the model on the Mac made of an item, for the owner's access rules (ADR 0023): how
  // sure it is of each topic, and its summaries by length. One row per item holds the version it
  // was made from; a new version replaces the row, and everything made from the old one goes with
  // it. `access_sources` names the documents behind an item, so removing one's text removes this
  // too; for a payment it is `transaction:` and the payment's id, and the trigger removes it with
  // the payment. `sure` is NULL where the topic was not in the parts that were read of a very long
  // text. `topic` and `maker` are hashes over the definition or prompt, and the model.
  // `password_finds` lists the items someone wrote a password in, and never the password:
  // `seen_at` once the owner put the reminder away. `password_notice` holds the last document
  // looked at, which starts at what is stored now, and whether the owner turned the reminder off.
  // `mail_sent` names the stored mails that were read from a sent folder. Only those say whom the
  // owner wrote to: a From line that names the owner can be forged. The sent streams start over
  // once to fill it: what is stored is not stored again.
  // `mail_checks` says of each mail whether its provider's own check shows that it is from its
  // From address. A mail with no row was stored before this and is from nobody eido can vouch for.
  // Proton's folders are read through once more to fill it; Gmail's sync reads each such mail again.
  `
CREATE TABLE access_items (
  item TEXT PRIMARY KEY CHECK (length(item) > 0),
  version TEXT NOT NULL CHECK (length(version) > 0),
  made_at TEXT NOT NULL
);
CREATE TABLE access_sources (
  sha256 TEXT NOT NULL,
  item TEXT NOT NULL REFERENCES access_items(item) ON DELETE CASCADE,
  PRIMARY KEY (sha256, item)
);
CREATE INDEX access_sources_item ON access_sources(item);
CREATE TRIGGER transactions_drop_access AFTER DELETE ON transactions
BEGIN
  DELETE FROM access_items WHERE item IN (
    SELECT item FROM access_sources WHERE sha256 = 'transaction:' || OLD.id);
END;
CREATE TABLE access_topics (
  item TEXT NOT NULL REFERENCES access_items(item) ON DELETE CASCADE,
  topic TEXT NOT NULL,
  sure INTEGER CHECK (sure BETWEEN 0 AND 100),
  PRIMARY KEY (item, topic)
);
CREATE TABLE access_summaries (
  item TEXT NOT NULL REFERENCES access_items(item) ON DELETE CASCADE,
  cap INTEGER NOT NULL CHECK (cap > 0),
  hide TEXT NOT NULL,
  maker TEXT NOT NULL,
  text TEXT NOT NULL CHECK (length(text) > 0),
  PRIMARY KEY (item, cap, hide)
);
CREATE TABLE password_finds (
  document_id TEXT PRIMARY KEY,
  found_at TEXT NOT NULL,
  seen_at TEXT
);
CREATE TABLE password_notice (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  scanned INTEGER NOT NULL,
  off_at TEXT
);
INSERT INTO password_notice (id, scanned)
  SELECT 1, COALESCE(max(rowid), 0) FROM document_text;
CREATE TABLE mail_sent (
  sha256 TEXT PRIMARY KEY REFERENCES documents(sha256)
);
DELETE FROM cursors WHERE (connector = 'gmail' AND stream = 'SENT')
  OR (connector = 'proton' AND stream = 'Sent');
CREATE TABLE mail_checks (
  sha256 TEXT PRIMARY KEY REFERENCES documents(sha256),
  vouched INTEGER NOT NULL CHECK (vouched IN (0, 1))
);
CREATE TRIGGER mail_checks_no_update BEFORE UPDATE ON mail_checks
BEGIN SELECT RAISE(ABORT, 'mail checks are immutable'); END;
CREATE TRIGGER mail_checks_no_delete BEFORE DELETE ON mail_checks
BEGIN SELECT RAISE(ABORT, 'mail checks are immutable'); END;
UPDATE cursors SET cursor = '0'
  WHERE connector = 'proton' AND stream NOT LIKE 'sent-%';
`,
  // v29: which items changed, in the order they did (#1477), so a caller that was away can ask for
  // what came since. An item has one row, and a change moves it to the end with a new number.
  // Triggers write it, because an item can change on many paths: a sync, an upload, a purge. Each
  // names what changed in `key`: the document id of a mail's or file's first version, the day and
  // chat of a text conversation, the id of a transaction or a to-do. An update that leaves the
  // values as they were records nothing.
  // A plain INSERT records a change, and `item_changes_once` drops the item's older row. A conflict
  // clause would not do: a trigger takes that of the statement that fired it, and some of those are
  // INSERT OR IGNORE.
  // `change_feed` names this list. A new database has another name, so a place in one list is never
  // used in another. `changes_awaited` holds the items a caller was given before the model on the
  // Mac was done with them: they are listed once more when it is, and `changed_at` then keeps the
  // number of their last real change.
  // `things_todo_now` is each to-do as Things last gave it, and `gone` once it left Things.
  // `sync_runs` says how far each source has been read. `synced_at` is when it was last read to the
  // end, `caught_up` is 0 while a first read or a backfill has more to fetch, `first_seq` is the last
  // change when the first read ended, and `off` is 1 while the gate has no such connector.
  // SimpleFIN is read a few times a day, so what it stored counts; the others are read within
  // minutes of this version starting.
  // The list starts with everything stored, oldest first.
  `
CREATE TABLE item_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  area TEXT NOT NULL CHECK (area IN ('email', 'texts', 'money', 'docs', 'todos')),
  key TEXT NOT NULL CHECK (length(key) > 0),
  changed_at INTEGER,
  UNIQUE (area, key)
);
INSERT INTO item_changes (area, key)
SELECT area, key FROM (
  SELECT 'email' AS area, d.sha256 AS key, COALESCE(t.occurred_at, d.ingested_at) AS at,
    min(d.rowid) AS first
  FROM documents d JOIN document_text t ON t.sha256 = d.sha256
  WHERE d.source IN ('gmail', 'proton') AND t.attachment_of IS NULL
    AND d.mime IN ('message/rfc822', 'application/x-eido-mail-not-read')
  GROUP BY d.source, d.source_ref
  UNION ALL
  SELECT 'docs', (SELECT v.sha256 FROM documents v
      WHERE v.source_ref = h.source_ref AND v.source = h.source ORDER BY v.rowid LIMIT 1),
    COALESCE(t.occurred_at, d.ingested_at), 0
  FROM document_heads h JOIN documents d ON d.sha256 = h.sha256
  JOIN document_text t ON t.sha256 = h.sha256
  WHERE h.source IN ('drive', 'files', 'proton-drive', 'upload')
  UNION ALL
  SELECT 'texts', substr(t.occurred_at, 1, 10) || ' ' || f.chat, max(t.occurred_at), 0
  FROM message_facts f JOIN document_text t ON t.sha256 = f.sha256
  WHERE t.occurred_at IS NOT NULL
  GROUP BY f.chat, substr(t.occurred_at, 1, 10)
  UNION ALL
  SELECT 'money', id, posted_at, 0 FROM transactions
) ORDER BY at, area, key;
CREATE TRIGGER item_changes_once BEFORE INSERT ON item_changes
BEGIN DELETE FROM item_changes WHERE area = NEW.area AND key = NEW.key; END;

CREATE TRIGGER mail_changed AFTER INSERT ON document_text
WHEN NEW.attachment_of IS NULL AND EXISTS (
  SELECT 1 FROM documents d
  WHERE d.sha256 = NEW.sha256 AND d.source IN ('gmail', 'proton')
    AND d.mime IN ('message/rfc822', 'application/x-eido-mail-not-read')
)
BEGIN
  INSERT INTO item_changes (area, key)
  SELECT 'email', v.sha256 FROM documents d
  JOIN documents v ON v.source_ref = d.source_ref AND v.source = d.source
  WHERE d.sha256 = NEW.sha256 ORDER BY v.rowid LIMIT 1;
END;
CREATE TRIGGER file_added AFTER INSERT ON document_heads
WHEN NEW.sha256 IS NOT NULL AND NEW.source IN ('drive', 'files', 'proton-drive', 'upload')
BEGIN
  INSERT INTO item_changes (area, key)
  SELECT 'docs', sha256 FROM documents
  WHERE source_ref = NEW.source_ref AND source = NEW.source ORDER BY rowid LIMIT 1;
END;
CREATE TRIGGER file_changed AFTER UPDATE ON document_heads
WHEN NEW.sha256 IS NOT OLD.sha256 AND NEW.source IN ('drive', 'files', 'proton-drive', 'upload')
BEGIN
  INSERT INTO item_changes (area, key)
  SELECT 'docs', sha256 FROM documents
  WHERE source_ref = NEW.source_ref AND source = NEW.source ORDER BY rowid LIMIT 1;
END;
CREATE TRIGGER file_removed AFTER DELETE ON document_heads
WHEN OLD.sha256 IS NOT NULL AND OLD.source IN ('drive', 'files', 'proton-drive', 'upload')
BEGIN
  INSERT INTO item_changes (area, key)
  SELECT 'docs', sha256 FROM documents
  WHERE source_ref = OLD.source_ref AND source = OLD.source ORDER BY rowid LIMIT 1;
END;
-- The one-way fill of an empty body gives a stored version its text.
CREATE TRIGGER file_text_filled AFTER UPDATE ON document_text
WHEN OLD.body = '' AND NEW.body <> ''
BEGIN
  INSERT INTO item_changes (area, key)
  SELECT 'docs', v.sha256 FROM document_heads h
  JOIN documents v ON v.source_ref = h.source_ref AND v.source = h.source
  WHERE h.sha256 = NEW.sha256 AND h.source IN ('drive', 'files', 'proton-drive', 'upload')
  ORDER BY v.rowid LIMIT 1;
END;
CREATE TRIGGER text_added AFTER INSERT ON message_facts
BEGIN
  INSERT INTO item_changes (area, key)
  SELECT 'texts', substr(occurred_at, 1, 10) || ' ' || NEW.chat FROM document_text
  WHERE sha256 = NEW.sha256 AND occurred_at IS NOT NULL;
END;
-- A purge clears the text, and with it the day, before it drops the facts. Whichever goes first
-- still finds the other.
CREATE TRIGGER text_cleared AFTER UPDATE ON document_text
WHEN OLD.occurred_at IS NOT NULL AND NEW.occurred_at IS NULL
BEGIN
  INSERT INTO item_changes (area, key)
  SELECT 'texts', substr(OLD.occurred_at, 1, 10) || ' ' || chat FROM message_facts
  WHERE sha256 = NEW.sha256;
END;
CREATE TRIGGER text_removed AFTER DELETE ON message_facts
BEGIN
  INSERT INTO item_changes (area, key)
  SELECT 'texts', substr(occurred_at, 1, 10) || ' ' || OLD.chat FROM document_text
  WHERE sha256 = OLD.sha256 AND occurred_at IS NOT NULL;
END;
CREATE TRIGGER transaction_added AFTER INSERT ON transactions
BEGIN INSERT INTO item_changes (area, key) VALUES ('money', NEW.id); END;
CREATE TRIGGER transaction_changed AFTER UPDATE ON transactions
WHEN NEW.posted_at IS NOT OLD.posted_at OR NEW.amount_cents IS NOT OLD.amount_cents
  OR NEW.currency IS NOT OLD.currency OR NEW.description IS NOT OLD.description
  OR NEW.category IS NOT OLD.category OR NEW.account_id IS NOT OLD.account_id
BEGIN INSERT INTO item_changes (area, key) VALUES ('money', NEW.id); END;
CREATE TRIGGER transaction_removed AFTER DELETE ON transactions
BEGIN INSERT INTO item_changes (area, key) VALUES ('money', OLD.id); END;

CREATE TABLE things_todo_now (
  todo_id TEXT PRIMARY KEY CHECK (length(todo_id) > 0),
  item_json TEXT NOT NULL CHECK (json_valid(item_json)),
  gone INTEGER NOT NULL DEFAULT 0 CHECK (gone IN (0, 1))
);
CREATE TRIGGER todo_added AFTER INSERT ON things_todo_now
BEGIN INSERT INTO item_changes (area, key) VALUES ('todos', NEW.todo_id); END;
CREATE TRIGGER todo_changed AFTER UPDATE ON things_todo_now
WHEN NEW.item_json IS NOT OLD.item_json OR NEW.gone IS NOT OLD.gone
BEGIN INSERT INTO item_changes (area, key) VALUES ('todos', NEW.todo_id); END;

CREATE TABLE changes_awaited (
  area TEXT NOT NULL,
  key TEXT NOT NULL,
  PRIMARY KEY (area, key)
);
CREATE TABLE change_feed (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  feed_id TEXT NOT NULL CHECK (length(feed_id) = 36)
);
INSERT INTO change_feed (id, feed_id)
SELECT 1, substr(hex, 1, 8) || '-' || substr(hex, 9, 4) || '-4' || substr(hex, 14, 3) || '-8'
  || substr(hex, 18, 3) || '-' || substr(hex, 21, 12)
FROM (SELECT lower(hex(randomblob(16))) AS hex);

CREATE TABLE sync_runs (
  connector TEXT PRIMARY KEY CHECK (length(connector) > 0),
  started_at TEXT NOT NULL,
  synced_at TEXT,
  caught_up INTEGER NOT NULL DEFAULT 0 CHECK (caught_up IN (0, 1)),
  first_seq INTEGER,
  off INTEGER NOT NULL DEFAULT 0 CHECK (off IN (0, 1))
);
INSERT INTO sync_runs (connector, started_at, synced_at, caught_up, first_seq)
SELECT connector, updated_at, updated_at,
  NOT EXISTS (SELECT 1 FROM accounts WHERE backfill_pending = 1),
  (SELECT COALESCE(max(seq), 0) FROM item_changes)
FROM cursors WHERE connector = 'simplefin' AND stream = 'transactions';
`,
  // v30: whether a mail held characters that hide text (ADR 0026). They are taken out of the stored
  // text, so only the sync that parsed the mail can tell. NULL is a mail stored before this.
  `
ALTER TABLE mail_message_facts ADD COLUMN hidden_text INTEGER CHECK (hidden_text IN (0, 1));
`,
  // v31: what core knows of each open conversation. A row, with the names and the mark under it, is
  // there only while the owner's signed choice opens the conversation. `history` says whether it was
  // read from its start: conversations indexed before this version are read once more, which stores
  // nothing twice. `message_people.name` is a label from the owner's contacts and decides nothing.
  // `message_removed` lists the messages the owner deleted or unsent, so that a conversation that is
  // closed and opened again gets every other text back. `message_facts.mac_rowid` is the message's row
  // in chat.db, which says in which order the messages reached the Mac; it is null for what was
  // stored before. `message_clears` holds what the owner sorted in eido, how far they had seen the
  // conversation then (its newest text, and the last row read from the Mac), and the owed replies
  // that closed with it.
  // `item_changes` names a day of texts by its chat, whose id holds a phone number, so a conversation
  // that closes leaves the list, and nobody is told that its days are gone. Its days are listed again
  // once the gate says who is in it: until then nobody is given them. A new name in the owner's
  // contacts is a label, and no change of a text. A day listed then, or by a text that came before the
  // conversation was read from its start, has a `changed_at` of 0: it was there before, so no
  // caller is given an old one as news.
  `
ALTER TABLE message_facts ADD COLUMN mac_rowid INTEGER;
CREATE TABLE message_chats (
  chat TEXT PRIMARY KEY CHECK (length(chat) > 0),
  history TEXT NOT NULL CHECK (history IN ('waiting', 'reading', 'done')),
  is_group INTEGER CHECK (is_group IN (0, 1)),   -- NULL until the gate has said who is in it
  title TEXT,
  service TEXT
);
INSERT INTO message_chats (chat, history)
  SELECT chat, 'waiting' FROM message_facts UNION SELECT chat, 'waiting' FROM message_answers;
CREATE TABLE message_people (
  chat TEXT NOT NULL REFERENCES message_chats(chat) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  handle TEXT NOT NULL,
  name TEXT,
  PRIMARY KEY (chat, position)
);
CREATE TABLE message_removed (guid TEXT PRIMARY KEY);
CREATE TABLE message_clears (
  chat TEXT PRIMARY KEY REFERENCES message_chats(chat) ON DELETE CASCADE,
  through_at TEXT NOT NULL,
  through_rowid INTEGER NOT NULL,
  dismissed_json TEXT NOT NULL CHECK (json_valid(dismissed_json))
);
DELETE FROM item_changes
  WHERE area = 'texts' AND substr(key, 12) NOT IN (SELECT chat FROM message_chats);
DROP TRIGGER text_added;
CREATE TRIGGER text_added AFTER INSERT ON message_facts
BEGIN
  INSERT INTO item_changes (area, key, changed_at)
  SELECT 'texts', substr(occurred_at, 1, 10) || ' ' || NEW.chat,
    CASE WHEN EXISTS (
      SELECT 1 FROM message_chats WHERE chat = NEW.chat AND history = 'done'
    ) THEN NULL ELSE 0 END
  FROM document_text WHERE sha256 = NEW.sha256 AND occurred_at IS NOT NULL;
END;
CREATE TRIGGER chat_named AFTER UPDATE ON message_chats
WHEN OLD.is_group IS NULL AND NEW.is_group IS NOT NULL
BEGIN
  INSERT INTO item_changes (area, key, changed_at)
  SELECT DISTINCT 'texts', substr(t.occurred_at, 1, 10) || ' ' || f.chat, 0
  FROM message_facts f JOIN document_text t ON t.sha256 = f.sha256
  WHERE f.chat = NEW.chat AND t.occurred_at IS NOT NULL ORDER BY 2;
END;
CREATE TRIGGER chat_closed AFTER DELETE ON message_chats
BEGIN
  DELETE FROM item_changes WHERE area = 'texts' AND substr(key, 12) = OLD.chat;
  DELETE FROM changes_awaited WHERE area = 'texts' AND substr(key, 12) = OLD.chat;
END;
`,
  // v32: a removed text leaves the search index at once, where it otherwise stays readable in the
  // file until its segment is merged. The option is stored in the index. The rebuild drops what was
  // removed before it, and matches the index to the rows after the VACUUM in `openIndex`.
  `
INSERT INTO document_fts(document_fts, rank) VALUES ('secure-delete', 1);
INSERT INTO document_fts(document_fts) VALUES ('rebuild');
`,
  // v33: the reply that each thread has in the gate. `obligation_id` is null for a text that answers
  // a conversation without an owed reply. `chat` is set for a text conversation, whose row goes when
  // it closes, for its thread key holds the other person's number. The table was made by the first
  // draft before, so an older file may have none.
  `
CREATE TABLE IF NOT EXISTS reply_drafts (
  thread_key TEXT PRIMARY KEY,
  obligation_id INTEGER NOT NULL,
  intent_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
ALTER TABLE reply_drafts RENAME TO reply_drafts_v32;
CREATE TABLE reply_drafts (
  thread_key TEXT PRIMARY KEY,
  chat TEXT REFERENCES message_chats(chat) ON DELETE CASCADE,
  obligation_id INTEGER,
  intent_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX reply_drafts_chat ON reply_drafts(chat) WHERE chat IS NOT NULL;
WITH drafts AS (
  SELECT *, CASE WHEN json_valid(thread_key) AND json_extract(thread_key, '$[0]') = 'messages'
    THEN substr(json_extract(thread_key, '$[2]'), length('messages:') + 1) END AS chat
  FROM reply_drafts_v32
)
INSERT INTO reply_drafts (thread_key, chat, obligation_id, intent_id, created_at)
  SELECT thread_key, chat, obligation_id, intent_id, created_at FROM drafts
  WHERE chat IS NULL OR chat IN (SELECT chat FROM message_chats);
DROP TABLE reply_drafts_v32;
`,
  // v34: clearing the inbox. The first four tables are a copy of what the mailboxes said at the last
  // read, and each read replaces its account's rows: every inbox message, the names of the owner's
  // own labels and folders, and who the mail filed there is from. The next two hold what the owner
  // changed, by group id and by sender address in lower case; a sender with no group stays in the
  // inbox. `catch_up_guesses` is the local model's answer per sender, and `catch_up_batches` the
  // batches proposed to the gate, to read the inbox again once one has changed it.
  `
CREATE TABLE catch_up_reads (
  source TEXT NOT NULL,
  mailbox_id TEXT NOT NULL,
  uid_validity TEXT,
  read_at TEXT NOT NULL,
  PRIMARY KEY (source, mailbox_id)
);
CREATE TABLE catch_up_entries (
  source TEXT NOT NULL,
  mailbox_id TEXT NOT NULL,
  seq INTEGER NOT NULL,              -- the UID, or the place in Gmail's list
  entry_id TEXT,                     -- what the gate knows the message by; NULL: it has no such id
  source_ref TEXT NOT NULL,          -- documents.source_ref
  thread_id TEXT,                    -- as the mailbox gave it, for mail that is not indexed
  sender TEXT NOT NULL,              -- lower case; '' when it is not known
  date TEXT,
  unread INTEGER NOT NULL CHECK (unread IN (0, 1)),
  starred INTEGER NOT NULL CHECK (starred IN (0, 1)),
  PRIMARY KEY (source, mailbox_id, seq)
) WITHOUT ROWID;
CREATE TABLE catch_up_labels (
  source TEXT NOT NULL,
  mailbox_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('label', 'folder')),
  name TEXT NOT NULL,
  PRIMARY KEY (source, mailbox_id, kind, name)
) WITHOUT ROWID;
CREATE TABLE catch_up_filed (
  source TEXT NOT NULL,
  mailbox_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  PRIMARY KEY (source, mailbox_id, kind, name, entry_id)
) WITHOUT ROWID;
CREATE TABLE catch_up_groups (
  id TEXT PRIMARY KEY,
  name TEXT,
  is_on INTEGER CHECK (is_on IN (0, 1)),
  change_json TEXT CHECK (change_json IS NULL OR json_valid(change_json))
);
CREATE TABLE catch_up_senders (
  address TEXT PRIMARY KEY CHECK (length(address) > 0),
  group_id TEXT,
  set_at TEXT NOT NULL
);
CREATE TABLE catch_up_guesses (
  address TEXT PRIMARY KEY CHECK (length(address) > 0),
  version TEXT NOT NULL,             -- the prompt and the model that answered
  category TEXT                      -- NULL: it was not sure
);
CREATE TABLE catch_up_batches (
  intent_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,               -- the gate's state when last asked
  seen TEXT,                         -- what the gate said then, to notice a stop or an undo
  ended_at TEXT
);
`,
  // v35: `content_hash` is over what a Proton mail says and brings, whatever the hosts on its way
  // wrote around that, to know the mail again: one stored before this is known by its title, text
  // and date.
  `
ALTER TABLE mail_message_facts ADD COLUMN content_hash TEXT CHECK (length(content_hash) = 64);
`,
  // v36: a mail that could not be read is read again after an update of the parser (#1543), and
  // what was kept of it, its headers alone, gives way to the whole mail under the same id. So for
  // such a mail only, the rows can be deleted; the foreign keys see to it that its document comes
  // back in the same transaction. Once it was read it is as immutable as any other.
  `
DROP TRIGGER documents_no_delete;
CREATE TRIGGER documents_no_delete BEFORE DELETE ON documents
WHEN OLD.mime <> 'application/x-eido-mail-not-read'
BEGIN SELECT RAISE(ABORT, 'documents are immutable'); END;
DROP TRIGGER document_text_no_delete;
CREATE TRIGGER document_text_no_delete BEFORE DELETE ON document_text
WHEN NOT EXISTS (
  SELECT 1 FROM documents d WHERE d.sha256 = OLD.sha256 AND d.mime = 'application/x-eido-mail-not-read'
)
BEGIN SELECT RAISE(ABORT, 'document text is immutable'); END;
CREATE TRIGGER document_text_ad AFTER DELETE ON document_text
BEGIN
  INSERT INTO document_fts(document_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
END;
DROP TRIGGER mail_addresses_no_delete;
CREATE TRIGGER mail_addresses_no_delete BEFORE DELETE ON mail_addresses
WHEN NOT EXISTS (
  SELECT 1 FROM documents d WHERE d.sha256 = OLD.sha256 AND d.mime = 'application/x-eido-mail-not-read'
)
BEGIN SELECT RAISE(ABORT, 'mail addresses are immutable'); END;
DROP TRIGGER mail_message_facts_no_delete;
CREATE TRIGGER mail_message_facts_no_delete BEFORE DELETE ON mail_message_facts
WHEN NOT EXISTS (
  SELECT 1 FROM documents d WHERE d.sha256 = OLD.sha256 AND d.mime = 'application/x-eido-mail-not-read'
)
BEGIN SELECT RAISE(ABORT, 'mail message facts are immutable'); END;
DROP TRIGGER mail_message_signals_no_delete;
CREATE TRIGGER mail_message_signals_no_delete BEFORE DELETE ON mail_message_signals
WHEN NOT EXISTS (
  SELECT 1 FROM documents d WHERE d.sha256 = OLD.sha256 AND d.mime = 'application/x-eido-mail-not-read'
)
BEGIN SELECT RAISE(ABORT, 'mail message signals are immutable'); END;
DROP TRIGGER mail_checks_no_delete;
CREATE TRIGGER mail_checks_no_delete BEFORE DELETE ON mail_checks
WHEN NOT EXISTS (
  SELECT 1 FROM documents d WHERE d.sha256 = OLD.sha256 AND d.mime = 'application/x-eido-mail-not-read'
)
BEGIN SELECT RAISE(ABORT, 'mail checks are immutable'); END;
`,
]

/**
 * The `application_id` the backup gives its copy of this file (infra/backup/copy-database.ts); the
 * live file has none. "eido" in ASCII.
 */
export const COPY_MARK = 0x6569646f

/**
 * Gives the list of changes another name. For an older copy of the database: its numbers will be
 * used again for other changes, so a place in the list as it was says nothing about this one.
 */
export function renewFeed(db: DatabaseSync): string {
  const id = randomUUID()
  db.prepare("UPDATE change_feed SET feed_id = ?").run(id)
  return id
}

/** How long a statement waits for somebody else's lock. */
const BUSY_MS = 5_000
/**
 * How long a migration waits for one. A backup reads the whole file and lets nothing be written for
 * as long as that takes, and an update has stopped everything else by then (ADR 0029).
 */
const MIGRATION_BUSY_MS = 5 * 60_000

/** Runs migrations on an open database with the patience they need, and puts the usual limit back. */
export function migrating(db: DatabaseSync, work: () => void): void {
  db.exec(`PRAGMA busy_timeout = ${String(MIGRATION_BUSY_MS)}`)
  work()
  db.exec(`PRAGMA busy_timeout = ${String(BUSY_MS)}`)
}

/**
 * Open (or create) the index database and bring its schema to the current version. Idempotent.
 * One from a newer eido is refused before anything is written to it, so that eido can still use it.
 * `check` runs then too: it throws when another schema in the same file is newer.
 */
export function openIndex(
  path: string = DEFAULT_DB_PATH,
  check?: (db: DatabaseSync) => void
): DatabaseSync {
  const db = new DatabaseSync(path)
  db.exec("PRAGMA foreign_keys = ON")
  db.exec(`PRAGMA busy_timeout = ${String(BUSY_MS)}`)
  // What is deleted is overwritten with zeros, so a removed text cannot be read from the file.
  db.exec("PRAGMA secure_delete = ON")
  const row = db.prepare("PRAGMA user_version").get()
  const version = Number(row?.["user_version"] ?? 0)
  if (version > SCHEMA_VERSION) {
    db.close()
    throw new Error(
      `index schema version ${version} is newer than supported ${SCHEMA_VERSION}`
    )
  }
  try {
    check?.(db)
  } catch (error) {
    db.close()
    throw error
  }
  migrating(db, () => {
    // Up to v31 deleted text was not overwritten, and only a file written anew holds no trace of it.
    // Outside a transaction, as VACUUM has to be; v32 follows, so a start that is stopped in between
    // does it again.
    if (version > 0 && version < 32) db.exec("VACUUM")
    // Each migration and its version bump commit together, so a failure leaves the previous version.
    for (let next = version + 1; next <= SCHEMA_VERSION; next++) {
      db.exec("BEGIN")
      try {
        db.exec(MIGRATIONS[next - 1] ?? "")
        db.exec(`PRAGMA user_version = ${next}`)
        db.exec("COMMIT")
      } catch (error) {
        // SQLite has rolled back by itself after some errors, such as a full disk.
        if (db.isTransaction) db.exec("ROLLBACK")
        throw error
      }
    }
  })
  if (
    db.prepare("PRAGMA application_id").get()?.["application_id"] === COPY_MARK
  ) {
    renewFeed(db)
    db.exec("PRAGMA application_id = 0")
  }
  return db
}
