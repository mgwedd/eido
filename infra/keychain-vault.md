# Gate Keychain vault

On macOS, set `EIDO_GATE_KEYCHAIN_PATH` to an absolute path to an existing,
unlocked keychain owned by the gate user. The file must be a regular file with no
group or other permissions (mode 0600). Symlinks, missing files, other owners,
locked keychains, and native failures fail closed. The adapter never searches the
default/login keychain or falls back to a file vault.

Gmail OAuth credentials, the Bridge password, and Web Push keys use the same vault
selection. The stack passes this setting only to the gate. Do not combine it with
`EIDO_GATE_VAULT_FILE` or `EIDO_DEV_VAULT=1`. Development file storage still needs
both of those development settings.

## Provisioning

Run these commands interactively as the gate identity chosen in #70. The security
tool prompts for the new keychain password; do not put it in command arguments,
scripts, environment variables, logs, or the repository.

```sh
umask 077
mkdir -p "$HOME/Library/Keychains/eido"
chmod 700 "$HOME/Library/Keychains/eido"
security create-keychain "$HOME/Library/Keychains/eido/eido.keychain-db"
chmod 600 "$HOME/Library/Keychains/eido/eido.keychain-db"
security unlock-keychain "$HOME/Library/Keychains/eido/eido.keychain-db"
```

Set the gate's `EIDO_GATE_KEYCHAIN_PATH` to that path. Credentials are enrolled on
the Mac with `pnpm stack:gate connect <connector>` (#98), through the gate's
vault interface; the runbook is `infra/connectors.md`. The web app never receives
the credentials. The helper disables Keychain interaction, so a locked keychain
returns an error instead of displaying a password dialog in a background process.

The gate user's provisioning and headless unlock mechanism remain #70. This change
does not create a macOS user, install a launch agent, store an unlock password, or
deploy to the host. After a FileVault reboot, the chosen session and keychain must
be unlocked before credentials are available. On the login stack, "Keep it unlocked
on the login stack" below does that at every start.

With `EIDO_GATE_KEYCHAIN_UNLOCK=stdin` (#821) the gate unlocks this keychain itself
at start, from a passphrase a root launch step writes to its stdin (#823), and
turns auto-lock off (no lock on sleep, no idle timeout). The unlock applies to
every process of the gate user. After the gate stops, or a later start fails, the
keychain stays unlocked until a reboot or an explicit `security lock-keychain`;
this was accepted in #780. A start that fails after the unlock but before auto-lock
is confirmed off locks the keychain again. The gate refuses a keychain file placed
directly in `~/Library/Keychains/` or `/Library/Keychains/`, so the login and
System keychains never get auto-lock turned off.

In the plane split the root launch step is `gate-launcher.zsh` in the app copy
(`infra/host/gate-launcher.ts`). It reads the System keychain item with service
`com.eido.gate.keychain-unlock` and pipes it into the gate's stdin, then drops to
the gate user. A missing or unreadable item starts the gate with empty stdin, so
it stays locked. `security find-generic-password -w` prints data that is not
printable as hex, so the item holds the passphrase as plain text. See
`infra/plane-split.md`, "Gate keychain unlock at start".

## Keep it unlocked on the login stack

A keychain made as above locks on sleep and after an idle timeout, and a locked
keychain stops every connector until someone unlocks it. `pnpm stack:setup` turns
that off and stores the passphrase for the keychain it creates. For any other, run
this once, as yourself, in a terminal (#1380):

```sh
pnpm stack:keychain
```

It asks for the gate keychain passphrase at a hidden prompt. It checks it against
the keychain at `EIDO_GATE_KEYCHAIN_PATH` (a wrong one stores nothing), unlocks
that keychain, turns its auto-lock off at once (no lock on sleep, no idle
timeout), and only then stores the passphrase as a generic password in your login
keychain: service `com.eido.stack.gate-keychain-unlock`, account the gate
keychain's path. A gate that is already running and reports `keychain_locked`
picks this up by itself. No login keychain setting changes. The passphrase must be
1 to 256 printable ASCII characters and reaches `security` only on stdin
(`security -i`). The command refuses the plane split and any keychain directly in
`~/Library/Keychains/` or `/Library/Keychains/`.

From then on `pnpm stack:prod`, including each restart it makes, starts the gate
through a small `zsh` launcher. It reads the item, sets
`EIDO_GATE_KEYCHAIN_UNLOCK=stdin` and pipes the passphrase into the gate's stdin;
it is in no argument, environment, file or log. With no item the gate starts as it
did before, and `stack:doctor` names this command while the keychain can still lock
or has no stored passphrase. `pnpm stack:dev` does not do this: its watcher restarts the gate
without a new stdin.

If you change the keychain's passphrase, run `pnpm stack:keychain` again. Until
then the gate does not start, and its log has `keychain_unlock_failed` with reason
`locked`. To stop unlocking at start, remove the item:

```sh
security delete-generic-password -s com.eido.stack.gate-keychain-unlock
```

### What storing it exposes

Before, the passphrase was only in your head or password manager, so a locked
gate keychain stayed closed to software on the Mac. With the item stored:

- Any process running as you can read the passphrase with no prompt while your
  login keychain is unlocked, which is normally the whole login session: the item
  trusts `/usr/bin/security`, which anything can run. That includes coding agents,
  the data plane (`core`, `web`) and malware under your account. It can then
  unlock the gate keychain and read the credentials in it.
- The gate keychain stays unlocked until a reboot, and each `stack:prod` start
  unlocks it again, so sleeping or idling no longer closes it.
- Your login password, or a copy of your home folder plus that password, now opens
  the gate keychain too.

The login stack already runs the gate as your own user, so this does not remove a
boundary between users; it removes the locked state as a barrier. For a separate
boundary use the plane split, which keeps its passphrase where only root reads it
(below).

## Gate keychain passphrase

In the plane split, `host keychain <set|rotate|repair>` (`infra/host/keychain-passphrase.ts`,
#824) prints a zsh script that sets the gate keychain passphrase and the System
keychain item together. Run the generator as yourself, read the script, then run
it with `sudo zsh -f`; the commands are in `infra/plane-split.md`, "Set and rotate
the gate keychain passphrase". It replaces the single-user Provisioning steps
above for the plane.

### What root can read

This was accepted in #780, option A: the passphrase sits in the System keychain,
which root reads without a prompt. An admin with sudo can recover the passphrase
and so open the gate keychain. A copy of the gate home alone (a backup, or the
disk read from another machine without the System keychain) stays encrypted.

### Prompts

The script asks at its own hidden prompt: `New gate keychain passphrase:` for set
and rotate, `Gate keychain passphrase (from your password manager):` for repair,
then `Type it again:`. It does not use `security`'s own prompts:
`add-generic-password` prompts only when `-w` is the last argument, which leaves
no room for the System keychain path, and without the path the item would go to
the default keychain of the sudo session, which is yours. The passphrase stays in
a variable of that one root shell. `security` gets it on stdin in interactive mode
(`security -i`), from the shell's `print` builtin. It is never in a process
argument, the environment, the shell history, a here-document or a file. The
script sets `umask 077` and `ulimit -c 0`.

The passphrase must be 1 to 256 printable ASCII characters (letters, digits,
spaces, punctuation), and rotate refuses the current one. Save it in your password
manager before you run the script.

### Set, rotate and repair

- Set, once: the keychain directory exists, the keychain and the item do not, then
  the prompt; then, as `_eidogate`, `create-keychain`, mode 0600 and auto-lock
  off; then, as root, the item; then a gate restart.
- Rotate: the item is read into the script as the current passphrase, then the
  prompt for the new one; then, as `_eidogate`, `set-keychain-password` from the
  current to the new; then, as root, the item with the new one; then a gate
  restart.
- Repair, for a lost or stale item: the prompt; then the passphrase is checked by
  `set-keychain-password` from it to itself, which fails on a wrong passphrase and
  changes nothing; then the item; then a gate restart.

Before its first change the script ignores Ctrl-C and hangups, so it cannot stop
between two changes on its own. Each run ends with a gate restart; the gate log
(`/Library/Application Support/Eido/gate/gate.log`) then gets `keychain_unlocked`,
or `keychain_unlock_failed` with a reason.

### Recovery from a half-done run

Every failure message names the state it left. The cases:

| Failed at                                            | Keychain                  | Item               | What to do                                                                                                                  |
| ---------------------------------------------------- | ------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Any check or the prompt                              | unchanged                 | unchanged          | Nothing changed. Fix what the message names.                                                                                |
| Set: `create-keychain`                               | none, or a new empty file | none               | If the file exists it holds no credentials: move it aside as `_eidogate` and run set again.                                 |
| Set: mode 0600                                       | new passphrase            | none               | `sudo -u _eidogate chmod 600 <keychain>`, then repair with the same passphrase.                                             |
| Set: auto-lock off                                   | new passphrase            |                    | A warning only; the gate turns auto-lock off at every start (#821).                                                         |
| Set: the item                                        | new passphrase            | none               | Repair with the same passphrase.                                                                                            |
| Rotate: `set-keychain-password`                      | old                       | old                | Nothing changed.                                                                                                            |
| Rotate: the item                                     | changed back to old       | old                | Both hold the old passphrase. Fix the cause and rotate again.                                                               |
| Rotate: the item, and changing back                  | new                       | old                | The gate stays locked at its next start. Repair with the new passphrase.                                                    |
| Rotate: killed or power lost between the two changes | new                       | old                | As above: repair with the new passphrase. If repair refuses it, the keychain still has the old one, which matches the item. |
| Repair: the passphrase check                         | unchanged                 | unchanged          | Wrong passphrase. Try the one from your password manager.                                                                   |
| Repair: the item                                     | unchanged                 | unchanged, or none | Fix the cause and repair again.                                                                                             |
| The gate restart                                     | done                      | done               | `sudo launchctl kickstart -k system/com.eido.plane.gate`                                                                    |

A gate that is already running should keep its keychain unlocked through a
rotation and use the new passphrase from its next start; CI does not run `keychain rotate` (`infra/plane-split.md`, "What a runner cannot show").

If both the item and the passphrase are lost, the keychain cannot be opened. Stop
the gate, move the keychain aside as `_eidogate`, run set for a new one, enroll
the connectors again (`infra/connectors.md`), and set a new
`EIDO_PROFILE_AUDIT_EPOCH`: the old epoch's profile audit key was in the lost
keychain (see "Profile audit pseudonyms" below).

The plane CI job runs `host keychain set` and the headless unlock (#1125). `keychain rotate`
and `repair` have not run on a live host: run each once, and check the gate unlocks after each.

## Storage and boundary

Each credential is a generic-password item with service `com.eido.gate.vault` and
account `JSON.stringify([connector, kind, client])`. The data is the secret's
UTF-16LE bytes, preserving all JavaScript strings.
Writes are limited to 256 KiB of encoded secret bytes so a stored value always fits
the helper's bounded read-back response. Every native add, lookup,
update, and delete explicitly uses `kSecAttrSynchronizable = false` and the one
configured keychain. No iCloud synchronization is enabled.

The built-in JavaScriptObjC bridge calls Security.framework. Only fixed helper
source appears in process arguments; credential requests and results use private
pipes. Native stderr and error text are never forwarded. No dependency, install
script, Swift helper, gate allowlist change, or boundary exception is required.
The gate UID is the process isolation boundary: #70 must keep the data-plane user
from reading the gate user's keychain.

## Validation

```sh
pnpm turbo run typecheck lint test --filter=@eido/gate --filter=@eido/infra
pnpm verify --full
```

On macOS, `infra/stack/keychain-unlock.test.ts` stores a passphrase and unlocks a
locked keychain with the gate's own stdin unlock, on two throwaway keychains.
`keychain-vault.native.test.ts` runs the shared vault contract against
fresh throwaway keychains and deletes them afterward. It also checks native
attributes, private file permissions, locked/missing keychains, binary-safe secret
round trips, and the real worker's process arguments. It never opens the login
keychain. Native tests explicitly skip on other platforms; adapter, subprocess,
configuration, and wiring tests still run there.

Before deploying with #70, verify from a second real macOS user that a synthetic
item in the gate user's dedicated keychain cannot be read. Record the attempted
command and denial, without the password or item value. That cross-user check and
the final unlock procedure have not been verified by this implementation's tests.

## Profile audit pseudonyms

The configured gate vault also holds the 256-bit profile audit key (#204), even when no connector is enabled. With no vault configured, profile audit requests return 503; profile changes in core roll back. Other gate routes remain available. Key initialization failures log only `profile_audit_unavailable`; restore vault access and restart the gate to retry initialization. A key that disappears during a running process also blocks subsequent profile audit writes.

`EIDO_PROFILE_AUDIT_EPOCH` defaults to `1`. The vault account uses connector `eido-profile-audit:<epoch>`, kind `api_key`, client `none`. The secret is 32 random bytes encoded as lowercase hex. First use creates and reads back the secret before recording its SHA-256 fingerprint in `profile_audit_keys` in the control database. That table holds only epoch names and fingerprints, never the key. A key left in the vault by an interrupted first initialization is reused. Run one gate process per control database; vault and SQLite updates are separate operations, so an initialization conflict fails closed rather than replacing a registered key.

For each new profile audit row, HMAC-SHA-256 covers the JSON tuple `["eido.profile-audit.v1", epoch, role, incomingDigest]`, where role is `subject`, `before`, or `after`. Null before/after values stay null. Tags are `hmac:v1:<epoch>:<full-key-fingerprint>:<hex-HMAC>`. The target is the subject tag; the detail hash covers only the action and tagged values. The endpoint still accepts hashes only and returns only the audit sequence number. Ledger audit rows keep their existing format.

To rotate deliberately, stop the gate, set a new unique `EIDO_PROFILE_AUDIT_EPOCH` (1–64 letters, digits, underscores or hyphens), then restart with the same vault. The new epoch gets a fresh key; previous epoch keys, metadata and append-only audit rows remain intact. Do not reuse an epoch name to replace a lost key. Identical subjects correlate within an epoch; rotation intentionally changes their tags.

If the vault loses or changes an initialized epoch's key, the gate refuses profile audit writes. Restore that exact key from an owner-held secure recovery copy, or deliberately rotate to a new epoch. Never remove the fingerprint marker to bypass the refusal. Keychain credentials are excluded from the database backup: a database restore does not restore these keys. Without an old epoch key its tags cannot be recomputed, although the audit hash chain remains verifiable. Historical unkeyed rows remain readable and guessable; this change does not protect them retroactively. Protection applies to a log-only reader without vault or socket access, as stated in ADR 0003.

## Web Push

Web Push also lives in this vault. The gate turns push on only when
`EIDO_GATE_KEYCHAIN_PATH` is set and `EIDO_PUSH_VAPID_SUBJECT` is a contact URL
(for example `mailto:you@example.com`). `EIDO_PUSH_WINDOW_MS` optionally sets the
batching window (default 60000). `pnpm stack:prod` forwards all three to the gate
alone; restart the stack after setting them. On iPhone, add the app to the Home
Screen before enabling notifications.

## APNs (native app push)

The native iOS app's push (#1176) uses the same push settings and the same vault. It turns on only with
Web Push on and `EIDO_APNS_TEAM_ID`, `EIDO_APNS_KEY_ID` and `EIDO_APNS_TOPIC` all set
(`EIDO_APNS_ENVIRONMENT` is `production` by default, or `development` for Xcode builds). The provider key
is the `.p8` file Apple issues for the team; it cannot be generated here, so seal it with
`pnpm stack:gate connect apns` (it asks for the path to the `.p8` file and prints no part of it). The vault account is connector `eido-apns`,
kind `api_key`, client `write`. Only the gate reads it, to sign a provider token that lives about 30
minutes in memory. The key is not an environment setting, is never sent to core or web, and the gate logs
only `apns_key_missing` or `apns_key_invalid` at start, never any part of it. Restart the gate after
connecting.
