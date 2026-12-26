# Gate and data-plane split on the Mac (#70)

The gate and the data plane (core) run as two hidden macOS users, each under its own LaunchDaemon. A third hidden user runs the document parser broker, which core reaches over a socket only core may open (#818). A sandbox profile and a per-user pf anchor fence the data plane's and the parser's network, and a second anchor limits the gate user to the hosts the reviewed connector manifests name (#471). This runbook covers creating the split, checking it, updating it and removing it. Only the owner runs these commands; agents never run them.

`node --import ./infra/ts-hooks.ts infra/host/bin.ts plane plan` reads the host as you (dscl, `stack.env`, `tailscale status`) and prints a `/bin/sh` script. It changes nothing. You read the script, then run it with `sudo sh`. `plane remove` works the same way.

## What it creates

| Item                                    | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gate user and group                     | `_eidogate`, uid and gid 451 (`--first-id` moves every id)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Data-plane user and group               | `_eidodata`, uid and gid 452                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Socket group                            | `_eidoipc`, gid 453, members `_eidogate` and `_eidodata`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Parser user and group                   | `_eidoparse`, uid and gid 454, home `/Library/Application Support/Eido/home/parser` (0700). Not in `_eidoipc`, so the gate's sockets and both planes' data stay closed to it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Parser scratch                          | `/Library/Application Support/Eido/parser`, `_eidoparse`, 0700 (`EIDO_PARSER_SCRATCH_DIR`): documents in flight only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Parser socket                           | `/Library/Application Support/Eido/parser-run`, `_eidoparse:_eidodata`, 0750. `parser.sock` takes the directory's group and the broker makes it 0660, so only `_eidodata` (core) can connect. The path goes to the broker and to core as `EIDO_PARSER_SOCKET`.                                                                                                                                                                                                                                                                                                                                                                                                      |
| Gate data (`eido-control.db`)           | `/Library/Application Support/Eido/gate`, `_eidogate`, 0700                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Data-plane data (`eido-data.db`, blobs) | `/Library/Application Support/Eido/data`, `_eidodata`, 0700                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Sockets                                 | `/Library/Application Support/Eido/run`, `_eidogate:_eidoipc`, 0750. The data-plane socket is 0660 and the control socket 0600 (ADR 0003), so only the gate's data-plane socket is open to `_eidodata`.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Gate keychain                           | `/Library/Application Support/Eido/home/gate/Library/Keychains/eido/eido.keychain-db`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| App copy                                | `/Library/Application Support/Eido/app`, `root:wheel`, not writable by either user. The copy leaves out `infra/secrets`, `.env*` files (except `.env.example`), `eval-local` and `*.db` files. The gate launcher `gate-launcher.zsh` is left out of the copy, so `--delete` never removes it; it is rewritten after the copy (any file or link at that path removed first), `root:wheel` 0555.                                                                                                                                                                                                                                                                      |
| Sandbox profiles                        | `/Library/Application Support/Eido/policy/core.sb` (core) and `parser.sb` (the broker and its parse children: no network but binding `parser.sock`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| pf anchor                               | `com.apple/eido.plane`, from `/Library/Application Support/Eido/policy/eido-plane.pf`: the `_eidodata` rules, then a block of every TCP and UDP packet for the `_eidoparse` uid. `/etc/pf.conf` is not edited.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Gate egress anchor                      | `com.apple/eido.egress`, from `/Library/Application Support/Eido/policy/eido-egress.pf`, with the host list `eido-egress.hosts`. See `infra/llama-server.md`, "Outbound allowlist".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Daemons                                 | `com.eido.plane.pf` (root, reloads the anchor every 5 minutes), `com.eido.plane.egress` (root, adds the hosts' addresses to the egress table every 5 minutes), `com.eido.plane.gate` (root, runs only the gate launcher, which drops to `_eidogate` before it starts the gate), `com.eido.plane.parser` (`_eidoparse`, under `sandbox-exec -f parser.sb`, with the no-network preload), `com.eido.plane.core` (`_eidodata`, under `sandbox-exec -f core.sb`)                                                                                                                                                                                                        |
| Logs                                    | `/Library/Logs/Eido/{gate,data,parser,pf}` (the egress job logs to `pf/egress.err.log`). `gate` is `root:admin` 0750: launchd opens the gate's logs as root, and the gate writes them only through the descriptors launchd hands it. Apply removes anything there that is not a plain file with one link, and makes the log files `root:admin` 0640.                                                                                                                                                                                                                                                                                                                |
| Supervisor socket                       | ACL entries give `_eidogate` search on your home down to `run/supervisor/` in your stack dir, and read and write on `supervisor.sock` through an entry inherited only in that directory. The rest of `run/` stays closed to it. `_eidodata` gets none.                                                                                                                                                                                                                                                                                                                                                                                                              |
| Session bridge (opt in)                 | `<Eido dir>/bridge` (`root:wheel` 0755) holds root-owned copies of `eido-helper` and the file helper. `~/Library/LaunchAgents/com.eido.plane.bridge.plist` runs `eido-helper --bridge` in your login session (Aqua only) with a minimal environment and no secrets. Its socket is `bridge.sock` in `run/session-bridge/` of your stack dir (you, 0700); ACL entries give `_eidogate` search on your home down to that directory and read and write on the socket through an entry inherited only there. `_eidodata`, `_eidoparse` and `_eidoipc` get none. The gate daemon gets `EIDO_SESSION_BRIDGE_SOCKET` (the socket) and `EIDO_SESSION_BRIDGE_UID` (your uid). |
| Inference socket (with the bridge)      | `inference/on-device.sock` in `run/inference/` of your stack dir (you, 0700), a second directory beside the bridge's. The same agent serves it (`--inference-socket <path> --inference-peer-user _eidodata`). ACL entries give `_eidodata` search on your home down to the directory and read and write on the socket through an entry inherited only there. `_eidogate`, `_eidoparse` and `_eidoipc` get none, and the gate's bridge directory still admits `_eidogate` only. Core gets `EIDO_ON_DEVICE_SOCKET` (the socket); its sandbox profile admits that one Unix socket path.                                                                                |
| Messages reader (opt in)                | `<Eido dir>/messages-reader` (`root:wheel` 0755) holds a root-owned copy of `eido-messages-reader`. `~/Library/LaunchAgents/com.eido.messages.reader.plist` runs it in your login session with `--socket <socket> --gate-uid <_eidogate uid>`. Its socket is `reader.sock` in `run/messages-reader/` of your stack dir (you, 0700); ACL entries give `_eidogate` search down to that directory and read and write on the socket through an entry inherited only there. The gate daemon gets `EIDO_MESSAGES_READER_SOCKET` and `EIDO_MESSAGES_READER_UID` (your uid).                                                                                                |

What core may reach: the gate's data-plane socket, the parser's socket, `127.0.0.1` on the gate's egress proxy port (`EIDO_GATE_EGRESS_PORT`, default 8792, or `--egress-port`) and on the llama-server port (`EIDO_LLAMA_PORT`), with a small model also on its port (`EIDO_LLAMA_SMALL_PORT`, default 8082, only while `EIDO_LLAMA_SMALL_MODEL` is set), inbound connections on its own port, and, with the session bridge, the helper's inference socket (a Unix socket, one path-literal line in `core.sb`; pf filters TCP and UDP only, so it is not involved). The sandbox denies all other network, DNS included, and denies reads of the gate's data dir and home. pf blocks every new outbound TCP connection and all UDP from `_eidodata`, except to those loopback ports.

What the parser may reach: nothing. `parser.sb` denies all network, DNS included, and allows only binding and accepting on `parser.sock`. pf blocks every TCP and UDP packet of `_eidoparse`, loopback included, so a parse child cannot reach the egress proxy or llama-server either. The broker starts with `--import ./src/parsers/no-network.ts`, as its test does.

## Before you start

- Node must live outside `/Users`, because neither service user can read your home. Use Homebrew's node (`/opt/homebrew/bin/node`), or pass `--node <path>`.
- Run from your main checkout on an up-to-date `main`. The plan copies it to the app dir.
- `stack.env` needs mode 0600 when it exists. The plan reads `EIDO_TAILNET_HOST`, `EIDO_LLAMA_PORT` and the small model's `EIDO_LLAMA_SMALL_MODEL` and `EIDO_LLAMA_SMALL_PORT` from it, the same way the stack does.
- Your own `com.eido.stack` agent also starts a gate and core under your user, on the same ports. Stop it before you apply (`pnpm stack:stop`, from your main checkout, while `stack.env` still has no `EIDO_STACK_PLANE`), then hand the ports to the plane with [Run web and the supervisor beside the plane](#run-web-and-the-supervisor-beside-the-plane) below.

- To make the session bridge (#827), build the Helper (`apps/helper`) and the file helper (`docs/local-files.md`, `pnpm install:file-helper`, which prints `EIDO_FILE_HELPER_SHA256`), and have your list of approved file roots ready (see "Approved file roots" below). The bridge is opt in: see "Session bridge".

## Create

```sh
cd ~/dev/eido
node --import ./infra/ts-hooks.ts infra/host/bin.ts plane plan > ~/eido-plane.sh
less ~/eido-plane.sh        # every command it will run, as root
sudo sh ~/eido-plane.sh
```

The script holds no password. `grep -i password ~/eido-plane.sh` prints the `dscl . -create ... Password '*'` lines, which mark each account as unable to log in, and the two `find-generic-password` lines of the gate launcher, which only read the unlock item from the System keychain into a pipe. No `-P`, `-p` or `passwd` carries a secret.

If the uids or gids are taken, the plan stops and names the account that holds them. Pass a free `--first-id` (401 to 496).

To make the session bridge in the same run, add the four `--bridge-*` flags to `plane plan` (see "Session bridge"). To read Messages, add `--messages-reader <path>` (see "Messages reader").

Then create the gate keychain and its unlock item with `host keychain set` (see "Set and rotate the gate keychain passphrase" below).

## Gate keychain unlock at start

The gate daemon is a root job (#823, decided in #780). launchd runs `/bin/zsh -f "/Library/Application Support/Eido/app/gate-launcher.zsh"`, a fixed script the plan generates. It is owned by root, mode 0555, in the root-owned app copy, so the gate user cannot change it. It:

1. Sets `ulimit -c 0` and `EIDO_GATE_KEYCHAIN_UNLOCK=stdin`.
2. Reads the generic password with service `com.eido.gate.keychain-unlock` from `/Library/Keychains/System.keychain` with `security find-generic-password -w`, run as root with only `HOME=/var/root` in its environment.
3. Pipes it straight into the gate's stdin. The passphrase is never in a shell variable, an argument, the environment, a file or a log.
4. Drops to `_eidogate` with `chroot -u _eidogate -g _eidogate -G _eidogate,_eidoipc /`, which sets exactly those groups, and execs the gate in the same process. The gate keeps the job's environment and working directory.

Because launchd runs the job as root, it opens `gate.out.log` and `gate.err.log` as root. Their directory is root's and not writable by `_eidogate`, so the gate cannot replace a log with a link to a file root would then append to. `zsh -f` still reads `/etc/zshenv`; that file is root-owned system state, outside anything the gate can write.

If the item is missing or root cannot read it, the launcher writes `eido gate launcher: the System keychain item com.eido.gate.keychain-unlock is missing or unreadable; starting the gate with no passphrase, so it stays locked` to `gate.err.log` and starts the gate with empty stdin. The gate then refuses the empty passphrase and reports itself locked (#822).

The item holds the gate keychain passphrase as plain text, written by `host keychain` below. `security find-generic-password -w` prints data that is not printable as hex, and the gate would get the hex, so the script accepts printable ASCII only.

Live check (owner, after the item is set): CI shows the headless unlock on a runner ("Verify the gate started headless"); a reboot with nobody logged in is the owner's check. After the reboot check that `gate.err.log` has no launcher message and the gate reads a synthetic token.

## Set and rotate the gate keychain passphrase

`host keychain <set|rotate|repair>` prints a zsh script and changes nothing (#824). Read it, then run it with `sudo zsh -f`. Run the generator as yourself: it takes the paths from the plane layout and refuses root.

```sh
cd ~/dev/eido
node --import ./infra/ts-hooks.ts infra/host/bin.ts keychain set > ~/eido-keychain.zsh
less ~/eido-keychain.zsh
sudo zsh -f ~/eido-keychain.zsh
rm ~/eido-keychain.zsh
```

The script asks for the passphrase at its own hidden prompt, `New gate keychain passphrase:` (repair: `Gate keychain passphrase (from your password manager):`), then `Type it again:`. It hands the passphrase to `security` on stdin only, so it is never in an argument, the environment, the shell history or a file. Save it in your password manager first. It must be 1 to 256 printable ASCII characters.

- `set`, once, after the plan: checks that the keychain does not exist yet and the item is absent, creates `eido.keychain-db` as `_eidogate`, makes it mode 0600, turns auto-lock off, writes the item `com.eido.gate.keychain-unlock` to the System keychain as root, and restarts the gate (`launchctl kickstart -k system/com.eido.plane.gate`).
- `rotate`: reads the current passphrase from the item, asks for a new one, changes the keychain password first, then the item, then restarts the gate. If the item cannot be written, it changes the keychain password back, so both still hold the old passphrase.
- `repair`: for a lost or stale item. It checks the passphrase you type against the keychain (a change to the same password, which fails on a wrong one), then writes the item and restarts the gate.

After each run, `/Library/Application Support/Eido/gate/gate.log` gets `keychain_unlocked` when the gate unlocked the keychain, or `keychain_unlock_failed` with a reason. Every failure message says what state the run left and what to run next. Recovery for each half-done state, and what it means that root can read the item, are in `infra/keychain-vault.md`, "Gate keychain passphrase". CI runs `keychain set` and the gate unlocks (`plane-live`); `keychain rotate` and a reboot are the owner's.

## Run web and the supervisor beside the plane

With the plane applied, your `com.eido.stack` agent stops running a gate and core and runs only web and the supervisor. Set split mode and reinstall the agent:

```sh
printf 'EIDO_STACK_PLANE=split\n' >> "$HOME/Library/Application Support/eido-dev/stack.env"   # under $EIDO_STACK_DIR if you set it
pnpm stack:install
pnpm stack:status
```

`stack.env` keeps its mode 0600 when you append to it. `stack:install` loads the agent, which starts web with `EIDO_GATE_PHONE_HOST=127.0.0.1` and `EIDO_GATE_PHONE_PORT` set to the gate's phone port, so web talks to `com.eido.plane.gate`. `stack:status` and `stack:doctor` then report `com.eido.plane.gate`, `com.eido.plane.core` and the parser broker `com.eido.plane.parser` from `launchctl print system/<label>`, add the loopback health URL for the gate and core, and name one that is not installed, not loaded or stopped. The broker has no health URL, so its line is the launchd state alone (running with its pid, or stopped with its last exit code); a stopped broker makes core's document parses fail, and doctor fails on it. `stack:stop` stops web and says it leaves the plane's daemons alone; the supervisor lists the daemons but never starts or stops them.

`stack:bootstrap` refuses in split mode: it installs and starts a gate and core under your own account.

## First run: settings, enrolment and connectors

With the plane applied, its keychain created (`host keychain set`) and the daemons loaded (`pnpm stack:status` shows them running):

1. `pnpm stack:setup` writes `stack.env` only. In split mode it creates no keychain, creates no development vault and writes no `EIDO_GATE_KEYCHAIN_PATH`: nothing of the gate's is created or named under your account. It asks for the unset settings, runs `stack:doctor`, and ends with where to get the first code instead of issuing one.
2. `pnpm stack:gate enrol-code` issues the first phone enrolment code from the plane's gate, and you enter it at the first-run page `https://<host>.ts.net:8443/enroll`. The same command is the recovery path for a new or lost phone.
3. `pnpm stack:gate connect <connector>` stores a connector credential in the plane's gate vault (`infra/connectors.md` lists the connectors). `pnpm stack:gate passkeys` lists and revokes the enrolled passkeys.

Each `stack:gate` command prints the line it runs, then runs it:

```sh
/usr/bin/sudo -u _eidogate -- /bin/sh -c 'cd "$1" && shift && exec /usr/bin/env -i "$@"' sh \
  '/Library/Application Support/Eido/app/packages/gate' \
  'EIDO_GATE_DATA_DIR=/Library/Application Support/Eido/gate' \
  'EIDO_GATE_CONTROL_SOCKET=/Library/Application Support/Eido/run/gate-control.sock' \
  'HOME=/Library/Application Support/Eido/home/gate' PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  /bin/node --disable-warning=ExperimentalWarning --import ./src/ts-hooks.ts ./src/enrol-code.ts
```

(`connect` also gets `EIDO_GATE_KEYCHAIN_PATH`, the plane's `home/gate/Library/Keychains/eido/eido.keychain-db`; the node path is the one running `pnpm`.) What that means:

- `sudo` asks for your password in your terminal; there is no `-n`. Run the command as printed yourself if you would rather not have `pnpm` start `sudo`.
- The tool runs as `_eidogate` in the plane's app copy, so it reaches the gate's control socket (which only `_eidogate` can) and the plane's gate directory. Your own gate directory, keychain and home are not touched, and your environment does not reach it: `env -i` rebuilds it from the variables above, the way the gate daemon's is.
- Your account never reads the plane's vault. The gate daemon unlocked the keychain at start (see "Gate keychain unlock at start"); `connect` writes the credential through it as `_eidogate` and the secret prompt is read by the tool on your terminal, not passed in argv or env.
- The node must be readable by `_eidogate`, so outside `/Users`; with a node inside `/Users` the command stops and says so. Run `pnpm` with the node you gave `--node` when you applied the plane.
- It needs `EIDO_STACK_PLANE=split` in `stack.env` and your login name in `USER`, because the plane's layout is derived from the owner.

## Verify

1. Users and groups:

   ```sh
   id _eidogate; id _eidodata; id _eidoparse
   dscl . -read /Groups/_eidoipc GroupMembership
   ```

   `_eidogate` and `_eidodata` are in `_eidoipc`, none of the three is in `admin`, and the members are exactly `_eidogate _eidodata`. `id _eidoparse` lists only the group `_eidoparse`.

2. Ownership and modes:

   ```sh
   sudo ls -le "/Library/Application Support/Eido" "/Library/Application Support/Eido/run"
   sudo ls -l "/Library/Application Support/Eido/gate" "/Library/Application Support/Eido/data"
   ```

   `gate` is `_eidogate` 0700 and `data` is `_eidodata` 0700. `gate-data-plane.sock` is `srw-rw----` `_eidogate _eidoipc`. `gate-control.sock` is `srw-------`.

   Then the parser: `sudo ls -le "/Library/Application Support/Eido/parser-run"` shows `parser.sock` as `srw-rw----` `_eidoparse _eidodata` and no ACL entry. `parser` and `home/parser` are `_eidoparse` 0700.

3. Supervisor socket ACL: `ls -le ~/Library/"Application Support"/eido-dev/run/supervisor/supervisor.sock` (or `$EIDO_STACK_DIR/run/supervisor`) shows `user:_eidogate allow read,write` and no entry for `_eidodata`. `ls -lde ~/Library/"Application Support"/eido-dev/run` shows no `_eidogate` entry with `file_inherit`, and `sudo -u _eidogate ls ~/Library/"Application Support"/eido-dev/run` is refused.

   With the session bridge: `ls -lde ~/Library/"Application Support"/eido-dev/run/session-bridge` shows `user:_eidogate allow search` and one `user:_eidogate allow read,write,file_inherit,only_inherit`, and no entry for `_eidodata`, `_eidoparse` or `_eidoipc`. `ls -le` of `bridge.sock` inside it shows `user:_eidogate allow read,write`. `launchctl print gui/$(id -u)/com.eido.plane.bridge | grep state` shows `running`.

4. pf and the profiles:

   ```sh
   sudo pfctl -s info | head -1                          # Status: Enabled
   sudo pfctl -a com.apple/eido.plane -sr                # the block rules for users 452 and 454
   sandbox-exec -f "/Library/Application Support/Eido/policy/core.sb" /usr/bin/true && echo parses
   sandbox-exec -f "/Library/Application Support/Eido/policy/parser.sb" /usr/bin/true && echo parses
   ```

   Then the gate's egress allowlist: the checks in `infra/llama-server.md`, "Outbound allowlist".

5. Daemons under the right users:

   ```sh
   sudo launchctl print system/com.eido.plane.egress | grep -E 'last exit code'   # 0
   sudo launchctl print system/com.eido.plane.gate | grep -E 'state|username'   # username = root: the launcher's job
   sudo launchctl print system/com.eido.plane.parser | grep -E 'state|username'
   sudo launchctl print system/com.eido.plane.core | grep -E 'state|username'
   ps -o user=,command= -U _eidogate,_eidodata,_eidoparse
   ps -o user=,command= -U root | grep gate-launcher   # nothing: the launcher has become the gate
   ```

   The `ps` line for the gate is `_eidogate` running node, not root.

6. Denied actions, as each user:

   ```sh
   sudo -u _eidodata cat "/Library/Application Support/Eido/gate/eido-control.db"      # Permission denied
   sudo -u _eidodata nc -U "/Library/Application Support/Eido/run/gate-control.sock"   # Permission denied
   sudo -u _eidodata touch "/Library/Application Support/Eido/gate/x"                  # Permission denied
   sudo -u _eidogate touch "/Library/Application Support/Eido/data/x"                  # Permission denied
   sudo -u _eidogate nc -U "/Library/Application Support/Eido/parser-run/parser.sock"  # Permission denied
   sudo -u _eidoparse nc -U "/Library/Application Support/Eido/run/gate-data-plane.sock" # Permission denied
   sudo -u _eidoparse cat "/Library/Application Support/Eido/data/eido-data.db"        # Permission denied
   sudo -u _eidogate nc -U "<stack dir>/run/inference/on-device.sock"                  # Permission denied (with the bridge, helper running)
   ```

   Then the same files as their owners, which must work (a refusal above means nothing if these fail too):

   ```sh
   sudo -u _eidogate sh -c 'test -r "/Library/Application Support/Eido/gate/eido-control.db" && test -w "/Library/Application Support/Eido/gate/eido-control.db" && echo gate-rw-ok'
   sudo -u _eidodata sh -c 'test -r "/Library/Application Support/Eido/data/eido-data.db" && test -w "/Library/Application Support/Eido/data/eido-data.db" && echo data-rw-ok'
   ```

   The data user's egress, each layer alone (the script in step 7 runs the full probe set; these are the quick check):

   ```sh
   sudo -u _eidodata /usr/bin/nc -z -G 3 1.1.1.1 443; echo $?        # non-zero: pf alone, with no sandbox
   sudo -u _eidodata /usr/bin/nc -z -G 3 127.0.0.1 <llama port>; echo $?   # 0: the one loopback port pf lets through
   sudo -u _eidodata /usr/bin/sandbox-exec -f "/Library/Application Support/Eido/policy/core.sb" /usr/bin/host example.com; echo $?   # non-zero: only core.sb denies DNS
   sudo -u _eidodata /usr/bin/host example.com; echo $?              # 0: without the sandbox, DNS resolves through mDNSResponder
   ```

7. The live isolation script (`docs/isolation-tests.md`). The stack supervisor must be running, so its socket exists: `--stack-dir` is required, and the script checks the supervisor socket and the run dir files with it. Run it from the app copy, which the gate, data-plane and parser users can all read:

   ```sh
   cd "/Library/Application Support/Eido/app"
   sudo /opt/homebrew/bin/node scripts/check-isolation-live.ts \
     --gate-user _eidogate --data-user _eidodata \
     --intent-socket "/Library/Application Support/Eido/run/gate-data-plane.sock" \
     --control-socket "/Library/Application Support/Eido/run/gate-control.sock" \
     --control-db "/Library/Application Support/Eido/gate/eido-control.db" \
     --gate-keychain "/Library/Application Support/Eido/home/gate/Library/Keychains/eido/eido.keychain-db" \
     --proxy-port <gate egress proxy port> --llama-port <llama-server port> \
     --parser-profile "/Library/Application Support/Eido/policy/parser.sb" \
     --parser-socket "/Library/Application Support/Eido/parser-run/parser.sock" \
     --data-db "/Library/Application Support/Eido/data/eido-data.db" \
     --data-profile "/Library/Application Support/Eido/policy/core.sb" \
     --public-host <a public hostname> --public-ip <a public IPv4 address> \
     --stack-dir "$HOME/Library/Application Support/eido-dev"
   ```

   With `--data-profile` the script runs every data-plane probe as `_eidodata` under `sandbox-exec -f core.sb`, as the data plane runs, except the one that delivers a parse job. DNS goes through mDNSResponder, which per-user pf cannot see, so only `core.sb` denies it: without the flag the `dns` probe reports reached.

   The parser probes do not wrap anything in `parser.sb` by hand. The script reads the installed `parser.sb` as text (`--parser-profile`) and starts a probe broker, the production broker, as `_eidoparse` under that profile on a probe socket next to `parser.sock` in `parser-run`. It then sends one parse job per target from `_eidodata`, and the broker starts the parse child as the daemon does. `--parser-socket` is the daemon's `parser.sock`: the script checks that `_eidodata` can connect to it, and the profile must name it exactly once. `--data-db` is `eido-data.db`: `_eidodata` must be able to open it, and the parse child must not. The data and parser users must be able to read the app copy and Node. Every probe must pass.

8. Reboot, then repeat steps 4, 5 and 7.

## Session bridge

The gate runs as `_eidogate`, outside your login session, so it reaches EventKit, Things and your approved file roots through the session bridge (#827, decided in #781): `eido-helper --bridge`, run by a LaunchAgent as you, serving a Unix socket only the gate may open. The bridge is opt in. `plane plan` with none of the four flags below makes no bridge and leaves `EIDO_SESSION_BRIDGE_SOCKET` unset for the gate; with all four it makes the bridge and sets both variables.

```sh
node --import ./infra/ts-hooks.ts infra/host/bin.ts plane plan \
  --bridge-helper <path to eido-helper> \
  --bridge-file-helper <path to the file helper> \
  --bridge-file-helper-sha256 <EIDO_FILE_HELPER_SHA256> \
  --bridge-file-roots <absolute path of your approved-roots list> > ~/eido-plane.sh
```

The plan stops when a flag is missing, a path is relative or not a file, a file is writable by group or others, or the hash is not 64 lowercase hex digits. `--bridge-file-helper` may be a symbolic link such as `current`: the plan copies it to a real file, which the bridge needs (it refuses a link at the last component with `file_helper_mismatch`), and the script checks the copy against the hash before anything starts. Keep the list at `--bridge-file-roots` yourself: owned by you, mode `600` (see "Approved file roots").

What the script makes, in this order (`<Eido dir>` is `/Library/Application Support/Eido`):

The sudo script uses your account for changes under your home. It creates the supervisor and bridge socket directories, changes their ACLs and the ancestor ACLs, creates the LaunchAgents and bridge log directories, and installs and loads the plist as you. Removal also unloads the agent and cleans up its plist, logs, socket directory and ACLs as you. The helper copies and system daemons are installed as root.

1. `<Eido dir>/bridge`, `root:wheel` 0755, with `eido-helper` and `eido-file-helper` copied in as `root:wheel` 0755, so neither can be replaced from your account or the gate's.
2. The socket directory `run/session-bridge/` in your stack dir, owned by you, 0700, then the ACL entries: `_eidogate` `allow search` on each directory from your home down to it (an entry the supervisor already holds is not added twice), and `_eidogate allow read,write,file_inherit,only_inherit` on the socket directory. The bridge makes a new `0600` socket at every start, so access comes from that inherited entry, never from an ACL on the socket itself. No entry grants write on a directory: the gate refuses a socket, or any directory above it, that another principal can write (`EIDO_SESSION_BRIDGE_UID`, see [the Helper README](../apps/helper/README.md)).
3. The LaunchAgent plist `~/Library/LaunchAgents/com.eido.plane.bridge.plist` (owned by you, 0644). The script lints a temporary plist with `plutil` and moves it into place, then runs `launchctl bootout` and `launchctl bootstrap gui/<your uid>`. It limits loading to the Aqua session, so the bridge starts at login and stops at logout. Its arguments are `<Eido dir>/bridge/eido-helper --bridge --socket <socket> --peer-user _eidogate --inference-socket <inference socket> --inference-peer-user _eidodata --things-scripts <Eido dir>/app/packages/gate/src/internal/things/scripts --file-helper <Eido dir>/bridge/eido-file-helper --file-helper-sha256 <hash> --file-roots <your list>`. Its environment is `PATH=/usr/bin:/bin:/usr/sbin:/sbin` and nothing else. Logs go to `~/Library/Logs/eido-dev/bridge.{out,err}.log`.

The gate daemon starts with both variables, through the gate launcher, which keeps the job's environment.

### On-device model

The same agent serves Apple's on-device model to core (#1069, ADR 0012) on a second socket, `run/inference/on-device.sock` in your stack dir. It is separate from the gate's bridge directory on purpose: that directory admits `_eidogate` and nobody else, this one admits `_eidodata` and nobody else, so neither principal can reach the other's socket.

- The script creates `run/inference/` (you, 0700) with `_eidodata` `allow search` on each directory from your home down to it (an entry already there is not added twice), `search` on the directory itself, and `_eidodata allow read,write,file_inherit,only_inherit`. The helper makes a new `0600` socket at every start, so access comes from the inherited entry. No principal other than you and `_eidodata` has an entry.
- The helper takes `--inference-socket <path> --inference-peer-user _eidodata` together or not at all, and checks the uid of every connection against that user. `plane plan` refuses a socket path of 104 bytes or more, which cannot be bound.
- The core daemon gets `EIDO_ON_DEVICE_SOCKET` set to the socket, and `core.sb` allows that one path. Core reads the variable in `packages/core/src/main.ts`; without a running helper the path does not exist and every request runs on the local llama-server.
- Remove deletes the directory and its ACL entries with the bridge.

Before every EventKit request the gate asks the bridge for its build hash and sends the request only if it equals `EIDO_EVENTKIT_HELPER_SHA256`, the pin of the installed Helper (#964; what it proves is under `status` in [the Helper README](../apps/helper/README.md#operations)). A bridge still running a Helper that was replaced on disk is therefore refused (`unavailable`) until it restarts: `launchctl kickstart -k gui/$(id -u)/com.eido.plane.bridge`, which a second `plane plan` run does too.

The bridge refuses to start while the socket path still accepts connections, so a second `plane plan` run restarts it (`bootout`, then `bootstrap`) rather than starting a second one.
The bridge also refuses to start, with `socket_unsafe` in `bridge.err.log`, when the socket directory is not a real directory (a symbolic link is refused) owned by you with no group or other write bit, or when a stale socket at the path is owned by anyone else. The ACL entry above is not a mode bit, so a correct install passes; a directory someone loosened to `0770` or `0777` does not, and neither does a socket left by another account. On logout or `launchctl bootout` the bridge stops accepting, lets accepted requests finish for up to 15 seconds, then ends any `osascript` or file helper process still running (and its process group) and gives the waiting requests 3 more seconds, so it is gone inside launchd's default 20-second exit timeout and no child outlives it. The plist sets no `ExitTimeOut`. A write that was ended this way answers the gate `timeout`, which the gate records as an unknown outcome.

After the first run, grant EventKit access to the installed binary, in your own session: `"<Eido dir>/bridge/eido-helper" --authorize`. macOS ties the grant to that exact path and binary, so repeat it when the plan installs a changed Helper.

### The file helper's copy directory

The bridge never runs the binary at `--file-helper`; it runs a private copy it makes at start, in the copy directory (#905). The LaunchAgent does not pass `--file-helper-copy-dir`, so the bridge uses its default: your per-user cache directory, `confstr(_CS_DARWIN_USER_CACHE_DIR)`, under `/var/folders`. That is the choice [The file helper's private copy](../apps/helper/README.md#the-file-helpers-private-copy) names as meeting the requirements, and it needs no setup. The requirements, which hold for any directory you pass instead:

- A directory (not a symbolic link) owned by you, with no group or other write bit; every directory above it owned by root or you and writable by no one else unless sticky.
- A local volume that honours ownership and allows exec: not a network volume, not `noexec`, and not an external disk with "Ignore ownership on this volume" set.

A directory that fails them stops the bridge at start with `file_helper_copy_unsafe` or `file_helper_copy_failed`, visible in `bridge.err.log`. If the copy is missing or changed later, file ops answer `unavailable` until the bridge restarts: `launchctl kickstart -k gui/$(id -u)/com.eido.plane.bridge`.

The bridge also keeps an idempotency journal (#911): one small file per EventKit or Things write key, so a retry of a write whose outcome the gate does not know is never run twice, even across a helper restart. The LaunchAgent does not pass `--idempotency-dir`; the default is `eido-idempotency` in the same per-user cache directory, made on first start, subject to the same requirements as the copy directory plus mode `0700` for the journal directory itself. A directory that fails them stops the bridge with `idempotency_journal_unsafe` or `idempotency_journal_failed`. Deleting the directory while the bridge is stopped forgets every key, so do not clear it between a write and its retry. See [Idempotency keys](../apps/helper/README.md#idempotency-keys).

Live checks (owner's host, not run in CI): the socket ACL and that a peer other than `_eidogate` is refused, the bridge starting at login and stopping at logout, and Things, EventKit and file writes working from `_eidogate`.

## Messages reader

The gate reads Messages through `eido-messages-reader` (#1147, ADR 0017), not through the session bridge: chat.db opens only with Full Disk Access, which you grant to that one binary, so the bridge never holds it. The reader is opt in. `plane plan` without `--messages-reader` makes no reader and leaves `EIDO_MESSAGES_READER_SOCKET` and `EIDO_MESSAGES_READER_UID` unset for the gate.

```sh
node --import ./infra/ts-hooks.ts infra/host/bin.ts plane plan \
  --messages-reader <path to eido-messages-reader> > ~/eido-plane.sh
```

The plan stops when the path is relative or not a file, the file is writable by group or others, or the socket path is 104 bytes or longer. The script:

1. Copies the binary to `<Eido dir>/messages-reader/eido-messages-reader` as `root:wheel` 0755, replacing anything there, so neither your account nor the gate's can swap the binary that holds Full Disk Access.
2. Makes `run/messages-reader/` in your stack dir (you, 0700) with the gate's ACL entries, the same shape as the bridge's: `_eidogate allow search` on each directory down to it and `_eidogate allow read,write,file_inherit,only_inherit` on it. `_eidodata`, `_eidoparse` and `_eidoipc` get none.
3. Installs `~/Library/LaunchAgents/com.eido.messages.reader.plist` as you (Aqua only, `PATH` as the only environment, logs in `~/Library/Logs/eido-dev/messages-reader.{out,err}.log`) and loads it with `launchctl bootout` then `bootstrap gui/<your uid>`. The reader admits `_eidogate`'s uid for every operation, and your uid for `status`, `doctor` and `ask_contacts` only.

Then grant Full Disk Access to the installed copy, which is the path macOS ties the grant to: System Settings > Privacy & Security > Full Disk Access, add `<Eido dir>/messages-reader/eido-messages-reader` and enable it, then `launchctl kickstart -k gui/$(id -u)/com.eido.messages.reader`. Repeat it when the plan installs a changed binary.

`pnpm stack:doctor` (split plane, macOS) has a `messages reader` check. It asks the reader's socket for `doctor` as you and prints one of: not installed (a warning), not running, no Full Disk Access (with the step above), schema mismatch (chat.db has a layout the reader does not know, or the reader and this checkout differ), or ok with the row counts of chats, messages, handles and attachments. It never prints an identifier or message text.

Live checks (owner's host, not run in CI): the grant applying to the root-owned copy, the socket ACL admitting `_eidogate` and refusing every other account, and the check reporting counts once access is granted.

## Approved file roots

The session bridge reaches only the file roots the owner approved (#865). The owner keeps the list in a JSON file they own, mode `600`, and the bridge reads it once at start from `--file-roots <absolute path>`; the format is under "Approved file roots" in [apps/helper/README.md](../apps/helper/README.md). Without the flag, or with an empty list, every file op from the gate is refused. The bridge refuses to start on a list that is group or other writable, not owned by the owner, a symbolic link, or malformed. The LaunchAgent that `plane plan` installs passes the flag from `--bridge-file-roots`. After changing the list, restart the bridge: `launchctl kickstart -k gui/$(id -u)/com.eido.plane.bridge`.

To approve a new root, in this order:

1. Get the directory's canonical path. `realpath <dir>` resolves symbolic links, and the path must be spelled in the case it has on disk, because the bridge compares it with the path the OS reports for the opened directory. Get its device and inode with `stat -f '%d %i' <canonical path>`; the list needs both.
2. Add `{"path": "<canonical path>", "dev": "<device>", "ino": "<inode>"}` to the list file, keeping its mode `600`.
3. Restart the bridge, which reads the list only at start: `launchctl kickstart -k gui/$(id -u)/com.eido.plane.bridge`.
4. Approve the folder in the web UI. The gate's request for a root the list does not name is refused with `root_not_approved`.

## Back up

The owner's nightly backup cannot read the plane's data dirs. A root LaunchDaemon, `com.eido.plane.backup`, backs up both from the plane; set it up and restore from it as described under "Split host" in [backup-restore.md](backup-restore.md).

## Update

After pulling a new `main`, or after changing `stack.env`, the egress port (`EIDO_GATE_EGRESS_PORT`), the llama port or the small model, run the plan again and apply it. The script is idempotent: it rewrites the users' attributes, the group members, the modes, the app copy, the profiles, the anchors, the host list and the plists, then restarts the five daemons and records the checkout's commit in the app copy (`.plane-commit`). `pnpm stack:update` exits non-zero until that commit is the checkout's. Without the `--bridge-*` flags it leaves an installed session bridge as it is; with them it reinstalls the helper copies, the plist and the ACL entries and restarts the agent. A connector manifest added or changed on `main` reaches the egress host list only through this step.

```sh
node --import ./infra/ts-hooks.ts infra/host/bin.ts plane plan > ~/eido-plane.sh
sudo sh ~/eido-plane.sh
```

Run it twice and diff `sudo pfctl -a com.apple/eido.plane -sr`, `sudo pfctl -a com.apple/eido.egress -sr`, `id _eidogate`, `id _eidoparse` and `ls -le` (also of the session bridge's directory, with the bridge) between the runs: they match.

## Remove

```sh
node --import ./infra/ts-hooks.ts infra/host/bin.ts plane remove > ~/eido-plane-remove.sh
less ~/eido-plane-remove.sh
sudo sh ~/eido-plane-remove.sh
```

This boots out and deletes the five daemons (core first, then the parser), flushes both anchors, removes the ACL entries, deletes the users and groups that exist, and removes the policy files, the app copy, the run dir and every parser path (home, scratch, socket dir and logs), so nothing of `_eidoparse` is left. It also boots out the session bridge agent and deletes its plist and logs, the helper copies, and the bridge and inference socket directories with their ACL entries, whether or not the bridge was installed; without `plane remove` the bridge stays installed. It keeps the gate's and data plane's data, the gate keychain and the logs. The script ends by printing the `sudo rm -rf` command that deletes them, once you have backed them up. pf stays enabled; `sudo pfctl -d` disables it if nothing else uses it.

To go back to the single-user stack, remove the `EIDO_STACK_PLANE=split` line from `stack.env` and run `pnpm stack:install`.

## What CI proves

`.github/workflows/plane-live.yml` (#1093) builds the plane on a throwaway macOS runner and checks it. It is not a required check: it runs on pull requests that touch `infra/`, `scripts/check-isolation-live.ts`, `scripts/ci-plane-live.ts` or `packages/gate/src/`, on pushes to `main`, weekly and on demand. Each step prints `PASS`, `FAIL`, `SKIP` or `INFO` lines (helper: `scripts/ci-plane-live.ts`) and the job fails on any `FAIL`.

| Step name in the log                                                                 | What it proves                                                                                                                                                                                                                                                                                                                            | Verify step                                                                   |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Verify users and groups                                                              | the three users and four groups exist with the ids `plane plan` picks, `_eidoipc` has exactly `_eidogate _eidodata`, none is in `admin`                                                                                                                                                                                                   | 1                                                                             |
| Verify owners and modes                                                              | owner, group and mode of every directory and policy file the plan creates                                                                                                                                                                                                                                                                 | 2                                                                             |
| Verify the supervisor and inference directory ACLs                                   | the allow entry on the supervisor directory is inheriting and only for the gate user, the ancestors grant `search` only, no ACE for the data or parser user on the supervisor path; the inference directory has one inheriting `_eidodata` entry, `search`, and no ACE for any other user on it or its socket                             | 3                                                                             |
| Verify the pf anchors                                                                | both anchors loaded with the data user's, parser's and gate's uid-scoped rules                                                                                                                                                                                                                                                            | 4; `pfctl -nf` accepts `eido-plane.pf` and `eido-egress.pf` for their anchors |
| Verify the launchd labels                                                            | the five `com.eido.plane.*` plists and labels are loaded                                                                                                                                                                                                                                                                                  | 5                                                                             |
| Verify the parser daemon (#818)                                                      | on the clean start: the parser job runs as `_eidoparse` under `sandbox-exec` with `parser.sb`, preloads `no-network.ts`, the broker process has uid 454, and `parser-run` and `parser.sock` have no ACL                                                                                                                                   | 5                                                                             |
| Idempotency: second apply changes nothing                                            | a snapshot of the tree, owners, modes, policy file hashes, account records, anchor rules, ACLs and launchd labels is the same after a second apply                                                                                                                                                                                        | Update                                                                        |
| Verify the sockets' owners and modes                                                 | the four sockets and the inference socket (stand-in listeners) have the owners and modes the plan prescribes, and the inference directory is 0700                                                                                                                                                                                         | 2                                                                             |
| Denied actions (Verify step 6)                                                       | each of the eight denied cross-user actions is refused with a permission error, and the same action by its owner succeeds (the control). One is the gate user connecting to the inference socket, with `_eidodata` connecting as the control: a wrong ACL fails the control                                                               | 6                                                                             |
| Verify the parser sandbox and the no-network preload (#818)                          | a nested `sandbox-exec -f parser.sb` runs; a name resolves without the profile and not under it; the preload makes `net.connect` throw `NetworkBlockedError` and a connect works without it; `_eidoparse` cannot reach the proxy or llama-server ports, `_eidodata` can (control)                                                         | 6                                                                             |
| Egress allowlist as the gate user (#471)                                             | the anchor's rules, a filled table, the egress job's `last exit code = 0`, no "was not added" line, a listed host reachable and an unlisted one refused (curl exit 7) as `_eidogate`, the unlisted host reachable as an unrestricted user (control); results in `infra/llama-server.md`                                                   | 6                                                                             |
| Isolation (`scripts/check-isolation-live.ts`)                                        | every probe of that script, run as root, with its positive controls                                                                                                                                                                                                                                                                       | 7                                                                             |
| Backup and restore keep owners and modes (#782)                                      | the root backup daemon's script applies, `backup run` and `backup restore` work, and restored files keep their owners and modes                                                                                                                                                                                                           | Back up                                                                       |
| Gate keychain default lock settings (#822)                                           | a keychain made with the same `create-keychain` call locks on sleep and on a timer (`lock-on-sleep timeout=300s`), shown on a throwaway keychain before the real one is set                                                                                                                                                               | Create                                                                        |
| Start the real gate with a generated passphrase (#821, #822, #824)                   | `host keychain set` with a generated passphrase, typed twice through `expect`: the gate unlocks its keychain and starts                                                                                                                                                                                                                   | Create                                                                        |
| Verify the gate started headless, and the keychain settings after (#821, #822, #824) | the gate log has `keychain_unlocked`, then `started`, and no `control_checkpoint_denied` after the unlock; launchd shows the gate running in the `system` domain, its process runs as `_eidogate`, and the keychain reports `no-timeout` and no lock on sleep; the passphrase appears in no log, plist, process list or `launchctl print` | Create                                                                        |
| Remove the plane and show nothing is left (#818)                                     | `host plane remove --owner <user>` run last: no `_eido*` user or group, no policy, app, run or parser path, no pf rule in either anchor, no `com.eido.plane.*` job, no ACE left on the owner's supervisor, inference, bridge or run directories                                                                                           | Remove                                                                        |

The egress anchor (#471) blocks the gate user's loopback connects outside the connector ports, so the isolation script's `loopback-canary.control` (the gate user connecting to a random loopback port) needs a way through it. The script loads its own anchor for the run, `com.apple/eido.canary`, which sorts before `eido.egress` and holds one rule: pass the gate user to 127.0.0.1 on the canary's port. It flushes it on exit, on failure and on Ctrl-C. The egress and plane anchors are not changed, and a data-user or parse-child probe still meets the plane's block. The job loads no anchor of its own. Removing the control's way through fails it on `loopback-canary.control`.

Two steps bracket the job, "Runner network before" and "Runner network after": a DNS lookup and a TCP connection to a public host. Every pf rule the plane loads is scoped to a service user's uid, so the runner's own network stays up, and the last step proves it.

What a runner cannot show, and only the owner's host can (these are skipped, not claimed):

- The gate, parser and core daemons running together. The job starts the real parser on the clean start and the real gate with a generated passphrase at the end, but the checks that need the data plane's ports and sockets run against stand-in listeners, because core needs the gate's sockets. `core.err.log` warns that `@napi-rs/canvas` cannot be loaded and that `DOMMatrix` and `Path2D` are not polyfilled: that is pdf.js looking for an optional native canvas when core loads it. `pnpm-workspace.yaml` leaves it out on purpose (`ignoredOptionalDependencies`), because the parsers read only text and raw image pixels and never render, so the warning is harmless and the plane's app copy is not missing anything it uses (#1126). The gate's behaviour behind its sockets is covered by the gate's own tests.
- A gate that stays unlocked through `host keychain rotate` (not run in CI), and the System keychain item read by the launcher after a reboot (the launcher runs here, on the kickstart after `host keychain set`, but the runner is not restarted).
- The login-session Keychain across users: the runner has a logged-in console user, so "nobody is logged in" is not shown. The job does check that the gate runs as a system daemon in the `system` domain.
- pf on the host's real network path (Tailscale, the LAN, a day of real traffic against the allowlist): the job shows the egress rules and one listed and one unlisted host from the runner's own network.
- Gatekeeper, and survival of a reboot (Verify step 8).
- The session bridge and file helper (#781): they need a GUI session.
- The helper's inference socket serving the Apple model (#1069): the runner has no Apple Intelligence and no GUI session. The job starts a stand-in listener at the socket's path and proves the directory's ACL, not the helper or the model.

The nested `sandbox-exec` is accepted on the runner (a second `sandbox-exec` inside the parser's profile starts); the owner's host shows it again with the real parse child.

### Issue #70, criterion by criterion

| Acceptance criterion                                                           | What proves it                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Isolation script (#56) passes                                                  | "Isolation" step on a runner, every probe including `keychain-add` and `keychain-modify` PASS; a run on the owner's Mac adds the login-session Keychain                                                            |
| Data user: no outbound connection, DNS or loopback beyond the three services   | "Verify the pf anchors", "Isolation" (the `--data-profile` run covers `dns`) and the egress probes in Verify step 6                                                                                                |
| Data user cannot read the gate database, Keychain or write socket              | "Denied actions" (database, control socket, gate directory) and the isolation script's keychain probes                                                                                                             |
| Gate user reads and writes its database; the data user cannot write it         | "Denied actions": the gate user's `cat` and `touch` in the gate directory are the controls of the data user's refusals                                                                                             |
| Data user reads and writes its database; the gate cannot write it              | "Denied actions": the data user's `touch` in the data directory is the control of the gate user's refusal; `plane.test.ts` fixes the owners and modes the plan sets                                                |
| Users, profiles and rules survive a reboot; services return as the right users | `plane.test.ts` asserts `RunAtLoad` true in all five plists, so launchd starts them at boot; "Verify the launchd labels" and "Verify the pf anchors" prove they load. The restart itself is not shown here (below) |
| Creation script idempotent, no passwords                                       | "Idempotency: second apply changes nothing" (snapshot diff); `plane.test.ts` asserts the only password text in the script is `Password '*'`                                                                        |
| Runbook covers create, verify, update, removal                                 | this file: Create, Verify, Update, Remove. `plane remove` has a unit test (`removeSteps`), and the "Remove the plane" step runs it last and shows nothing is left                                                  |

What stays with the owner's Mac: a reboot, which a runner cannot do to itself and keep the job, the isolation run under a real login session, and the real network path.

## Open follow-ups

- #777: the isolation script's data-plane probes under `core.sb`.
- #822: the gate reports locked when it starts without a passphrase.
- #781: Things, EventKit and file-root writes from the gate user.
- #783: the supervisor socket in a directory of its own.
