# Troubleshooting

Symptom, cause and fix for the problems an owner meets when running the stack on the Mac.

Start with `pnpm stack:doctor` (what is wrong, what it means and one next step for each; `--fix` runs the repairs eido can make by itself, `--details` adds paths and codes) or `pnpm stack:status` (what runs). Each ends with one `Next:` line when something is wrong. In the app, "Is eido healthy" says the same as the doctor and shows the parts that run. Connections has connector health, and Developer (only under `next dev`) has redacted logs. Setting names are explained in [settings.md](settings.md); behavior in [behavior.md](behavior.md).

## The stack is not running

- Symptom: the app answers "Core and llama are not running.", turning a part on, off or restarting it answers `stack_not_running` ("the gate is not running; start the stack with pnpm stack:prod --background"), or `pnpm stack:status` lists no process.
- Cause: the gate is not up. With the login agent installed, a process that crashed is started again within about a minute, and after a failed try again 1, 2, 5 and then every 15 minutes later (`heal:` lines in `supervisor.log` say what it did), so a stack that stays down was stopped on purpose or keeps failing to start. The supervisor controls only core and llama and refuses to act while the gate is down. A reboot also stops the stack on Windows and Linux (there is no login agent there, ADR 0013), and on a Mac when the login agent is not installed.
- Fix: run `pnpm stack:prod --background`. To start the stack at login on a Mac, run `pnpm stack:install` (`pnpm stack:status` prints "login agent: not installed (pnpm stack:install starts the stack at login)", or "installed but not loaded; pnpm stack:install loads it"). If a process exits at start, the failure line ends with its log path; read that log (see [Log locations](#log-locations)).

## An update did not go through

- Symptom: the app or `pnpm stack:update` says that the new version was not kept, or that nothing was changed, and why.
- Cause: the new version could not be downloaded or built, did not pass its trial on your databases, or did not answer. eido put the databases back and started the version before. Nothing you approved was lost; what core alone had written while the new version ran, such as a sync, is made again. `update.log` has every step ([Log locations](#log-locations)).
- Fix: for a full disk, free some space (an update needs at least 6 GB) and update again. For a build or a start that failed, run `pnpm stack:doctor` and fix what it names, then update again (in the app, "Try it again"); when it names nothing, wait for the next version.
- If it says that the update did not finish: the new version is in place but does not work, and eido already recorded something only it can read, so going back would lose that. Run `pnpm stack:doctor`. The databases from before are in `app/backup` in the stack directory for a week.
- If a start says that an update was cut off: the Mac went down in the middle. With the login agent, eido finishes it by itself within a minute. Otherwise run `pnpm stack:update`.
- If it says that the update was stopped: `pnpm stack:stop` or Ctrl-C came while the new version was being built. Nothing was changed; after `stack:stop`, eido stays stopped.
- If `pnpm stack:update` ends with "Kept the version that was running" (Windows and the split plane, which update in place): a start check or the build failed, and nothing was stopped. Do what the last line under `FAIL` says and run it again.

## The logs have a gap, with `log.lines_dropped`

- Symptom: a process log holds a `log.lines_dropped` record with a count of `lines`.
- Cause: the disk was full. Process logs drop lines then instead of stopping the service. The gate's audit log does not: with no room to write it, the gate refuses the action.
- Fix: free disk space.

## A setting change had no effect

- Symptom: you edited `stack.env` and nothing changed.
- Cause: a change applies only when the process that reads it restarts, and an environment variable of the same name wins over the file. The Restart button on the Admin status page restarts only core and llama.
- Fix: `pnpm stack:reload` starts the running parts again with the new settings. A setting saved in the app does this by itself. Check that the name is allowlisted: nothing starts while the file holds an unknown key, and `pnpm stack:doctor` names it. A name that is not a `stack.env` key (for example `EIDO_APPROVAL_NUDGE_THRESHOLD`) must be exported in the shell that starts the stack. See [How to read an entry](settings.md#how-to-read-an-entry).

## A connector is unpinned and skipped

- Symptom: after a sign-in, Connectors shows "<name> signed in, but the gate has no valid reviewed manifest to pin, so it stays off."; sync for that connector never runs; the dev panel hint reads "The connector is not pinned in the gate. Connect it in Connections; the gate pins its reviewed manifest when it does." (`connector_unknown`).
- Cause: the gate has no pinned manifest for the connector, so every read would be refused. Core skips sync for a connector the gate has not pinned. The gate pins a connector the first time it is connected, from the manifest committed in `packages/schemas/manifests/` or one placed in `reviewed-manifests/`; it refuses a placed manifest that is invalid or names another connector. A manifest change disables the pin (`connector_disabled`).
- Fix: connect the connector (`infra/connectors.md`). If it still stays off, remove or replace the placed file in `<EIDO_GATE_DATA_DIR>/reviewed-manifests/` with a valid manifest (`docs/gate-signed-control-changes.md`) and connect again.

## Egress refused

- Symptom: a Google or SimpleFIN connector shows an error carrying a code such as `connector_open` or `daily_limit` in its last error or in core's log.
- Cause: the gate's read proxy refused the request. The codes and what they mean:
  - `connector_unknown`: not pinned; connect it on the Connections card (`/?open=connections`), and the gate pins it.
  - `connector_disabled`: the gate turned it off, usually after a manifest change; review and re-pin it on the Connections card.
  - `connector_open`: the gate stopped reads after repeated failures; it retries on its own after the backoff, and also when you approve or retry a write once the backoff is over. `connector_backoff` is the wait after one failure.
  - `credential_missing`, `credential_invalid`, `grant_revoked`, `token_refresh_failed`: the credential is absent, unusable, revoked by the provider, or could not be refreshed; reconnect it on the Connections card (check the network first for `token_refresh_failed`).
  - `control_state_unverified`: the control checkpoint does not verify, so nothing is routed; see `infra/control-checkpoint.md`.
  - `global_host_denied`, `connector_host_denied`, `connector_route_denied`, `operation_route_denied`: the host, method or path is outside the allowlist or the pinned manifest; re-pin after a manifest change. When SimpleFIN is refused this way and Eido's reviewed manifest is newer than the pin and covers the read, the gate turns the connector off as Needs review, and Review and re-pin on `/connectors` fixes it.
  - `write_operation_denied`: the request matches a write; the egress proxy serves reads only.
  - `daily_limit`: the connector's daily request budget is spent and resets tomorrow (`EIDO_GOOGLE_DAILY_REQUESTS`, ADR 0014 Google).
  - `upstream_timeout`, `upstream_failure`: the provider did not answer or failed; wait and retry. When the connector's last error is `unreachable`, no connection was opened: the Mac is offline, or its network asks for a sign-in first. Eido tries again every minute.
- Fix: the fix is the one named per code. The Admin Dev tab (under `next dev`) shows the hint for each code. The audit row keeps only a hash of the reason, so the code is found in the connector's last error and core's log.

## The llama LaunchAgent is not installed

- Symptom: starting llama from Admin answers "com.eido.llama-server is not installed; run pnpm --filter @eido/infra llama install", or "llama-server runs under launchd, on macOS only so far (#629)" on another platform.
- Cause: the `com.eido.llama-server` LaunchAgent was never installed, or you are not on a Mac. Until a model is downloaded and the agent installed, inference is off and the stack starts without it.
- Fix: run `pnpm --filter @eido/infra llama install`, then `pnpm --filter @eido/infra llama status`. Download and switch models on the AI model card (or `llama fetch` and `llama use <id>`); the steps are in `infra/llama-server.md`. A model that has not passed the chat template check is refused.

## Things does not answer

- Symptom: Connectors says "Things took too long to answer." or "Things is not answering.", or core's log has `things_sync_failed`.
- Cause: a long list (every to-do in it takes about a dozen questions, and Things answers one at a time), a message or window in Things that waits for you, or macOS asking whether `node` may control Things.
- Fix: look at the Mac's screen, then run `pnpm stack:gate connect things`. It reads the short list of areas and changes nothing in Things. `healthy` means that access works and Things answers, so a long list is the cause. `auth_failed` means macOS refused: turn on Things under `node` in System Settings, Privacy & Security, Automation. `timeout` means that even a short question gets no answer: quit and open Things. `not_open` means that Things is not running.

## A step of a routine did not run

What eido did names it, as `routine.refused.<why>`.

- `rules`: your access rules do not let eido do it. Change the line for eido in "Who gets what".
- `connection`: the connector it needs is off. Turn it on under Connections.
- `account`: the account the email is sent from is not connected, is off, or its sign-in is gone.
- `stopped`: the routine was paused, changed or deleted when the run got to this step.
- `passed`: a later date had come, the bill was past due, or the routine had ended by then.
- `limit`: mail or bills started it 20 times in a day. Core leaves what is more for the next day, so this is rare.
- `failed` or `invalid`: the change was not one that can be made. For an email, the text would not read exactly as written; use simpler characters.

## Messages: the reader is missing or has no Full Disk Access

- Symptom: `pnpm stack:doctor` or the app says "The Messages reader is not running.", "The Messages reader has no Full Disk Access." or "The Messages reader is older than this eido." The Messages connector reads nothing.
- Cause: Messages are read by a separate process, `eido-messages-reader`, in the owner's login session; macOS lets it open the Messages database only with Full Disk Access (ADR 0017 Messages). The gate serves no Messages read unless `EIDO_MESSAGES_READER_SOCKET` and `EIDO_MESSAGES_READER_UID` are both set, and the socket must be owned by that user with no group or world write bit.
- Fix: run `pnpm install:messages-reader`. It builds and loads the reader again and waits while you turn on `eido-messages-reader` under System Settings, Privacy & Security, Full Disk Access. `pnpm stack:doctor --details` prints the exact path of the binary and what the reader answered; its log is `~/Library/Logs/eido-dev/messages-reader.err.log`.
- On the split plane the plane plan installs the reader: apply it again with `--messages-reader <path to eido-messages-reader>` (`infra/plane-split.md`), which also restores the socket directory's mode and ACL. After granting access there, run `launchctl kickstart -k gui/$(id -u)/com.eido.messages.reader`.

## The backup shows "No backup yet" or "Stale"

- Symptom: "Is eido healthy" shows "No backup yet", or a time marked Stale.
- Cause: the gate reads the `backup-last-success` stamp in `EIDO_BACKUP_LOG_DIR` (or `EIDO_BACKUP_STAMP_FILE`). It is missing before the first successful backup, and older than 36 hours means stale.
- Fix: run the backup (`infra/backup-restore.md`); `EIDO_BACKUP_REPO` must name the restic repository on the backup drive. The stamp is written only on success.

## Port clash at start

- Symptom: the stack refuses to start with "EIDO_WEB_PORT, EIDO_CORE_PORT and EIDO_GATE_PHONE_PORT must differ", or the egress port clashes with one of them.
- Cause: two of the web (3000), core (8789), phone (8791) and egress (8792) ports are set to the same value, or another program holds one.
- Fix: set distinct values in `stack.env` and restart.

## Stack or gate refuses to start with EIDO_BRIDGE_ALLOW_SELF_SIGNED

- Symptom: the stack refuses to start with "EIDO_BRIDGE_ALLOW_SELF_SIGNED is not a stack setting", or a gate started on its own exits with "EIDO_BRIDGE_ALLOW_SELF_SIGNED is unsupported; pin Bridge's certificate".
- Cause: the retired setting is in `stack.env` or the gate's environment, even set to `0`.
- Fix: remove the line from `stack.env` and the environment, set `EIDO_BRIDGE_CERT_PATH` and `EIDO_BRIDGE_CERT_SHA256`, and restart.

## Log locations

- Stack processes (gate, core, web, edge and egress where present): one file per process, `<log dir>/<name>.log`. The log dir is `EIDO_STACK_LOG_DIR`, by default `~/Library/Logs/eido-dev` on macOS, `logs` under the stack directory on Windows, and `$XDG_STATE_HOME/eido-dev/logs` (or `~/.local/state/eido-dev/logs`) on Linux. `pnpm stack:prod --background` prints each process's log path at start.
- Updates: `update.log` in the same directory, each step and what git, pnpm and the build said.
- Login agent: `stack.out.log` and `stack.err.log` in the same directory.
- Messages reader: `~/Library/Logs/eido-dev/messages-reader.err.log`.
- Plane daemons (split plane): `/Library/Logs/Eido`; `pnpm stack:status` names the log when a daemon is loaded but not running.
- Supervisor lines (`supervisor | ...`, `llama | ...`) go to the supervisor's output.
- Backup: `EIDO_BACKUP_LOG_DIR`, by default `~/Library/Logs/eido`.
- In the app under `next dev`, the Dev tab (`/dev/diagnostics`) shows redacted gate, core and web logs (at most 200 rows per file, refreshed every 10 seconds), connector health, probes of the gate and core, and which settings the web process sees.
- Logs never hold tokens or message bodies by design; if you find one, treat it as a bug.

## Following one action across the logs

- Every request the web app makes to core, the gate or its own server carries a trace id in the `x-eido-trace` request header. The web app makes one id per request (16 hex characters, random, never taken from what you typed), through its one fetch helper, `tracedFetch` in `apps/web/lib/traced-fetch.ts`.
- Core and the gate each run the request under that id, write it as `trace` on every log line the request causes, and answer with the same header. A request without a valid id (8 to 64 URL-safe characters) gets a new one.
- To follow a request, copy the trace from a log line (the Dev tab's Copy trace does it for all three files) and search the gate, core and web logs for it. A failed request in the browser's network tab shows the same id in its `x-eido-trace` request header.
