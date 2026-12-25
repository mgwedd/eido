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
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (1, '2026-12-20T09:00:00.000Z', 'owner', 'credential.registered', 'credential', '6be1bb8a0fced973164457bae30ec6c7978b487e79144f81d5f827eaff6bb7ad', '0000000000000000000000000000000000000000000000000000000000000000');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (2, '2026-12-20T09:00:00.000Z', 'owner', 'connector.pinned', 'things', '9aa2da909d666f9600d8ce3b2518319163b2f05d0e413a5c03a61384279d9c18', '869990ddde05187063c4237458d5f63f195713ceecb3131d48605da1b56daf25');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (3, '2026-12-20T09:00:00.000Z', 'owner', 'connector.pinned', 'apple-eventkit', '5a5d03f61d977da81b091333019ea46ee3eba8cd14b84ffdcb0aee43b07ee89d', '8c8e08658f7592834b75192c0a167f98fdf7ced970b34bfbe7aea308a80ef9df');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (4, '2026-12-20T09:00:00.000Z', 'owner', 'connector.pinned', 'gmail', '7b6343d46ee3731f13cf09d2b4c6220c4288f83dc41cad10bb8177c6d1f0963f', '2c2fd777d67e5cebea925c18c2b8ff52abe9ad9e4793c3f5525458acb6714ff8');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (5, '2026-12-20T09:00:00.000Z', 'system', 'policy.loaded', '/nonexistent/permissions.json', 'cd5a1d5129adf906a3cb3c533fd79242a1646abe64f3c2ac83b392adc9c0d960', '2debb2637a1be685531ddae6933e94bf8889af33774fee6ce1a39ee8da0bb98e');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (6, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.proposed', 'a187857a-6c21-443c-842f-9b4b7ca07272', '76606be62bdcb19241260d1a52b1cff029525d20d5d11be396b3ea8110565dfb', '05982a26ad0f7549857dc46c4f35c160a207bef604cf4e4e6d7db8a02d19a7df');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (7, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.remote_proposed', 'a187857a-6c21-443c-842f-9b4b7ca07272', 'acf794f1a0eb11c7fdc56d0a7444cfbfda8e027b9988da117c8aa10de27f4e47', '0c6c58256a27b91d1eaaf17e15b81775f3d5620eb1e6d3aa981686dbb86eecdb');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (8, '2026-12-20T09:00:00.000Z', 'policy', 'intent.transition', 'a187857a-6c21-443c-842f-9b4b7ca07272', 'e26e0e57df1a67a2c1321261e8d83584c1216df31c65a6569087046fcaad1d90', '326e49f70e743130505a6d2ed9b580dc11e343eeada7a9146213f8b461ae69fc');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (9, '2026-12-20T09:00:00.000Z', 'approver', 'intent.transition', 'a187857a-6c21-443c-842f-9b4b7ca07272', '25af7274b1a44ef7d0a5e7e048768ec5540d94f930a0da97aab09dc4ac60ecdb', 'ec2779162e110adba6193346b9e9845d2a36b3676b390a0e0b232df7ad8ddaab');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (10, '2026-12-20T09:00:00.000Z', 'executor', 'intent.transition', 'a187857a-6c21-443c-842f-9b4b7ca07272', '852919cecdd7ad33f927366453e745ddf167b935e4e6c11e308d6c12f5baa8c5', '355fe75b839bfb08e718672a540ad2aa10af6966f07a9495e2596babe0cea90f');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (11, '2026-12-20T09:00:00.000Z', 'approver', 'policy.changed', 'permissions', '681e89f8f8300ad52bf5bdaeab4757c95d8a0d37aec382ac2b8e0e061a2a7ab5', '2dea39f80df51c69c2c739e8506e3e4c7a8ac94c0c50db40561b47c6365a317f');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (12, '2026-12-20T09:00:00.000Z', 'approver', 'assistant.access.changed', 'assistant-access', 'e20c1ee204c20392acb52908743a40cbd796e626a70483862600748338f87a79', '5e52b5a57d20d21bd3caa14ba9426b7469f841c9ffaa6a54651b8d0e796af959');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (13, '2026-12-20T09:00:00.000Z', 'approver', 'assistant.access.changed', 'assistant-access', 'abd1894fbc5cc188233a280a5b32309ff9389dc55828aab40be285a2917a7c03', '062b1e9a90a4aa2fd341aaf296e1bba207ebd157ac5579f77d75853888f4b698');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (14, '2026-12-20T09:00:00.000Z', 'system', 'policy.loaded', '/nonexistent/permissions.json', '16591d081b26e6b74415e5589034b4045b793f06663d4b2f4aeb155c9a0bc07e', 'be044bdc2574c1e9ea33e4e5270540b521e6e61ddb9034cf39a05674e10d55b0');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (15, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.proposed', '344ecc62-9933-459c-a3c4-a38805d96d23', '250850b129ecfe30952941f5e0c636a43840d5abfffa7f153bdd51f38e301471', '9c0bafcf7729e15e9140358abb87cf3d493e6354187c1997c20c5a6ccddb3505');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (16, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.remote_proposed', '344ecc62-9933-459c-a3c4-a38805d96d23', 'f30deee2febb29755ea720ec8f05dcd9fc00c73ec52c40d5cbd827a7672116d4', 'f6b2095c369275309ce39b13366e1a697ca63697e759f7b7606d3b048636c08b');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (17, '2026-12-20T09:00:00.000Z', 'policy', 'intent.transition', '344ecc62-9933-459c-a3c4-a38805d96d23', 'fa8fc27d2ae36c836c77c614079c34e7ff4ae558d63a1920589293cb566e3d7b', 'c46cd6ada7e0466a0b5918ca92f847fb7758cd3de1e513d59ace9da8ae553f2c');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (18, '2026-12-20T09:00:00.000Z', 'gate', 'assistant.tool_call.ok', 'propose_email', '956d86e4143cfb74d734fbd99f1bcecc29d9d071920900655e602a995ed36ca6', 'aea296649a43085260450d4c73793c1c61e2817a69d0f920f9ba309f1658ce9d');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (19, '2026-12-20T09:00:00.000Z', 'system', 'policy.loaded', '/nonexistent/permissions.json', '16591d081b26e6b74415e5589034b4045b793f06663d4b2f4aeb155c9a0bc07e', 'b3473850f6bb6769582c933bfbe61ef56b30f02d41aa2dc68f782c327c2f20cf');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (20, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.proposed', '58e389c9-e1c6-4b90-8104-f4fa268c83a3', '80f75bffcbc1550a099c288fec898279fcae831ca1a4ceca4ec7740328365432', '8d8645eed2d21821a84522806a1a5a6e4ba1b6aa1c93652854c7ec3bb564c852');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (21, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.remote_proposed', '58e389c9-e1c6-4b90-8104-f4fa268c83a3', 'cb4de83e328098c10538661a15246f61d7fcc76e3c8e91897c3d6df57f05beb7', 'e9bf6ef61c187838322b79517b1410fe2ac7316c20fba30a81f3ee8d86c19cde');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (22, '2026-12-20T09:00:00.000Z', 'policy', 'intent.transition', '58e389c9-e1c6-4b90-8104-f4fa268c83a3', 'dc6ed39fa087fc7c90ca8481ebf8f574eda5f6ae88cd2545ab71345fb7df467e', 'ccb6938fdcff1765b2d26a9edd8cf770dbf1627cff6b46069eb5c159bfdc3d4f');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (23, '2026-12-20T09:00:00.000Z', 'gate', 'assistant.tool_call.ok', 'propose_things_update', '808f6b2f9f7cf03861da0a1f11df52f17fa1283dca0dc21ef3552515c90bed6e', 'f2e1e884a0d5aaa93bbd3d248ad360fa4eb2e39e4b5a6cff7fab9108b9f13c3e');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (24, '2026-12-20T09:00:00.000Z', 'system', 'policy.loaded', '/nonexistent/permissions.json', '16591d081b26e6b74415e5589034b4045b793f06663d4b2f4aeb155c9a0bc07e', '846865e24d42998b0b1ba7cd178bd78162e1a5e8c900e34b15844fb8ce71d4f4');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (25, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.proposed', 'f7fa6cb6-1f3e-4a08-938b-2b23a256534d', 'd2aa5a62749ba1bc57eaa678ac9c0f63fb046309637a12f05c884556a72bfc76', 'c7ed0954e8b43c993fd909bd8559676f69a5fc6de7fc0cbd31a16e82e4b655d1');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (26, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.remote_proposed', 'f7fa6cb6-1f3e-4a08-938b-2b23a256534d', '3c1145489c794d9905227efc789e04382f1a3c421d096629d19d9b2791b7fbbd', '18e9465c1b35919bd5792570c50a18dc92f065b554e2594202e3607a75db4ea4');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (27, '2026-12-20T09:00:00.000Z', 'policy', 'intent.email_rule.listed', 'f7fa6cb6-1f3e-4a08-938b-2b23a256534d', '3c1145489c794d9905227efc789e04382f1a3c421d096629d19d9b2791b7fbbd', 'e7b004dff14a86820034c90d463c2a6ba3fee4f7dafaadada9ebed49d914e2d7');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (28, '2026-12-20T09:00:00.000Z', 'policy', 'intent.transition', 'f7fa6cb6-1f3e-4a08-938b-2b23a256534d', '0b491b08bf4a36d63f0434560098def814dea9cf8935a81deafada9970ef6bb6', 'aa17958395097f979ca10863263a2b0b3362c9857eae507a8711e43bfb9a8967');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (29, '2026-12-20T09:00:00.000Z', 'executor', 'intent.transition', 'f7fa6cb6-1f3e-4a08-938b-2b23a256534d', '2871421f6b61b2faeb0f0312a6047c6cf572ae44490f079b281f282376eecdeb', '94573ff8ec8701afb6ac1e784ab58e8a6b95be3071c33f45127f5de5e2603c81');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (30, '2026-12-20T09:00:00.000Z', 'gate', 'assistant.tool_call.ok', 'propose_email', '7687192b0a45377acdd0bdfe3b27e4b06434674872068c7a0d902998899ec6a3', '903b2c0486c81ab34040ced5411da7caff7504f0e302317640f6f9aacea98edc');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (31, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.proposed', '99e168e7-36f2-4e66-b200-f2bb08692da5', '84abf88c36ebdaafdd90770f695fe6588ad326923d6c2c4961ef283119015ab7', '95995499616b142051a298584b87f49b8398fd2a23edcf7cc9bd8da5dba0ec50');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (32, '2026-12-20T09:00:00.000Z', 'policy', 'intent.transition', '99e168e7-36f2-4e66-b200-f2bb08692da5', '10f2b383d1c998912d00aa11da41bc04ec877e9befd4e8fc8ddde704257ed0ec', '97fbc89b932050d690ee34f0fbeeb2fd91505c87266dfd2b67225e912e9c99ed');
INSERT INTO "connectors" (name, manifest_json, manifest_hash, pinned_at, enabled, health, consecutive_failures, drift_json, pin_approval_ref_hash, next_attempt_at, last_error, probe_started_at, probe_lease_id, health_generation, last_success_at, quota_day, quota_requests, account_email) VALUES ('things', '{"auth":{"scopes":["Things3"],"type":"macos-automation"},"description":"Things 3 over macOS AppleScript: task management read and written by the gate; core syncs items and proposes intents.","egress":{"hosts":[]},"health":{"backoff":{"baseMs":1000,"jitter":true,"maxMs":300000},"breaker":{"failureThreshold":3,"halfOpenProbeAfterMs":60000}},"ledgerMapping":{"refField":"source_ref","source":"things"},"name":"things","operations":[{"authScopes":["Things3"],"defaultTier":"auto","effect":"read","name":"list_todos","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Things3"],"defaultTier":"auto","effect":"read","name":"get_todo","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Things3"],"defaultTier":"auto","effect":"read","name":"list_deadline","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Things3"],"defaultTier":"auto","effect":"read","name":"list_projects","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Things3"],"defaultTier":"auto","effect":"read","name":"get_project","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Things3"],"defaultTier":"auto","effect":"read","name":"list_areas","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Things3"],"defaultTier":"auto","effect":"read","name":"list_tags","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Things3"],"defaultTier":"auto","effect":"write","intentKind":"things.add_todo","name":"add_todo","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Things3"],"defaultTier":"approval","effect":"write","intentKind":"things.update_todo","name":"update_todo","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Things3"],"defaultTier":"approval","effect":"write","intentKind":"things.schedule_todo","name":"schedule_todo","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Things3"],"defaultTier":"approval","effect":"write","intentKind":"things.complete_todo","name":"complete_todo","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Things3"],"defaultTier":"approval","effect":"write","intentKind":"things.cancel_todo","name":"cancel_todo","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Things3"],"defaultTier":"approval","effect":"write","intentKind":"things.add_project","name":"add_project","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":false}],"triggers":[{"intervalSeconds":60,"kind":"poll","stream":"todos"}],"version":1}', '8ae732b2e928da266c1a94427db973418ed9cb70e87a5c873f07a78c81bde954', '2026-12-20T09:00:00.000Z', 1, 'healthy', 0, NULL, '179c071d8f81da0046884e22039339f3377f12bab1343477f4d68a6c284b808f', NULL, NULL, NULL, NULL, 0, NULL, NULL, 0, NULL);
INSERT INTO "connectors" (name, manifest_json, manifest_hash, pinned_at, enabled, health, consecutive_failures, drift_json, pin_approval_ref_hash, next_attempt_at, last_error, probe_started_at, probe_lease_id, health_generation, last_success_at, quota_day, quota_requests, account_email) VALUES ('apple-eventkit', '{"auth":{"scopes":["Calendars","Reminders"],"type":"macos-eventkit"},"description":"Apple Calendar and Reminders through the gate-owned local EventKit Helper. Every write needs signed approval.","egress":{"hosts":[]},"health":{"backoff":{"baseMs":1000,"jitter":true,"maxMs":300000},"breaker":{"failureThreshold":3,"halfOpenProbeAfterMs":60000}},"ledgerMapping":{"refField":"id","source":"apple-eventkit"},"name":"apple-eventkit","operations":[{"authScopes":["Calendars","Reminders"],"defaultTier":"auto","effect":"read","name":"list_calendars","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Calendars","Reminders"],"defaultTier":"auto","effect":"read","name":"list_reminder_lists","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Calendars","Reminders"],"defaultTier":"auto","effect":"read","name":"list_events","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Calendars","Reminders"],"defaultTier":"auto","effect":"read","name":"list_reminders","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Calendars","Reminders"],"defaultTier":"approval","effect":"write","intentKind":"apple.event_create","name":"create_event","reversibility":"irreversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Calendars","Reminders"],"defaultTier":"approval","effect":"write","intentKind":"apple.event_update","name":"update_event","reversibility":"irreversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Calendars","Reminders"],"defaultTier":"approval","effect":"write","intentKind":"apple.reminder_create","name":"create_reminder","reversibility":"irreversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Calendars","Reminders"],"defaultTier":"approval","effect":"write","intentKind":"apple.reminder_complete","name":"complete_reminder","reversibility":"irreversible","sensitivity":"sensitive","untrustedOutput":false}],"triggers":[],"version":1}', '8b072b97ebbfc76ed9b05b83c16cfff033e465225807543931c2a858fb9805e8', '2026-12-20T09:00:00.000Z', 1, 'healthy', 0, NULL, '23f6a70c3906cdff645b31699613dfd7478a847e5954cfd33e859eecf0b43a70', NULL, NULL, NULL, NULL, 0, NULL, NULL, 0, NULL);
INSERT INTO "connectors" (name, manifest_json, manifest_hash, pinned_at, enabled, health, consecutive_failures, drift_json, pin_approval_ref_hash, next_attempt_at, last_error, probe_started_at, probe_lease_id, health_generation, last_success_at, quota_day, quota_requests, account_email) VALUES ('gmail', '{"auth":{"scopes":["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.modify"],"type":"oauth2"},"description":"Gmail through the Gmail REST API: core reads through the gate''s egress proxy and proposes intents; the gate''s executor writes.","egress":{"hosts":[{"host":"gmail.googleapis.com","methods":["GET","POST"],"pathPrefixes":["/gmail/v1/users/me"]},{"host":"oauth2.googleapis.com","methods":["POST"],"pathPrefixes":["/token"]}]},"health":{"backoff":{"baseMs":1000,"jitter":true,"maxMs":300000},"breaker":{"failureThreshold":3,"halfOpenProbeAfterMs":60000}},"ledgerMapping":{"refField":"source_ref","source":"gmail"},"name":"gmail","operations":[{"authScopes":["https://www.googleapis.com/auth/gmail.readonly"],"defaultTier":"auto","effect":"read","name":"mail_search","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"GET","pathPattern":"/gmail/v1/users/me/messages"},{"host":"gmail.googleapis.com","method":"GET","pathPattern":"/gmail/v1/users/me/history"},{"host":"gmail.googleapis.com","method":"GET","pathPattern":"/gmail/v1/users/me/profile"}],"sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["https://www.googleapis.com/auth/gmail.readonly"],"defaultTier":"auto","effect":"read","name":"mail_thread","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"GET","pathPattern":"/gmail/v1/users/me/threads/{id}"}],"sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["https://www.googleapis.com/auth/gmail.readonly"],"defaultTier":"auto","effect":"read","name":"mail_get","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"GET","pathPattern":"/gmail/v1/users/me/messages/{id}"}],"sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["https://www.googleapis.com/auth/gmail.readonly"],"defaultTier":"auto","effect":"read","name":"attachment_text","reversibility":"reversible","routes":[],"sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"auto","effect":"write","intentKind":"email.draft","name":"draft_create","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/drafts"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"auto","effect":"write","intentKind":"email.label","name":"label","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/batchModify"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"auto","effect":"write","intentKind":"email.archive","name":"archive","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/batchModify"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"auto","effect":"write","intentKind":"email.markRead","name":"mark_read","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/batchModify"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"approval","effect":"write","intentKind":"email.send","name":"send","reversibility":"irreversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/send"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"approval","effect":"write","intentKind":"email.reply","name":"reply","reversibility":"irreversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/send"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"approval","effect":"write","intentKind":"email.forward","name":"forward","reversibility":"irreversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/send"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"approval","effect":"write","intentKind":"email.trash","name":"trash","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/batchModify"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"approval","effect":"write","intentKind":"email.untrash","name":"restore_trash","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/batchModify"}],"sensitivity":"sensitive","untrustedOutput":false}],"triggers":[{"intervalSeconds":60,"kind":"poll","stream":"INBOX"},{"intervalSeconds":60,"kind":"poll","stream":"SENT"}],"version":3}', '38a81b8471bb8be40b4bfa6d8eea6f14068931d72ad09a3f8b127dd913920463', '2026-12-20T09:00:00.000Z', 1, 'healthy', 0, NULL, 'b53a77f005864cb1474e1fd7f958833e114389703c05a8c5c7429ce748a1ac9b', NULL, NULL, NULL, NULL, 0, NULL, NULL, 0, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('a187857a-6c21-443c-842f-9b4b7ca07272', 'email.send', '{"args":{"body":"lorem-ipsum-body-7f3a","subject":"First","to":["lee@seedlings.example"]},"connector":"gmail","kind":"email.send","recipientDomains":[{"domain":"seedlings.example","kind":"business"}]}', '9ff5e7b0f686c150e463c5e8822b2b54c9156685b4309f05fdbe70d27ceb7313', 'approval', 'executed', 'task', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', NULL, ' Check that Business or Personal is right for each domain, and choose Edit if it isn''t. Eido keeps your answer when you approve.', NULL, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('344ecc62-9933-459c-a3c4-a38805d96d23', 'email.send', '{"args":{"body":"See you then.","subject":"A plot","to":["ann@compost.example"]},"connector":"gmail","from":"owner@example.com","kind":"email.send","recipientDomains":[{"domain":"compost.example","kind":"business"}]}', '91b747c30aba3382a113e480383591035539999c95427107e761132c56934f13', 'approval', 'pending', 'reactive', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', 'LK9JaQlT20tExH1niEBf7ZT9R5B7reY7QeJynUjSkDY', 'Proposed by Claude through the eido connector. Approve only if you asked for it. Check that Business or Personal is right for each domain, and choose Edit if it isn''t. Eido keeps your answer when you approve. You haven''t confirmed how Eido counts a domain it goes to.', NULL, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('58e389c9-e1c6-4b90-8104-f4fa268c83a3', 'things.update_todo', '{"args":{"deadline":"2026-12-30","id":"t1"},"kind":"things.update_todo"}', '984367242be18842f417ce064ab573f5cf682bfa410eaf9b9b0b2e1ce9f1963a', 'approval', 'pending', 'reactive', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', 'TAri9DQIUmHhgy5T0DNmCklfx-kjGRUNQKd5F_obXdY', 'Proposed by Claude through the eido connector. Approve only if you asked for it.', NULL, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('f7fa6cb6-1f3e-4a08-938b-2b23a256534d', 'email.send', '{"args":{"body":"See you then.","subject":"It went","to":["pat@greenhouse.example"]},"connector":"gmail","from":"owner@example.com","kind":"email.send","recipientDomains":[{"domain":"greenhouse.example","kind":"business"}]}', '668eef3abe7b8c9c750a32b1c0631faf5550ea1e1762c9eb1d9ab1f6d692faad', 'auto', 'failed', 'reactive', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', NULL, 'Proposed by Claude through the eido connector. Approve only if you asked for it.', NULL, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('99e168e7-36f2-4e66-b200-f2bb08692da5', 'email.trash', '{"args":{"messageIds":["msg-1"]},"connector":"gmail","kind":"email.trash"}', 'b9e6dfe0e5a96aeff0c774bcc2aa9279acee5971a75062adc0dde78e4ef64893', 'approval', 'pending', 'task', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', 'iZcC4t7kDfbg8TZLaSyt5Loq9NvJW1FNNR2fvgDxBmI', NULL, NULL, NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (6, 'a187857a-6c21-443c-842f-9b4b7ca07272', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (8, 'a187857a-6c21-443c-842f-9b4b7ca07272', 'proposed', 'pending', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (9, 'a187857a-6c21-443c-842f-9b4b7ca07272', 'pending', 'approved', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (10, 'a187857a-6c21-443c-842f-9b4b7ca07272', 'approved', 'executed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (15, '344ecc62-9933-459c-a3c4-a38805d96d23', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (17, '344ecc62-9933-459c-a3c4-a38805d96d23', 'proposed', 'pending', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (20, '58e389c9-e1c6-4b90-8104-f4fa268c83a3', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (22, '58e389c9-e1c6-4b90-8104-f4fa268c83a3', 'proposed', 'pending', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (25, 'f7fa6cb6-1f3e-4a08-938b-2b23a256534d', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (28, 'f7fa6cb6-1f3e-4a08-938b-2b23a256534d', 'proposed', 'approved', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (29, 'f7fa6cb6-1f3e-4a08-938b-2b23a256534d', 'approved', 'failed', 'connector_unavailable');
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (31, '99e168e7-36f2-4e66-b200-f2bb08692da5', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (32, '99e168e7-36f2-4e66-b200-f2bb08692da5', 'proposed', 'pending', NULL);
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('GgSW4LkthnkrlgWIBIblE05v4VcSV-vDsOAGKnDVurg', 'a187857a-6c21-443c-842f-9b4b7ca07272', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('gj_EbUa--UpKJ1z1hpTNpI8xT8yiQdtb8hJk5NuoygY', 'a187857a-6c21-443c-842f-9b4b7ca07272', '2026-12-20T09:00:00.000Z', '2026-12-20T09:00:00.000Z');
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('LK9JaQlT20tExH1niEBf7ZT9R5B7reY7QeJynUjSkDY', '344ecc62-9933-459c-a3c4-a38805d96d23', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('TAri9DQIUmHhgy5T0DNmCklfx-kjGRUNQKd5F_obXdY', '58e389c9-e1c6-4b90-8104-f4fa268c83a3', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('iZcC4t7kDfbg8TZLaSyt5Loq9NvJW1FNNR2fvgDxBmI', '99e168e7-36f2-4e66-b200-f2bb08692da5', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "credentials" (credential_id, public_key, sign_count, created_at, revoked_at, kind) VALUES ('Ob7nGwMs_8vx-VY7X7qy-w', 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEFXa3CAyQS02vIfxRvCU8GOpfm_84ie-aYqvpHQQ1qfM0ji-jTcKbLinfMtM3w5H0wboTPmPwZwWzMqaHXR1vUQ', 0, '2026-12-20T09:00:00.000Z', NULL, 'passkey');
INSERT INTO "approvals" (intent_id, bundle_hash, decision, signature, credential_id, sign_count, nonce, decided_at, reason_code) VALUES ('a187857a-6c21-443c-842f-9b4b7ca07272', '9ff5e7b0f686c150e463c5e8822b2b54c9156685b4309f05fdbe70d27ceb7313', 'approved', 'MEUCIQDNRUSDme_51tkaBZineQGWAAJZhcvJCpuMErpCO34jgAIgE3K8r4Aw__tO364LiVU6rix7ePIogx-wiNpQA1JRBe8', 'Ob7nGwMs_8vx-VY7X7qy-w', 0, 'gj_EbUa--UpKJ1z1hpTNpI8xT8yiQdtb8hJk5NuoygY', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "registration_challenges" (challenge, issued_at, used_at) VALUES ('jjaJEdktXkZITd2xbqwaiIrYZ3K4zlePiky-1EFeYCk', '2026-12-20T09:00:00.000Z', '2026-12-20T09:00:00.000Z');
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('29c5d597-9e3b-4e79-81b1-25f21cf07fa9', 'manifest.pin', 'things', '8ae732b2e928da266c1a94427db973418ed9cb70e87a5c873f07a78c81bde954', 'EfG_5V2gXLlkHUD2vRMt-IgHxm7A3udp4GCeO9YpLXo', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', '179c071d8f81da0046884e22039339f3377f12bab1343477f4d68a6c284b808f', '9dc48c88491c32580199d4f9fe31618efd80f5704f1e378b1858fc390b7f0ae6', '438d984a59820a9d4d0f0119b0870b43f2ef859bbe72c75e62ae3b4511de1da8', 0, 2);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('c7ef40cd-e13a-4d64-a097-2acfd3100e31', 'manifest.pin', 'apple-eventkit', '8b072b97ebbfc76ed9b05b83c16cfff033e465225807543931c2a858fb9805e8', 'WSAPnKhVfsgIjC4yzZMl8aREd6rOoGvEBIUQj0MjcB8', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', '23f6a70c3906cdff645b31699613dfd7478a847e5954cfd33e859eecf0b43a70', '9dc48c88491c32580199d4f9fe31618efd80f5704f1e378b1858fc390b7f0ae6', '5558ab21ff1d2996943d0500e8bdc8fb961cc4b1c5bb78ab6978ef051e29d6ef', 0, 3);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('f44096fa-c198-4d8c-baef-b368aa526166', 'manifest.pin', 'gmail', '38a81b8471bb8be40b4bfa6d8eea6f14068931d72ad09a3f8b127dd913920463', 'h1uCwc9Pz9PQFgGcul6uHGSs2iF2eId6OwwQ0Tm8FY0', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', 'b53a77f005864cb1474e1fd7f958833e114389703c05a8c5c7429ce748a1ac9b', '9dc48c88491c32580199d4f9fe31618efd80f5704f1e378b1858fc390b7f0ae6', 'be3b6c562d7bfd5c61527d2578c7975381e3146d1cd439748d7a7d6cfd58ce7d', 0, 4);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('a8d5a3ed-0de6-470f-a1f2-a3d63a2bf609', 'policy.set', 'permissions', 'e1015761fefa398491f43eadd2c784a64f4c808a3a75cea73df092f1987a08a4', 't_0RrPox5e6bH-Xv43h179B4NiDx-GDYvmlLP0t7quY', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', 'c31666c5fa1f7d1a12cfd4f484be26c54629dca082a94f7ae31007a0de2a6bc3', '9dc48c88491c32580199d4f9fe31618efd80f5704f1e378b1858fc390b7f0ae6', '772c1ce8827449ddba77aa9f2326345c6f21184d0506504cccfbfaf3e1890952', 0, 11);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('c072382e-fadd-4e62-a95f-8185bb0cf0c2', 'policy.set', 'assistant-access', '95d1c98897ae94a9644667175f35547df3778a7417d48e029d5d94ac3a0b03ec', 'c1gpFHTlxgy12gDGQUbcMS3sq3Grk9E_Tb_HcrLunOM', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', 'ef7f0f306a84f1a74f66c7c449b29ef5fab58d1a0d4beff278a3bc5d4bfe1ea4', '9dc48c88491c32580199d4f9fe31618efd80f5704f1e378b1858fc390b7f0ae6', 'c36bc0005301b077337292e5020f859db4785cdee8dd3f8d28a7238e10722d76', 0, 12);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('22f302e4-6365-40da-8ce0-faf739bcd9ee', 'policy.set', 'assistant-access', '6c0fdf9bda05068e8b18318d47657ec5130e3d3c3295c1f08d1cb5476e0c21cf', '758QEeZCAs5Nj841tCEvcYPawrTQaH-Qli3xirh8vA0', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', '72602711f32360611cf960e664dec377412f20241d3ae69d49a0768ef32e01b2', '9dc48c88491c32580199d4f9fe31618efd80f5704f1e378b1858fc390b7f0ae6', '3bab2c6fa3076f45bd836e897b7b97bf39d98d809fc5cff79628c43bfbbe6bcb', 0, 13);
INSERT INTO "approved_policy" (singleton, payload_json, payload_hash, approval_id) VALUES (1, '{"tiers":{"email.archive":"approval"},"version":1}', 'e1015761fefa398491f43eadd2c784a64f4c808a3a75cea73df092f1987a08a4', 'a8d5a3ed-0de6-470f-a1f2-a3d63a2bf609');
INSERT INTO "push_state" (singleton, due_at, last_attempt_at, receipts_uploaded_at) VALUES (1, NULL, NULL, NULL);
INSERT INTO "approved_assistant_access" (singleton, payload_json, payload_hash, approval_id) VALUES (1, '{"email":{"allow":["pat@greenhouse.example"],"ask":["sales@greenhouse.example"],"business":"known_address","holdSensitive":true,"perDay":10},"tools":[{"approval":"auto","enabled":true,"name":"propose_things_todo"},{"approval":"each","enabled":true,"name":"propose_things_update"},{"approval":"policy","enabled":true,"name":"propose_things_schedule"},{"approval":"auto","enabled":true,"name":"propose_things_complete"},{"enabled":false,"name":"propose_things_cancel"},{"approval":"rules","enabled":true,"name":"propose_email"},{"enabled":true,"name":"reply_tracking"},{"enabled":true,"name":"ask_local"}]}', '6c0fdf9bda05068e8b18318d47657ec5130e3d3c3295c1f08d1cb5476e0c21cf', '22f302e4-6365-40da-8ce0-faf739bcd9ee');
INSERT INTO "sqlite_sequence" (name, seq) VALUES ('audit_log', 32);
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
