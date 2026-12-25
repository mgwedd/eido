PRAGMA foreign_keys = OFF;
BEGIN;
CREATE TABLE audit_log (
     seq         INTEGER PRIMARY KEY AUTOINCREMENT,
     ts          TEXT NOT NULL,
     actor       TEXT NOT NULL,
     action      TEXT NOT NULL,
     target      TEXT NOT NULL,
     detail_hash TEXT NOT NULL,
     prev_hash   TEXT NOT NULL
   );
CREATE TABLE connectors (
     name                 TEXT PRIMARY KEY,
     manifest_json        TEXT NOT NULL,
     manifest_hash        TEXT NOT NULL,
     pinned_at            TEXT NOT NULL,
     enabled              INTEGER NOT NULL CHECK (enabled IN (0, 1)),
     health               TEXT NOT NULL CHECK (health IN ('healthy', 'degraded', 'open')),
     consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
     drift_json           TEXT
   , pin_approval_ref_hash TEXT, next_attempt_at TEXT, last_error TEXT, probe_started_at TEXT, probe_lease_id TEXT, health_generation INTEGER NOT NULL DEFAULT 0, last_success_at TEXT, quota_day TEXT, quota_requests INTEGER NOT NULL DEFAULT 0, account_email TEXT) STRICT;
CREATE TABLE intents (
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
   , current_nonce TEXT, rationale TEXT, document_ids_json TEXT, injection_reasons_json TEXT) STRICT;
CREATE TABLE intent_events (
     audit_seq  INTEGER PRIMARY KEY REFERENCES audit_log (seq),
     intent_id  TEXT NOT NULL REFERENCES intents (id),
     from_state TEXT,
     to_state   TEXT NOT NULL,
     reason     TEXT
   ) STRICT;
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
   , kind TEXT NOT NULL DEFAULT 'passkey' CHECK (kind IN ('passkey', 'device'))) STRICT;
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
   ) STRICT;
CREATE TABLE execution_attempts (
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
   ) STRICT;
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
CREATE TABLE approved_policy (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        payload_json TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        approval_id TEXT NOT NULL REFERENCES control_approvals(id)
      ) STRICT;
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
   ) STRICT;
CREATE TABLE push_subscriptions (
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
   , receipts_uploaded_at INTEGER) STRICT;
CREATE TABLE enrolment_codes (
     code_hash TEXT PRIMARY KEY,
     issued_at TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     used_at TEXT,
     superseded_at TEXT
   ) STRICT;
CREATE TABLE profile_audit_keys (
     epoch TEXT PRIMARY KEY,
     key_hash TEXT NOT NULL
   ) STRICT;
CREATE TABLE approved_file_roots (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;
CREATE TABLE approved_sensitivity (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;
CREATE TABLE bridge_password_pin (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     certificate_sha256 TEXT NOT NULL
   ) STRICT;
CREATE TABLE web_session_keys (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     private_key_jwk TEXT NOT NULL,
     public_key_jwk TEXT NOT NULL,
     created_at TEXT NOT NULL
   ) STRICT;
CREATE TABLE recovery_keys (
     key_id TEXT PRIMARY KEY,
     salt TEXT NOT NULL,
     digest TEXT NOT NULL,
     issued_at TEXT NOT NULL,
     consumed_at TEXT,
     superseded_at TEXT
   ) STRICT;
CREATE TABLE recoveries (
     id TEXT PRIMARY KEY,
     key_id TEXT NOT NULL REFERENCES recovery_keys(key_id),
     started_at TEXT NOT NULL,
     matures_at TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     cancelled_at TEXT,
     completed_at TEXT
   ) STRICT;
CREATE TABLE approved_inference_routes (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;
CREATE TABLE inference_remote_calls (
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
CREATE TABLE push_probes (
     id TEXT PRIMARY KEY,
     subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id),
     sent_at INTEGER NOT NULL,
     outcome TEXT NOT NULL,
     status INTEGER,
     received_at INTEGER
   ) STRICT;
CREATE TABLE approved_messages_conversations (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;
CREATE TABLE approved_settings_tools (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;
CREATE TABLE apns_tokens (
     id TEXT PRIMARY KEY,
     credential_id TEXT NOT NULL REFERENCES credentials(credential_id),
     token TEXT NOT NULL,
     created_at TEXT NOT NULL,
     revoked_at TEXT
   ) STRICT;
CREATE TABLE approved_assistant_access (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;
CREATE TABLE approved_proton_pass (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;
CREATE TABLE approved_proton_drive (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     approval_id TEXT NOT NULL REFERENCES control_approvals(id)
   ) STRICT;
{{log}}
INSERT INTO "connectors" (name, manifest_json, manifest_hash, pinned_at, enabled, health, consecutive_failures, drift_json, pin_approval_ref_hash, next_attempt_at, last_error, probe_started_at, probe_lease_id, health_generation, last_success_at, quota_day, quota_requests, account_email) VALUES ('things', '{{value things}}', '{{sha256 value things}}', '2026-12-20T09:00:00.000Z', 1, 'healthy', 0, NULL, '{{sha256 reference things}}', NULL, NULL, NULL, NULL, 0, NULL, NULL, 0, NULL);
INSERT INTO "connectors" (name, manifest_json, manifest_hash, pinned_at, enabled, health, consecutive_failures, drift_json, pin_approval_ref_hash, next_attempt_at, last_error, probe_started_at, probe_lease_id, health_generation, last_success_at, quota_day, quota_requests, account_email) VALUES ('apple-eventkit', '{{value apple-eventkit}}', '{{sha256 value apple-eventkit}}', '2026-12-20T09:00:00.000Z', 1, 'healthy', 0, NULL, '{{sha256 reference apple-eventkit}}', NULL, NULL, NULL, NULL, 0, NULL, NULL, 0, NULL);
INSERT INTO "connectors" (name, manifest_json, manifest_hash, pinned_at, enabled, health, consecutive_failures, drift_json, pin_approval_ref_hash, next_attempt_at, last_error, probe_started_at, probe_lease_id, health_generation, last_success_at, quota_day, quota_requests, account_email) VALUES ('gmail', '{{value gmail}}', '{{sha256 value gmail}}', '2026-12-20T09:00:00.000Z', 1, 'healthy', 0, NULL, '{{sha256 reference gmail}}', NULL, NULL, NULL, NULL, 0, NULL, NULL, 0, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('00000000-0000-4000-8000-000000000007', 'email.send', '{{intent 1}}', '{{sha256 intent 1}}', 'approval', 'executed', 'task', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', NULL, ' Check that Business or Personal is right for each domain, and choose Edit if it isn''t. Eido keeps your answer when you approve.', NULL, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('00000000-0000-4000-8000-000000000009', 'email.send', '{{intent 2}}', '{{sha256 intent 2}}', 'approval', 'pending', 'reactive', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', '{{nonce 10}}', 'Proposed by Claude through the eido connector. Approve only if you asked for it. Check that Business or Personal is right for each domain, and choose Edit if it isn''t. Eido keeps your answer when you approve. You haven''t confirmed how Eido counts a domain it goes to.', NULL, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('00000000-0000-4000-8000-000000000005', 'things.update_todo', '{{intent 3}}', '{{sha256 intent 3}}', 'approval', 'pending', 'reactive', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', '{{nonce 11}}', 'Proposed by Claude through the eido connector. Approve only if you asked for it.', NULL, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('00000000-0000-4000-8000-000000000006', 'email.send', '{{intent 4}}', '{{sha256 intent 4}}', 'auto', 'failed', 'reactive', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', NULL, 'Proposed by Claude through the eido connector. Approve only if you asked for it.', NULL, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('00000000-0000-4000-8000-000000000013', 'email.trash', '{{intent 5}}', '{{sha256 intent 5}}', 'approval', 'pending', 'task', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', '{{nonce 12}}', NULL, NULL, NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (6, '00000000-0000-4000-8000-000000000007', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (8, '00000000-0000-4000-8000-000000000007', 'proposed', 'pending', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (9, '00000000-0000-4000-8000-000000000007', 'pending', 'approved', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (10, '00000000-0000-4000-8000-000000000007', 'approved', 'executed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (15, '00000000-0000-4000-8000-000000000009', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (17, '00000000-0000-4000-8000-000000000009', 'proposed', 'pending', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (20, '00000000-0000-4000-8000-000000000005', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (22, '00000000-0000-4000-8000-000000000005', 'proposed', 'pending', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (25, '00000000-0000-4000-8000-000000000006', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (28, '00000000-0000-4000-8000-000000000006', 'proposed', 'approved', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (29, '00000000-0000-4000-8000-000000000006', 'approved', 'failed', 'connector_unavailable');
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (31, '00000000-0000-4000-8000-000000000013', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (32, '00000000-0000-4000-8000-000000000013', 'proposed', 'pending', NULL);
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('{{nonce 8}}', '00000000-0000-4000-8000-000000000007', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('{{nonce 9}}', '00000000-0000-4000-8000-000000000007', '2026-12-20T09:00:00.000Z', '2026-12-20T09:00:00.000Z');
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('{{nonce 10}}', '00000000-0000-4000-8000-000000000009', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('{{nonce 11}}', '00000000-0000-4000-8000-000000000005', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('{{nonce 12}}', '00000000-0000-4000-8000-000000000013', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "credentials" (credential_id, public_key, sign_count, created_at, revoked_at, kind) VALUES ('{{passkey}}', '{{public key}}', 0, '2026-12-20T09:00:00.000Z', NULL, 'passkey');
INSERT INTO "approvals" (intent_id, bundle_hash, decision, signature, credential_id, sign_count, nonce, decided_at, reason_code) VALUES ('00000000-0000-4000-8000-000000000007', '{{sha256 intent 1}}', 'approved', '{{signature first email}}', '{{passkey}}', 0, '{{nonce 9}}', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "registration_challenges" (challenge, issued_at, used_at) VALUES ('{{nonce 1}}', '2026-12-20T09:00:00.000Z', '2026-12-20T09:00:00.000Z');
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('00000000-0000-4000-8000-000000000012', 'manifest.pin', 'things', '{{sha256 value things}}', '{{nonce 2}}', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', '{{sha256 reference things}}', '{{sha256 passkey}}', '{{sha256 signature things}}', 0, 2);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('00000000-0000-4000-8000-000000000002', 'manifest.pin', 'apple-eventkit', '{{sha256 value apple-eventkit}}', '{{nonce 3}}', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', '{{sha256 reference apple-eventkit}}', '{{sha256 passkey}}', '{{sha256 signature apple-eventkit}}', 0, 3);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('00000000-0000-4000-8000-000000000011', 'manifest.pin', 'gmail', '{{sha256 value gmail}}', '{{nonce 4}}', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', '{{sha256 reference gmail}}', '{{sha256 passkey}}', '{{sha256 signature gmail}}', 0, 4);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('00000000-0000-4000-8000-000000000001', 'policy.set', 'permissions', '{{sha256 value permissions}}', '{{nonce 5}}', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', '{{sha256 reference permissions}}', '{{sha256 passkey}}', '{{sha256 signature permissions}}', 0, 11);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('00000000-0000-4000-8000-000000000008', 'policy.set', 'assistant-access', '{{sha256 value assistant-access}}', '{{nonce 6}}', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', '{{sha256 reference assistant-access}}', '{{sha256 passkey}}', '{{sha256 signature assistant-access}}', 0, 12);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('00000000-0000-4000-8000-000000000004', 'policy.set', 'assistant-access', '{{sha256 value assistant-access 2}}', '{{nonce 7}}', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', '{{sha256 reference assistant-access 2}}', '{{sha256 passkey}}', '{{sha256 signature assistant-access 2}}', 0, 13);
INSERT INTO "approved_policy" (singleton, payload_json, payload_hash, approval_id) VALUES (1, '{{value permissions}}', '{{sha256 value permissions}}', '00000000-0000-4000-8000-000000000001');
INSERT INTO "push_state" (singleton, due_at, last_attempt_at, receipts_uploaded_at) VALUES (1, NULL, NULL, NULL);
INSERT INTO "approved_assistant_access" (singleton, payload_json, payload_hash, approval_id) VALUES (1, '{{value assistant-access 2}}', '{{sha256 value assistant-access 2}}', '00000000-0000-4000-8000-000000000004');
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE INDEX intents_state ON intents (state, created_at);
CREATE INDEX intent_events_intent ON intent_events (intent_id, audit_seq);
CREATE TRIGGER intent_events_no_update BEFORE UPDATE ON intent_events BEGIN SELECT RAISE(ABORT, 'intent_events is append-only'); END;
CREATE TRIGGER intent_events_no_delete BEFORE DELETE ON intent_events BEGIN SELECT RAISE(ABORT, 'intent_events is append-only'); END;
CREATE TRIGGER control_approval_binding_immutable BEFORE UPDATE OF id, purpose, target, payload_hash, nonce, issued_at ON control_approvals BEGIN SELECT RAISE(ABORT, 'control approval binding is immutable'); END;
CREATE TRIGGER control_approval_consumed_immutable BEFORE UPDATE ON control_approvals WHEN OLD.used_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'consumed control approval is immutable'); END;
CREATE TRIGGER control_approval_consumed_no_delete BEFORE DELETE ON control_approvals WHEN OLD.used_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'consumed control approval is immutable'); END;
CREATE UNIQUE INDEX recovery_keys_one_active ON recovery_keys((1))
     WHERE consumed_at IS NULL AND superseded_at IS NULL;
CREATE TRIGGER inference_remote_calls_no_update BEFORE UPDATE ON inference_remote_calls BEGIN SELECT RAISE(ABORT, 'inference_remote_calls is append-only'); END;
CREATE TRIGGER inference_remote_calls_no_delete BEFORE DELETE ON inference_remote_calls BEGIN SELECT RAISE(ABORT, 'inference_remote_calls is append-only'); END;
CREATE UNIQUE INDEX apns_tokens_live_device ON apns_tokens(credential_id) WHERE revoked_at IS NULL;
CREATE INDEX audit_log_actions ON audit_log (seq) WHERE action NOT IN (
     'things.read.lists', 'things.read.items', 'things.read.projects', 'things.read.areas',
     'things.read.tags', 'messages.read.sync', 'messages.read.present',
     'messages.read.conversations', 'mail.read.folders', 'mail.read.state', 'mail.read.messages',
     'mail.read.flags', 'apple.read.list_calendars', 'apple.read.list_events',
     'apple.read.list_reminder_lists', 'apple.read.list_reminders', 'files.list', 'files.read',
     'drive.list', 'drive.read', 'things.read.items.not_found', 'egress_allowed');
PRAGMA user_version = 32;
COMMIT;
