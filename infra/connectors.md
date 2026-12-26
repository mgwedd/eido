# Connecting and reconnecting connectors (#98)

A connector is connected on the Mac with this command, or from the Connections card with a passkey signature (Proton and SimpleFIN #661, Google #662; see `docs/gate-signed-control-changes.md`). The credential goes straight into the gate vault. The running gate then checks it and reports the result on the Connections card.

```bash
pnpm stack:gate connect all
```

`all` has the gate check every connector in turn. It leaves a healthy one alone, names one this Mac has no settings for, and connects any other as the commands below do, after you press Return (or `s` to skip it). A connector that fails does not stop the next. It ends with one line for each and exits 0 only when every connector that is set up is healthy. To connect a single one:

```bash
pnpm stack:gate connect gmail
pnpm stack:gate connect gmail-read
pnpm stack:gate connect drive
pnpm stack:gate connect proton-mail
pnpm stack:gate connect proton-calendar
pnpm stack:gate connect simplefin
pnpm stack:gate connect things
pnpm stack:gate connect apple-eventkit
```

Things and Apple Calendar & Reminders take no credential. For them the command only asks the running gate to turn the connector on and check it; on a first run the gate pins it from its reviewed manifest (#1218). The Connections card's **Connect** button on their cards does the same behind a passkey signature (`POST /admin/connectors/:id/connect`, #1248), and shows the health the gate reports. Until a connector is on, the remote assistant connector does not offer the tools that use it, and its `connector_health` tool shows it as off (ADR 0019).

Apple Calendar & Reminders also needs the Eido Helper pinned in the gate's settings, or the gate has nothing to check it with and `connect apple-eventkit` says so. Run `pnpm install:eventkit-helper` on the Mac: it builds the Helper, installs it under `~/Library/Application Support/eido-dev/helper`, and prints the `EIDO_EVENTKIT_HELPER` and `EIDO_EVENTKIT_HELPER_SHA256` lines for `~/Library/Application Support/eido-dev/stack.env`. It also loads the Helper's own LaunchAgent, `com.eido.eventkit-helper`, which runs the Helper on a socket under the stack's run directory; the gate connects there and never starts the Helper (ADR 0020). Then run `pnpm install:eventkit-helper --authorize` and allow `eido-helper` in the two macOS prompts: launchd runs that step as `eido-helper`, so macOS records the grant for the Helper and not for a terminal or `node`. Restart the stack and connect. When the agent is not running, `connect apple-eventkit` says to run `pnpm install:eventkit-helper`; when access is refused, it says to run `--authorize` or allow `eido-helper` in System Settings. See [the Helper README](../apps/helper/README.md#build-and-permission-setup).

The same command connects a connector for the first time and reconnects one later. It exits 0 only when the gate reports the connector healthy.

## Before you start

- **Gate user and environment.** Run the command as the gate user, with the gate's own vault and socket variables:
  - `EIDO_GATE_CONTROL_SOCKET`;
  - `EIDO_GATE_KEYCHAIN_PATH` (see `infra/keychain-vault.md`), or `EIDO_DEV_VAULT=1` with `EIDO_GATE_VAULT_FILE` for development;

  The command writes the same vault the gate reads. Google's client ids live in the gate's environment only. By default, a single `EIDO_GOOGLE_CLIENT_ID` configures `gmail`, `gmail-read`, and `drive`, and reuses the stored client secret across targets in the gate vault. Optional per-target overrides (`EIDO_GMAIL_CLIENT_ID`, `EIDO_GMAIL_READ_CLIENT_ID`, `EIDO_DRIVE_CLIENT_ID`) take precedence when set, allowing read/write separation across distinct Google Cloud OAuth clients; the gate runs the Google sign-in itself.

- **The gate must be running.** The command asks the gate for connector health before it prompts for anything. If the gate is not reachable, it stops and nothing is stored.
- **No pin step.** The gate pins a connector's reviewed manifest itself the first time it is connected (#1218). Every connector's reviewed manifest is committed in `packages/schemas/manifests/`; only a SimpleFIN daily budget below the default needs a placed file (`pnpm --silent --filter @eido/core connector-manifest simplefin | EIDO_GATE_DATA_DIR=<gate data dir> pnpm --filter @eido/gate reviewed-manifest -`, see `docs/gate-signed-control-changes.md`). A placed file that is invalid or names another connector is refused: the credential stays stored, the connector stays off, and the command says the gate could not check it.

## What the command does

1. It checks that the gate is running.
2. It takes the credential:
   - **Gmail and Drive:** a Google sign-in in the browser, run by the gate (below).
   - **Proton:** the Bridge password at a prompt.
   - **SimpleFIN:** a setup token at a prompt, claimed for an access URL (below).
3. It writes the credential to the gate vault. The credential is never printed, logged, passed in arguments or the environment, or written to a file.
4. It asks the gate, over the control socket, to check the connector now:
   - a connector disabled because its credential was refused is re-enabled for the check;
   - a backoff is lifted, so the check runs at once.

   The gate records the result in connector health. It writes one audit row, `connector.connected`, that holds only a hash of the outcome. On a connector's first connect it first pins the reviewed manifest and writes a `connector.pinned` row with actor `gate`.

5. It prints `<connector>: healthy`, or the health and its reason, for example `gmail: open (auth_failed)`.

A connector disabled for manifest drift or a missing signed pin is not re-enabled. Fix the pin first, then connect again.

## Gmail

The Google OAuth client is a **Web application** client in Google Cloud. Its client id is the gate's `EIDO_GOOGLE_CLIENT_ID` (or the target override `EIDO_GMAIL_CLIENT_ID`). Add one authorized redirect URI to it, the gate's callback on the Mac's tailnet name:

```text
https://<mac>.<tailnet>.ts.net:8443/api/gate/connect/google/callback
```

The stack supervisor sets the gate's `EIDO_GOOGLE_REDIRECT_URI` to this address from the web app's URL. It must be `https`, on the web app's origin, with no query, and end in `/connect/google/callback`; the gate refuses to start otherwise. Without it, Google sign-in is off and the Connections card and the command both say so.

Start the sign-in from either place:

- **Connections card**, on the phone or the Mac: Connect on the Google client. The passkey signs the start (`connector_oauth:<client>`); the signed payload names the client id, never the secret.
- **Command** on the Mac: `pnpm stack:gate connect gmail`.

The first connect asks for the client secret, which is not shown as you type. The gate holds it in memory until Google's answer checks out and only then stores it in the vault; later reconnects reuse the stored one. Before each sign-in the gate checks the stored secret with Google; if Google refuses it (a new client id, or a secret rotated at Google), the sign-in asks for the new one.

The sign-in:

1. The gate makes a PKCE pair and a single-use `state`, and keeps them in memory for 10 minutes. A gate restart ends every pending sign-in.
2. The browser opens Google's consent page. Sign in and grant the Gmail permission. Leave the Gmail box ticked on the consent screen; without it the gate refuses the grant.
3. Google redirects the browser to the gate's callback. The gate:
   - takes the `state` once; an unknown, used or expired one changes nothing;
   - exchanges the code with its PKCE verifier;
   - stores the refresh token, and the new client secret if there was one, in the vault;
   - drops any cached access token, so its next call uses the new grant;
   - checks the connector and audits `connector.oauth.connected` with hashes only.
4. The browser lands on the Connections card with the outcome. The command, which polls the gate, prints the connector's health.

A Google error, a refused code, a missing refresh token, an unticked permission or a timeout stores nothing. Start again.

The browser can be on any device on the tailnet, so there is no port to forward over SSH.

### Reconnecting

When Google revokes the grant, the gate disables Gmail and the Connections card shows it with the reason `auth_failed`. Run `pnpm stack:gate connect gmail` again. The new refresh token replaces the old one, and Gmail is re-enabled once the check passes.

### Scopes and why a grant stops working (#39)

This comes from Google's documentation, read on 2026-11-16 (#39). It is not a measurement: the day-by-day refresh checks below have not been run yet.

Google classes the scopes Eido asks for as follows:

| Scope            | Used by                  | Class      |
| ---------------- | ------------------------ | ---------- |
| `gmail.modify`   | `gmail` (compose client) | Restricted |
| `gmail.readonly` | `gmail-read`             | Restricted |
| `drive.readonly` | `drive`                  | Restricted |

Every Gmail scope Eido needs is Restricted, so Google shows the unverified-app warning on the consent screen, and an unverified app is capped at 100 new users over the project's life. For one personal account the cap does not matter. Whether a restricted-scope app that is never shipped needs a security assessment is not stated in Google's pages. Drive could avoid the warning with the non-sensitive `drive.file` scope; whether to switch is an open question in #39.

A refresh token stops working, and the gate then sees `invalid_grant`, when:

- you revoke Eido's access in your Google account;
- the token is unused for six months;
- you change the Google account's password (for a token with Gmail scopes);
- more than 100 refresh tokens exist for the account and client id, which silently invalidates the oldest;
- an admin policy blocks it (`admin_policy_enforced`);
- the consent screen is in Testing status, where a test user's authorization, refresh token included, expires after seven days.

Not confirmed yet, and what the #812 measurements settle: whether a Web client in production status has no seven-day expiry for these scopes without verification; whether a token issued during Testing keeps expiring after you publish (assume you must connect once more); and whether restricted scopes work for your own account in an unverified app with no extra steps.

#### Google console

Do this once, in the Google Cloud console, signed in as the Google account Eido reads:

1. Create or pick a project. Under APIs and Services, enable the Gmail API and the Google Drive API.
2. Under OAuth consent screen (Google Auth platform), set the audience. Note the publishing status shown there, `Testing` or `In production`, because the result depends on it. Add your own address as a test user while it is in Testing.
3. Under Credentials, create an OAuth client of type **Web application**. Add the authorized redirect URI from the Gmail section above. Put its client id in the gate's `EIDO_GOOGLE_CLIENT_ID`; the first `connect` asks for the client secret.
4. Run `pnpm stack:gate connect gmail` and `pnpm stack:gate connect gmail-read`, then `pnpm stack:gate connect drive`.

#### Refresh checks (#812)

The checks run on day 0 (the day you connect) and on days 1, 8, 14 and 30 after it. Each time, ask the running gate to check Gmail. This runs the connector's health probe and prints connector health, never mail:

```bash
curl --fail --silent --show-error --unix-socket "$EIDO_GATE_CONTROL_SOCKET" \
  --request POST http://localhost/connectors/gmail/connected
```

Run it as the gate user, with the gate's control socket path. Record in #39 one dated row per check, with the client type (Web application), the consent screen status, and the connector's health and reason. There is no way to read Google's HTTP status or error code from this: the gate reduces it to `auth_failed` for `invalid_grant` and to `handshake_failed`, `timeout` or `unavailable` for the rest. The pass condition for the pass-overall box in #812 is that a revoked grant shows Gmail as `auth_failed` and disabled on the Connections card, with an audit row, and nothing crashes. The gate checks both clients, so a pass means both grants worked; for a failure, the result does not say which client's grant failed, and you reconnect with `connect gmail` and `connect gmail-read` in turn.

For the control run, repeat the checks on a second Web client whose consent screen stays in Testing, and record when it first answers `auth_failed`. The expected result is the first failure after day 7. To point Gmail at that client, set the gate's `EIDO_GMAIL_CLIENT_ID` to its client id and run `pnpm stack:gate connect gmail`; afterwards, unset it and connect again with the real client.

Record statuses, reasons and dates only. Paste no token, client secret, authorization code or address.

#### What the fakes prove (#1096)

`packages/gate/src/internal/fakes/fake-google-oauth.test-support.ts` is a fake Google token endpoint with a controllable clock. `fake-google-oauth.test.ts` and `egress-google-fake.test.ts` run the gate's read proxy against it on days 0, 1, 8, 14 and 30. They prove that the code behaves as Google's documentation says: a Testing-status client gets `invalid_grant` after day 7 and a production client does not, and `invalid_grant` leaves Gmail revoked and disabled with one audit row, not retrying in a loop. `packages/core/src/connectors/health-integration.test.ts` shows core stops reading it. `packages/gate/src/account-day.test.ts` refreshes the access token against the fake inside the scripted day.

Only a live account shows what Google really does: whether a production-status app with unverified restricted scopes has no seven-day expiry, and whether a token issued during Testing keeps expiring after you publish. The refresh checks above stay required for those two.

## The Gmail read client

Gmail has two Google clients. The compose client (`connect gmail`, `gmail.modify`) makes the gate's writes. The read client makes core's reads through the gate's read proxy. By default, both share the single `EIDO_GOOGLE_CLIENT_ID` client and reuse the stored secret. To separate read and write clients into distinct Google Cloud OAuth clients, set `EIDO_GMAIL_READ_CLIENT_ID` (and optionally `EIDO_GMAIL_CLIENT_ID`) with the same redirect URI.

`connect gmail-read` is the same sign-in as `connect gmail`, with these differences:

- It asks for the `gmail.readonly` permission. Leave the Gmail box ticked on the consent screen; without it the gate refuses the grant.
- It stores the refresh token and the client secret under the Gmail **read** client. The compose client's grant is left as it was. The first connect asks for the read client's secret only when no shared secret is in the vault; later reconnects reuse the stored one.
- The gate checks Gmail with both clients: the compose client's profile read, and one pinned profile read through the proxy with the read client. Gmail is healthy only when both work. The gate must run with `EIDO_GOOGLE_CLIENT_ID` (or `EIDO_GMAIL_READ_CLIENT_ID`) and `EIDO_GATE_EGRESS_PORT` set, or it has no read check.

When Google revokes either grant, the gate disables Gmail with `auth_failed`. Run the connect command for the client whose grant was revoked; Gmail is re-enabled once both checks pass.

## Drive

Drive is a read connector: core reads it through the gate's read proxy, and the gate holds its read client's grant. The client is a **Web application** OAuth client in Google Cloud, with the same redirect URI; its client id is the gate's `EIDO_DRIVE_CLIENT_ID`.

`pnpm stack:setup` asks for `EIDO_DRIVE_CLIENT_ID` when it is not set. When `EIDO_GOOGLE_CLIENT_ID` is set, in the environment or in `stack.env`, that one client covers Drive (and both Gmail clients), so setup asks for none of them and says so.

`connect drive` is the same sign-in as Gmail, with these differences:

- It asks for the `drive.readonly` permission. Leave the Drive box ticked on the consent screen; without it the gate refuses the grant.
- It stores the refresh token and the client secret under the Drive **read** client. The first connect asks for the secret only when no shared secret is stored; later reconnects reuse the stored one.
- The gate checks Drive with one pinned read through the proxy, `changes/startPageToken`. The gate must run with `EIDO_GOOGLE_CLIENT_ID` (or `EIDO_DRIVE_CLIENT_ID`) and `EIDO_GATE_EGRESS_PORT` set, or it has no Drive check and the command reports that it could not check Drive.

When Google revokes the grant, the gate disables Drive with `auth_failed`. Run `pnpm stack:gate connect drive` again; Drive is re-enabled once the check passes.

## The read proxy

Core's connectors read through the gate's egress proxy, which adds the read client's token to each pinned read. The gate starts the proxy when a read client is configured:

- `EIDO_GOOGLE_CLIENT_ID` (or `EIDO_GMAIL_READ_CLIENT_ID` for Gmail reads, `EIDO_DRIVE_CLIENT_ID` for Drive), or `EIDO_GATE_SIMPLEFIN=1` for SimpleFIN;
- `EIDO_GATE_EGRESS_PORT`, the proxy's port on `127.0.0.1`. It is required with a read client and refused without one;
- the same vault variables as above.

Core reaches it with `EIDO_GMAIL_PROXY_URL` and `EIDO_SIMPLEFIN_PROXY_URL`, each `http://127.0.0.1:<EIDO_GATE_EGRESS_PORT>`.

### How the stack sets it (#936)

Plain `infra/stack` and the split plane (`infra/host/plane.ts`) build the gate and core environments from the one `buildStackConfig`, so both modes derive the proxy the same way (`egressPlan` in `infra/stack/config.ts`). Nobody sets the port or the URLs by hand:

- The proxy runs when a read connector is configured in `stack.env`: `EIDO_GOOGLE_CLIENT_ID`, `EIDO_GMAIL_READ_CLIENT_ID` (the `pnpm stack:setup` Gmail read prompt writes this one), `EIDO_DRIVE_CLIENT_ID`, or `EIDO_GATE_SIMPLEFIN=1`. With none of them, the gate gets no `EIDO_GATE_EGRESS_PORT` and no listener starts.
- The port is `EIDO_GATE_EGRESS_PORT` from `stack.env`, else 8792. It must differ from the web, core and phone ports. Under the split plane `plane plan --egress-port <port>` still works and wins over `stack.env`, but it is optional now. The core sandbox profile and the pf rules use the same port, so the plan, the gate and core cannot disagree.
- Core gets `EIDO_GMAIL_PROXY_URL` when a Google or Gmail read client is set, `EIDO_DRIVE_PROXY_URL` when a Google or Drive client is set, and `EIDO_SIMPLEFIN_PROXY_URL` when `EIDO_GATE_SIMPLEFIN=1`. All are loopback HTTP URLs, the same one for each. Core's Drive connector syncs only when it has the Drive URL.
- SimpleFIN is opt in, in both modes: put `EIDO_GATE_SIMPLEFIN=1` in `stack.env` (the only accepted values are `0` and `1`; the stack drops `0`, because the gate refuses it). It is not on by default, because turning it on makes the gate need a vault and a listener whether or not anyone has a bank connector.
- This changes no boundary: the proxy still listens on loopback only, the split plane's pf rules and `infra/host/egress.ts` allowlist (which already lists `beta-bridge.simplefin.org`) are unchanged, and the gate still adds credentials itself.

When an access token is missing or refused, the proxy refreshes it once from the stored refresh token and retries the read once. When Google answers `invalid_grant`, or refuses a fresh token, the gate disables the connector with `auth_failed`. It audits that with a hash of the error class only. A refresh that fails for another reason answers `token_refresh_failed` and leaves the connector enabled.

With a read client configured, `connected` checks the connector with one pinned read through the proxy:

- Drive reads `changes/startPageToken`.
- Gmail reads the profile. With both the compose and the read client configured, Gmail is healthy only when both work.

### Google request budget and back-off (#1142)

Gmail and Drive stay on Google's REST API. [ADR 0014](../docs/adr/0014-google-stays-on-rest.md) records why (the account is personal, Google's MCP requirement is silent on personal-account projects, and MCP lacks history, change tokens, attachment bytes and full raw messages) and when to revisit it.

- Each Google connector has a daily request budget of 5,000, Google's Standard-tier figure. Set `EIDO_GOOGLE_DAILY_REQUESTS` in the gate's environment to change it; a `requestsPerDay` in a connector's signed manifest wins over it. The count is kept in the gate's control database, so a restart does not reset it, and it covers reads through the proxy and Gmail writes. Failed calls and retries count. The day is the gate host's local day, not Google's Pacific one.
- Drive asks what changed once a day (`EIDO_DRIVE_CHECK_HOURS`) and downloads only files whose content changed. Downloads stop at 80% of the budget; core logs `drive_sync_deferred` with `daily_share` and the number of files waiting, and goes on the next day.
- Clearing a Gmail inbox reads each message once before it changes it, and once more for Undo, one request each. Clearing stops at 80% of the budget and goes on the next day; Undo may use the rest.
- When the budget is spent the proxy answers `daily_limit`, the gate sends nothing more to Google, and the Connections card shows the connector degraded with "Daily limit". Today's count and the limit show on the same row.
- A 429, a 5xx, or a 403 that names a rate limit backs the connector off exponentially, using the manifest's settings. A `Retry-After` header is the minimum wait, capped at one hour. A Gmail send that is rate limited is retried up to three times, only when the wait is 30 seconds or less; a 5xx on a send is not retried.

## Proton Mail and Proton Calendar

Both Proton connectors use the one Bridge password, read with `info` in `bridge --cli` (see "Proton Bridge LaunchAgent" in `infra/README.md`). The command asks for it without showing it as you type, and stores it in the gate vault.

Core registers `proton-mail` only when `EIDO_PROTON_USERNAME` (the Bridge account address, not a secret) is set. Under `pnpm stack` put it in `stack.env`; the stack hands it to core.

Changing the Bridge certificate pin from the Connections card deletes the stored password first; enter it again after the stack restarts. Each connector is checked separately. After a new Bridge password, run the command for both `proton-mail` and `proton-calendar`, so that each is checked and, if it was disabled, re-enabled.

### What the fakes prove (#1096)

`packages/gate/src/internal/bridge/fake-bridge.ts` is a fake Bridge over local IMAP and SMTP. `bridge.test.ts` proves the connector's health, sync, certificate pin, drafts (an APPEND to Drafts) and trash (`UID MOVE` to Trash, by Message-ID), and that a message carrying an `Authentication-Results` header reaches core with it. `packages/core/src/connectors/mail/auth-results.test.ts` proves how core reads that header, including two Proton accounts.

Only a live Bridge shows the real authserv-id and where Bridge places the header, so `TRUSTED_AUTHSERV_IDS` stays unconfirmed until the live check in #812 (#468).

## SimpleFIN

SimpleFIN is a read-only bank connector (#51). Core reads accounts and transactions through the gate's egress proxy; nothing writes to the bank.

1. In SimpleFIN Bridge (`beta-bridge.simplefin.org`), create a setup token for Eido.
2. Run `pnpm stack:gate connect simplefin` and paste the token at the prompt. It is not shown.
   - The command claims the token once, from `beta-bridge.simplefin.org` only, and stores the returned access URL in the gate vault. The access URL is the credential: only the gate reads it.
   - A claimed token cannot be claimed again. If the claim fails after Bridge accepted it, create a new token.
3. The gate turns the access URL into a Basic header on each pinned read, and counts the reads against the manifest's daily limit.

Gate environment:

- `EIDO_GATE_SIMPLEFIN=1` turns the connector on. Under `pnpm stack` and the split plane, put it in `stack.env`; the stack passes it to the gate and sets the port (see "How the stack sets it");
- `EIDO_GATE_EGRESS_PORT`, the proxy's port, as for the other read connectors.

Core environment:

- `EIDO_SIMPLEFIN_PROXY_URL=http://127.0.0.1:<EIDO_GATE_EGRESS_PORT>`, set by the stack when `EIDO_GATE_SIMPLEFIN=1`; without it core does not sync SimpleFIN;
- `EIDO_SIMPLEFIN_MAX_RANGE_DAYS`, the longest window one read asks for (1 to 90, default 90).

Assign each SimpleFIN account an entity in Settings, under SimpleFIN accounts. Until an account has one, none of its transactions are stored, and connector health says how many accounts need one. Assigning an entity to an account that has already synced reads its older transactions once (one request, back as far as `EIDO_SIMPLEFIN_MAX_RANGE_DAYS`), when the daily budget allows.

SimpleFIN allows 24 requests a day and 90 days per request. The manifest's daily limit defaults to that; set `EIDO_SIMPLEFIN_REQUESTS_PER_DAY` when building the manifest (`connector-manifest simplefin`) to pin a lower one (the committed copy the Connections card pins declares 24, so place this one first). When the limit is spent the proxy answers `daily_limit` and core waits for the next day. A read that fails before it connects (the name does not resolve, or the connection is refused or unreachable) is given back to the budget, so a Mac that is awake and offline does not spend the day's reads; a timeout or a reset is not given back, because SimpleFIN may have counted it.

### What the fakes prove (#1096)

`packages/gate/src/internal/fakes/fake-simplefin.test-support.ts` is a fake SimpleFIN Bridge: the claim host, the access URL, Basic auth, 24 requests per UTC day and 90 days per request. `fake-simplefin.test.ts` and `connect/simplefin-claim.test.ts` prove the claim is made once, from `beta-bridge.simplefin.org` only. `egress-simplefin-fake.test.ts` proves the gate's own budget refuses request 25, an upstream 402, 429 or over-range 400 passes through without disabling the connector (a 429 also backs the connector off as `rate_limited`, and a 402 as `payment_required`), and a revoked access URL disables it with one audit row. `packages/gate/src/account-day.test.ts` syncs a bank account in core through the proxy.

Only a live account shows the status code and text Bridge answers with for its own over-limit and over-range cases. The gate treats an upstream 401 or 403 as a revoked credential, so if Bridge answers 403 for the limit, the connector would be disabled; the "daily limit" box below records which it is.

### What to record (#547, #812)

The code assumes the claim host, the request limit and the range below; the tests prove the code matches them, not that SimpleFIN does. After the first real connect and sync, write one dated comment in #812 (SimpleFIN section) with:

- [ ] the claim host: the setup token was claimed from `beta-bridge.simplefin.org` and from no other host (`simplefin-claim.ts`);
- [ ] the daily limit: SimpleFIN allows 24 requests a day, as `simplefin/config.ts` assumes. Read the request count and limit in the connector's health on the Connections card after a few syncs, and record whether SimpleFIN refused anything before 24;
- [ ] the range: a read of 90 days is accepted, as `simplefin/config.ts` assumes. Record any range error;
- [ ] the accounts response: accounts and transactions sync with no schema error, as `simplefin/client.test.ts` assumes. Record the number of accounts and whether any failed to parse;
- [ ] the connector's health and reason after the first sync, and the number of accounts waiting for an entity.

File every mismatch as a `bug` issue. Paste no setup token, no access URL, no account name, balance or transaction. Counts, status codes and dates only. The token can also be entered from the Connections card (#661); say in the comment which of the two you used.

## Apple Calendar

Core reads Apple calendars through the gate's read-only EventKit API (#749, #751); the gate reaches the Eido Helper's own LaunchAgent over a Unix socket, and core never sees a credential. Nothing writes to the calendar on this path.

Core environment:

- `EIDO_APPLE_CALENDARS`: `*` reads every calendar the Helper lists; otherwise a comma-separated list of EventKit calendar ids. Unset or empty, core does not read Apple calendars and does not offer Apple writes: the request box proposes `apple.event_create` and `apple.reminder_create` only while this is set. To get reminders with the least calendar access, set it to one calendar's id; core still reads and indexes that calendar, since there is no reminders-only setting (#984).

Every five minutes core reads each enabled calendar from 14 days ago to 180 days ahead and indexes its events under source `apple-eventkit`. A successful read replaces that calendar's events in that window, so an event moved out of the window leaves the index until the window reaches its new time. A read that reports skipped items, or returns items core cannot index (another calendar's event, a repeated id, an id too long to cite), adds the rest and removes nothing; the log counts both. A failed read changes nothing. Each calendar read is listed as an account on the Profile page, named `Apple Calendar: <title>`; its events go to the assigned entity, else to the default entity, and are not stored while neither exists.

### Live check (#766)

Run this once on the Mac, against a synthetic calendar and a synthetic reminder list that you create for it and delete afterwards. Use invented titles only. Record counts and pass or fail in #766. Do not paste calendar or reminder titles, notes, locations or ids from your own calendars. Setup, permission and pinning are in `apps/helper/README.md`; do those first.

1. **Create the data.** In Calendar.app, add a calendar named `Eido synthetic`. In Reminders.app, add a list named `Eido synthetic`. Put no real events or reminders in them.
2. **Check the connector.** As the gate user, ask the running gate to check it. The reply is connector health only, never contents:

   ```bash
   curl --fail --silent --show-error --unix-socket "$EIDO_GATE_CONTROL_SOCKET" \
     --request POST http://localhost/connectors/apple-eventkit/connected
   ```

   Pass: `apple-eventkit` is healthy. Record the health and its reason.

3. **Find the calendar id.** Ask the Helper's agent directly, as yourself, over its socket (one length-prefixed JSON frame each way, see the Helper README's Framing), and read the output on screen. It lists every calendar on the Mac, so do not paste it. Copy the id of `Eido synthetic` only:

   ```bash
   node -e 'const [sock, req] = process.argv.slice(1); const s = require("node:net").connect(sock); const body = Buffer.from(JSON.stringify({ op: "eventkit", request: JSON.parse(req) })); const head = Buffer.alloc(4); head.writeUInt32BE(body.length); s.write(Buffer.concat([head, body])); const out = []; s.on("data", (c) => out.push(c)); s.on("end", () => console.log(Buffer.concat(out).subarray(4).toString()))' \
     "$HOME/Library/Application Support/eido-dev/run/eventkit-helper/helper.sock" \
     '{"operation":"list_calendars","args":{}}'
   ```

   Use your stack directory if it is not the default. Do the same with `list_reminder_lists` for the reminder list's id. Send reads only: step 7 explains why writes go through the gate.

4. **Read only that calendar.** Set core's `EIDO_APPLE_CALENDARS` to that one id and restart core. Add one synthetic event inside the window, starting tomorrow. After the next sync (up to five minutes), core's log, `~/Library/Logs/eido-dev/core.log` on the default stack, has an `apple_calendar_synced` line for that calendar. Pass: `fetched` and `ingested` are both 1, and no other calendar appears in the log. Events are stored only when an entity exists (see above); with none, `ingested` is 0. Record the counts.
5. **Overlapping events (#774).** Add a synthetic event that started 15 days ago and ends tomorrow. Run `list_events` by hand as in step 3, with `{"operation":"list_events","args":{"calendarId":"<id>","start":"<14 days ago, ISO 8601 with a timezone>","end":"<180 days ahead, same form>"}}`, and count the events without reading them. Pass: the count includes the long event. After the next sync, `ingested` includes it. Delete that event in Calendar.app and wait for the next sync. Pass: the `apple_calendar_synced` line shows `retired` 1.
6. **Reading reminders (#764).** Add one synthetic reminder due tomorrow to the synthetic list. Run `{"operation":"list_reminders","args":{"listId":"<id>","completedSince":"<now, ISO 8601 with a timezone>"}}` by hand as in step 3, and count the items. Pass: the count is 1. Record the count only.
7. **Writes.** Core proposes `apple.event_create`, `apple.event_update`, `apple.reminder_create` and `apple.reminder_complete` (`packages/core/src/context/tools.ts`). Each is a proposal in the approval queue, and a write happens only after you approve it with your passkey, with its audit row. In the app, ask for one synthetic change in each of the synthetic calendar and list (an event tomorrow, a reminder, moving that event, completing that reminder), approve each card, and check the result in Calendar.app and Reminders.app and in the audit log. The Helper has no delete operation and no delete intent exists. Do not run the Helper's write operations by hand as a substitute; that skips the signed approval the check is about.

8. **Clean up.** Delete the synthetic calendar and list in Calendar.app and Reminders.app, unset `EIDO_APPLE_CALENDARS` or point it back at the calendars you want, and restart core.

## Things

Core reads Things to-dos through the gate's read-only Things routes; the gate runs them through the owner's session bridge, and core never sees a credential (#944).

The Things sync is always on. Core starts it when it starts its data plane (`runDataPlane`), and nothing turns it on: no environment variable, no setting and no connect command. Core looks every 60 seconds whether a read is due (`THINGS_TICK_INTERVAL_MS`, matching the `intervalSeconds` of the Things manifest's poll trigger). It reads at start, then every 10 minutes (`EIDO_THINGS_SYNC_MINUTES`), at the first tick after the Mac slept, and before the morning brief, a question or a request when the last read is over 2 minutes old. Only one run is in flight at a time. A read is five scripts on the Mac and five audit rows; a look that finds nothing due sends nothing. A skipped run is tried again on the next look. So is one that failed at once; after one that failed slowly, Things is first left alone for five times as long as the run took, at most until the next read would be due (`THINGS_REST_FACTOR`).

The sync is health-gated. Before each run core asks the gate for connector health (`GET /connector-health`) and finds the `things` record. With no record it counts as healthy and the run goes ahead. A run is skipped, with no request to the gate's Things routes and no log line, while the record is:

- `open` and its retry time (`nextAttemptAt`) has not passed. The gate opens the connector after three failed reads in a row (`failureThreshold: 3` in the Things manifest), then waits at least 60 seconds (`halfOpenProbeAfterMs`) before it admits one read as a probe. The first run after that time is the probe: when it succeeds the connector closes, and when it fails the wait grows;
- `open` with no retry time. That is a connector the gate disabled after macOS refused Eido's Automation access to Things (`automation_denied`): the gate sets `enabled` to 0 and the health to `open`, and clears the retry time, so the sync stays skipped until the gate enables the connector again;
- `degraded` with a retry time that has not passed (the backoff after a failed read, before the third).

A session that is signed out is different: the gate marks the connector `session_unavailable` but leaves its health and failure count as they were, so the sync keeps trying about every minute. Each try fails and core logs `things_sync_failed` with the fixed reason `run_failed`; when the session is back, the next run succeeds and clears the mark. A run that finds no default or assigned entity logs `things_sync_failed` with the reason `entity_required`, and the to-dos are not stored. The Connectors card then asks you which entity the accounts belong to; your pick is saved as the default entity (`PUT /default-entity`, owner only), and the next run stores the to-dos. No model reply picks an entity. A run that changes to-dos logs `things_synced` with counts only (`fetched`, `ingested`, `obligations`, `retired`); a run that changes nothing logs nothing. An open to-do that is in none of the five lists is asked for by its id (`GET /things/items/:id`) and closed when it was completed, cancelled or deleted; when that request fails core logs `things_lookup_failed`, closes nothing, and asks again an hour later.

### Recovering a disabled Things connector

The gate has a health probe for Things (#1021): one read of the areas list through the session bridge, which writes nothing to Things. After you grant Automation again (System Settings, Privacy & Security, Automation: turn on Things under the program that runs the script: `node` on the login stack, the terminal app if you started the stack from one, `eido-helper` with the session bridge), ask the running gate to run the probe, as the gate user:

```bash
pnpm stack:gate connect things
```

The command posts to the gate's control socket, the same as `curl --unix-socket "$EIDO_GATE_CONTROL_SOCKET" --request POST http://localhost/connectors/things/connected`. The same command turns Things on the first time.

A connector disabled for `automation_denied` is enabled again for the check, and the reply is its health. It is `healthy` when the read worked, and core's next sync run (within a minute) goes ahead. It stays `open` with `auth_failed` when macOS still refuses Automation, and `degraded` or `open` with the reason otherwise: `timeout` when Things did not answer in time, `not_open` when it is not running, `unavailable` for anything else, such as a signed-out owner's session; fix that and run the command again. The gate writes one `connector.connected` audit row that holds only a hash of the outcome. A Things connector disabled for any other reason (manifest drift or a missing signed pin) is not enabled by this check.

## Messages

Messages has no credential: the gate reads it through the Messages reader on the Mac (ADR 0017), which needs Full Disk Access. Names beside numbers come from Contacts, which is optional. On the login stack, from the main checkout:

1. Run `pnpm install:messages-reader`. It builds the reader, installs it at `<stack dir>/messages-reader/eido-messages-reader`, loads its LaunchAgent (`com.eido.messages.reader`), restarts the stack and opens the Full Disk Access pane.
2. Turn on `eido-messages-reader` there. The command waits up to five minutes.
3. macOS asks whether the reader may use Contacts. Allow it to see names beside numbers; the command goes on whatever you answer, and runs `connect messages` itself. Only names leave the reader, matched to the numbers and addresses the gate asks about.
4. In the app, choose the people whose texts Eido may read and confirm with your passkey. Until then nothing is read. Taking one off later takes a tap.
5. Press Check sending there. macOS asks whether `node` may control Messages. Allow it (ADR 0017, "Amendment: the login stack"). Nothing is sent.

There is nothing to type into `stack.env`. Running the command again is safe: an unchanged build keeps the installed binary and its grants, and a reader that already runs is not restarted. A changed build replaces it, and Full Disk Access must be granted again; macOS may ask for Contacts again too. On the plane split the reader comes from the plane plan (`infra/plane-split.md`, `--messages-reader`) instead.

`pnpm stack:gate connect messages` turns the connector on and says whether the reader is ready, lacks Full Disk Access, is not running or is not set up. `pnpm stack:doctor` checks the reader and names the fix, and says whether names are on. On the login stack the gate and you are one user, so any program you run can ask the reader for messages; the amendment to ADR 0017 says what that changes.

The Messages card shows each step in order, from `GET /messages/setup`, and one thing to do for the first that is missing: the command to run, the switch to turn on, or a button. The Connections list says why Messages is not connected, from `messagesReader` on `GET /connector-settings` (#1248). Both hold only states and counts, never message content.

## Extraction backfill

Core extracts a document when it is ingested. A document whose extraction failed, because the model was away or core restarted, has no `extractions` row. The backfill finds the ones that came in during the last 30 days and runs them through the same extractor. That is always on. Documents that came in longer ago, before extraction ran, are left alone until the owner turns the wider backfill on.

Set `EIDO_EXTRACTION_BACKFILL_CONFIG` in `stack.env` to one inline JSON object, not a path. Every key is optional and unknown keys are refused, so a typo cannot leave the wider backfill silently off. Core refuses to start on a malformed value and names the variable.

| Key          | Default | Meaning                                                                                               |
| ------------ | ------- | ----------------------------------------------------------------------------------------------------- |
| `enabled`    | `false` | `true` also reads older documents, back to `maxAgeDays`.                                              |
| `perTick`    | `5`     | Documents handed to the extractor on each tick, failures included. An integer from 1 to 100.          |
| `maxAgeDays` | `30`    | With `enabled`, documents dated more than this many days ago are not read. An integer from 1 to 3650. |

For example, `EIDO_EXTRACTION_BACKFILL_CONFIG={"enabled":true,"perTick":10,"maxAgeDays":90}`. Restart core after changing it.

- **Which documents.** Extractable documents (the mime types ingest-time extraction handles) that have stored text and no `extractions` row: those core ingested in the last 30 days, and with `enabled` those dated within `maxAgeDays`. A document's date is its `occurred_at` when that is ISO 8601, else the time core ingested it. An older version of a file is not read once a newer one is stored.
- **Looked through once more.** Only a passage that asks for money, or for something by a date, is shown to the model. A document dated in the last 30 days that an earlier, narrower word search found nothing in is looked through once more, with or without `enabled`. What it asks is left out when another document already put the same thing in the ledger, whether it is still open or settled.
- **Order and pace.** Newest first. A tick runs every 5 minutes (`BACKFILL_TICK_INTERVAL_MS`), once at start and then on each tick, so the defaults reach at most 60 documents an hour. Ticks share the serial chain that ingest-time extraction uses, and only one is queued at a time.
- **An Ask is never blocked.** Every model call goes through the inference queue's background lane, so an Ask waits for at most the call already running.
- **Model away.** While the model does not answer or is still loading, a tick tries one document and ends, and no document is held back for it, so reading goes on within 5 minutes of the model being back.
- **Failures.** A document that raises an error, is refused over budget or has its model output rejected is skipped for 2, 4, 8 and so on ticks (up to 96) before it is tried again, and the rest of the tick goes to other documents. The back-off is in memory, so a restart tries every document afresh.
- **Log.** A tick that handed documents to the extractor logs `extraction_backfill_ticked` with the counts `attempted`, `extracted` and `failed`; each failing document logs `extraction_backfill_failed` with its id, a reason and the failures in a row. Extracted documents log `document_extracted` as ingest-time extraction does.

## Reading the result

- The command's last line is the gate's verdict.
- The same health shows on the Connections card, which reads it from the gate. It shows healthy once the check passes.
- When the check fails, the line gives the reason:
  - `auth_failed`: the credential was refused; run connect again.
  - `unreachable`: no connection was opened, so nothing left the Mac; usually it has no internet. The gate allows another read within a minute.
  - `handshake_failed`, `timeout` or `unavailable`: the upstream did not answer, or answered with an error; the gate retries with backoff. For Proton Mail, `handshake_failed` means Bridge is not running or refused the connection.
  - `payment_required`: SimpleFIN answered 402; it reads nothing until its bill is paid, and the gate keeps trying with backoff.
  - `rate_limited`: Google answered 429, or a 403 naming a rate limit; the gate waits at least the `Retry-After` it sent (see "Google request budget and back-off").

## Not verified by the tests

The tests run the whole flow with a fake token endpoint, an in-memory vault and a gate on a test socket, with no network. `packages/gate/src/account-day.test.ts` goes further: it starts the gate and core against fake Proton Bridge, Gmail with Google's token endpoint, and SimpleFIN, and plays one day: sync both mail accounts, draft and approve a trash, sync a bank account and refresh a token an hour later. It fails when a fake account sees a write no approved intent explains, or when the token refresh stops. It runs in `pnpm verify`.

These steps are the owner's, on the Mac, because only a live account answers them (the fakes above show the code does what the documentation says, not that the service does):

- a real Google consent, for the Gmail compose client, the Gmail read client and Drive;
- a real Bridge password;
- a real SimpleFIN setup token and read (#547);
- the Google sign-in started from a second device on the tailnet, such as the phone (#622);
- live Apple Calendar and Reminders checks on a synthetic calendar (#766);
- seeing the result on the Connections card.

The sections above say what to record for each; #812 (Google, SimpleFIN and Proton, with real accounts) and #766 (Apple) were closed with these as accepted limits, and the dogfood week (#41) exercises them. Record statuses, error codes, counts and dates only.
