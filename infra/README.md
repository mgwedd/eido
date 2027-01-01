# Infra

Host setup for the Mac: the local stack, `tailscale serve` routes, Proton Bridge supervision, nightly backups, host checks and the pinned llama-server. Never commit secrets here; `infra/secrets` is denied to agents.

End-to-end check on an iPhone and the Mac, over the tailnet: [`infra/device-smoke.md`](device-smoke.md).

Gate and data plane under two macOS users, with sandbox profiles and pf egress rules: `infra/plane-split.md` (#70).

Connecting and reconnecting Gmail and the Proton connectors on the Mac: `infra/connectors.md` (#98).

## Local stack (#374)

### First run: one command (#648)

On a fresh clone, run these two commands on the Mac, as the owner. The first needs only Node 24 or newer (the check names the version to install when it is older; it cannot install Node itself). It makes `pnpm` runnable by enabling corepack when pnpm is missing, and when that fails it prints the one command to run (`npm install --global pnpm@<pinned version>`):

```bash
node infra/prereq/bin.ts
pnpm stack:bootstrap
```

It sets nothing by hand: no environment variable is exported. A step that is done is not done again, so after any interruption the same command goes on where it stopped. In order it

1. runs `pnpm install --frozen-lockfile` (the script in `package.json` does, since the rest cannot load without the packages);
2. installs the pinned llama-server build (`llama fetch --build-only`), with no model;
3. runs `stack:setup`: creates the gate keychain, stores its passphrase so that the gate opens it by itself at each start (what that exposes is in [keychain-vault.md](keychain-vault.md)), and writes `stack.env`. The new passphrase, typed twice, is the one thing it asks;
4. starts the prod stack in the background (a build, then gate, core and web, with the serve routes);
5. on macOS, registers the login agent `com.eido.stack` (`stack:install`), so the stack starts at every login.

Its last line is `Open https://<host>.ts.net:8443/enroll on your phone and type this code: <code>`. The code works once and expires after ten minutes. Whoever runs the command has a shell on the Mac, which is the proof of presence (ADR 0009, Decision 4); the gate adds no listener for it. The code is printed in the terminal rather than served on a localhost page, because a localhost page brings back the loopback listener and its port-shared cookie that ADR 0009 removed.

Once a passkey exists, `stack:bootstrap` issues no code. A new phone or a lost one is `pnpm stack:gate enrol-code` (recovery), or the Passkeys and devices card.

Everything after the first passkey is the guided setup in the app (ADR 0029): the model, connectors, alerts, backups and the connection to Claude, each step with what it opens and why. Nothing there has to be done before the rest works. The stack starts without a model; inference is off until one is downloaded. On Windows and Linux there is no login agent (ADR 0013): start the stack again with `pnpm stack:prod --background` after a restart.

`pnpm stack:setup` alone (step 3, what still stops eido, and where to go on) and the commands below remain for later runs.

One command starts the gate, core and web, with the serve routes, so `https://<host>.ts.net:8443/` works:

```bash
pnpm stack:dev      # gate and core under node --watch, web under next dev; readable log lines in the terminal
pnpm stack:prod     # turbo run build, then gate, core and next start; no watchers
pnpm stack:stop     # stops what either mode started, then confirms no listener is left on the ports
pnpm stack:status   # each process, who listens on its port, its health check, and the serve routes
pnpm stack:reload   # starts the parts that run again on the build they have, so they read stack.env again
pnpm stack:doctor   # what is wrong, what it means and one next step for each; exits 1 when something stops eido
pnpm stack:gate assistant-link|connect|enrol-code|passkeys [args]   # a gate CLI with the gate environment the stack gives the gate (split mode: as _eidogate through sudo, infra/plane-split.md)
```

Start runs the doctor's blocking checks first and starts nothing on a failure; it says it in the doctor's words, with what it saw underneath. It then checks that ports 3000, 8789 and 8791 are free, and names the pid holding any that is not. It then applies the serve routes on :8443 (routes on other ports are left alone), and starts gate, core and web in that order, each once the one before answers. In the foreground, Ctrl-C stops all three; `--background` returns once they answer, and `pnpm stack:stop` stops them. Stop leaves the serve routes in place.

Each service's log (`gate.log`, `core.log`, `web.log` in the stack's log directory, and the supervisor's `supervisor.log`) holds JSON lines only (#1162): `ts`, `level`, `component`, `event`, `trace` when there is one, then flat fields through the deny-list redactor in `@eido/schemas`. Output a service does not write as a record (Next, `node --watch`) becomes an `output` record with the line in `msg`. `stack:dev` prints the same records as readable lines; in the background `infra/stack/log-pipe.ts` runs each service and writes its records. Records older than seven days are trimmed when a writer opens its file and daily after. When the disk is full these logs drop lines instead of stopping the service they belong to, and one `log.lines_dropped` record says how many once writing works again. That is the process logs only: the gate's audit log still fails closed.

Prod does not serve `apps/web/.next`, which `next build` empties before it writes it. A finished build is copied to `.next-staged` and becomes `.next-live`, which web serves (`EIDO_WEB_DIST_DIR`), once the old web has stopped (`infra/stack/web-build.ts`). So a build beside a running stack, and a build that fails, leave the running web whole.

`--no-serve` skips the serve routes: backends only, so the UI does not work from the tailnet origin. The stack remembers it (`run/serve-routes`), so a crash or a login does not open the address either. The same holds for routes that were in place and are gone, since somebody took them away with `tailscale serve ... off`. `pnpm stack:prod`, `pnpm stack:doctor --fix` and the button in the app put them back.

The tailnet host is read from `tailscale status --json`. On macOS, data, sockets and pid files live under `~/Library/Application Support/eido-dev` (pid files in `run/`), and one log per process under `~/Library/Logs/eido-dev`. The typed config is `infra/stack/config.ts`; every value is overridable by env, with no secrets: `EIDO_TAILNET_HOST`, `EIDO_EDGE_PORT`, `EIDO_WEB_PORT`, `EIDO_CORE_PORT`, `EIDO_GATE_PHONE_PORT`, `EIDO_STACK_DIR`, `EIDO_STACK_LOG_DIR`, and the gate and core variables listed in `OVERRIDES`. The llama, push, Gmail, Drive, Bridge and development-vault variables are passed through from your environment or `stack.env` when set, and never invented by the stack.

### Start at login (#629, macOS)

```bash
pnpm stack:install     # writes and loads the LaunchAgent com.eido.stack; it starts the stack now and at every login
pnpm stack:uninstall   # boots the agent out and removes its plist; the stack keeps running until pnpm stack:stop
pnpm stack:update      # after a git pull: builds this checkout's commit beside the running eido, tries it, then runs it
```

The agent runs the stack supervisor (`infra/stack/supervisor-main.ts --start-stack`). The supervisor first runs `stack boot`, which starts the prod stack in the background unless a stack process already runs, and then serves its socket. Every minute after that it runs `stack heal`, and then the one other repair that needs nobody: it removes old versions of eido. Neither runs while an update does, or after `pnpm stack:stop`; one that fails is left alone for 15 minutes. What was repaired is kept in `setup.json` and shown in the app. A pid file whose process is gone is a crash, since every deliberate stop (`pnpm stack:stop`, a part turned off in the health card) removes the pid file; it looks again 15 seconds later and, if the process is still gone, starts it again. When the gate still runs, only what crashed is started, on the build it already had. When the gate crashed, or that try failed, the checks and the build run beside whatever is still up, and then all three are started. A try that fails is made again after 1, 2, 5 and then every 15 minutes; so is a process that keeps crashing soon after it starts, until the stack has stayed up for 15 minutes. The count is in `run/heal.json`, which `stack:stop` and a start of your own remove. A pid file names a running process only while that pid's command line is the one the stack started. It also records when the process started: when only a process group is left under the number and the record is from before the last boot, `stack:stop` leaves the group alone, since another program may hold it now. Split mode leaves its daemons to launchd. launchd restarts the supervisor when it exits, after 10 seconds, so a start that fails at login (Tailscale not up yet, say) is tried again. The stack's processes run in their own process groups and outlive a supervisor restart. The stack sets `EIDO_GATE_SUPERVISOR_SOCKET` to `run/supervisor/supervisor.sock` (a directory of its own, so the plane split's ACL entry for the gate user reaches the socket and nothing else in `run/`, #783) so the gate can relay the supervisor to the web app (#659): the stack status, the guided setup and the model list with a session, and start, stop, restart and model use or fetch with a step-up. Only core and llama can be started or stopped from there. A gate run without the variable reports the supervisor as unavailable.

The plist names `current`, a link to the version that runs, so an update does not have to write it again. `stack:install` waits for launchd to finish unloading an earlier copy of the agent before it loads the new one, and tries the load up to three times, since launchd refuses it with error 5 while the old job is still going away.

The plist is `~/Library/LaunchAgents/com.eido.stack.plist` and the supervisor logs to `~/Library/Logs/eido-dev/stack.out.log` and `stack.err.log`. It passes on `PATH` (without the `node_modules/.bin` directories pnpm puts first) and `EIDO_STACK_DIR` from the shell that ran `stack:install`; every other setting comes from `stack.env`, so run `stack:install` again after changing `PATH` or the stack dir. `pnpm stack:status` ends with the agent's state from `launchctl print`. `pnpm stack:stop` stops the stack while the agent stays loaded, and says that the next login or supervisor restart starts it again. Windows has no login agent (ADR 0013).

The "Is eido healthy" card can turn start at login on and off too (#664), through the supervisor's `GET` and `POST /login-item` (a step-up to turn it on, a tap to turn it off). On writes the same plist as `stack:install` but does not load it, so launchd runs it at the next login and no second supervisor starts beside the running one; `stack:status` then reads "installed but not loaded". Off removes the plist and boots the agent out, unless the loaded agent is the supervisor answering, which keeps running until logout. Off macOS the supervisor refuses with `unsupported` and the gate answers 501 `unsupported_platform`.

### Updates (ADR 0029)

There are two ways to a new version, and both run the same code (`infra/update/`):

- **From the app.** The update card shows what a new `main` changes, and the owner's passkey installs that one commit. A look asks GitHub for `main` and for the test results of its newest commit: every workflow that the push to `main` started has to have ended without a failure, and the job `check` of `ci.yml` has to have passed. It is made when the owner presses the button, once a minute at most, or once a day with `EIDO_UPDATE_CHECK=1`. A version that eido went back from is not offered again until the owner presses "Try it again"; a newer one is offered as usual. Nothing is installed without a signature.
- **From the terminal.** `pnpm stack:update` in a checkout installs the commit the checkout is at. Changes that are not committed are left out, and it names them. `pnpm stack:update --older` goes back to an older commit on purpose.

Once a version is installed, eido no longer runs from the checkout. Everything is under `app/` in the stack dir (mode 0700):

| Path                | What it is                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `repo.git`          | a bare copy of this public repository                                                         |
| `versions/<commit>` | one directory for each version, with its own `node_modules` and build; the one before is kept |
| `current`           | a link to the version that runs, which the login agents name                                  |
| `update.json`       | the update that runs now, written before each step                                            |
| `updates.json`      | what was found, how the last update ended, and which versions are kept                        |
| `update.lock`       | held by the updater for as long as it lives; the system lets go of it when the process ends   |
| `backup/<id>/`      | the databases as they were before the update that runs, or before one that did not finish     |

The web app's sign-in settings move to `web.env.local` in the stack dir, taken from the checkout's `apps/web/.env.local` when there is none yet, and every version links to it. Edit that file, then run `pnpm stack:update` again, which also builds with it.

The databases an update copies, tries and puts back are one list, `DATABASES` in `infra/update/databases.ts`. A new database is one more line there; its file may be missing.

An update goes through these steps. It needs 6 GB free and, for the copies and the migrations, three times the size of the databases.

1. The new version is fetched, installed from the lockfile and built beside the running one. eido keeps working.
2. eido stops, and its databases are copied.
3. The new version runs a trial (`EIDO_TRIAL=1`): it opens and migrates the databases, checks its settings and answers, and does nothing else.
4. `current` moves to the new version, and it starts. As soon as it answers and that is written down, the copies are deleted, since they would keep what is deleted from eido later. The version before stays for a week.

When a step fails, the databases are put back and the version before starts again. A new version of which a part dies right after the start is given up at once, one that only does not answer after four minutes. After step 4 the databases are put back only while the gate's audit log holds nothing but what eido writes by itself (ADR 0029, point 7); when the new version did not change the databases, going back leaves them as they are. When neither is possible, the new version stays, the copies are kept for a week, and the app and the terminal say so. A crash or a power cut in the middle is finished by the supervisor before it starts anything: every command that starts or reloads eido is refused until then. After step 4 the login agent runs the new version: if its supervisor cannot start and the updater is gone too, run `pnpm stack:update` in the checkout, which finishes the update and goes back. A full disk holds an update up; it goes on once there is room. `pnpm stack:stop` while the new version is still being built ends the update too: nothing is changed, and eido stays stopped. Once eido is being replaced, `stack:stop` is refused until that is done. The log is `update.log` in the log directory.

A command run in the checkout (`pnpm stack:status`, `stack:stop`, `stack:gate` and the rest) is handed to the installed version, so it matches the eido that runs. `stack:dev` and `stack:update` always use the checkout. Node is not part of an update: a version that needs a newer Node is not offered until the Mac has it.

Windows and the split plane keep the update in place: `stack:update` runs `pnpm install --frozen-lockfile`, then `stack restart`, which checks and builds while the old version runs, and only then stops it. In split mode the plane's daemons keep their installed code ([plane-split.md](plane-split.md)).

### Settings: `stack.env` (#625)

`stack.env` in the stack dir (`~/Library/Application Support/eido-dev/stack.env` on macOS) holds the stack's non-secret settings as `KEY=value` lines. `pnpm stack:setup` writes it; treat it as written by the system rather than by hand. Every stack command loads it, and a variable set in your environment wins over the same key in the file. It must be a regular file with mode 0600, every line must be a setting or a comment, and only these keys are accepted, so a typo or a secret fails with the key's name. The stack writes it whole or not at all, and ends it with `# END`, so a file that was cut short is refused too. With a damaged file nothing starts; only `stop`, `uninstall` and the doctor go on. The repair `mend-settings`, which `pnpm stack:setup` and `pnpm stack:bootstrap` make as well, sets the mode and nothing else: a damaged file does not say whether you changed a setting after the last start, so eido does not guess. `pnpm stack:setup` names what is damaged and says what to do. The settings eido last started with are in `stack.env.last-start`, to compare or to copy back. A `stack.env` that is gone while `stack.env.last-start` is there counts as damaged too, so eido does not start without a limit that was in it; to begin again without any settings, delete both.

The keys are:

- the stack's own overrides (`OVERRIDES` in `infra/stack/config.ts`, except `EIDO_STACK_DIR`, which says where the file lives);
- the settings passed to the gate (`PASS_THROUGH.gate`: the VAPID subject and push window, the Gmail and Drive client ids, the Bridge settings, and the development vault);
- the settings passed to core (`PASS_THROUGH.core`: the llama host, port and chat template arguments, `EIDO_APPLE_CALENDARS`, `EIDO_PROTON_USERNAME` (the Bridge account address; without it core registers no Proton connector), `EIDO_REPLIES_CONFIG`, `EIDO_TRIAGE_CONFIG` and `EIDO_EXTRACTION_BACKFILL_CONFIG` (each one inline JSON object, not a path), `EIDO_DRIVE_CHECK_HOURS`, `EIDO_THINGS_SYNC_MINUTES`, `EIDO_SIMPLEFIN_MAX_RANGE_DAYS`, `EIDO_SIMPLEFIN_SYNC_TIME` (`HH:MM`), `EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES` and `EIDO_DIGEST_SECTION_TOKENS`), the llama paths in `infra/llama/config.ts`, `EIDO_LLAMA_MODEL`, and the small model's `EIDO_LLAMA_SMALL_MODEL` and `EIDO_LLAMA_SMALL_PORT`.

Every name in core's `DATA_PLANE_ENV` (`packages/core/src/main.ts`) has a decision in `infra/stack/config.test.ts`: the stack sets it, passes it through, or leaves it out. `EIDO_GMAIL_PROXY_URL` and `EIDO_SIMPLEFIN_PROXY_URL` are set by the stack when a read connector is configured (`infra/connectors.md`, "How the stack sets it"), `EIDO_LLAMA_SMALL_PORT` is set only when `EIDO_LLAMA_SMALL_MODEL` names a small model, `EIDO_PARSER_SOCKET` is set only by the split plane, `EIDO_ON_DEVICE_SOCKET` is set only by the split plane with the session bridge (the helper's inference socket, `infra/plane-split.md`, "On-device model"), and `EIDO_CORE_ROLE_PUBLIC_KEY` is not set by the stack.

Secrets never go in it: tokens and passwords live in the gate's vault. `infra/stack/settings.ts` is the typed store (`readStackSettings`, `getStackSetting`, `writeStackSetting`, `validateSettings`).

The guided setup writes a few of these keys too (`POST /setup/settings` on the supervisor, `infra/stack/setup-routes.ts`): only the ones a step in `packages/schemas/src/setup/features` declares, and where the step fixes the value, only that value. It starts again the running parts that read the key, on the build they have. When eido does not start with the new value, the setting goes back to what it was, eido starts with that, and the doctor says so for a day. What is being tried is in `run/setting-trying`, so a try that a power cut ends goes back at the next start. What the owner did about each step, and the last 20 repairs, are in `setup.json` beside `stack.env` (mode 0600). A `setup.json` that cannot be read is moved aside, and steps a check can prove are noticed again.

### Doctor

`pnpm stack:doctor` says how many problems there are and whether one stops eido. For each problem it says what is wrong, what that means, and one next step: a command to paste, or where to press. It ends with `Next: <step>`. It exits 1 only when something stops eido.

```bash
pnpm stack:doctor               # changes nothing
pnpm stack:doctor --fix         # runs the repairs its problems name (infra/stack/repairs.ts), then looks again
pnpm stack:doctor --details     # adds what was seen, with paths and codes, and lists what is fine
pnpm stack:doctor --json        # the same for programs
pnpm stack:doctor --no-serve    # leaves Tailscale and eido's address out
```

The words are the features' own (`packages/schemas/src/setup/features`), so the terminal and the app say the same. A check answers with an id and a code; the words, the level and the fix belong to the declaration. The checks of this Mac are in `infra/stack/facts/`, one module for each area, and work with nothing running: Node, the installed parts, disk space, FileVault, ports, processes, the login agent, Tailscale and its key, the serve routes and Funnel, the keychain, the model and its server, the three helpers, Proton Bridge, the backup, the relay for Claude, the short address, the extra web sign-in, and updates. When the gate runs, the doctor also asks it over the control socket (`GET /health/facts`) what it and core know, such as whether each connection works.

Every command a check runs is stopped after 4 seconds, so a `tailscale` or `launchctl` that hangs costs one check and never the doctor. Before a start only the checks a start needs run, and one that cannot be made stops the start. The supervisor's look for the app skips whatever could put a dialog on the Mac's screen. A helper counts as older than eido when the hash its installer recorded beside the binary (`<binary>.source`) is not the hash of the sources here.

`mac.parts` says `out-of-date` when `pnpm-lock.yaml` is not the one last installed, and `updates.version` says `not-running` when the checkout is at another commit than the one the stack recorded when it started (`run/running-commit`).

### Windows and Linux

Setup, doctor, settings and `stack:gate` run on Windows and Linux too. The stack dir is `%LOCALAPPDATA%\eido-dev` (logs in `logs\`) on Windows and the XDG data dir on Linux; the gate's sockets are named pipes on Windows. There is no keychain off macOS: setup sets the development file vault (`EIDO_DEV_VAULT=1` and `EIDO_GATE_VAULT_FILE`), and the doctor notes that there is no production vault there (ADR 0013). Windows has no mode bits, so the 0600 check on `stack.env` is skipped there, and the doctor notes that too. Starting, checking and stopping the stack on Windows (`pnpm stack:prod --background`, `pnpm stack:status`, `pnpm stack:stop`) is implemented and unit-tested: the process-control adapter stops with `taskkill`, `stack:stop` confirms through `netstat`, and the `@eido/infra` tests run on `windows-latest`. The `windows-stack` workflow (`.github/workflows/windows-stack.yml`, not a required check) runs it on a `windows-latest` runner: `pnpm stack:setup`, then `pnpm stack:prod --no-serve --background`, `pnpm stack:status` (gate, core and web running, health answering, and `netstat -ano -p TCP` showing a listener on 3000, 8791 and 8789), `pnpm stack:stop`, then no listener on those ports and `pnpm stack:status` exiting 1 with all three not started by the stack. The runner has no Tailscale, so the run is backends only (`--no-serve`), and no model, so inference is off; Gmail is left unset because core's document parser sandbox is unsupported on Windows. What the run does not show: the serve routes and the tailnet URL, a doctor that exits 0 (Tailscale, a downloaded model and a running llama-server), and any inference. Those need Tailscale installed (`tailscale.exe` on `PATH`), the model downloaded and `pnpm stack:doctor` exiting 0, on a real Windows machine; #813 stays open for them. On Windows `stack:stop` ends each service with `taskkill` and, when it is still running after the 10 s wait, force-kills it (`did not stop on SIGTERM; killed`); there is no graceful shutdown there. Starting the stack at login on Windows is not supported (ADR 0013).

The WebAuthn origin is `https://<host>:8443`. The gate accepts an origin with a port once #375 lands; until then set `EIDO_WEBAUTHN_ORIGIN=https://<host>` to start it.

## The relay for Claude (ADR 0018)

The relay is `packages/relay`: a program of its own, in its own VM, installed and updated from this checkout and left alone by updates in the app. `infra/assistant-relay/` adds eido to it ([README](assistant-relay/README.md)); `pnpm relay:update` updates it.

## `tailscale serve` routes (ADR 0004)

Eido is served on its own HTTPS port, 8443, at `https://<host>.ts.net:8443`: `/` to Next on `127.0.0.1:3000`, `/api/core` to core on `127.0.0.1:8789` (core's default; 8787 belongs to another app on the host), `/api/gate` to the gate's phone listener on `127.0.0.1:8791`. Routes on other ports belong to other apps and are never read for problems or changed.

```bash
pnpm --filter @eido/infra serve-routes plan     # print the tailscale commands; changes nothing
pnpm --filter @eido/infra serve-routes check    # exactly the three routes on 8443, funnel off for it
pnpm --filter @eido/infra serve-routes apply    # add the three routes with --bg, then check
pnpm --filter @eido/infra serve-routes private  # turn Funnel off for eido's port, then apply
pnpm --filter @eido/infra serve-routes measure  # with the backends stopped: what path and Host each receives
```

Each command takes `--port`, `--web-port`, `--core-port` and `--gate-port` to override what `stack.env` says. When `stack.env` is damaged and no longer says a port, that port has to be given.

### Open Eido as `eido` (#1373)

`https://eido.<tailnet>.ts.net`, or just `eido` in the address bar, redirects to the address above, so there is no port to remember. macOS only.

```bash
brew install tailscale && brew unlink tailscale   # unlink: its `tailscale` command must not hide the Tailscale app's
pnpm stack:shortcut install                       # asks you to approve the new device in the browser
pnpm stack:shortcut status
pnpm stack:shortcut remove
```

It is a second Tailscale device on the Mac, run by the LaunchAgent `com.eido.shortcut` with its state in `~/Library/Application Support/eido-shortcut`. It only answers a redirect: the origin, the passkeys and the three routes on 8443 do not change. Install checks that no loopback service can be reached through it, and stops it if one can. Its key expires like any device's unless you choose "Disable key expiry" for `eido` in the Tailscale admin console; `status` shows the date.

After `brew upgrade tailscale`, run `install` again: it restarts the device on the new version, and refuses if the upgrade linked the command.

## Backup (#30)

A nightly encrypted, versioned [restic](https://restic.net) backup of both SQLite files and the blob store to a local drive. restic is a binary you install (`brew install restic`); nothing here adds it as a dependency. The step-by-step restore drill is `infra/backup-restore.md`.

```bash
node --disable-warning=ExperimentalWarning infra/backup/bin.ts run      # what the LaunchAgent runs
node --disable-warning=ExperimentalWarning infra/backup/bin.ts check    # exit 1 if the newest snapshot is over 36 hours old, or the drive is absent
node --disable-warning=ExperimentalWarning infra/backup/bin.ts restore <new-empty-dir> [--snapshot <id>]
node --disable-warning=ExperimentalWarning infra/backup/bin.ts verify <restored-dir>
node --disable-warning=ExperimentalWarning infra/backup/bin.ts plist    # prints the LaunchAgent; installs nothing
```

(`pnpm --filter @eido/infra backup <command>` runs the same entry point.)

What a run does, in order: checks the drive is mounted and holds an initialised repository (it never creates one and never writes anywhere else); takes a consistent copy of `eido-data.db` and `eido-control.db` into a staging directory with `VACUUM INTO` (one read transaction over the WAL, so the live databases keep running) and runs `PRAGMA integrity_check` on each copy; has restic back up the copies and `blobs/`; applies retention and prunes; removes the staging copies; writes the time to `~/Library/Logs/eido/backup-last-success`. Any failure logs one `ERROR` line, exits 1 and leaves the old timestamp alone.

Paths come from one place: `infra/backup/config.ts` reads the data directories from the stack config (`infra/stack/config.ts`), so `EIDO_DATA_DIR`, `EIDO_GATE_DATA_DIR` and `EIDO_STACK_DIR` move the backup with the stack. The blob store is `<EIDO_DATA_DIR>/blobs`. The two backup-only settings are `EIDO_BACKUP_REPO` (required: an absolute path on the backup drive, for example `/Volumes/EidoBackup/restic`) and `EIDO_BACKUP_LOG_DIR` (default `~/Library/Logs/eido`).

### One-time setup

1. Create the passphrase in the login Keychain and keep an offline copy (a password manager or paper in a safe place; without it the backups cannot be read):

   ```bash
   security add-generic-password -s eido-backup -a restic -w     # prompts for the passphrase
   ```

2. Initialise the repository on the drive:

   ```bash
   export EIDO_BACKUP_REPO=/Volumes/EidoBackup/restic
   RESTIC_REPOSITORY="$EIDO_BACKUP_REPO" \
   RESTIC_PASSWORD_COMMAND='/usr/bin/security find-generic-password -s eido-backup -a restic -w' \
   restic init
   ```

3. Render, check and load the LaunchAgent (this is the owner's step; the repo never loads it):

   ```bash
   node --disable-warning=ExperimentalWarning infra/backup/bin.ts plist > ~/Library/LaunchAgents/com.eido.backup.plist
   plutil -lint ~/Library/LaunchAgents/com.eido.backup.plist
   launchctl bootout gui/$(id -u)/com.eido.backup         # only when it was loaded before: launchd loads a label once
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.eido.backup.plist
   launchctl kickstart gui/$(id -u)/com.eido.backup      # run once now instead of waiting for 03:15
   tail ~/Library/Logs/eido/backup.log
   ```

   The agent runs at 03:15 every night (a Mac that is asleep runs it on wake). The plist holds the repository path, the data-path overrides you had set when you rendered it, and `PATH`; never the passphrase. Re-render it after moving the repo or changing Node.

   restic reads the passphrase from the Keychain through `RESTIC_PASSWORD_COMMAND`. A LaunchAgent can read a login-keychain item only while the login keychain is unlocked, which it is after you log in. To use `RESTIC_PASSWORD` or `RESTIC_PASSWORD_FILE` instead, set it in your shell; the job never overrides one that is set.

### Retention

`restic forget --prune` runs after each backup over Eido's snapshots only (host `eido`, tag `eido-nightly`): the last 7 daily, 4 weekly and 6 monthly snapshots are kept. The numbers are `RETENTION` in `infra/backup/config.ts`.

### Not backed up

- Keychain items: Google tokens, the Bridge password, the backup passphrase. After a restore, re-authorize Google and re-run Bridge login. Keep the passphrase's offline copy.
- Model weights: re-fetched by the pin in `infra/model.lock` (#29).
- The control-state anchor (ADR 0005) lives in the Keychain, so it is not in the snapshot. A restored `eido-control.db` without its matching anchor is refused by the gate until supervised recovery, per ADR 0005.
- The research compartment, cloud or off-site copies, and SQLCipher database encryption are out of scope.

### Failure signals

A failed run logs `ERROR run: ...` to `~/Library/Logs/eido/backup.log` and exits 1. `backup check` exits 1 when the drive is absent, the repository has no snapshot, or the newest is over 36 hours old, so it is safe to wire into anything that watches exit codes. Showing a failure beyond the log and `check` (for example on the Today page) is an open question in #30; no UI is built for it here.

## Audit review for the dogfood week (#1094)

A read-only command for the review in #41: it answers whether the audit log, the executed writes and the Gmail mark-reads of the week hold up. It prints counts, categories, reason codes and times only. It never prints a subject, address, message id, payload or free-text reason.

```bash
pnpm --filter @eido/infra audit-review <control-db> <data-db> [--json]
```

Run it on **copies**: a restore into a scratch directory (`infra/backup-restore.md`) gives restored `eido-control.db` and `eido-data.db` files to point it at; remove the scratch directory afterwards, since it holds plaintext copies. Both files are opened read-only and the command never creates a missing file, so a live database is not changed either, but a copy keeps a review from competing with the running gate.

| Check | What it reports                                                                                                                                                                                                                                                                                                                                                                                                           | Fails the run |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| 1     | The audit chain verifies from genesis (the same verifier the backup runs).                                                                                                                                                                                                                                                                                                                                                | yes           |
| 2     | Every executed write was let go as its kind has to be (ADR 0023): with the owner's passkey, with their tap where a tap is enough, or without asking where a rule may let it, an email then with the gate's record of that rule and anything else with an inverse (a Things change may have none). Each also has an `execute` audit row and belongs to no rejected or forbidden intent. Rule failures are counted by code. | yes           |
| 3     | Executed writes whose payload hash differs where it was recorded: the stored payload, the hash the owner signed or tapped, or the audit transitions.                                                                                                                                                                                                                                                                      | yes           |
| 4     | Intents by tier and state, rejections by reason code, edited, executed, failed and undone counts.                                                                                                                                                                                                                                                                                                                         | no            |
| 5     | Approvals per UTC day and the largest burst inside 60 seconds, by passkey or tap (a batch counts once).                                                                                                                                                                                                                                                                                                                   | no            |
| 6     | Connectors whose breaker is open now, and connectors the gate disabled (by audit action).                                                                                                                                                                                                                                                                                                                                 | no            |
| 7     | Every Gmail mark-read has an Activity row (its `execute` audit row), an undone or available undo, and its messages are still in the index.                                                                                                                                                                                                                                                                                | yes           |

Exit codes: `0` when checks 1, 2, 3 and 7 pass, `1` when one fails (the output names it), `2` for a usage error or a database that is missing or unreadable.

What the databases do not store is printed as `UNAVAILABLE` with the reason, and does not change the exit code. They are not guessed at:

- Breaker opens over the week: the gate keeps each connector's current health, not a record of its opens. Check 6 shows the breakers open now and the gate's `connector.disabled_*` audit rows.
- Truncation flags and token-budget refusals: neither is written to either database.
- Marked-read messages still among triage and replies-owed candidates: no store records a message's read state, so a message that dropped out of those lists cannot be told from one that never qualified. Check 7 covers the index (`documents`) only.

Tests (`infra/audit-review/*.test.ts`) run against a synthetic fixture week and seed one fault per check, plus a test that planted personal strings never reach the output and one that the files are unchanged after a run.

## Host checks and llama-server (#29)

`pnpm --filter @eido/infra host check` checks that FileVault is on and Tailscale is running; it only reads. `pnpm --filter @eido/infra llama <verify|launch|check-template|install|status|…>` runs `llama-server` on `127.0.0.1` from the pin in `infra/model.lock`, and refuses to start when the binary or model does not match it. The runbook, with the recorded results and how to update the pin, is `infra/llama-server.md`.

## Proton Bridge LaunchAgent (#68)

Eido reads and drafts Proton mail through Proton Bridge's local IMAP and SMTP. launchd keeps Bridge running in CLI mode with no window as the job `com.eido.proton-bridge` in the `gui/<uid>` domain: `KeepAlive` true, `ThrottleInterval` 10 s, `ProcessType` Standard, logs in `~/Library/Logs/eido/proton-bridge.{out,err}.log`. The plist holds no password, port or environment.

```bash
pnpm --filter @eido/infra bridge plan       # print the plist and the launchctl command; changes nothing
pnpm --filter @eido/infra bridge install    # write ~/Library/LaunchAgents/com.eido.proton-bridge.plist and bootstrap it
pnpm --filter @eido/infra bridge status     # state, pid, runs, last exit; exit 1 unless running
pnpm --filter @eido/infra bridge trust      # remember the running Bridge's certificate, then start eido again
pnpm --filter @eido/infra bridge health     # read the IMAP and SMTP greetings; exit 1 on any failure
pnpm --filter @eido/infra bridge uninstall  # bootout, then remove the plist
```

`install` and `plan` take `--bridge PATH` when Bridge is not at `/Applications/Proton Mail Bridge.app/Contents/MacOS/bridge`. Bridge's own "start at login" setting writes a second LaunchAgent (`Proton Mail Bridge.plist`); turn it off in Bridge's settings, or two Bridges fight over the ports.

### First run

The app walks through these steps under Proton Mail; this is the same in the terminal. The commands read `stack.env`, and a variable set in your environment wins.

1. Install Bridge from Proton's official release. Run `bridge --help` and confirm `--cli` and `--noninteractive` exist in this version.
2. Log in once, interactively, before `install`: run `bridge --cli`, then `login` and follow the prompts, including two-factor. Run `info` to read the Bridge-generated IMAP and SMTP username and password, and the ports. Quit with `exit`. (Do not run this while the job is loaded: one Bridge at a time.)
3. Run `pnpm --filter @eido/infra bridge install`. `connect` needs Bridge running; the gate pins `proton-mail` and `proton-calendar` the first time each is connected.
4. Store the Bridge password in the vault with `pnpm stack:gate connect proton-mail` and `connect proton-calendar` (`infra/connectors.md`). It never goes in the plist, the repo, a script, a log or a command line.
5. Set the gate's variables (no password among them): `EIDO_BRIDGE_HOST=127.0.0.1` (Bridge's fixed host), `EIDO_BRIDGE_IMAP_PORT` and `EIDO_BRIDGE_SMTP_PORT` from `info`, `EIDO_BRIDGE_USERNAME`, and the certificate pin from the next section. Core's `EIDO_PROTON_USERNAME` is the same address. Defaults are 1143 and 1025, but Bridge takes the next free port, so read them from `info` and never assume them.
   Set `EIDO_PROTON_CALENDAR_OWNER_ADDRESS` (or `EIDO_OWNER_ADDRESS`) to the address calendar invitations go to. Without it the gate offers no calendar writer and refuses calendar writes.
6. Run `pnpm --filter @eido/infra bridge health`. It reads the greeting on both ports without sending a credential. It expects STARTTLS (Bridge's default); with implicit TLS switched on it reports an unexpected greeting.

### Certificate pin

Bridge's certificate is self-signed. `pnpm --filter @eido/infra bridge trust` reads it from the Bridge that runs on this Mac (a STARTTLS greeting; nothing is signed in to), keeps the public certificate as `bridge-cert.pem` in the stack dir, writes the pin and the host to `stack.env` and starts eido again. Before and after it reads the certificate it has macOS check the program on Bridge's IMAP port (`codesign` on the process id): signed by Proton's team at Apple, and Bridge itself. It changes nothing when that does not hold, and it refuses in split mode, where the plane's gate has its own copy. When another certificate was trusted before, it says so, and that eido then deletes the stored Bridge password: enter it again in the app, or with step 4 above.

By hand: export it from Bridge's settings ("Export TLS certificates") or with `cert export` in `bridge --cli`. Keep only the public certificate in a gate-owned file, never Bridge's exported private key. Compute the digest with `openssl x509 -in bridge-cert.pem -outform DER | shasum -a 256` and set `EIDO_BRIDGE_CERT_PATH` and `EIDO_BRIDGE_CERT_SHA256` (ADR 0003). Bridge regenerates the certificate when it is within 31 days of expiry and may after an upgrade: run `bridge trust` again, or re-export, recompute and restart the gate. The gate refuses a certificate that does not match the pin.

### Capture the Authentication-Results header (#468)

Core lets a verdict vouch for a sender only from the topmost `Authentication-Results` header, and only when its authserv-id matches `TRUSTED_AUTHSERV_IDS` in `packages/core/src/connectors/mail/auth-results.ts`. The host that took the mail in, by the first `Received` header with a `from`, has to match it too. That list is a guess until it is checked against mail served by a real Bridge (#197). Mail with no trusted verdict starts no routine (ADR 0028), but for mail between two Proton accounts, which has no such header. This is the owner's check, on the Mac, with the Bridge job loaded and logged in. Record the findings in #812 (Proton Bridge section); #468 moved there.

1. Pick one message in INBOX that came from outside Proton and that you do not mind reading in your terminal. If you can, pick a second one that failed or lacked SPF or DKIM.
2. Open a STARTTLS session to Bridge's IMAP port (`EIDO_BRIDGE_IMAP_PORT`, from `info`). `-quiet` keeps the session readable; it does not check the certificate, which is acceptable only because the host is `127.0.0.1`:

   ```bash
   openssl s_client -starttls imap -connect 127.0.0.1:<EIDO_BRIDGE_IMAP_PORT> -quiet
   ```

3. Type these lines, one at a time. The Bridge username and password come from `info` in `bridge --cli`. They are typed into the session, so they are not in the process list or shell history, but they stay in the terminal's scrollback: clear it when you are done. `<n>` is the message's sequence number in INBOX.

   ```text
   a1 LOGIN <bridge username> <bridge password>
   a2 SELECT INBOX
   a3 FETCH <n> (BODY.PEEK[HEADER.FIELDS (AUTHENTICATION-RESULTS RECEIVED)])
   a4 LOGOUT
   ```

   `BODY.PEEK` leaves the message unread. The fetch asks for the `Authentication-Results` and `Received` lines only, in message order, so the first one printed is the topmost.

4. From the output, write down only:
   - how many `Authentication-Results` headers there are, and which one is first;
   - the domain of the host after `by` in the first `Received` header that has a `from`;
   - the authserv-id, the first token of the first header's value, and whether it ends in `protonmail.ch` or `proton.me`;
   - the method results, for example `spf=pass`, `dkim=pass`, `dmarc=pass`, and the names of the properties after them (`header.from`, `header.d`, `smtp.mailfrom`), without their values.

   If Bridge serves no `Authentication-Results` header at all, that is the finding.

5. Before pasting anything, redact every email address, everything else in the `Received` lines, and every `header.*` or `smtp.*` property (`header.from=`, `header.d=`, `smtp.mailfrom=` and the like). Paste no message content, subject, or recipient. Never paste the Bridge username or password.
6. Open one pull request that updates `TRUSTED_AUTHSERV_IDS` and its comment to what the capture showed, and adds a test with a header of that shape, with the authserv-id's hostname replaced by a synthetic one such as `mx.example.invalid`.

### Upgrades

Record the Bridge version you tested (`bridge --version`) in the PR or runbook notes. Bridge's launcher auto-updates itself, which changes the tested version under you: record whether auto-update is left on. After an upgrade, `bridge status`, re-read the ports from `info`, re-export the certificate, then `bridge health`.

### Security notes

- Bridge listens on `127.0.0.1` only. Check with `lsof -nP -iTCP -sTCP:LISTEN | grep -i bridge`, and confirm from another tailnet device that the ports do not answer. Do not route them through `tailscale serve`.
- Bridge keeps the Proton refresh token and mailbox password in the owner's login keychain (entry `bridge-v3`). The data-plane user (#70) must not be able to read that keychain; check this once that user exists.

### Reboot

A LaunchAgent starts at login, not at boot. With FileVault on, after a power loss nothing in the user session, Bridge included, starts until someone logs in (see #29).

### Not verified by the tests

The tests cover plist generation, launchctl arguments, the health check and the command flow with an injected runner. A real install, `kill -9` recovery time, an hour with the screen asleep, the login steps, loopback and tailnet reachability and the keychain note are owner steps on the Mac.
