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
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (1, '2026-12-20T09:00:00.000Z', 'owner', 'credential.registered', 'credential', '29e5976b214cad44abcba698babb9f068944cc56be71d92df5a4dab97941ef68', '0000000000000000000000000000000000000000000000000000000000000000');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (2, '2026-12-20T09:00:00.000Z', 'owner', 'connector.pinned', 'things', 'c08b84a7e0b57a772cb1ac77c94d41ae217c5980195afe82a54931ca3fa9185e', '245c745ac8cc4adcf37e1fc72a2810971ab3f63f675937fadd14b7957657a54a');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (3, '2026-12-20T09:00:00.000Z', 'owner', 'connector.pinned', 'apple-eventkit', '851a6c76a91d6b05dc152231c95225308694b4305cb200fdad9ea2f5f26afb2d', '924a2cc8398888d8a5fc323f3c7571f08a991f5371ca5a8433c0c2b105245989');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (4, '2026-12-20T09:00:00.000Z', 'owner', 'connector.pinned', 'gmail', '7c2406cda672a923a232a025141b7a061569397657e013d6f90224c4ee2734b9', '6b2d6dee6c33b34929c8646025a10aea128f0f3950bc50687f1461ff6622394f');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (5, '2026-12-20T09:00:00.000Z', 'system', 'policy.loaded', '/nonexistent/permissions.json', 'cd5a1d5129adf906a3cb3c533fd79242a1646abe64f3c2ac83b392adc9c0d960', '87b5bd6731c0e3ed56572d5185e1fe59249d426a372a236dafb1a7ee251cec40');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (6, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.proposed', '8cbcad1e-6189-4396-b159-2483a930be25', '263938e4d091a1432070af2c5ef9ded6224487e47491a306ddc7a6543d96aa89', '871109e528de1659a0f16b71b981db9ad4b5c6e404ebd4ad2bee593a9607ab73');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (7, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.remote_proposed', '8cbcad1e-6189-4396-b159-2483a930be25', 'bd68b033981ab2eff15c9aa929e7ad5ba5f2fc6940726224665a88613895b448', '15635fd1cf6d2b2181fbc5b0a2dfa071d3ff6b2bd6a01249a401e5e15d7b0fa8');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (8, '2026-12-20T09:00:00.000Z', 'policy', 'intent.transition', '8cbcad1e-6189-4396-b159-2483a930be25', 'f5b922fb57375959e0ece427bdb085531f3a3dff2591e987dae476a070d5689b', '7cb5d54fcba51aa661a379fb081509e2562ab3dfd9d81f4aade9e62b8bdd3bef');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (9, '2026-12-20T09:00:00.000Z', 'approver', 'intent.transition', '8cbcad1e-6189-4396-b159-2483a930be25', '9c4b19537ab868624f9957e2b7e76db2d28f0e53c44065083cdd31a248cffc52', '0985ce1334fac03cd14756c855fa0a60fd67ae2baaeb2906028dd418cde572f1');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (10, '2026-12-20T09:00:00.000Z', 'executor', 'intent.transition', '8cbcad1e-6189-4396-b159-2483a930be25', '5c6ce9737fdd97d1b6068ec206db6be469c3aca8c628c89da3bfb993a6de9f59', '3b1b52f3a6a90823023821077ff8f055736934c8ea79fb8bdce93106a1e75bb0');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (11, '2026-12-20T09:00:00.000Z', 'approver', 'policy.changed', 'permissions', 'abe99d3575656dca7cc6efcbab1e8bb2225d7b477e22f43c50bd421794934e70', '79e52fcd5126860efac39677ea6fdea7fae2b7a6e3d6045904d714f80fccc20b');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (12, '2026-12-20T09:00:00.000Z', 'approver', 'assistant.access.changed', 'assistant-access', 'a5e7f22e21230f676df429b30a23c072f88deb09869db20cff3d287cc4b1e8ff', '2181f9547d5d50931e42c57e2c6c944af21c14891ca7b89279e8183531f61ca7');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (13, '2026-12-20T09:00:00.000Z', 'approver', 'assistant.access.changed', 'assistant-access', 'c0b5745532af873b47b311701237b3669a0174cdf17a37e4981b6fab37e78e33', '5d1b820dd6e18301d279bc8a39bb9e239c196b018b224378285f0783fe7df653');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (14, '2026-12-20T09:00:00.000Z', 'system', 'policy.loaded', '/nonexistent/permissions.json', '16591d081b26e6b74415e5589034b4045b793f06663d4b2f4aeb155c9a0bc07e', 'db808eb822cedd4a8911e9c10883d9ee5428b8487b04d7c762123e76f8182820');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (15, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.proposed', 'ed7274cc-35a8-43b3-bfcc-3dab48f2f079', 'f2c3164dd47a93ca8cb33cfaa53d3d955daf9a88f2cce31daa4d3da61de5b11e', 'eef656c511e6c4722cebf2b08609da349a426d62c5f360907947553cefd758e4');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (16, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.remote_proposed', 'ed7274cc-35a8-43b3-bfcc-3dab48f2f079', '45a9a8b4b3c835ece314946c7fa570f03b41754705ebf2e8fb4dc50e35b8dbc1', '2f71af5c382b9fedcd0d494f9fb3884ab205364d9b535aedd63b869db12d7223');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (17, '2026-12-20T09:00:00.000Z', 'policy', 'intent.transition', 'ed7274cc-35a8-43b3-bfcc-3dab48f2f079', '13f215c6daa7f2b5d409d69e1128334eb798c6f7d74232a0ef2b767ef8c2aa3d', '23f4f254c24f014c4f7e534c47252260f4e5060639aa50b3e6992d5b0553b690');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (18, '2026-12-20T09:00:00.000Z', 'gate', 'assistant.tool_call.ok', 'propose_email', '8356e7af646b3a54525e9865bd846e3a1a16fc39b88ed791dba6ebf8cc74657b', '582f15dc9f1df37e4a4eb1639077aa4dfa4dc871f77bc44bc6fcda18ef8cc71e');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (19, '2026-12-20T09:00:00.000Z', 'system', 'policy.loaded', '/nonexistent/permissions.json', '16591d081b26e6b74415e5589034b4045b793f06663d4b2f4aeb155c9a0bc07e', '734f6a61ec26c28b60342abc7b77e3541d9e13dbe034eb4924efafad8539d1f0');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (20, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.proposed', 'b3289ca1-2a47-4d08-b24d-f51fe6655b5f', '80f75bffcbc1550a099c288fec898279fcae831ca1a4ceca4ec7740328365432', '18b532d517f6dc36a631f0f5fe27d843fed003860838294939083a1aaf5f2d96');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (21, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.remote_proposed', 'b3289ca1-2a47-4d08-b24d-f51fe6655b5f', 'cb4de83e328098c10538661a15246f61d7fcc76e3c8e91897c3d6df57f05beb7', 'fa29077cac13591dc4592f1260ea06e75dcc6003de26fb1e5d97739f0f5a06c8');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (22, '2026-12-20T09:00:00.000Z', 'policy', 'intent.transition', 'b3289ca1-2a47-4d08-b24d-f51fe6655b5f', 'dc6ed39fa087fc7c90ca8481ebf8f574eda5f6ae88cd2545ab71345fb7df467e', '7b059d2b74c65423dfa7b98443dba0e4dc464e7be10adf4d989d05c53b3585e1');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (23, '2026-12-20T09:00:00.000Z', 'gate', 'assistant.tool_call.ok', 'propose_things_update', '2e4071d7add3fd0948b3e5b8f0ff74cbf74c9be281274494a6fa5b966c7e23e7', '30c1729392e6369e7ce74515424f21039829d85a0a820f4733a43cc1bedf21d8');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (24, '2026-12-20T09:00:00.000Z', 'system', 'policy.loaded', '/nonexistent/permissions.json', '16591d081b26e6b74415e5589034b4045b793f06663d4b2f4aeb155c9a0bc07e', 'a14cd35feb1cccb5c919e4467707f6e6889685dac7c55017806e7e006e7e47fb');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (25, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.proposed', '9c97224b-3cf2-4be9-be52-d3133df52135', '77693a308c8d563f86a41d7afae35ba2ad0381238f31bb87d1cacd348c21a88f', 'c1f6f63d406b84c5f18e3231ef2cc8c8ab808ce13b28e4f4a7507b8bd3d40feb');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (26, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.remote_proposed', '9c97224b-3cf2-4be9-be52-d3133df52135', '24fa29100bd45fae20dee13bfebc5fa028854aee1a6da72530131af7f0835bbd', 'eba1639d3fff9052b133afc5dd402b474ca5ddfd1f7db639722430d743122cb8');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (27, '2026-12-20T09:00:00.000Z', 'policy', 'intent.email_rule.listed', '9c97224b-3cf2-4be9-be52-d3133df52135', '24fa29100bd45fae20dee13bfebc5fa028854aee1a6da72530131af7f0835bbd', 'e6556af8aa70b31ddc70658865f4e36b301d1efbdcff8ebb384599d03cdd9104');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (28, '2026-12-20T09:00:00.000Z', 'policy', 'intent.transition', '9c97224b-3cf2-4be9-be52-d3133df52135', 'aaae1c7c616c1d14b2eeb5154e1bd177283ec877311b4ca8f94d6a3d46e627f4', 'bc789de5283f1f0e5ec1deb0f377245611dcfc43b350c417ea562d9149bb310c');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (29, '2026-12-20T09:00:00.000Z', 'executor', 'intent.transition', '9c97224b-3cf2-4be9-be52-d3133df52135', '143133727a4bd37d9b2df40f3b2e587c78d571504c3daf8c3d114edc58a5e8e8', '1dc3107bbf4e7c278fa0a3afe07ff9a36f0ca9bba18a7898edb6cca5112745ee');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (30, '2026-12-20T09:00:00.000Z', 'gate', 'assistant.tool_call.ok', 'propose_email', 'abfee7a5174e7852f48629358bcaf6d31b7fbcbec8e6a2768d4d171756f2323a', '2d67bb2817b3708b9d41e1d8e8f8af8a55ae2cc67cddc17bba728732b6ed71ef');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (31, '2026-12-20T09:00:00.000Z', 'data-plane', 'intent.proposed', '2f580b39-f404-4a2d-abb3-1664e0e8a726', '84abf88c36ebdaafdd90770f695fe6588ad326923d6c2c4961ef283119015ab7', '8afae1ab06c8d00826ede0b6124d47ab30fea39a8bba8e6b7db7ed495ac88bd2');
INSERT INTO "audit_log" (seq, ts, actor, action, target, detail_hash, prev_hash) VALUES (32, '2026-12-20T09:00:00.000Z', 'policy', 'intent.transition', '2f580b39-f404-4a2d-abb3-1664e0e8a726', '10f2b383d1c998912d00aa11da41bc04ec877e9befd4e8fc8ddde704257ed0ec', 'e0376ea6fb6757aae0d2d18f2c14cacbb0de3c19ca82b70f015e49e8a78f880d');
INSERT INTO "connectors" (name, manifest_json, manifest_hash, pinned_at, enabled, health, consecutive_failures, drift_json, pin_approval_ref_hash, next_attempt_at, last_error, probe_started_at, probe_lease_id, health_generation, last_success_at, quota_day, quota_requests, account_email) VALUES ('things', '{"auth":{"scopes":["Things3"],"type":"macos-automation"},"description":"Things 3 over macOS AppleScript: task management read and written by the gate; core syncs items and proposes intents.","egress":{"hosts":[]},"health":{"backoff":{"baseMs":1000,"jitter":true,"maxMs":300000},"breaker":{"failureThreshold":3,"halfOpenProbeAfterMs":60000}},"ledgerMapping":{"refField":"source_ref","source":"things"},"name":"things","operations":[{"authScopes":["Things3"],"defaultTier":"auto","effect":"read","name":"list_todos","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Things3"],"defaultTier":"auto","effect":"read","name":"get_todo","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Things3"],"defaultTier":"auto","effect":"read","name":"list_deadline","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Things3"],"defaultTier":"auto","effect":"read","name":"list_projects","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Things3"],"defaultTier":"auto","effect":"read","name":"get_project","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Things3"],"defaultTier":"auto","effect":"read","name":"list_areas","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Things3"],"defaultTier":"auto","effect":"read","name":"list_tags","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Things3"],"defaultTier":"auto","effect":"write","intentKind":"things.add_todo","name":"add_todo","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Things3"],"defaultTier":"approval","effect":"write","intentKind":"things.update_todo","name":"update_todo","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Things3"],"defaultTier":"approval","effect":"write","intentKind":"things.schedule_todo","name":"schedule_todo","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Things3"],"defaultTier":"approval","effect":"write","intentKind":"things.complete_todo","name":"complete_todo","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Things3"],"defaultTier":"approval","effect":"write","intentKind":"things.cancel_todo","name":"cancel_todo","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Things3"],"defaultTier":"approval","effect":"write","intentKind":"things.add_project","name":"add_project","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":false}],"triggers":[{"intervalSeconds":60,"kind":"poll","stream":"todos"}],"version":1}', '8ae732b2e928da266c1a94427db973418ed9cb70e87a5c873f07a78c81bde954', '2026-12-20T09:00:00.000Z', 1, 'healthy', 0, NULL, '73474f42dcb2515f5a1304f6589e686a6f93d4ca780911f32095c3dcdc1735f5', NULL, NULL, NULL, NULL, 0, NULL, NULL, 0, NULL);
INSERT INTO "connectors" (name, manifest_json, manifest_hash, pinned_at, enabled, health, consecutive_failures, drift_json, pin_approval_ref_hash, next_attempt_at, last_error, probe_started_at, probe_lease_id, health_generation, last_success_at, quota_day, quota_requests, account_email) VALUES ('apple-eventkit', '{"auth":{"scopes":["Calendars","Reminders"],"type":"macos-eventkit"},"description":"Apple Calendar and Reminders through the gate-owned local EventKit Helper. Every write needs signed approval.","egress":{"hosts":[]},"health":{"backoff":{"baseMs":1000,"jitter":true,"maxMs":300000},"breaker":{"failureThreshold":3,"halfOpenProbeAfterMs":60000}},"ledgerMapping":{"refField":"id","source":"apple-eventkit"},"name":"apple-eventkit","operations":[{"authScopes":["Calendars","Reminders"],"defaultTier":"auto","effect":"read","name":"list_calendars","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Calendars","Reminders"],"defaultTier":"auto","effect":"read","name":"list_reminder_lists","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Calendars","Reminders"],"defaultTier":"auto","effect":"read","name":"list_events","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Calendars","Reminders"],"defaultTier":"auto","effect":"read","name":"list_reminders","reversibility":"reversible","sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["Calendars","Reminders"],"defaultTier":"approval","effect":"write","intentKind":"apple.event_create","name":"create_event","reversibility":"irreversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Calendars","Reminders"],"defaultTier":"approval","effect":"write","intentKind":"apple.event_update","name":"update_event","reversibility":"irreversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Calendars","Reminders"],"defaultTier":"approval","effect":"write","intentKind":"apple.reminder_create","name":"create_reminder","reversibility":"irreversible","sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["Calendars","Reminders"],"defaultTier":"approval","effect":"write","intentKind":"apple.reminder_complete","name":"complete_reminder","reversibility":"irreversible","sensitivity":"sensitive","untrustedOutput":false}],"triggers":[],"version":1}', '8b072b97ebbfc76ed9b05b83c16cfff033e465225807543931c2a858fb9805e8', '2026-12-20T09:00:00.000Z', 1, 'healthy', 0, NULL, 'fab5fde96b311f31e2b7bf06fc68d7302ce2c68fcf6da08cd81587003cb2564d', NULL, NULL, NULL, NULL, 0, NULL, NULL, 0, NULL);
INSERT INTO "connectors" (name, manifest_json, manifest_hash, pinned_at, enabled, health, consecutive_failures, drift_json, pin_approval_ref_hash, next_attempt_at, last_error, probe_started_at, probe_lease_id, health_generation, last_success_at, quota_day, quota_requests, account_email) VALUES ('gmail', '{"auth":{"scopes":["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.modify"],"type":"oauth2"},"description":"Gmail through the Gmail REST API: core reads through the gate''s egress proxy and proposes intents; the gate''s executor writes.","egress":{"hosts":[{"host":"gmail.googleapis.com","methods":["GET","POST"],"pathPrefixes":["/gmail/v1/users/me"]},{"host":"oauth2.googleapis.com","methods":["POST"],"pathPrefixes":["/token"]}]},"health":{"backoff":{"baseMs":1000,"jitter":true,"maxMs":300000},"breaker":{"failureThreshold":3,"halfOpenProbeAfterMs":60000}},"ledgerMapping":{"refField":"source_ref","source":"gmail"},"name":"gmail","operations":[{"authScopes":["https://www.googleapis.com/auth/gmail.readonly"],"defaultTier":"auto","effect":"read","name":"mail_search","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"GET","pathPattern":"/gmail/v1/users/me/messages"},{"host":"gmail.googleapis.com","method":"GET","pathPattern":"/gmail/v1/users/me/history"},{"host":"gmail.googleapis.com","method":"GET","pathPattern":"/gmail/v1/users/me/profile"}],"sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["https://www.googleapis.com/auth/gmail.readonly"],"defaultTier":"auto","effect":"read","name":"mail_thread","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"GET","pathPattern":"/gmail/v1/users/me/threads/{id}"}],"sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["https://www.googleapis.com/auth/gmail.readonly"],"defaultTier":"auto","effect":"read","name":"mail_get","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"GET","pathPattern":"/gmail/v1/users/me/messages/{id}"}],"sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["https://www.googleapis.com/auth/gmail.readonly"],"defaultTier":"auto","effect":"read","name":"attachment_text","reversibility":"reversible","routes":[],"sensitivity":"sensitive","untrustedOutput":true},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"auto","effect":"write","intentKind":"email.draft","name":"draft_create","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/drafts"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"auto","effect":"write","intentKind":"email.label","name":"label","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/batchModify"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"auto","effect":"write","intentKind":"email.archive","name":"archive","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/batchModify"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"auto","effect":"write","intentKind":"email.markRead","name":"mark_read","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/batchModify"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"approval","effect":"write","intentKind":"email.send","name":"send","reversibility":"irreversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/send"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"approval","effect":"write","intentKind":"email.reply","name":"reply","reversibility":"irreversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/send"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"approval","effect":"write","intentKind":"email.forward","name":"forward","reversibility":"irreversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/send"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"approval","effect":"write","intentKind":"email.trash","name":"trash","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/batchModify"}],"sensitivity":"sensitive","untrustedOutput":false},{"authScopes":["https://www.googleapis.com/auth/gmail.modify"],"defaultTier":"approval","effect":"write","intentKind":"email.untrash","name":"restore_trash","reversibility":"reversible","routes":[{"host":"gmail.googleapis.com","method":"POST","pathPattern":"/gmail/v1/users/me/messages/batchModify"}],"sensitivity":"sensitive","untrustedOutput":false}],"triggers":[{"intervalSeconds":60,"kind":"poll","stream":"INBOX"},{"intervalSeconds":60,"kind":"poll","stream":"SENT"}],"version":3}', '38a81b8471bb8be40b4bfa6d8eea6f14068931d72ad09a3f8b127dd913920463', '2026-12-20T09:00:00.000Z', 1, 'healthy', 0, NULL, 'a750110c873086622c78bab3cb82201f2165224f29c84a862e3212d1d279b4ae', NULL, NULL, NULL, NULL, 0, NULL, NULL, 0, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('8cbcad1e-6189-4396-b159-2483a930be25', 'email.send', '{"args":{"body":"lorem-ipsum-body-7f3a","subject":"First","to":["lee@northpier.example"]},"connector":"gmail","kind":"email.send","recipientDomains":[{"domain":"northpier.example","kind":"business"}]}', '3684ef9ad6c1e62a6e11dad6f38f364dab60114444112b4e1a97784341149e30', 'approval', 'executed', 'task', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', NULL, ' Check that Business or Personal is right for each domain, and choose Edit if it isn''t. Eido keeps your answer when you approve.', NULL, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('ed7274cc-35a8-43b3-bfcc-3dab48f2f079', 'email.send', '{"args":{"body":"See you then.","subject":"A slip","to":["ann@quayworks.example"]},"connector":"gmail","from":"owner@example.com","kind":"email.send","recipientDomains":[{"domain":"quayworks.example","kind":"business"}]}', '34569bdda6343e7c1e38b02a7d2db4d97a6cc27a357c38e811461f703b993b68', 'approval', 'pending', 'reactive', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', 'Ff2L3YyLvTXUoJsU3izNU4GZCw9R3d4M18wsWY2qMg0', 'Proposed by Claude through the eido connector. Approve only if you asked for it. Check that Business or Personal is right for each domain, and choose Edit if it isn''t. Eido keeps your answer when you approve. You haven''t confirmed how Eido counts a domain it goes to.', NULL, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('b3289ca1-2a47-4d08-b24d-f51fe6655b5f', 'things.update_todo', '{"args":{"deadline":"2026-12-30","id":"t1"},"kind":"things.update_todo"}', '984367242be18842f417ce064ab573f5cf682bfa410eaf9b9b0b2e1ce9f1963a', 'approval', 'pending', 'reactive', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', 'ovD1x584wI0dtuK9p3qPIpwdLn7zS0nugZ_UtVrg1nY', 'Proposed by Claude through the eido connector. Approve only if you asked for it.', NULL, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('9c97224b-3cf2-4be9-be52-d3133df52135', 'email.send', '{"args":{"body":"See you then.","subject":"It went","to":["pat@harbor.example"]},"connector":"gmail","from":"owner@example.com","kind":"email.send","recipientDomains":[{"domain":"harbor.example","kind":"business"}]}', '9f73a8f5875332dccb55581c97a35c261aa3ec47f32c2850d0c7726b4b9a28ab', 'auto', 'failed', 'reactive', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', NULL, 'Proposed by Claude through the eido connector. Approve only if you asked for it.', NULL, NULL);
INSERT INTO "intents" (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, reason, created_at, current_nonce, rationale, document_ids_json, injection_reasons_json) VALUES ('2f580b39-f404-4a2d-abb3-1664e0e8a726', 'email.trash', '{"args":{"messageIds":["msg-1"]},"connector":"gmail","kind":"email.trash"}', 'b9e6dfe0e5a96aeff0c774bcc2aa9279acee5971a75062adc0dde78e4ef64893', 'approval', 'pending', 'task', NULL, NULL, NULL, NULL, '2026-12-20T09:00:00.000Z', 'KaAYlIMk4EIB482-tSO879IzCu5rvTYBidef3TFCIQw', NULL, NULL, NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (6, '8cbcad1e-6189-4396-b159-2483a930be25', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (8, '8cbcad1e-6189-4396-b159-2483a930be25', 'proposed', 'pending', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (9, '8cbcad1e-6189-4396-b159-2483a930be25', 'pending', 'approved', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (10, '8cbcad1e-6189-4396-b159-2483a930be25', 'approved', 'executed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (15, 'ed7274cc-35a8-43b3-bfcc-3dab48f2f079', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (17, 'ed7274cc-35a8-43b3-bfcc-3dab48f2f079', 'proposed', 'pending', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (20, 'b3289ca1-2a47-4d08-b24d-f51fe6655b5f', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (22, 'b3289ca1-2a47-4d08-b24d-f51fe6655b5f', 'proposed', 'pending', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (25, '9c97224b-3cf2-4be9-be52-d3133df52135', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (28, '9c97224b-3cf2-4be9-be52-d3133df52135', 'proposed', 'approved', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (29, '9c97224b-3cf2-4be9-be52-d3133df52135', 'approved', 'failed', 'connector_unavailable');
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (31, '2f580b39-f404-4a2d-abb3-1664e0e8a726', NULL, 'proposed', NULL);
INSERT INTO "intent_events" (audit_seq, intent_id, from_state, to_state, reason) VALUES (32, '2f580b39-f404-4a2d-abb3-1664e0e8a726', 'proposed', 'pending', NULL);
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('IzSsw0cdVJU-d5nbyuSTm0P-rs2v1xb5L9XXoGJ2i4k', '8cbcad1e-6189-4396-b159-2483a930be25', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('rNnaDyp32bSATSMkEu7MturGuodGX3OHpMQQBNfH_vU', '8cbcad1e-6189-4396-b159-2483a930be25', '2026-12-20T09:00:00.000Z', '2026-12-20T09:00:00.000Z');
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('Ff2L3YyLvTXUoJsU3izNU4GZCw9R3d4M18wsWY2qMg0', 'ed7274cc-35a8-43b3-bfcc-3dab48f2f079', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('ovD1x584wI0dtuK9p3qPIpwdLn7zS0nugZ_UtVrg1nY', 'b3289ca1-2a47-4d08-b24d-f51fe6655b5f', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "approval_nonces" (nonce, intent_id, issued_at, used_at) VALUES ('KaAYlIMk4EIB482-tSO879IzCu5rvTYBidef3TFCIQw', '2f580b39-f404-4a2d-abb3-1664e0e8a726', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "credentials" (credential_id, public_key, sign_count, created_at, revoked_at, kind) VALUES ('JKVOyw-AntnkbTwgLbJ41w', 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEMRpkDoQ8sV5Y3B84m0cfTnnN8prFWJh-x0n8QuB7UnoosJ7Nh95uab4khJD-WLofbebiLYK2AGrQ6vOG22EuCA', 0, '2026-12-20T09:00:00.000Z', NULL, 'passkey');
INSERT INTO "approvals" (intent_id, bundle_hash, decision, signature, credential_id, sign_count, nonce, decided_at, reason_code) VALUES ('8cbcad1e-6189-4396-b159-2483a930be25', '3684ef9ad6c1e62a6e11dad6f38f364dab60114444112b4e1a97784341149e30', 'approved', 'MEQCIEJqXPFlP5W5m-raW6-itloHdra3GleZMvJasgoyOWlaAiBxN1uaMJGgrqPDTR1Hx5vOipHIKG55wx_Couy29xelwQ', 'JKVOyw-AntnkbTwgLbJ41w', 0, 'rNnaDyp32bSATSMkEu7MturGuodGX3OHpMQQBNfH_vU', '2026-12-20T09:00:00.000Z', NULL);
INSERT INTO "registration_challenges" (challenge, issued_at, used_at) VALUES ('sKwSpVb5jKkdRExYlmiXPwoaNcZxxTiXtY1w1E9uBc0', '2026-12-20T09:00:00.000Z', '2026-12-20T09:00:00.000Z');
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('aa8f4e86-b261-4d4e-b7b1-5fef9fc93095', 'manifest.pin', 'things', '8ae732b2e928da266c1a94427db973418ed9cb70e87a5c873f07a78c81bde954', 'Fru3WveJmRDyo_Msv8L9_MMGSKIAVfGGAjYAoe8-bco', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', '73474f42dcb2515f5a1304f6589e686a6f93d4ca780911f32095c3dcdc1735f5', '05bc7dc41fcff1301b3a1762dc2325da8a90e000938bedc7d20272432c807813', 'f6562a28301b17cc972c5c09396c4ec6370bc5de5d871fe703e4a1a7717f7b76', 0, 2);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('a819fd99-5639-4094-982b-7045d2e5dd4c', 'manifest.pin', 'apple-eventkit', '8b072b97ebbfc76ed9b05b83c16cfff033e465225807543931c2a858fb9805e8', 'uDkXCe6aW7d6TVg-24goKHUkG5ceMga3ZHhxqeP-t7s', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', 'fab5fde96b311f31e2b7bf06fc68d7302ce2c68fcf6da08cd81587003cb2564d', '05bc7dc41fcff1301b3a1762dc2325da8a90e000938bedc7d20272432c807813', '40aea18a7e54215579111d555df07d313bced8e10377cc5dbf42ffc2e876d234', 0, 3);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('8c18da07-8bd1-43db-92a4-e59c190db112', 'manifest.pin', 'gmail', '38a81b8471bb8be40b4bfa6d8eea6f14068931d72ad09a3f8b127dd913920463', 'WNJzhwrGOHJYuUHsnhN46fUz-8OSTGSA84XB5A77rGU', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', 'a750110c873086622c78bab3cb82201f2165224f29c84a862e3212d1d279b4ae', '05bc7dc41fcff1301b3a1762dc2325da8a90e000938bedc7d20272432c807813', '5f70ab1ff80d75f847dd2ad1ba6476027d2e850a901d39df7655d60bd803272c', 0, 4);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('9eaf176d-9168-4510-9cff-ac26a266ec5c', 'policy.set', 'permissions', 'e1015761fefa398491f43eadd2c784a64f4c808a3a75cea73df092f1987a08a4', 'pYpPLy4nynFoqWjHvJihJo3UzQUgtzk-SSkP5Kt0ntg', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', '1d7dd4459a3eee4040784043a9307168cd6fd1dc1b44b22ca3c5fd78e4b207e0', '05bc7dc41fcff1301b3a1762dc2325da8a90e000938bedc7d20272432c807813', 'd9fdfd3a4ca072d58667abcb2cf2ab65d658b774f9f650649ed1c07a1be050a5', 0, 11);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('d4c4317f-1480-4c29-b0e4-3bb47809d950', 'policy.set', 'assistant-access', '95d1c98897ae94a9644667175f35547df3778a7417d48e029d5d94ac3a0b03ec', 'CAPIfJWwod6TbVGvwh4DagByg_Ya2WzmlcnLOpQs3xI', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', '2ed0cea88ea41f41be9e629a789a6fd540ab149cc6b6e24adfe9aa95fcc2e242', '05bc7dc41fcff1301b3a1762dc2325da8a90e000938bedc7d20272432c807813', '6c6c05b45190d93944dca1c1a6daa1d9620edf34f2fe246d4fe6bb9d29f3a927', 0, 12);
INSERT INTO "control_approvals" (id, purpose, target, payload_hash, nonce, issued_at, superseded_at, used_at, approval_ref_hash, credential_hash, signature_hash, sign_count, audit_seq) VALUES ('095781e6-2936-4cbf-81ab-32472543859f', 'policy.set', 'assistant-access', '2175d443f30490f84adce02bbc44d4654925e0aea8e6a818cc3e266b3333610c', 'DkiWyWYQJgbUcD1BCt1uEs4vxv179QGBWuBmYnEgAhE', '2026-12-20T09:00:00.000Z', NULL, '2026-12-20T09:00:00.000Z', '3a4e5e6360d80c5e6b5d031a95de8e01ad673de588b91e4ac37e44e99b5f6018', '05bc7dc41fcff1301b3a1762dc2325da8a90e000938bedc7d20272432c807813', '1c7b8c7e7fa74f90aebf15fc7887f269fb0f2b1e7ff55cdfb64214a735df0e52', 0, 13);
INSERT INTO "approved_policy" (singleton, payload_json, payload_hash, approval_id) VALUES (1, '{"tiers":{"email.archive":"approval"},"version":1}', 'e1015761fefa398491f43eadd2c784a64f4c808a3a75cea73df092f1987a08a4', '9eaf176d-9168-4510-9cff-ac26a266ec5c');
INSERT INTO "push_state" (singleton, due_at, last_attempt_at, receipts_uploaded_at) VALUES (1, NULL, NULL, NULL);
INSERT INTO "approved_assistant_access" (singleton, payload_json, payload_hash, approval_id) VALUES (1, '{"email":{"allow":["pat@harbor.example"],"ask":["sales@harbor.example"],"business":"known_address","holdSensitive":true,"perDay":10},"tools":[{"approval":"auto","enabled":true,"name":"propose_things_todo"},{"approval":"each","enabled":true,"name":"propose_things_update"},{"approval":"policy","enabled":true,"name":"propose_things_schedule"},{"approval":"auto","enabled":true,"name":"propose_things_complete"},{"enabled":false,"name":"propose_things_cancel"},{"approval":"rules","enabled":true,"name":"propose_email"},{"enabled":true,"name":"reply_tracking"},{"enabled":true,"name":"ask_local"}]}', '2175d443f30490f84adce02bbc44d4654925e0aea8e6a818cc3e266b3333610c', '095781e6-2936-4cbf-81ab-32472543859f');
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
