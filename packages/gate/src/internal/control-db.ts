import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
} from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { append } from "./audit"
import { payloadHash } from "./canonical"

// Ordered migrations, tracked with PRAGMA user_version. Append new entries; never edit applied ones.
const MIGRATIONS: readonly (string | ((db: DatabaseSync) => void))[] = [
  `CREATE TABLE audit_log (
     seq         INTEGER PRIMARY KEY AUTOINCREMENT,
     ts          TEXT NOT NULL,
     actor       TEXT NOT NULL,
     action      TEXT NOT NULL,
     target      TEXT NOT NULL,
     detail_hash TEXT NOT NULL,
     prev_hash   TEXT NOT NULL
   );
   CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
   CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;`,
  // Pinned connector manifests (#10). drift_json holds the added and removed tool names from the
  // checkDrift call that disabled the connector; pinManifest clears it.
  `CREATE TABLE connectors (
     name                 TEXT PRIMARY KEY,
     manifest_json        TEXT NOT NULL,
     manifest_hash        TEXT NOT NULL,
     pinned_at            TEXT NOT NULL,
     enabled              INTEGER NOT NULL CHECK (enabled IN (0, 1)),
     health               TEXT NOT NULL CHECK (health IN ('healthy', 'degraded', 'open')),
     consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
     drift_json           TEXT
   ) STRICT;`,
  // Intents and their state transitions (#11). payload_json is the canonical (RFC 8785) intent
  // and payload_hash its SHA-256; reason says why an intent was rejected. intent_events links
  // each transition to its audit_log row, so an intent's history is read from the audit chain.
  `CREATE TABLE intents (
     id              TEXT PRIMARY KEY,
     kind            TEXT NOT NULL,
     payload_json    TEXT NOT NULL,
     payload_hash    TEXT NOT NULL,
     tier            TEXT NOT NULL CHECK (tier IN ('auto', 'approval', 'forbidden')),
     state           TEXT NOT NULL CHECK (state IN ('proposed', 'pending', 'approved', 'rejected', 'executed', 'failed')),
     origin          TEXT NOT NULL CHECK (origin IN ('reactive', 'proactive', 'task')),
     edited_from     TEXT REFERENCES intents (id),
     task_id         TEXT,
     context_pack_id TEXT,
     reason          TEXT,
     created_at      TEXT NOT NULL
   ) STRICT;
   CREATE INDEX intents_state ON intents (state, created_at);
   CREATE TABLE intent_events (
     audit_seq  INTEGER PRIMARY KEY REFERENCES audit_log (seq),
     intent_id  TEXT NOT NULL REFERENCES intents (id),
     from_state TEXT,
     to_state   TEXT NOT NULL,
     reason     TEXT
   ) STRICT;
   CREATE INDEX intent_events_intent ON intent_events (intent_id, audit_seq);
   CREATE TRIGGER intent_events_no_update BEFORE UPDATE ON intent_events BEGIN SELECT RAISE(ABORT, 'intent_events is append-only'); END;
   CREATE TRIGGER intent_events_no_delete BEFORE DELETE ON intent_events BEGIN SELECT RAISE(ABORT, 'intent_events is append-only'); END;`,
  // Approvals (#15). current_nonce is the one nonce an approval of the intent may be signed over;
  // approval_nonces keeps every nonce issued, so none is valid twice. credentials holds the
  // enrolled passkeys: public_key is the SubjectPublicKeyInfo DER as base64url, sign_count the
  // highest counter seen. approvals holds one row per decision; nonce and intent_id are unique.
  // registration_challenges are the single-use challenges for passkey enrolment on the Mac.
  `ALTER TABLE intents ADD COLUMN current_nonce TEXT;
   CREATE TABLE approval_nonces (
     nonce     TEXT PRIMARY KEY,
     intent_id TEXT NOT NULL REFERENCES intents (id),
     issued_at TEXT NOT NULL,
     used_at   TEXT
   ) STRICT;
   CREATE TABLE credentials (
     credential_id TEXT PRIMARY KEY,
     public_key    TEXT NOT NULL,
     sign_count    INTEGER NOT NULL CHECK (sign_count >= 0),
     created_at    TEXT NOT NULL,
     revoked_at    TEXT
   ) STRICT;
   CREATE TABLE approvals (
     intent_id     TEXT PRIMARY KEY REFERENCES intents (id),
     bundle_hash   TEXT NOT NULL,
     decision      TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
     signature     TEXT,
     credential_id TEXT REFERENCES credentials (credential_id),
     sign_count    INTEGER,
     nonce         TEXT UNIQUE REFERENCES approval_nonces (nonce),
     decided_at    TEXT NOT NULL,
     reason_code   TEXT,
     CHECK (decision = 'rejected' OR (signature IS NOT NULL AND credential_id IS NOT NULL AND sign_count IS NOT NULL AND nonce IS NOT NULL))
   ) STRICT;
   CREATE TABLE registration_challenges (
     challenge TEXT PRIMARY KEY,
     issued_at TEXT NOT NULL,
     used_at   TEXT
   ) STRICT;`,
  // Durable, single-attempt claims survive process restarts: an uncertain external outcome is
  // never retried automatically, so a claim row that is never completed stays and refuses every
  // retry. The one exception is a request that was certainly never sent (the session bridge was
  // unreachable, #893): the executor deletes that claim so the same intent can run again.
  // Successful results and inverses are bound to an audit row.
  `CREATE TABLE execution_attempts (
     intent_id TEXT NOT NULL REFERENCES intents(id),
     direction TEXT NOT NULL CHECK(direction IN ('execute', 'undo')),
     started_at TEXT NOT NULL,
     PRIMARY KEY(intent_id, direction)
   ) STRICT;
   CREATE TABLE executions (
     intent_id TEXT PRIMARY KEY REFERENCES intents(id),
     upstream_ref TEXT,
     result TEXT NOT NULL,
     inverse_op TEXT,
     audit_seq INTEGER NOT NULL UNIQUE REFERENCES audit_log(seq)
   ) STRICT;
   CREATE TABLE execution_undos (
     intent_id TEXT PRIMARY KEY REFERENCES executions(intent_id),
     upstream_ref TEXT,
     result TEXT NOT NULL,
     audit_seq INTEGER NOT NULL UNIQUE REFERENCES audit_log(seq)
   ) STRICT;`,
  // Signed control changes (#160). Unsigned legacy pins must be reviewed before reuse.
  (db) => {
    db.exec(`ALTER TABLE connectors ADD COLUMN pin_approval_ref_hash TEXT;
      CREATE TABLE control_approvals (
        id TEXT PRIMARY KEY,
        purpose TEXT NOT NULL CHECK (purpose IN ('manifest.pin', 'policy.set')),
        target TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        nonce TEXT NOT NULL UNIQUE,
        issued_at TEXT NOT NULL,
        superseded_at TEXT,
        used_at TEXT,
        approval_ref_hash TEXT UNIQUE,
        credential_hash TEXT,
        signature_hash TEXT,
        sign_count INTEGER,
        audit_seq INTEGER REFERENCES audit_log(seq),
        CHECK (used_at IS NULL OR (approval_ref_hash IS NOT NULL AND credential_hash IS NOT NULL AND signature_hash IS NOT NULL AND sign_count IS NOT NULL AND audit_seq IS NOT NULL))
      ) STRICT;
      CREATE TRIGGER control_approval_binding_immutable BEFORE UPDATE OF id, purpose, target, payload_hash, nonce, issued_at ON control_approvals BEGIN SELECT RAISE(ABORT, 'control approval binding is immutable'); END;
      CREATE TRIGGER control_approval_consumed_immutable BEFORE UPDATE ON control_approvals WHEN OLD.used_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'consumed control approval is immutable'); END;
      CREATE TRIGGER control_approval_consumed_no_delete BEFORE DELETE ON control_approvals WHEN OLD.used_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'consumed control approval is immutable'); END;
      CREATE TABLE approved_policy (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        payload_json TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        approval_id TEXT NOT NULL REFERENCES control_approvals(id)
      ) STRICT;`)
    for (const row of db
      .prepare("SELECT name, manifest_hash FROM connectors WHERE enabled = 1")
      .all()) {
      append(db, {
        actor: "system",
        action: "connector.disabled_unsigned",
        target: String(row["name"]),
        detailHash: payloadHash({ manifestHash: String(row["manifest_hash"]) }),
      })
    }
    db.exec("UPDATE connectors SET enabled = 0 WHERE enabled = 1")
  },
  // The phone listener (#85). rationale is the agent's display-only note on an intent, never
  // part of its payload or hash; document_ids_json the JSON array of document ids it was built
  // from. login_challenges are single-use passkey login challenges; sessions holds the SHA-256
  // of each session cookie value, never the value itself.
  `ALTER TABLE intents ADD COLUMN rationale TEXT;
   ALTER TABLE intents ADD COLUMN document_ids_json TEXT;
   CREATE TABLE login_challenges (
     challenge  TEXT PRIMARY KEY,
     issued_at  TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     used_at    TEXT
   ) STRICT;
   CREATE TABLE sessions (
     token_hash    TEXT PRIMARY KEY,
     credential_id TEXT NOT NULL REFERENCES credentials (credential_id),
     created_at    TEXT NOT NULL,
     expires_at    TEXT NOT NULL
   ) STRICT;`,
  // Connector health backoff and the short lived half-open read lease (#24).
  `ALTER TABLE connectors ADD COLUMN next_attempt_at TEXT;
   ALTER TABLE connectors ADD COLUMN last_error TEXT;
   ALTER TABLE connectors ADD COLUMN probe_started_at TEXT;
   ALTER TABLE connectors ADD COLUMN probe_lease_id TEXT;
   ALTER TABLE connectors ADD COLUMN health_generation INTEGER NOT NULL DEFAULT 0;`,
  // Count-only push subscriptions and durable coalescing state (#16). The exact binding's
  // signed policy.set approval is checked again before each outbound request.
  `CREATE TABLE push_subscriptions (
     id TEXT PRIMARY KEY,
     endpoint TEXT NOT NULL UNIQUE,
     p256dh TEXT NOT NULL,
     auth TEXT NOT NULL,
     created_at TEXT NOT NULL,
     revoked_at TEXT,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;
   CREATE TABLE push_state (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     due_at INTEGER,
     last_attempt_at INTEGER
   ) STRICT;
   INSERT INTO push_state (singleton) VALUES (1);`,
  // Time of the last successful connector read, for the phone's connector settings (#397).
  // Existing rows have no recorded success.
  `ALTER TABLE connectors ADD COLUMN last_success_at TEXT;`,
  // Single-use enrolment codes issued on the Mac (#78). Only the SHA-256 of the normalised code
  // is stored. Issuing a new code supersedes every earlier unused one.
  `CREATE TABLE enrolment_codes (
     code_hash TEXT PRIMARY KEY,
     issued_at TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     used_at TEXT,
     superseded_at TEXT
   ) STRICT;`,
  // Profile audit HMAC key fingerprints bind each epoch to its vault secret (#204).
  `CREATE TABLE profile_audit_keys (
     epoch TEXT PRIMARY KEY,
     key_hash TEXT NOT NULL
   ) STRICT;`,
  // The owner-signed local file roots (#313). Loaded only after its policy.set approval on
  // target file-roots, its audit row and the chain verify, and only if it is the latest.
  `CREATE TABLE approved_file_roots (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;`,
  // The fence's injection flag on an intent (#300): a JSON GateIntentInjection, NULL for an intent
  // from clean material. Display-only on the approval card, never part of the payload or its hash.
  `ALTER TABLE intents ADD COLUMN injection_reasons_json TEXT;`,
  // A connector's daily request quota (#51): the local day (YYYY-MM-DD) the count belongs to, and
  // the upstream requests the proxy sent that day. Only connectors whose manifest sets a
  // health.rateLimit use them.
  `ALTER TABLE connectors ADD COLUMN quota_day TEXT;
   ALTER TABLE connectors ADD COLUMN quota_requests INTEGER NOT NULL DEFAULT 0;`,
  // The owner-signed sensitivity configuration overrides (#304). Loaded only after its
  // policy.set approval on target sensitivity, its audit row and the chain verify.
  `CREATE TABLE approved_sensitivity (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;`,
  // The Bridge certificate pin the stored Bridge password belongs to (#661). When the gate runs
  // with another pin, it deletes the password before anything can send it to the new endpoint.
  `CREATE TABLE bridge_password_pin (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     certificate_sha256 TEXT NOT NULL
   ) STRICT;`,
  // The gate's Ed25519 keypair for signing web session cookies (#678).
  `CREATE TABLE web_session_keys (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     private_key_jwk TEXT NOT NULL,
     public_key_jwk TEXT NOT NULL,
     created_at TEXT NOT NULL
   ) STRICT;`,
  // The connected Google account's email address for the Connections card (#672).
  `ALTER TABLE connectors ADD COLUMN account_email TEXT;`,
  // Owner recovery keys and the 24-hour recoveries started with them (issue 682). Only the salted
  // scrypt digest of a key is stored. One unused key is active at a time.
  `CREATE TABLE recovery_keys (
     key_id TEXT PRIMARY KEY,
     salt TEXT NOT NULL,
     digest TEXT NOT NULL,
     issued_at TEXT NOT NULL,
     consumed_at TEXT,
     superseded_at TEXT
   ) STRICT;
   CREATE UNIQUE INDEX recovery_keys_one_active ON recovery_keys((1))
     WHERE consumed_at IS NULL AND superseded_at IS NULL;
   CREATE TABLE recoveries (
     id TEXT PRIMARY KEY,
     key_id TEXT NOT NULL REFERENCES recovery_keys(key_id),
     started_at TEXT NOT NULL,
     matures_at TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     cancelled_at TEXT,
     completed_at TEXT
   ) STRICT;`,
  // The owner-signed inference bucket list (#1055, ADR 0012). Served to core only after its
  // policy.set approval on target inference-routes, its audit row and the chain verify, and
  // only if it is the latest.
  `CREATE TABLE approved_inference_routes (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;`,
  // One row per remote inference call (#1056, ADR 0012 decision 7), linked to its
  // inference.remote audit row, whose detail hash is the hash of exactly these fields. Hashes
  // and counts only: no prompt, reply or key. Append-only, like the audit log.
  `CREATE TABLE inference_remote_calls (
     audit_seq INTEGER PRIMARY KEY REFERENCES audit_log(seq),
     kind TEXT NOT NULL,
     bucket TEXT,
     vendor TEXT,
     model TEXT,
     request_sha256 TEXT NOT NULL,
     reply_sha256 TEXT,
     input_tokens INTEGER,
     output_tokens INTEGER,
     started_at TEXT NOT NULL,
     duration_ms INTEGER NOT NULL,
     outcome TEXT NOT NULL,
     headroom TEXT NOT NULL CHECK (headroom IN ('off', 'used', 'unavailable')),
     headroom_retrievals INTEGER NOT NULL
   ) STRICT;
   CREATE TRIGGER inference_remote_calls_no_update BEFORE UPDATE ON inference_remote_calls BEGIN SELECT RAISE(ABORT, 'inference_remote_calls is append-only'); END;
   CREATE TRIGGER inference_remote_calls_no_delete BEFORE DELETE ON inference_remote_calls BEGIN SELECT RAISE(ABORT, 'inference_remote_calls is append-only'); END;`,
  // The Web Push reliability measurement (#40): one row per probe send, with the push service's
  // HTTP status, and the time the device's service worker logged it, converted to the gate's
  // clock when the device uploads its receipts. Ids and times only: no payload text. The
  // push_state column is the gate time of the last receipt upload, which says how far a missing
  // receipt can be trusted.
  `CREATE TABLE push_probes (
     id TEXT PRIMARY KEY,
     subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id),
     sent_at INTEGER NOT NULL,
     outcome TEXT NOT NULL,
     status INTEGER,
     received_at INTEGER
   ) STRICT;
   ALTER TABLE push_state ADD COLUMN receipts_uploaded_at INTEGER;`,
  // The owner-signed Messages allowlist (#1147, ADR 0017 decision 5). Read only after its
  // policy.set approval on target messages-conversations, its audit row and the chain verify,
  // and only if it is the latest.
  `CREATE TABLE approved_messages_conversations (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;`,
  // A credential is a browser passkey or the native app's Secure Enclave device key (#1170,
  // ADR 0016). The kind picks the clientData type its assertions must carry; existing rows are
  // passkeys.
  `ALTER TABLE credentials ADD COLUMN kind TEXT NOT NULL DEFAULT 'passkey' CHECK (kind IN ('passkey', 'device'));`,
  // The owner-signed settings toolkit limits (#1163, ADR 0015). Read only after its policy.set
  // approval on target settings-tools, its audit row and the chain verify, and only if it is the
  // latest.
  `CREATE TABLE approved_settings_tools (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;`,
  // The native app's APNs device tokens (#1176): one live token per enrolled device, registered
  // under that device's session. A token is dead once revoked_at is set (APNs answered 410 or
  // BadDeviceToken, the device was revoked, or the device registered a newer token).
  `CREATE TABLE apns_tokens (
     id TEXT PRIMARY KEY,
     credential_id TEXT NOT NULL REFERENCES credentials(credential_id),
     token TEXT NOT NULL,
     created_at TEXT NOT NULL,
     revoked_at TEXT
   ) STRICT;
   CREATE UNIQUE INDEX apns_tokens_live_device ON apns_tokens(credential_id) WHERE revoked_at IS NULL;`,
  // The owner-signed access table of the remote assistant connector (ADR 0019). Read only after
  // its policy.set approval on target assistant-access, its audit row and the chain verify, and
  // only if it is the latest.
  `CREATE TABLE approved_assistant_access (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;`,
  // The owner-signed Proton Pass settings (ADR 0021): which vendor keys are read from Pass. Read
  // only after their policy.set approval on target proton-pass, its audit row and the chain
  // verify, and only if it is the latest. Holds no token and no key.
  `CREATE TABLE approved_proton_pass (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;`,
  // The owner-signed Proton Drive folders (ADR 0022). Read only after their policy.set approval on
  // target proton-drive, its audit row and the chain verify, and only if it is the latest. Holds
  // the public half of each share link and no secret.
  `CREATE TABLE approved_proton_drive (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;`,
  // The rows of the audit page's `actions` view: everything but the background reads that worked,
  // which are nearly the whole log. Their list is spelled out because an applied migration never
  // changes; SQLite uses the index only while `GATE_AUDIT_READ_ACTIONS` is this same list.
  `CREATE INDEX audit_log_actions ON audit_log (seq) WHERE action NOT IN (
     'things.read.lists', 'things.read.items', 'things.read.projects', 'things.read.areas',
     'things.read.tags', 'messages.read.sync', 'messages.read.present',
     'messages.read.conversations', 'mail.read.folders', 'mail.read.state', 'mail.read.messages',
     'apple.read.list_calendars', 'apple.read.list_events', 'apple.read.list_reminder_lists',
     'apple.read.list_reminders', 'files.list', 'files.read', 'drive.list', 'drive.read',
     'things.read.items.not_found', 'egress_allowed');`,
  // The same index without the reads of Proton's unread marks (#1424), which follow every mail sync.
  `DROP INDEX audit_log_actions;
   CREATE INDEX audit_log_actions ON audit_log (seq) WHERE action NOT IN (
     'things.read.lists', 'things.read.items', 'things.read.projects', 'things.read.areas',
     'things.read.tags', 'messages.read.sync', 'messages.read.present',
     'messages.read.conversations', 'mail.read.folders', 'mail.read.state', 'mail.read.messages',
     'mail.read.flags', 'apple.read.list_calendars', 'apple.read.list_events',
     'apple.read.list_reminder_lists', 'apple.read.list_reminders', 'files.list', 'files.read',
     'drive.list', 'drive.read', 'things.read.items.not_found', 'egress_allowed');`,
  // The owner-signed access rules (ADR 0023): who gets what, for every area. Read only after their
  // policy.set approval on target access-rules, its audit row and the chain verify, and only if it
  // is the latest.
  `CREATE TABLE approved_access_rules (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;`,
  // What the owner closed since they last signed a setting (ADR 0023), one row per target. It needs
  // no signature because it can only take away; the control checkpoint covers it, so a row the gate
  // did not write, change or remove itself denies every authority read. base_approval_id is the
  // signature it narrows, NULL where nothing was signed yet.
  `CREATE TABLE control_narrowed (
     target           TEXT PRIMARY KEY,
     payload_json     TEXT NOT NULL,
     payload_hash     TEXT NOT NULL,
     base_approval_id TEXT REFERENCES control_approvals(id),
     audit_seq        INTEGER NOT NULL UNIQUE REFERENCES audit_log(seq)
   ) STRICT;
   CREATE TABLE access_suggestions_declined (
     id          TEXT PRIMARY KEY,
     declined_at TEXT NOT NULL
   ) STRICT;`,
  // A waiting step the owner approved with a tap (ADR 0023). It is its own table, so a tap can
  // never be read as a signature: the executor takes one only for a kind that needs no more.
  // `party` is who proposed an intent through a connector; NULL before this and for eido's own.
  `CREATE TABLE tap_approvals (
     intent_id    TEXT PRIMARY KEY REFERENCES intents (id),
     payload_hash TEXT NOT NULL,
     decided_at   TEXT NOT NULL
   ) STRICT;
   ALTER TABLE intents ADD COLUMN party TEXT;`,
  // What the owner approved, kept with the approval (ADR 0024), so a stored intent that is altered
  // before it runs can be compared with it and proposed again. The copy is never changed, and goes
  // when the write is done, when the owner discards it, when the proposal made from it is decided,
  // or with its intent. altered_resends holds
  // the one proposal made from an altered intent's copy; its key is what makes that once only.
  `CREATE TABLE approved_payloads (
     intent_id    TEXT PRIMARY KEY REFERENCES intents (id) ON DELETE CASCADE,
     payload_json TEXT NOT NULL
   ) STRICT;
   CREATE TRIGGER approved_payloads_no_update BEFORE UPDATE ON approved_payloads BEGIN SELECT RAISE(ABORT, 'approved_payloads is written once'); END;
   CREATE TRIGGER approved_payloads_done AFTER UPDATE OF state ON intents WHEN NEW.state = 'executed' BEGIN DELETE FROM approved_payloads WHERE intent_id = NEW.id; END;
   CREATE TABLE altered_resends (
     original_id TEXT PRIMARY KEY REFERENCES intents (id),
     intent_id   TEXT NOT NULL UNIQUE REFERENCES intents (id)
   ) STRICT;
   CREATE TRIGGER altered_resends_decided AFTER UPDATE OF state ON intents WHEN NEW.state IN ('approved', 'rejected') BEGIN DELETE FROM approved_payloads WHERE intent_id IN (SELECT original_id FROM altered_resends WHERE intent_id = NEW.id); END;
   CREATE TRIGGER altered_resends_no_update BEFORE UPDATE ON altered_resends BEGIN SELECT RAISE(ABORT, 'altered_resends is append-only'); END;
   CREATE TRIGGER altered_resends_no_delete BEFORE DELETE ON altered_resends BEGIN SELECT RAISE(ABORT, 'altered_resends is append-only'); END;`,
  // The two questions the gate asks the audit log on most requests: the rows about one thing (a
  // write's attempts, a connector's pin), and the newest row that moved control state. The log is
  // mostly background reads, and without these each question reads all of them. The actions are
  // CONTROL_ACTIONS (control-checkpoint.ts), and an edit there needs a migration that builds
  // `audit_log_control` again.
  `CREATE INDEX audit_log_target ON audit_log (target, action, seq);
   CREATE INDEX audit_log_control ON audit_log (seq) WHERE action IN (
     'connector.pinned', 'policy.changed', 'policy.sensitivity.changed', 'files.roots.changed',
     'inference.routes.changed', 'messages.conversations.changed', 'settings.tools.changed',
     'assistant.access.changed', 'pass.settings.changed', 'drive.folders.changed',
     'access.rules.changed', 'access.narrowed', 'credential.registered', 'credential.revoked',
     'connector.disabled_unanchored', 'control.epoch_established');`,
  // `request_keys` holds the name a caller gave a proposal before its first try, with a hash of what
  // it asked for, so the same request sent again finds that proposal (#1476). A key is never freed:
  // forgetting one could make a second change of it. `event_start` is when the event a change is
  // about begins as it stood when the change was proposed, for a payload that does not say it.
  `CREATE TABLE request_keys (
     party     TEXT NOT NULL,
     key       TEXT NOT NULL,
     call_hash TEXT NOT NULL,
     intent_id TEXT NOT NULL REFERENCES intents (id),
     PRIMARY KEY (party, key)
   ) STRICT;
   CREATE TRIGGER request_keys_no_update BEFORE UPDATE ON request_keys BEGIN SELECT RAISE(ABORT, 'request_keys is append-only'); END;
   CREATE TRIGGER request_keys_no_delete BEFORE DELETE ON request_keys BEGIN SELECT RAISE(ABORT, 'request_keys is append-only'); END;
   ALTER TABLE intents ADD COLUMN event_start TEXT;
   CREATE INDEX intents_edited_from ON intents (edited_from) WHERE edited_from IS NOT NULL;`,
  // What the catch-up call keeps between two calls (#1477). A bookmark is where one party's last read
  // stopped: places in core's list of changes and keyed hashes of what it saw, under the hash of the
  // token that party holds. `assistant_shown` says, by keyed hash, which items it was given and under
  // the hash of which rules, so it is told that one is gone only when it knew of it. `outages` holds each time the gate was away, and
  // `gate_awake` when it was last awake and whether it stopped on purpose. None holds any content.
  `CREATE TABLE assistant_bookmarks (
     token_hash TEXT PRIMARY KEY,
     party      TEXT NOT NULL,
     state_json TEXT NOT NULL,
     created_at TEXT NOT NULL
   ) STRICT;
   CREATE INDEX assistant_bookmarks_party ON assistant_bookmarks (party, created_at);
   CREATE TABLE assistant_shown (
     party      TEXT NOT NULL,
     ref        TEXT NOT NULL,
     rules_hash TEXT NOT NULL,
     shown_at   TEXT NOT NULL,
     PRIMARY KEY (party, ref)
   ) STRICT;
   CREATE TABLE assistant_change_key (
     id  INTEGER PRIMARY KEY CHECK (id = 1),
     key BLOB NOT NULL
   ) STRICT;
   CREATE TABLE outages (
     id         INTEGER PRIMARY KEY,
     started_at TEXT NOT NULL,
     ended_at   TEXT NOT NULL,
     reason     TEXT NOT NULL
   ) STRICT;
   CREATE TABLE gate_awake (
     id      INTEGER PRIMARY KEY CHECK (id = 1),
     at      TEXT NOT NULL,
     stopped INTEGER NOT NULL CHECK (stopped IN (0, 1))
   ) STRICT;`,
  // The same index without the reads of who the open conversations are with, which follow every
  // Messages sync, and one that finds the last check of sending without scanning the log.
  `DROP INDEX audit_log_actions;
   CREATE INDEX audit_log_actions ON audit_log (seq) WHERE action NOT IN (
     'things.read.lists', 'things.read.items', 'things.read.projects', 'things.read.areas',
     'things.read.tags', 'messages.read.sync', 'messages.read.present',
     'messages.read.conversations', 'messages.read.people', 'mail.read.folders',
     'mail.read.state', 'mail.read.messages', 'mail.read.flags', 'apple.read.list_calendars',
     'apple.read.list_events', 'apple.read.list_reminder_lists', 'apple.read.list_reminders',
     'files.list', 'files.read', 'drive.list', 'drive.read', 'things.read.items.not_found',
     'egress_allowed');
   CREATE INDEX audit_log_sending_check ON audit_log (seq)
     WHERE action GLOB 'messages.sending_check.*';`,
  // Clearing an inbox (email.sort). A list of messages is stored under the SHA-256 the owner signs.
  // A run has one row, and one more for each message it reached: `n` is the message's place on the
  // list, before_json what Undo needs of it. No address and no message id is in either.
  `CREATE TABLE mail_sort_lists (
     sha256    TEXT PRIMARY KEY,
     list_json TEXT NOT NULL,
     saved_at  TEXT NOT NULL
   ) STRICT;
   CREATE TABLE mail_sort_runs (
     intent_id   TEXT PRIMARY KEY REFERENCES intents(id),
     phase       TEXT NOT NULL CHECK (phase IN ('run', 'ended', 'undo')),
     runner      TEXT NOT NULL,
     paused      INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
     stop        INTEGER NOT NULL DEFAULT 0 CHECK (stop IN (0, 1)),
     undo_groups INTEGER NOT NULL DEFAULT 0,
     started_at  TEXT NOT NULL,
     ended_at    TEXT,
     counts_json TEXT
   ) STRICT;
   CREATE TABLE mail_sort_items (
     intent_id   TEXT NOT NULL REFERENCES mail_sort_runs(intent_id),
     n           INTEGER NOT NULL,
     state       TEXT NOT NULL CHECK (state IN ('claimed', 'done', 'skipped', 'undo_aside', 'undone', 'undo_skipped')),
     reason      TEXT,
     before_json TEXT,
     PRIMARY KEY (intent_id, n)
   ) STRICT, WITHOUT ROWID;`,
  // The same index without the reads of who a Proton folder's messages are from: a large inbox
  // takes dozens of them.
  `DROP INDEX audit_log_actions;
   CREATE INDEX audit_log_actions ON audit_log (seq) WHERE action NOT IN (
     'things.read.lists', 'things.read.items', 'things.read.projects', 'things.read.areas',
     'things.read.tags', 'messages.read.sync', 'messages.read.present',
     'messages.read.conversations', 'messages.read.people', 'mail.read.folders', 'mail.read.state', 'mail.read.messages',
     'mail.read.flags', 'mail.read.entries', 'apple.read.list_calendars',
     'apple.read.list_events', 'apple.read.list_reminder_lists', 'apple.read.list_reminders',
     'files.list', 'files.read', 'drive.list', 'drive.read', 'things.read.items.not_found',
     'egress_allowed');`,
  // The access rules decide what an AI outside eido reads (ADR 0012). A call's row says which one
  // was asked, what opened the items, how many there were and how many details were hidden.
  // A call has two rows: one with outcome `started`, written before anything is sent, and one that
  // names it in `started_seq` and says how it ended. A refusal, or a prompt handed to core for
  // Apple's model, is one row.
  // The model of each provider is a plain choice: it opens nothing, so it is not signed.
  // The index is the one above without the rows that say how a call ended: the page of the `actions`
  // view shows them on the row of the call.
  `ALTER TABLE inference_remote_calls ADD COLUMN party TEXT;
   ALTER TABLE inference_remote_calls ADD COLUMN rules TEXT;
   ALTER TABLE inference_remote_calls ADD COLUMN items INTEGER;
   ALTER TABLE inference_remote_calls ADD COLUMN hidden INTEGER;
   ALTER TABLE inference_remote_calls ADD COLUMN started_seq INTEGER REFERENCES inference_remote_calls (audit_seq);
   CREATE UNIQUE INDEX inference_remote_calls_started ON inference_remote_calls (started_seq);
   CREATE TABLE outside_models (
     vendor TEXT PRIMARY KEY,
     model  TEXT NOT NULL
   ) STRICT;
   CREATE TABLE inference_ended_dismissed (
     singleton    INTEGER PRIMARY KEY CHECK (singleton = 1),
     dismissed_at TEXT NOT NULL
   ) STRICT;
   DROP INDEX audit_log_actions;
   CREATE INDEX audit_log_actions ON audit_log (seq) WHERE action NOT IN (
     'things.read.lists', 'things.read.items', 'things.read.projects', 'things.read.areas',
     'things.read.tags', 'messages.read.sync', 'messages.read.present',
     'messages.read.conversations', 'messages.read.people', 'mail.read.folders', 'mail.read.state', 'mail.read.messages',
     'mail.read.flags', 'mail.read.entries', 'apple.read.list_calendars',
     'apple.read.list_events', 'apple.read.list_reminder_lists', 'apple.read.list_reminders',
     'files.list', 'files.read', 'drive.list', 'drive.read', 'things.read.items.not_found',
     'egress_allowed', 'inference.remote.ended');`,
  // For a proposal of a remote assistant (ADR 0025). `wording` tells what it wrote from anything
  // else when it named people by their stand-ins, NULL otherwise: two proposals are the same only
  // when this is too. It is a hash made with the key of the sealed file. `written` holds the texts
  // it wrote by field, each cut where eido put a name in. It names nobody that payload_json does
  // not, and holds no stand-in. NULL for eido's own, and before this. `filled_in` is whom eido put
  // in, each with their address, which the owner reads on the card and nobody else is given.
  `ALTER TABLE intents ADD COLUMN wording TEXT;
   ALTER TABLE intents ADD COLUMN written TEXT;
   ALTER TABLE intents ADD COLUMN filled_in TEXT;
   CREATE INDEX intents_wording ON intents (party) WHERE wording IS NOT NULL;`,
  // What the gate keeps beside the routines (ADR 0028), which are a row of control_narrowed with the
  // times from which they count. routine_intents names the one intent each step of a run proposed,
  // with the routine's name as it was then and the hash of its steps; its request key is what makes a
  // step propose once only. subject is what a mail or a bill was about, NULL for a time. routine_alerts
  // holds each alert a run sent, by its kind. routine_suggestions holds what a remote assistant
  // proposed: nothing reads it to run anything. `audit_log_control` is built again, since a change to
  // the routines moves control state too.
  `CREATE TABLE routine_intents (
     intent_id  TEXT PRIMARY KEY REFERENCES intents (id),
     routine_id TEXT NOT NULL,
     name       TEXT NOT NULL,
     slot       TEXT NOT NULL,
     step       INTEGER NOT NULL CHECK (step >= 0),
     subject    TEXT,
     steps_hash TEXT NOT NULL,
     at         TEXT NOT NULL
   ) STRICT;
   CREATE INDEX routine_intents_run ON routine_intents (routine_id, slot, step);
   CREATE TRIGGER routine_intents_no_update BEFORE UPDATE ON routine_intents BEGIN SELECT RAISE(ABORT, 'routine_intents is append-only'); END;
   CREATE TRIGGER routine_intents_no_delete BEFORE DELETE ON routine_intents BEGIN SELECT RAISE(ABORT, 'routine_intents is append-only'); END;
   CREATE TABLE routine_alerts (
     routine_id TEXT NOT NULL,
     slot       TEXT NOT NULL,
     about      TEXT NOT NULL CHECK (about IN ('result', 'not_run', 'more')),
     at         TEXT NOT NULL,
     PRIMARY KEY (routine_id, slot, about)
   ) STRICT;
   CREATE TABLE routine_suggestions (
     id           TEXT PRIMARY KEY,
     party        TEXT NOT NULL,
     content_hash TEXT NOT NULL,
     payload_json TEXT NOT NULL,
     at           TEXT NOT NULL,
     answer       TEXT CHECK (answer IN ('on', 'declined')),
     answered_at  TEXT,
     by_stand_in  TEXT,
     filled_in    TEXT,
     CHECK ((answer IS NULL) = (answered_at IS NULL))
   ) STRICT;
   DROP INDEX audit_log_control;
   CREATE INDEX audit_log_control ON audit_log (seq) WHERE action IN (
     'connector.pinned', 'policy.changed', 'policy.sensitivity.changed', 'files.roots.changed',
     'inference.routes.changed', 'messages.conversations.changed', 'settings.tools.changed',
     'assistant.access.changed', 'pass.settings.changed', 'drive.folders.changed',
     'access.rules.changed', 'access.narrowed', 'routines.changed', 'credential.registered', 'credential.revoked',
     'connector.disabled_unanchored', 'control.epoch_established');`,
]

/** The schema version this code migrates the control database to. */
export const CONTROL_SCHEMA_VERSION = MIGRATIONS.length

/** The database was last opened by a newer eido, so this one cannot tell what its rows mean. */
export class ControlDbTooNew extends Error {
  /** The schema version it has. */
  readonly found: number
  constructor(found: number) {
    super(
      `the control database is from a newer eido (version ${String(found)}, this one knows ${String(CONTROL_SCHEMA_VERSION)}): update eido, or restore the backup from before the update`
    )
    this.name = "ControlDbTooNew"
    this.found = found
  }
}

/** The schema version the open database has. */
export function userVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get()
  return Number(row?.["user_version"] ?? 0)
}

/**
 * The `application_id` the backup gives its copy of this file (infra/backup/copy-database.ts); the
 * live file has none. "eido" in ASCII.
 */
export const COPY_MARK = 0x6569646f

/** The audit row a gate leaves that was started on a restored backup (restored.ts). */
export const RESTORED_ACTION = "control.restored"

/** Why everything that waited then ended: the reason on its last history row. */
export const RESTORED_REASON = "restored"

/** Where SQLite's file header keeps the `application_id`, big-endian. */
const APPLICATION_ID_AT = 68

/**
 * Deletes the write-ahead log beside a file that came out of a backup. The copy is whole without
 * one, so a log found there belongs to the database that was replaced, and SQLite would write that
 * one's pages into this file: what had run could wait again.
 */
function dropStaleLog(path: string): void {
  if (!existsSync(path)) return
  const id = Buffer.alloc(4)
  const file = openSync(path, "r")
  try {
    readSync(file, id, 0, 4, APPLICATION_ID_AT)
  } finally {
    closeSync(file)
  }
  if (id.readUInt32BE() !== COPY_MARK) return
  // SQLite keeps the log beside the file itself, not beside a link to it.
  const real = realpathSync(path)
  for (const suffix of ["-wal", "-shm"]) rmSync(real + suffix, { force: true })
}

/**
 * Opens (creating if needed) the gate's control database and applies pending migrations. Refuses
 * one from a newer eido before writing to it: an older gate would not read the settings that
 * replaced the ones it knows, so it could serve access the owner has since closed. A file it cannot
 * use is let go of again: an open handle keeps the file from being replaced or removed.
 */
export function openControlDb(path: string): DatabaseSync {
  dropStaleLog(path)
  const db = new DatabaseSync(path)
  try {
    migrate(db)
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

function migrate(db: DatabaseSync): void {
  const found = userVersion(db)
  if (found > MIGRATIONS.length) throw new ControlDbTooNew(found)
  db.exec("PRAGMA foreign_keys = ON")
  db.exec("PRAGMA journal_mode = WAL")
  if (found < MIGRATIONS.length) {
    // One transaction for all of them: an update that fails leaves the file as the last eido left
    // it, and a new file takes one durable write where it took one for each step.
    db.exec("BEGIN IMMEDIATE")
    try {
      // Read again under the write lock, so two openers never apply the same migration twice.
      const pending = MIGRATIONS.slice(userVersion(db))
      for (const sql of pending)
        if (typeof sql === "string") db.exec(sql)
        else sql(db)
      if (pending.length > 0)
        db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`)
      db.exec("COMMIT")
    } catch (error) {
      // SQLite has rolled back by itself after some errors, such as a full disk.
      if (db.isTransaction) db.exec("ROLLBACK")
      throw error
    }
  }
}
