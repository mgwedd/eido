# Settings reference

Every `EIDO_*` setting the code reads, and the settings screen in the app, with default, allowed values, how to change it, and risk.

`pnpm check:docs-settings` fails when a name read by code has no entry here, or when an entry names something no code reads. Each setting has a heading of the form ``### `EIDO_NAME` ``; keep that form.

For behavior, see [behavior.md](behavior.md). For symptoms and fixes, see [troubleshooting.md](troubleshooting.md).

## How to read an entry

Each entry gives: what it does, the default, the allowed values, how to change it, and the risk. "Restart" means the process that reads the setting must restart for the change to apply. For gate, web, edge and egress settings, run `pnpm stack:stop` and start the stack again (`pnpm stack:prod --background`). Restart on "Is eido healthy" restarts only core and llama, which is enough for settings only core or llama read. Settings the stack passes to the gate (for example `EIDO_BRIDGE_*`, `EIDO_PUSH_*`, the client ids) need the full stop and start.

How a setting is changed depends on where the process that reads it gets its environment:

- **`stack.env`**: a file of `KEY=value` lines in the stack directory (mode 0600). It is written by `pnpm stack:setup`, by `llama use <id>` and by the supervisor settings endpoint; you can also edit it by hand. Only allowlisted keys are accepted, and an environment variable of the same name wins over the file. eido writes the file whole or not at all, and its last line says `# END`, so a file that was cut short is noticed. While any line cannot be read, or eido's own first or last line is damaged, nothing starts with what is left, since a limit you set may be what is lost. eido never guesses at a setting: the doctor names what is damaged, and `pnpm stack:setup` changes nothing and says what to correct. The settings eido last started with are in `stack.env.last-start` for you to compare; what you set after that start is not in it. Secrets never go in it: client secrets, the Bridge password and tokens stay in the gate vault, and the Auth0 values stay in `apps/web/.env.local`. A change applies when the process that reads it restarts.
- **Supervisor settings endpoint**: `GET /settings` and `POST /settings` on the supervisor's local socket. A write must carry the current `expectedSha256` (otherwise `409 stale_settings`), each key is validated, and an empty value removes the key. No page in the web app writes settings in general. The gate reads the file for the Ask panel through `GET /settings/stack` on its data-plane listener: each key as set or unset, and a value only for a port, a flag, a count, a time of day or a fixed word (ADR 0015). The only gate caller is the Bridge pin flow, which writes `EIDO_BRIDGE_CERT_SHA256` after a signed approval.
- **Refused by the API**: these keys can be written only by a command in a terminal on the Mac or by hand, never through the settings endpoint: `EIDO_EVENTKIT_HELPER`, `EIDO_EVENTKIT_HELPER_SHA256`, `EIDO_PASS_CLI_PATH`, `EIDO_PASS_CLI_SHA256`, `EIDO_OP_CLI_PATH`, `EIDO_OP_CLI_SHA256`, `EIDO_OP_ACCOUNT_HOST`, `EIDO_BWS_CLI_PATH`, `EIDO_BWS_CLI_SHA256`, `EIDO_BWS_SERVER_URL`, `EIDO_FILE_HELPER_PATH`, `EIDO_FILE_HELPER_SHA256`, `EIDO_LLAMA_SERVER_BIN`, `EIDO_MODEL_LOCK`, `EIDO_DEV_VAULT`, `EIDO_GATE_VAULT_FILE`, `EIDO_GATE_KEYCHAIN_PATH`, `EIDO_STACK_PLANE`, `EIDO_CORE_ROLE_PUBLIC_KEY`, and the six that say what the signature on an update is checked against (ADR 0029): `EIDO_GATE_DATA_DIR`, `EIDO_GATE_CONTROL_SOCKET`, `EIDO_TAILNET_HOST`, `EIDO_EDGE_PORT`, `EIDO_WEBAUTHN_ORIGIN` and `EIDO_WEBAUTHN_RP_ID`. Moving the gate between login and plane daemons is a host change, and the core role key decides who may write to core.
- **Shell environment only**: names that are not in the `stack.env` allowlist are read from the environment of the process that runs the code. The login agent passes only `PATH` and `EIDO_STACK_DIR`, so these work only for a stack or tool started from a shell that exports them.
- **Set by the stack**: the stack computes the value and passes it to the child process; you do not set it.

A port is a whole number from 1 to 65535. A `stack.env` value must be one line, cannot contain both quote characters or text after a closing quote, and an empty value removes the key.

## Stack and ports

### `EIDO_STACK_DIR`

Where the stack keeps its files: `stack.env`, the gate data directory (`gate`), the core data directory (`core`) and the run directory (`run`).

- Default: `~/Library/Application Support/eido-dev` on macOS, `%LOCALAPPDATA%\eido-dev` on Windows, `$XDG_DATA_HOME/eido-dev` or `~/.local/share/eido-dev` on Linux.
- Values: an absolute directory.
- Change: environment only. It says where `stack.env` lives, so it cannot be set inside that file. The login agent passes it through.
- Risk: pointing it at a new directory starts a new, empty stack (no vault, no passkeys, no audit log). Restart.

### `EIDO_STACK_LOG_DIR`

Where each stack process writes its log, one file per process (`<dir>/<name>.log`).

- Default: `~/Library/Logs/eido-dev` on macOS; `logs` under the stack directory on Windows; `$XDG_STATE_HOME/eido-dev/logs` or `~/.local/state/eido-dev/logs` on Linux.
- Values: an absolute directory.
- Change: `stack.env` (restart).
- Risk: logs are redacted by the dev panel but are plain files; keep the directory private.

### `EIDO_STACK_PLANE`

Whether the stack runs as one login-session set of processes or split into plane daemons (ADR 0003).

- Default: `single`.
- Values: `single` or `split`. `split` is macOS only and uses LaunchDaemons.
- Change: the local setup command only; the settings API refuses it (a host change).
- Risk: high. It moves the gate between login and plane daemons. Restart.

### `EIDO_TAILNET_HOST`

The MagicDNS name of the Mac on the tailnet. The web proxy uses it for `allowedDevOrigins`, and the default WebAuthn relying party and origin are built from it.

- Default: read from `tailscale status --json`.
- Values: a host name.
- Change: `stack.env` (restart), on the Mac only; the settings endpoint refuses it.
- Risk: a wrong value breaks passkeys and phone access. Use `example.invalid` style names in examples only.

### `EIDO_EDGE_PORT`

The HTTPS port `tailscale serve` exposes on the tailnet.

- Default: 8443.
- Values: a port.
- Change: `stack.env` (restart), on the Mac only; the settings endpoint refuses it.
- Risk: low; it must be free on the Mac.

### `EIDO_WEB_PORT`

The local port of the web app.

- Default: 3000.
- Values: a port; it must differ from `EIDO_CORE_PORT` and `EIDO_GATE_PHONE_PORT`.
- Change: `stack.env` (restart).
- Risk: low. A clash is refused at start with "EIDO_WEB_PORT, EIDO_CORE_PORT and EIDO_GATE_PHONE_PORT must differ".

### `EIDO_WEB_DIST_DIR`

The directory under `apps/web` the web app is served from.

- Default: `.next`, which `next build` and `next dev` write. For a prod stack the stack sets `.next-live`, its copy of the last build, so building again never empties what it serves.
- Values: a directory name inside `apps/web`.
- Change: set by the stack.
- Risk: none; do not set it by hand.

### `EIDO_RUNNING_COMMIT`

The commit the running web app was started from, shown in "Is eido healthy" and named on `/healthz`, where an open page sees that eido was updated. A build whose files did not change comes from a cache, so the commit baked into it can be older than what runs. During an update the gate and core get it too, and name it in their answer to `GET /trial` (ADR 0029).

- Default: set by the stack, from the commit it records at each start.
- Values: a git commit.
- Change: set by the stack.
- Risk: none; do not set it by hand.

### `EIDO_TRIAL`

`1` starts the gate or core as a trial of a new version (ADR 0029): it opens and migrates its database, checks its settings, answers `GET /trial` on its own loopback port with 503 to everything else, and does nothing more. The web app gets it too, and then does not name its version on `/healthz`, so that an open page does not load itself from a version that may not stay.

- Default: unset, a live start.
- Values: `1` or unset. Any other value stops the start, so a misspelled trial never goes live.
- Change: set by the updater, for the length of one trial. `stack.env` refuses it.
- Risk: a gate or core started with it serves nothing until it is started again without it.

### `EIDO_UPDATE_CHECK`

Whether eido looks once a day for a newer version of itself. It is off until you turn it on, because it is a request that leaves this Mac. The button on the update card looks at any time, also when this is off. Nothing is ever installed without your passkey.

A look fetches this public repository's `main` with git and asks GitHub's API for the test results of its newest commit. It is not telemetry. It goes only to the repository eido comes from, over https, without your SSH key or a password git has stored, and carries nothing about you, this Mac or how you use eido. GitHub sees your IP address and the kind of client. Whether a version you pulled runs yet, and whether the dependencies are current, is read on this Mac and is always checked.

- Default: unset, which is off.
- Values: `1` (ask) or `0`.
- Change: `stack.env`; the next doctor run or the "Is eido healthy" card reads it.
- Risk: with `1`, GitHub can see that a git client at your IP address asks about eido, at most once a day. Without it you learn of a new version only by looking.

### `EIDO_CORE_PORT`

The local port core listens on. Core always binds 127.0.0.1. The web app reads it too, to reach core.

- Default: 8789.
- Values: a port.
- Change: `stack.env` (restart).
- Risk: low; same clash rule as `EIDO_WEB_PORT`.

### `EIDO_CORE_HOST`

The address core binds.

- Default: 127.0.0.1; the stack forces it.
- Values: a loopback address.
- Change: set by the stack.
- Risk: none for the owner; it exists so that core is never reachable except through the web proxy.

### `EIDO_CORE_BASE_PATH`

A URL path prefix core serves under.

- Default: empty. `tailscale serve` strips the mount prefix (#178), so core sees no prefix.
- Values: a path prefix or empty.
- Change: `stack.env` (restart).
- Risk: a value that does not match the serve mount makes every core route answer 404.

### `EIDO_CORE_ALLOWED_HOSTS`

The `Host` header values core accepts.

- Default: the local ports plus the tailnet host and edge port, built by the stack.
- Values: a comma list of `host:port`.
- Change: `stack.env` (restart).
- Risk: too narrow rejects the phone; too wide weakens the DNS-rebinding guard.

### `EIDO_GATE_PHONE_PORT`

The local port of the gate's phone listener (sign-in, passkeys, approvals). The listener starts only when it is set; the web app also reads it to fetch the session key.

- Default: 8791 (the web app falls back to 8791 when unset).
- Values: a port.
- Change: `stack.env` (restart).
- Risk: low; same clash rule as `EIDO_WEB_PORT`.

### `EIDO_GATE_PHONE_HOST`

The address the gate's phone listener binds, and the host the web app calls.

- Default: 127.0.0.1; the stack forces it.
- Values: a loopback address.
- Change: set by the stack. A shell value is read by the web app and the gate.
- Risk: none for the owner.

### `EIDO_GATE_PHONE_BASE_PATH`

The URL path prefix of the gate's phone listener.

- Default: empty (see `EIDO_CORE_BASE_PATH`).
- Values: a path prefix or empty.
- Change: `stack.env` (restart).
- Risk: a value that does not match the serve mount breaks sign-in.

### `EIDO_GATE_PHONE_ALLOWED_HOSTS`

The `Host` header values the phone listener accepts.

- Default: built by the stack as for `EIDO_CORE_ALLOWED_HOSTS`.
- Values: a comma list of `host:port`.
- Change: `stack.env` (restart).
- Risk: as for `EIDO_CORE_ALLOWED_HOSTS`.

### `EIDO_GATE_SUPERVISOR_SOCKET`

The Unix socket of the supervisor, which the gate's admin routes use (status, restart, settings, llama control).

- Default: `<run dir>/supervisor/supervisor.sock`, set by the stack.
- Values: an absolute path. When unset, the gate's admin routes answer 503.
- Change: set by the stack.
- Risk: none; do not set it by hand.

## Gate, vault and data

### `EIDO_GATE_DATA_DIR`

The gate's data directory: the control database, the audit log and the files that hold signed state.

- Default: `<stack dir>/gate`. Required by the gate.
- Values: an absolute directory.
- Change: `stack.env` (restart), on the Mac only; the settings endpoint refuses it.
- Risk: high. Moving it hides the audit log and approvals from the gate; nothing is migrated.

### `EIDO_GATE_SOCKET`

The gate's data-plane socket. Core and the web app call the gate here.

- Default: `<run dir>/gate-data-plane.sock` (a named pipe `\\.\pipe\eido-dev-<name>` on Windows). Required by the gate and core.
- Values: an absolute path.
- Change: `stack.env` (restart).
- Risk: medium. Core and the gate must agree; the stack passes the same value to both.

### `EIDO_GATE_CONTROL_SOCKET`

The gate's control socket for signed control changes (`docs/gate-signed-control-changes.md`).

- Default: `<run dir>/gate-control.sock`. Required by the gate.
- Values: an absolute path.
- Change: `stack.env` (restart), on the Mac only; the settings endpoint refuses it.
- Risk: medium; the socket carries signed control requests only.

### `EIDO_DATA_DIR`

Core's data directory: the index and queue databases.

- Default: `<stack dir>/core`. Required by core.
- Values: an absolute directory.
- Change: `stack.env` (restart).
- Risk: high. Moving it makes core start from an empty index and re-sync everything.

### `EIDO_GATE_KEYCHAIN_PATH`

The macOS keychain file that holds the gate vault.

- Default: set by `pnpm stack:setup` when the Keychain vault is used.
- Values: an absolute path. Exactly one of this and `EIDO_GATE_VAULT_FILE` is set.
- Change: `stack.env` (restart), on the Mac only; the settings endpoint refuses it.
- Risk: high. It is where every token lives; see `infra/keychain-vault.md`.

### `EIDO_GATE_KEYCHAIN_UNLOCK`

How the gate gets the keychain password at start.

- Default: unset.
- Values: only `stdin`. The host gate launcher exports it and writes the password to the gate's standard input.
- Change: shell environment, set by the host launcher.
- Risk: any other value is refused at start.

### `EIDO_GATE_VAULT_FILE`

The file-backed development vault, used instead of the Keychain.

- Default: unset.
- Values: an absolute path; it needs `EIDO_DEV_VAULT=1`.
- Change: the local setup command only (the settings API refuses it).
- Risk: high. A file vault is weaker than the Keychain and is for development.

### `EIDO_DEV_VAULT`

Allows the file-backed development vault.

- Default: unset.
- Values: `1` or `0`.
- Change: the local setup command only (the settings API refuses it).
- Risk: high; see `EIDO_GATE_VAULT_FILE`.

### `EIDO_PROFILE_AUDIT_EPOCH`

The epoch of the profile audit key. The gate keeps one random key per epoch in the vault (connector `eido-profile-audit:<epoch>`) and tags profile audit subjects with it; see `infra/keychain-vault.md`.

- Default: `1`. It needs a vault.
- Values: 1 to 64 characters from letters, digits, `_` and `-`.
- Change: `stack.env` (restart).
- Risk: rotate by stopping the gate and setting a new unique epoch. The new epoch gets a fresh key; older keys, metadata and append-only audit rows stay intact. Never reuse an epoch name to replace a lost key; identical subjects correlate within an epoch, and rotation changes their tags.

### `EIDO_APPROVAL_NUDGE_THRESHOLD`

How many approval cards must wait before the gate sends a nudge push.

- Default: 5.
- Values: a positive integer.
- Change: shell environment only (not in `stack.env`); restart.
- Risk: low.

### `EIDO_APPROVAL_NUDGE_WINDOW_MS`

How long, in milliseconds, cards must have been waiting before the nudge is sent.

- Default: 120000.
- Values: a positive integer.
- Change: shell environment only; restart.
- Risk: low.

### `EIDO_PUSH_VAPID_SUBJECT`

Turns on web push and names the sender in the VAPID header.

- Default: unset, which means push is off. It needs a vault.
- Values: `mailto:name@example.invalid` or an `https://` URL.
- Change: `stack.env` (restart).
- Risk: low. Pushes say only that something needs you: how many cards wait, that a write did not run, that a routine has something to show or did not do a step, that a connector stopped, that a recovery started, or that someone your rules let work without asking made a hundred changes in ten minutes, with who and where. They never say which or what. See `docs/push-reliability.md`.

### `EIDO_PUSH_WINDOW_MS`

The window in which pushes are coalesced into one.

- Default: 60000.
- Values: a positive integer, in milliseconds.
- Change: `stack.env` (restart).
- Risk: low.

### `EIDO_APNS_TEAM_ID`

Turns on push to the native iOS app and names the Apple developer team that owns the APNs key. It needs `EIDO_APNS_KEY_ID` and `EIDO_APNS_TOPIC`, and the Web Push settings (`EIDO_PUSH_VAPID_SUBJECT` and a vault).

- Default: unset, which means no native push.
- Values: the 10-character team id from the Apple developer account.
- Change: `stack.env` (restart).
- Risk: low. The `.p8` key is not a setting: `pnpm stack:gate connect apns` seals it in the vault, where only the gate reads it. Pushes carry an id and a category only. See `docs/push-reliability.md`.

### `EIDO_APNS_KEY_ID`

The id of the APNs token-auth key (the `.p8` file) the gate signs with.

- Default: unset. Set it together with `EIDO_APNS_TEAM_ID` and `EIDO_APNS_TOPIC`.
- Values: the 10-character key id shown beside the key in the Apple developer account.
- Change: `stack.env` (restart).
- Risk: low. The id is not a secret.

### `EIDO_APNS_TOPIC`

The bundle id of the native app, sent as the `apns-topic` of every push.

- Default: unset. Set it together with `EIDO_APNS_TEAM_ID` and `EIDO_APNS_KEY_ID`.
- Values: a bundle id such as `com.example.eido`.
- Change: `stack.env` (restart).
- Risk: low.

### `EIDO_APNS_ENVIRONMENT`

Which APNs host the gate sends to.

- Default: `production`.
- Values: `production` (`api.push.apple.com`, for TestFlight and App Store builds) or `development` (`api.sandbox.push.apple.com`, for builds run from Xcode).
- Change: `stack.env` (restart).
- Risk: low. A token from one environment is refused by the other host, so the gate removes it as dead.

### `EIDO_BACKUP_STAMP_FILE`

The file the gate reads for the time of the last successful backup, shown in "Is eido healthy".

- Default: `backup-last-success` in `EIDO_BACKUP_LOG_DIR`, or in `~/Library/Logs/eido` when that is unset.
- Values: an absolute path. The status is `never_run`, `fresh`, or `stale` when older than 36 hours.
- Change: shell environment only; restart.
- Risk: none; it is read only.

### `EIDO_CORE_ROLE_PUBLIC_KEY`

The key core trusts to verify a role assertion from the web app (ADR 0010).

- Default: unset, so the gate's passkey session is the only way in to core.
- Values: base64 of an Ed25519 SPKI public key; set it together with `EIDO_WEB_ROLE_PRIVATE_KEY`.
- Change: the local setup command only (the settings API refuses it).
- Risk: high. Trusting or clearing it changes who may use core.

## Connectors: Google, Proton, SimpleFIN, Apple

### `EIDO_GOOGLE_CLIENT_ID`

The shared Google OAuth client id, used by any Google connector that has no client id of its own.

- Default: unset.
- Values: a client id from your Google Cloud project. It is not a secret; the client secret stays in the vault.
- Change: `stack.env` (restart); then connect with `pnpm stack:gate connect`. See `infra/connectors.md`.
- Risk: medium. A read client also needs `EIDO_GATE_EGRESS_PORT` (and the reverse).

### `EIDO_GMAIL_CLIENT_ID`

The OAuth client id for Gmail compose (drafts and sends).

- Default: unset; falls back to `EIDO_GOOGLE_CLIENT_ID`.
- Values: a client id.
- Change: `stack.env` (restart).
- Risk: medium. Sends need a signed approval.

### `EIDO_GMAIL_READ_CLIENT_ID`

The OAuth client id for Gmail read.

- Default: unset; falls back to `EIDO_GOOGLE_CLIENT_ID`.
- Values: a client id.
- Change: `stack.env` (restart).
- Risk: medium. Setting it makes the stack start the egress proxy.

### `EIDO_DRIVE_CLIENT_ID`

The OAuth client id for Drive read.

- Default: unset; falls back to `EIDO_GOOGLE_CLIENT_ID`.
- Values: a client id.
- Change: `stack.env` (restart).
- Risk: medium. Setting it makes the stack start the egress proxy.

### `EIDO_GOOGLE_REDIRECT_URI`

The OAuth redirect URI the gate sends to Google.

- Default: `<origin>/api/gate/connect/google/callback`, where the origin is `EIDO_WEBAUTHN_ORIGIN`.
- Values: an `https` URL on the web origin. It needs a vault.
- Change: `stack.env` (restart).
- Risk: a value Google does not list in the console makes connecting fail.

### `EIDO_GOOGLE_DAILY_REQUESTS`

The daily request budget per Google connector (ADR 0014 Google).

- Default: 5000 when unset. A connector manifest's `requestsPerDay` wins over it.
- Values: a positive integer.
- Change: shell environment only; restart.
- Risk: medium. The count lives in the gate's control database, survives restarts, and counts failures and retries, but not a read that never connected (no internet). A 429, 5xx or rate-limit 403 backs the connector off, honouring `Retry-After` up to one hour; `invalid_grant` disables the connector with `auth_failed`.

### `EIDO_GATE_EGRESS_PORT`

The local port of the gate's read proxy, through which core reads Google and SimpleFIN without holding a token.

- Default: 8792. The egress proxy runs only when a Google, Gmail read or Drive client id is set, or `EIDO_GATE_SIMPLEFIN=1`.
- Values: a port; it must differ from the web, core and phone ports.
- Change: `stack.env` (restart).
- Risk: low.

### `EIDO_GMAIL_PROXY_URL`

Where core reaches the Gmail read proxy.

- Default: `http://127.0.0.1:<egress port>`, set by the stack when the plan has a Gmail read client.
- Values: a loopback `http` URL.
- Change: set by the stack.
- Risk: none; do not set it by hand.

### `EIDO_DRIVE_PROXY_URL`

Where core reaches the Drive read proxy.

- Default: `http://127.0.0.1:<egress port>`, set by the stack when there is a Drive client.
- Values: a loopback `http` URL.
- Change: set by the stack.
- Risk: none.

### `EIDO_DRIVE_CHECK_HOURS`

How many hours apart core asks Google Drive what changed. A question to Ask also checks when the last check is over 15 minutes old.

- Default: 24.
- Values: a positive integer.
- Change: `stack.env` (restart).
- Risk: low. One check is one request for up to 1,000 changes.

### `EIDO_THINGS_SYNC_MINUTES`

How many minutes apart core reads your Things to-dos. A routine that reads them, such as the morning brief, a question to Ask and the request box also read them first when the last read is over 2 minutes old, and so does the Mac waking up.

- Default: 10.
- Values: a positive integer.
- Change: `stack.env` (restart).
- Risk: low. One read starts five scripts on the Mac and writes five audit rows.

### `EIDO_SIMPLEFIN_PROXY_URL`

Where core reaches the SimpleFIN read proxy. SimpleFIN sync and its settings act only once this is set.

- Default: `http://127.0.0.1:<egress port>`, set by the stack when `EIDO_GATE_SIMPLEFIN=1`.
- Values: a loopback `http` URL.
- Change: set by the stack.
- Risk: none.

### `EIDO_GATE_SIMPLEFIN`

Turns on the SimpleFIN read path through the gate.

- Default: unset (off).
- Values: `1` or `0`. The stack drops `0` because the gate refuses it.
- Change: `stack.env` (restart).
- Risk: medium. SimpleFIN is read only; there is no money movement.

### `EIDO_SIMPLEFIN_MAX_RANGE_DAYS`

The longest range of transactions one SimpleFIN request asks for.

- Default: 90.
- Values: an integer from 1 to 90.
- Change: `stack.env` (restart).
- Risk: low.

### `EIDO_SIMPLEFIN_SYNC_TIME`

The local time of day the daily SimpleFIN sync runs.

- Default: unset, so the sync runs at every sync interval.
- Values: 24-hour `HH:MM`, local time.
- Change: `stack.env` (restart).
- Risk: low.

### `EIDO_SIMPLEFIN_REQUESTS_PER_DAY`

The daily request budget the SimpleFIN manifest declares. SimpleFIN allows 24 requests a day.

- Default: 24.
- Values: an integer from 1 to 100000.
- Change: shell environment of the manifest build (`connector-manifest simplefin`), then pin the new manifest on the Connections card (see `infra/connectors.md`).
- Risk: low. Too high risks the provider's own limit.

### `EIDO_BRIDGE_HOST`

The address of Proton Mail Bridge. Setting it turns on the Proton mail routes.

- Default: unset, which means no mail routes.
- Values: `127.0.0.1` or `::1`. When set, `EIDO_BRIDGE_USERNAME`, `EIDO_BRIDGE_CERT_PATH`, `EIDO_BRIDGE_CERT_SHA256`, `EIDO_BRIDGE_IMAP_PORT` and `EIDO_BRIDGE_SMTP_PORT` are required.
- Change: `stack.env` (restart).
- Risk: medium. Bridge must be local; the gate refuses any other host.

### `EIDO_BRIDGE_USERNAME`

The Bridge account username.

- Default: none; required when `EIDO_BRIDGE_HOST` is set.
- Values: the Bridge username. The password is not a setting; it is held in the gate vault.
- Change: `stack.env` (restart).
- Risk: low.

### `EIDO_BRIDGE_IMAP_PORT`

Bridge's IMAP port.

- Default: none; required when `EIDO_BRIDGE_HOST` is set.
- Values: a port.
- Change: `stack.env` (restart).
- Risk: low.

### `EIDO_BRIDGE_SMTP_PORT`

Bridge's SMTP port.

- Default: none; required when `EIDO_BRIDGE_HOST` is set.
- Values: a port.
- Change: `stack.env` (restart).
- Risk: low. Sends need a signed approval.

### `EIDO_BRIDGE_TLS`

How the gate secures its connection to Bridge.

- Default: `starttls`.
- Values: `starttls` or `tls`.
- Change: `stack.env` (restart).
- Risk: low.

### `EIDO_BRIDGE_CERT_PATH`

The Bridge certificate file the gate trusts.

- Default: none; required when `EIDO_BRIDGE_HOST` is set.
- Values: an absolute path to a certificate that matches the pin and contains no private key.
- Change: `stack.env` (restart).
- Risk: medium. The gate refuses a certificate that does not match `EIDO_BRIDGE_CERT_SHA256`.

### `EIDO_BRIDGE_CERT_SHA256`

The pin of the Bridge certificate.

- Default: none; required when `EIDO_BRIDGE_HOST` is set.
- Values: 64 lowercase hex characters.
- Change: the Admin Bridge pin flow, which writes it after a signed approval (`connector.pin.set`) and deletes the stored Bridge password; or `stack.env`. The gate reads the new pin at the next restart.
- Risk: high. It decides which certificate the gate trusts for mail.

### `EIDO_BRIDGE_ALLOW_SELF_SIGNED`

Retired. The gate throws "EIDO_BRIDGE_ALLOW_SELF_SIGNED is unsupported; pin Bridge's certificate" if this is set at all, even to `0`.

- Default: unset. Leave it unset.
- Values: none. It is not a setting: a `stack.env` line makes the stack refuse to start with "EIDO_BRIDGE_ALLOW_SELF_SIGNED is not a stack setting", the settings API refuses it as an unknown key, and the stack does not pass it from the shell to the gate. A gate started with it in its own environment refuses to start.
- Change: do not set it. Pin the certificate with `EIDO_BRIDGE_CERT_SHA256` instead.
- Risk: a `stack.env` line stops the stack from starting.

### `EIDO_BRIDGE_SEARCH_FOLDERS`

The mailboxes the gate searches on Bridge.

- Default: `INBOX`.
- Values: a comma list of folder names.
- Change: `stack.env` (restart).
- Risk: low.

### `EIDO_PROTON_USERNAME`

The Proton address core uses to register the Proton connector.

- Default: unset. Without it core registers no Proton connector, and the manifest build reports "EIDO_PROTON_USERNAME is not set".
- Values: an address (it must contain `@`).
- Change: `stack.env` (restart).
- Risk: low.

### `EIDO_PROTON_CALENDAR_OWNER_ADDRESS`

The owner's address for Proton Calendar. The gate uses it to offer the calendar writer, and the manifest build reads it.

- Default: falls back to `EIDO_OWNER_ADDRESS`. With neither set the gate offers no calendar writer and refuses calendar writes.
- Values: an address.
- Change: `stack.env` (restart). The manifest build (`packages/core/scripts/connector-manifest.ts`) reads it from the shell that runs it.
- Risk: calendar writes need a signed approval.

### `EIDO_OWNER_ADDRESS`

The owner's own address, the fallback for `EIDO_PROTON_CALENDAR_OWNER_ADDRESS`.

- Default: unset.
- Values: an address.
- Change: `stack.env` (restart).
- Risk: low.

### `EIDO_PROTON_CALENDAR_ASSISTANT_ADDRESS`

The assistant's address for Proton Calendar invitations, read by the manifest build.

- Default: falls back to `EIDO_ASSISTANT_ADDRESS`.
- Values: an address.
- Change: shell environment of the manifest build only (not in `stack.env`).
- Risk: low.

### `EIDO_ASSISTANT_ADDRESS`

The assistant's own address, the fallback for `EIDO_PROTON_CALENDAR_ASSISTANT_ADDRESS`.

- Default: unset.
- Values: an address.
- Change: shell environment only.
- Risk: low.

### `EIDO_APPLE_CALENDARS`

Which Apple calendars core reads.

- Default: unset or empty, which means Apple calendar sync is off and no Apple writes are offered.
- Values: `*` for all, or a comma list of calendar ids.
- Change: `stack.env` (restart). Dropping an id removes that calendar's indexed events at once. The calendar is read at most every five minutes.
- Risk: low for reads; writes need a signed approval.

### `EIDO_EVENTKIT_HELPER`

The path of the Eido Helper (Swift, EventKit) the gate uses for Apple Calendar.

- Default: unset.
- Values: an absolute path; set it together with `EIDO_EVENTKIT_HELPER_SHA256`. `pnpm install:eventkit-helper` writes both to `stack.env`.
- Change: the local setup command only (the settings API refuses it).
- Risk: high. launchd runs this binary as the Helper's own LaunchAgent, and the gate checks it on disk and asks the running agent for its hash before every call; the pin below is what makes that safe.

### `EIDO_EVENTKIT_HELPER_SHA256`

The pin of the EventKit helper binary.

- Default: unset.
- Values: 64 lowercase hex characters.
- Change: the local setup command only.
- Risk: high; the gate refuses a binary that does not match.

### `EIDO_EVENTKIT_HELPER_SOCKET`

The Unix socket of the Eido Helper's LaunchAgent (`com.eido.eventkit-helper`), which the gate connects to for Apple Calendar and Reminders (ADR 0020).

- Default: set by the stack to `<stack dir>/run/eventkit-helper/helper.sock` whenever `EIDO_EVENTKIT_HELPER` is set on macOS; unset otherwise.
- Values: an absolute socket path of at most 103 bytes.
- Change: set by the stack; `pnpm install:eventkit-helper` loads the agent on the same path. Not read under the plane split, where the session bridge serves EventKit.
- Risk: high. The gate refuses to start when the socket, or any directory above it, is not its own user's or root's or others can write it, and checks again before every connect.

## Assistant connector

These two settings turn on the remote assistant connector (ADR 0018): the gate dials out to a relay on this Mac and answers a narrow set of tools for a remote assistant. See `infra/assistant-relay/README.md` for the relay itself.

### `EIDO_ASSISTANT_RELAY_URL`

The relay's agent port, which the gate long-polls for tool calls. Unset means the connector is off. Behind this Mac's relay gateway (`infra/assistant-relay/`) it is the gateway's agent port, `http://127.0.0.1:23917`; eido's own relay used `http://127.0.0.1:23927`.

- Default: unset (off).
- Values: `http://127.0.0.1:<port>` or `http://[::1]:<port>`, with no path, query or credentials. Any other address stops the gate from starting, so the token is never sent off the host.
- Change: `stack.env` (restart). `host plane` reads the same value for the gate user's pf rule, so a new port also needs `host plane` run again.
- Risk: high. It lets a remote assistant reach what your access rules open to it. Before you set any, that is your to-dos and calendar, with private details hidden, and every change it asks for waits for you.

### `EIDO_ASSISTANT_SURFACES`

The most the connector may offer, as a comma-separated list of surfaces. Within it, your access rules decide what the assistant gets and may do (the "Who gets what" card; ADR 0023).

- Default: unset, which allows every surface; the access rules then decide.
- Values: any of `status`, `things`, `calendar_busy`, `calendar`, `reminders`, `proposals`, `replies`, `answers`, `email`, `texts`, `look`. Set it only together with `EIDO_ASSISTANT_RELAY_URL`; an unknown name stops the gate from starting.
- Change: `stack.env` (restart).
- Risk: medium to high. It caps what the access rules can open; set it to keep a surface off even for someone who has your phone and your passkey. Without `email`, `propose_routine` takes no routine that writes an email, looks something up, or starts or ends on a mail or a bill.

## Messages

### `EIDO_MESSAGES_READER_SOCKET`

The socket of the Messages reader, a process in the owner's login session that holds Full Disk Access and reads the Messages database (ADR 0017 Messages).

- Default: unset, which means the gate serves no Messages read. Any platform other than macOS also leaves it unconfigured.
- Values: an absolute path, `<owner run dir>/messages-reader/reader.sock`. It must be owned by `EIDO_MESSAGES_READER_UID`, with no group or world write bit, in directories only that user or root can change. A socket that does not exist yet is allowed when its ancestors pass.
- Change: shell environment only (set by the plane setup); set it together with `EIDO_MESSAGES_READER_UID`.
- Risk: high. It is the path through which message content reaches the gate.

### `EIDO_MESSAGES_READER_UID`

The numeric user id that must own the Messages reader socket.

- Default: unset.
- Values: a number.
- Change: shell environment only; set it together with the socket.
- Risk: as for the socket.

### `EIDO_SESSION_BRIDGE_SOCKET`

The socket of the session bridge, which lets plane daemons reach tools that run only in the owner's login session (#781, #892).

- Default: unset, which means no session bridge. macOS only.
- Values: an absolute path under the same ownership rules as the Messages reader socket.
- Change: shell environment only; set it together with `EIDO_SESSION_BRIDGE_UID`.
- Risk: high; see the Messages reader.

### `EIDO_SESSION_BRIDGE_UID`

The numeric user id that must own the session bridge socket.

- Default: unset.
- Values: a number.
- Change: shell environment only.
- Risk: as for the socket.

## Files

### `EIDO_FILES_SYNC`

Turns on local file sync.

- Default: unset (off).
- Values: `1` or `0`. The stack passes it to the gate and core.
- Change: `stack.env` (restart). Allowed folders are managed on the Folders card.
- Risk: medium. Only folders the owner has allowed are read; see `docs/local-files.md`.

### `EIDO_FILE_HELPER_PATH`

The path of the native file helper the gate uses for file reads (ADR 0006).

- Default: unset.
- Values: an absolute path; set it together with `EIDO_FILE_HELPER_SHA256`. `pnpm install:file-helper` writes both to `stack.env`.
- Change: `stack.env` (restart), on the Mac only; the settings endpoint refuses it.
- Risk: high. The gate runs this binary; the pin makes that safe.

### `EIDO_FILE_HELPER_SHA256`

The pin of the file helper binary.

- Default: unset.
- Values: 64 lowercase hex characters.
- Change: `stack.env` (restart), on the Mac only; the settings endpoint refuses it.
- Risk: the gate refuses a binary that does not match.

### `EIDO_PASS_CLI_PATH`

The path of `pass-cli`, which the gate runs to read a model vendor's API key from Proton Pass (ADR 0021). See [Password managers](../password-managers.md).

- Default: unset; the gate never runs it and the Password manager page says it is not set up.
- Values: an absolute path; set it together with `EIDO_PASS_CLI_SHA256`. The file and every directory above it must be owned by root or the gate's user and not writable by anyone else, so a Homebrew path is refused.
- Change: `stack.env` (restart), on the Mac only; the settings endpoint refuses it.
- Risk: high. The gate runs this binary and gives it the Proton Pass access token; the pin makes that safe.

### `EIDO_PASS_CLI_SHA256`

The pin of `pass-cli`.

- Default: unset.
- Values: 64 lowercase hex characters.
- Change: `stack.env` (restart), on the Mac only.
- Risk: when the binary does not match, the gate starts with Proton Pass off and logs `pass_cli_refused` with the manager. Renew the pin after an update of `pass-cli`.

### `EIDO_OP_CLI_PATH`

The path of `op`, which the gate runs to read a model vendor's API key from 1Password (ADR 0021). See [Password managers](../password-managers.md).

- Default: unset; the gate never runs it and the Password manager page says it is not set up.
- Values: an absolute path; set it together with `EIDO_OP_CLI_SHA256`. The file and every directory above it must be owned by root or the gate's user and not writable by anyone else, so a Homebrew path is refused.
- Change: `stack.env` (restart), on the Mac only; the settings endpoint refuses it.
- Risk: high. The gate runs this binary and gives it the 1Password access token; the pin makes that safe.

### `EIDO_OP_CLI_SHA256`

The pin of `op`.

- Default: unset.
- Values: 64 lowercase hex characters.
- Change: `stack.env` (restart), on the Mac only.
- Risk: when the binary does not match, the gate starts with 1Password off and logs `pass_cli_refused` with the manager. Renew the pin after an update of `op`.

### `EIDO_OP_ACCOUNT_HOST`

The sign-in address of your 1Password account. The gate's token already names it to `op`; this setting is for the gate user's network allowlist, which can hold host names only.

- Default: `my.1password.com`.
- Values: a host name under `1password.com`, `1password.ca` or `1password.eu`.
- Change: `stack.env`, on the Mac only, then run the `host plane` plan again. No effect unless `EIDO_OP_CLI_PATH` is set and the gate runs as its own user.
- Risk: low. A wrong value leaves 1Password unreachable.

### `EIDO_BWS_CLI_PATH`

The path of `bws`, which the gate runs to read a model vendor's API key from Bitwarden (ADR 0021). See [Password managers](../password-managers.md).

- Default: unset; the gate never runs it and the Password manager page says it is not set up.
- Values: an absolute path; set it together with `EIDO_BWS_CLI_SHA256`. The file and every directory above it must be owned by root or the gate's user and not writable by anyone else, so a Homebrew path is refused.
- Change: `stack.env` (restart), on the Mac only; the settings endpoint refuses it.
- Risk: high. The gate runs this binary and gives it the Bitwarden access token; the pin makes that safe.

### `EIDO_BWS_CLI_SHA256`

The pin of `bws`.

- Default: unset.
- Values: 64 lowercase hex characters.
- Change: `stack.env` (restart), on the Mac only.
- Risk: when the binary does not match, the gate starts with Bitwarden off and logs `pass_cli_refused` with the manager. Renew the pin after an update of `bws`.

### `EIDO_BWS_SERVER_URL`

The Bitwarden server `bws` signs in to, and the host the gate user may reach for it.

- Default: unset; `bws` uses Bitwarden's own servers in the US, `api.bitwarden.com` and `identity.bitwarden.com`.
- Values: `https://` and a host name, with no port or path, such as `https://vault.bitwarden.eu`.
- Change: `stack.env` (restart), on the Mac only; run the `host plane` plan again if the gate runs as its own user.
- Risk: high. The Bitwarden access token is sent to this server.

## Inference and models

### `EIDO_LLAMA_HOST`

The address of the local llama.cpp server.

- Default: `127.0.0.1`, set by the stack for core together with `EIDO_LLAMA_PORT`.
- Values: `127.0.0.1`, `::1` or `localhost`. In a plane split it must be 127.0.0.1.
- Change: `stack.env` (restart).
- Risk: inference is local by default; the host is loopback only so content never leaves the Mac (ADR 0012).

### `EIDO_LLAMA_PORT`

The port of the local llama.cpp server.

- Default: 8080.
- Values: a port.
- Change: `stack.env` (restart).
- Risk: low.

### `EIDO_LLAMA_CHAT_TEMPLATE_KWARGS`

Extra keyword arguments passed to the model's chat template.

- Default: unset.
- Values: a JSON object.
- Change: `stack.env` (restart).
- Risk: low. A wrong value changes how the model sees prompts; see the chat template check in `infra/llama-server.md`.

### `EIDO_LLAMA_MODEL`

The id of the model profile the llama server runs.

- Default: unset until a model runs. The server then takes `gemma-4-e4b`, or `gemma-4-26b-a4b`, the default before it, when that file is in the model directory or `gemma-4-e4b` is the small model, and writes the id down here at its first start.
- Values: a profile id from `infra/llama-server.md`.
- Change: `llama use <id>` ("Use" on the AI model card), which writes it to `stack.env`; restart the llama server. A fetch writes down the model that runs before the new file arrives, so a download does not change the active model.
- Risk: medium. A model that fails the chat template check gives poor or unsafe extractions.

### `EIDO_LLAMA_SMALL_MODEL`

The id of the profile that runs as the second, smaller model, on a llama-server of its own beside the main one. It takes the short jobs: picking what a typed question asks for, summing up a thread and naming a document's type. When it does not answer well, the main one does.

- Default: unset, which means there is no small model.
- Values: a profile id from `infra/llama-server.md`, not the one the main server runs.
- Change: `pnpm --filter @eido/infra llama use <id> --small`, which refuses a pair that does not fit in memory, writes `stack.env` and starts the server; `pnpm --filter @eido/infra llama use --small --off` turns it off. Restart core after turning it on or off. In a plane split, run the plane plan again instead.
- Risk: medium. Two models take the memory of both. A value written by hand skips the check until a server starts: the small one then refuses to run, and the main one stops it.

### `EIDO_LLAMA_SMALL_PORT`

The port of the small model's server, on the same loopback host as the main one.

- Default: 8082. The stack passes it to core only when `EIDO_LLAMA_SMALL_MODEL` is set.
- Values: a port that differs from `EIDO_LLAMA_PORT` and the web, core, gate and egress ports.
- Change: `stack.env`, then `pnpm --filter @eido/infra llama use <id> --small` and restart core. In a plane split, run the plane plan again instead of restarting core.
- Risk: low.

### `EIDO_MODEL_DIR`

The directory that holds the model files.

- Default: `<stack dir>/models`.
- Values: an absolute directory.
- Change: `stack.env`; the injection eval also reads it.
- Risk: low.

### `EIDO_MODEL_LOCK`

The lock file that records the pinned build and model hashes.

- Default: `infra/model.lock` in the checkout.
- Values: an absolute path.
- Change: `stack.env`, on the Mac only; the settings endpoint refuses it.
- Risk: medium. It is what makes the model install verifiable.

### `EIDO_LLAMA_SERVER_BIN`

The llama-server binary.

- Default: `<stack dir>/llama.cpp/<build>/llama-server` (`llama-server.exe` on Windows).
- Values: an absolute path.
- Change: `stack.env`, on the Mac only; the settings endpoint refuses it. The injection eval also reads it.
- Risk: medium. The gate allowlist and pf rules expect the pinned build.

### `EIDO_HEADROOM_URL`

Turns on Headroom, a compression proxy on this Mac, for calls to AI providers outside eido, and says where the gate reaches it (ADR 0012).

- Default: unset, which means off.
- Values: a loopback `http` URL with no path or credentials. Set it or `EIDO_HEADROOM_SOCKET`, not both ("are alternatives: set one").
- Change: `stack.env` (restart). `host plane` reads the same values for the pf rule (#1076).
- Risk: Headroom sees your provider key and what your access rules let out, after the hiding. The gate never starts it. With nothing answering, the gate sends directly and the audit row says `headroom: unavailable`. Not used for Lumo.

### `EIDO_HEADROOM_SOCKET`

A Unix socket for Headroom, as an alternative to the URL. Setting it turns Headroom on too.

- Default: unset.
- Values: an absolute path.
- Change: `stack.env` (restart).
- Risk: as for `EIDO_HEADROOM_URL`.

### `EIDO_ON_DEVICE_SOCKET`

The socket of the Helper's on-device inference.

- Default: unset, which means Apple's model is never asked, whatever the access rules open to it.
- Values: an absolute path (core refuses a relative one at start). The split plane with the session bridge sets it.
- Change: shell environment only.
- Risk: low; it is asked only what the access rules open to it.

## Core behavior

### `EIDO_REPLIES_CONFIG`

Tunes reply tracking (`docs/reply-tracking.md`).

- Default: unset; `me` is then derived from connected Gmail and Proton accounts.
- Values: a JSON object. `me` (required when set): a non-empty array of addresses. `repliesOwed.afterDays` and `waitingOn.afterDays`: integers 0 to 3650, default 2 and 5. `excludeSenders`: an array of case-insensitive regex strings, default `[]`. `ownerEntityId`: optional.
- Change: `stack.env` (restart).
- Risk: low; a bad `excludeSenders` regex hides replies from the list.

### `EIDO_TRIAGE_CONFIG`

Tunes triage.

- Default: unset.
- Values: a JSON object with only `perDay` (a nonnegative integer, default 5) and `ledgerOnlyBelow` (0 to 1, default 0.3). The scan lookback (3 days), due-soon window (7 days) and confirm threshold (0.8) are not settable; an unknown key is refused.
- Change: `stack.env` (restart).
- Risk: low.

### `EIDO_EXTRACTION_BACKFILL_CONFIG`

Controls the extraction backfill (`infra/connectors.md`), which always reads the documents of the last 30 days that were not read when they came in.

- Default: unset, which leaves older documents alone.
- Values: a JSON object with optional `enabled` (boolean, default false; true reads older documents too), `perTick` (1 to 100, default 5) and `maxAgeDays` (1 to 3650, default 30). Unknown keys are refused. A tick runs every five minutes, one document at a time; a failing document is skipped for 2^failures ticks, up to 96.
- Change: `stack.env` (restart).
- Risk: medium; reading older documents uses the local model and takes time.

### `EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES`

How long an idle Ask conversation keeps its digest.

- Default: 60.
- Values: a positive integer.
- Change: `stack.env` (restart).
- Risk: low.

### `EIDO_DIGEST_SECTION_TOKENS`

The token budget of each section of the context digest.

- Default: 2000.
- Values: a positive integer.
- Change: `stack.env` (restart).
- Risk: low; larger values slow every answer.

### `EIDO_PARSER_SOCKET`

The socket of the document parser broker. With it set, every parse goes to the broker.

- Default: unset.
- Values: an absolute path. Required by the broker. The split plane sets it.
- Change: shell environment only.
- Risk: medium; the broker isolates untrusted documents.

### `EIDO_PARSER_SCRATCH_DIR`

The broker's scratch directory.

- Default: `<tmpdir>/eido-parser`.
- Values: an absolute directory.
- Change: shell environment only.
- Risk: low.

### `EIDO_PARSER_OCR_BINARY`

The OCR binary the broker may run.

- Default: unset.
- Values: an absolute path.
- Change: shell environment only.
- Risk: medium; the broker runs it on untrusted documents.

### `EIDO_PARSER_MAX_CONCURRENT`

How many parses the broker runs at once.

- Default: 2.
- Values: a positive integer.
- Change: shell environment only.
- Risk: low.

## Web and sign-in

### `EIDO_OWNER_EMAIL`

The owner's sign-in address.

- Default: none.
- Values: exactly one address, trimmed and lowercased. It cannot also be in `EIDO_ASSISTANT_EMAILS`.
- Change: `web.env.local` in the stack directory once an update has put a version there, `apps/web/.env.local` in the checkout before that; then `pnpm stack:update`.
- Risk: high. The app refuses to start on a missing or invalid value, but only when `AUTH0_DOMAIN` is set or this variable is present (otherwise it runs passkey-only, issue 679). Error messages never contain the addresses. See `docs/auth0-setup.md`.

### `EIDO_ASSISTANT_EMAILS`

The addresses that may sign in as an assistant.

- Default: none.
- Values: a comma list of addresses.
- Change: `web.env.local` in the stack directory once an update has put a version there, `apps/web/.env.local` in the checkout before that; then `pnpm stack:update`.
- Risk: high; an assistant gets the assistant role.

### `EIDO_WEB_ROLE_PRIVATE_KEY`

The key the web app signs core role assertions with (ADR 0010).

- Default: unset, so core goes by the gate's passkey session alone.
- Values: base64 of an Ed25519 PKCS#8 DER private key. Set it together with core's `EIDO_CORE_ROLE_PUBLIC_KEY`. A set but invalid key makes startup throw. The assertion lasts 10 minutes and travels in the `eido_core_role` cookie.
- Change: `web.env.local` in the stack directory, or `apps/web/.env.local` before the first update; then `pnpm stack:update`.
- Risk: high. It is read by the web process only.

### `EIDO_WEB_SESSION_PUBLIC_KEY`

The key the web app verifies gate session tokens with.

- Default: unset; the web app fetches it from `http://<EIDO_GATE_PHONE_HOST>:<EIDO_GATE_PHONE_PORT>/auth/jwt-key`.
- Values: raw base64url Ed25519 public key.
- Change: environment of the web process; optional.
- Risk: medium; a wrong key rejects every session.

### `EIDO_WEBAUTHN_RP_ID`

The WebAuthn relying party id for passkeys.

- Default: the tailnet host. Required by the gate.
- Values: a host name.
- Change: `stack.env` (restart), on the Mac only; the settings endpoint refuses it.
- Risk: high. Changing it makes every enrolled passkey unusable until you enrol again (`pnpm stack:gate enrol-code`; the code is single-use and expires after ten minutes).

### `EIDO_WEBAUTHN_ORIGIN`

The origin the browser sees when it signs in with a passkey.

- Default: `https://<tailnet host>:<edge port>`. Required by the gate.
- Values: an `https` origin.
- Change: `stack.env` (restart), on the Mac only; the settings endpoint refuses it.
- Risk: high; same effect as `EIDO_WEBAUTHN_RP_ID`.

## Backup

### `EIDO_BACKUP_REPO`

The restic repository on the backup drive (`infra/backup-restore.md`).

- Default: none; required.
- Values: an absolute local path.
- Change: shell environment of the backup command (not in `stack.env`).
- Risk: high. The passphrase is in the Keychain (service `eido-backup`, account `restic`), never in config. Retention is 7 daily, 4 weekly and 6 monthly snapshots; `check` fails when the newest is older than 36 hours.

### `EIDO_BACKUP_PLANE`

Which plane layout the backup covers.

- Default: empty, meaning `single`.
- Values: `single` or `split`.
- Change: shell environment of the backup command.
- Risk: low.

### `EIDO_BACKUP_LOG_DIR`

Where the backup writes its log and the `backup-last-success` stamp.

- Default: `~/Library/Logs/eido`.
- Values: an absolute directory.
- Change: shell environment of the backup command.
- Risk: low.

### `EIDO_RESTIC_BIN`

The restic binary.

- Default: `restic`.
- Values: a command or path.
- Change: shell environment of the backup command.
- Risk: low.

## Evaluation tools

These are read by the eval commands (`docs/eval.md`, `docs/injection-eval.md`). A command-line flag beats the variable, which beats the default.

### `EIDO_EVAL_CASES`

The directory of eval cases.

- Default: `eval-local`.
- Values: a directory.
- Change: shell environment.
- Risk: none; keep real data out of the cases.

### `EIDO_EVAL_ASK_CASES`

The Ask eval cases file.

- Default: `fixtures/eval/ask/cases.json` (synthetic).
- Values: a file path.
- Change: shell environment.
- Risk: none.

### `EIDO_EVAL_ASK_SCOPED_CASES`

The scoped Ask eval cases file (a conversation bound to a collection).

- Default: `fixtures/eval/ask/scoped-cases.json` (synthetic).
- Values: a file path.
- Change: shell environment.
- Risk: none.

### `EIDO_EVAL_ROUTE_CASES`

The Ask routing eval cases file.

- Default: `fixtures/eval/ask/route-cases.json` (synthetic).
- Values: a file path.
- Change: shell environment.
- Risk: none.

### `EIDO_EVAL_CONTENT_CASES`

The content eval cases file (sorting, summaries and masking). `eval-content` and the gate's `masking-spans` both read it.

- Default: `fixtures/eval/content/cases.json` (synthetic).

### `EIDO_EVAL_SETTINGS_CASES`

The Ask settings eval cases file.

- Default: `fixtures/eval/ask/settings-cases.json` (synthetic).
- Values: a file path.
- Change: shell environment.
- Risk: none.

### `EIDO_EVAL_OUT`

Where results are written.

- Default: `.eval-results`.
- Values: a directory.
- Change: shell environment.
- Risk: none.

### `EIDO_EVAL_SEED`

The seed for the eval's random choices.

- Default: 329.
- Values: a non-negative integer.
- Change: shell environment.
- Risk: none.

### `EIDO_EVAL_VERDICTS`

The file of recorded verdicts.

- Default: `<cases>/verdicts.json`.
- Values: a file path.
- Change: shell environment.
- Risk: none.

### `EIDO_EVAL_CANDIDATES`

The candidates file that lists the llama-server profiles to compare (see `docs/eval.md`).

- Default: unset; the eval uses the one server at `EIDO_LLAMA_HOST` and `EIDO_LLAMA_PORT`.
- Values: a file path.
- Change: shell environment.
- Risk: none; do not start local model runs without need.

## Settings in the app

These are the settings on the cards of the chat, which Everything (Cmd-K) lists. Anything not listed here has no place in the app.

### Appearance

A Theme choice: three buttons that set the theme on this device only. Pressing D anywhere switches between dark and light. No restart, no approval; it is stored in the browser.

### Notifications

A "Push on this device" switch that subscribes or unsubscribes this device for push. Its status reads Subscribed, Not subscribed, Blocked in browser settings, Add to Home Screen first, or Not supported in this browser. It needs `EIDO_PUSH_VAPID_SUBJECT` on the gate. Pushes say only that something needs you: how many cards wait, that a write did not run, that a routine has something to show or did not run, that a connector stopped, that a recovery started, or that someone your rules let work without asking made a hundred changes in ten minutes, with who and where. They never say which or what.

### Devices and passkeys

The enrolled passkeys, by short fingerprint, with a way to add a device and to revoke one. Both take your passkey. The last passkey can be revoked only on the Mac (`pnpm stack:gate passkeys`), where `pnpm stack:gate enrol-code` also makes a code for a new one. Below it is the recovery key.

### Access

Four cards about who may read or do what.

- **Who gets what** (`/?open=access`): the access rules for Claude and for eido itself, in every area (ADR 0023). It has the main dial, a table of who gets what (areas down the side, eido, Claude and any models across the top, your own rules marked with a dot), and under the row of the cell you pick its rule. Dragging a cell sideways (or `+` and `-` on the keyboard) gives more or less at once, without opening it. The open rule has the same bar, larger, and a line each for what it hides and what it may change (for a model: when it is asked), with the choices in a menu; at full size also the rule as a sentence and a test bench. On a phone with more than three columns a swipe scrolls the table, so there the bar is in the open rule. "Add a model" gives a model that gets nothing yet a column. In a card, "People and topics" opens the full size, where rules for those are. "Guide me" asks the same in four steps: who gets it, which area, from whom or about what, and how much. The bar at the bottom names what opens and what closes. Opening is confirmed with your passkey, closing with a tap. After a save the bar says what is in force now, and "Put back" puts the rules from before in a draft. What newer defaults would open is one list to pick from and sign once. A person or company in the rules can be marked so that their real name always shows, also where people are hidden (ADR 0025); that is signed too. Explanations are in tooltips; what a signature opens is always in view. Below the rules are the emails whose replies Claude hears, each with a Stop (ADR 0026). The old address `/settings/assistant` leads here. How the rules work is in [behavior.md](behavior.md#who-gets-what).
- **Hidden names** (`/?open=names`): whom Claude knows only by a stand-in, whose name always shows, and starting over (ADR 0025). What it does is in [behavior.md](behavior.md#who-gets-what).
- **Password manager** (`/?open=pass`): model keys eido reads from 1Password, Bitwarden or Proton Pass ([password-managers.md](../password-managers.md)).
- **Proton Drive**: shared folders eido may read and search ([proton-drive.md](../proton-drive.md)).

### Data

Shows the last backup time (No backup yet, a time, or a time marked Stale after 36 hours; see `EIDO_BACKUP_STAMP_FILE`) and the allowed folder list for file sync. Folders are edited and reviewed on the Folders cards (`/?open=folders`, `/?open=folders-review`): a new folder is signed, and removing one takes a tap. Recovery is on the Recovery card (`/?open=recovery`).

### SimpleFIN accounts

Lists SimpleFIN accounts and runs a sync. Transactions of an account with no entity are not stored.

### Security

Shows the audit chain status. The gate checks the chain; a broken link means the log was changed.

### About

Shows the package version and the build id from git.
