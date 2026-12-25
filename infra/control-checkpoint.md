# Control-state checkpoint: recovery runbook

Implements `docs/adr/0005-control-state-anchor.md` (#200). The gate keeps a protected record of
its control state in the gate user's own Keychain (account `eido.control-checkpoint.v1`, in the
same Keychain file as the credential vault). Every authority read (pinned manifests, policy,
sensitivity and file-root overlays, egress allowlist, passkey lookup) recomputes the state from the
control database and refuses when it differs from the record. A pin or policy value counts only
when the owner's signed assertion for it is retained in the record. The one change of a setting that
needs no signature only takes something away (ADR 0023): the record covers its row too, and a row
the gate did not write, or one that went missing, does not match.

The checkpoint is attached only when the gate runs with the Keychain vault. The file dev vault is
unprotected and unenforced.

## When the gate denies

The gate logs `control_checkpoint_denied` with a reason, and authority reads answer
`control_state_unverified` (egress answers 503). Reasons: `uninitialized`, `keychain_locked`,
`store_unreadable`, `store_malformed`, `reverify_failed`, `control_state_mismatch`,
`stale_generation`, `checkpoint_write_failed`, `second_instance`, `unsupported_transaction`,
`unsigned_control_change`.

A crash between a database commit and the checkpoint update, a deleted or damaged record, a
restored older database and a second gate instance all land here. Nothing re-enables itself,
except `keychain_locked`, and `store_unreadable` in a gate that had already verified a record.

`keychain_locked` means the Keychain helper reported the gate Keychain itself as locked
(`SecKeychainGetStatus` succeeded and its unlocked bit is clear). Any other read failure is
`store_unreadable`. A gate that has verified a record since it started retries that too, on the
same back-off and under the same rules as a locked one, so a passing read failure (seen right
after a lock cleared, #1380) does not leave the connectors down until a restart. A gate that
never verified one stays denied. While locked the gate reads no token and approves or executes
no write. It loads the record again after 5 s, then doubling to a 5 min cap, and leaves the locked
state only when that load passes the same verification as at start; it logs
`control_checkpoint_verified` then, or `control_checkpoint_denied` with the new reason if the load
fails some other way; only `keychain_locked` and that `store_unreadable` are retried again. A retried load may only bring back the record the
gate last held, or a later one of the same installation and epoch: an older, emptied or foreign
record is `stale_generation`, even with a database that matches it. A database error during a
retry keeps the denial it started from and retries again. The retry never unlocks the Keychain: something
else must (`EIDO_GATE_KEYCHAIN_UNLOCK=stdin` at the next start, or the owner). On the login
stack `pnpm stack:keychain` sets that up and turns auto-lock off (`infra/keychain-vault.md`,
"Keep it unlocked on the login stack", with what it exposes). Retries stop when
the gate shuts down. A gate started with the Keychain already locked still starts: it logs
`control_checkpoint_denied` then `started`, with no policy, so policy reads are denied with
`keychain_locked`, routes that read no policy still answer, and no vault secret is read. When a
retry verifies, it logs `control_checkpoint_verified`, loads the policy and logs `policy_loaded`
with `overlayErrors` (a count), then reads the profile-audit and Web Push keys. A failed policy load
logs `policy_load_failed` and policy reads stay denied. A secret that still cannot be read logs
`profile_audit_unavailable` or `push_unavailable`, and policy reads keep working.

A Keychain that locks while the gate runs is noticed at the next secret read from the Keychain
vault. That read (`openVault` in `main.ts`, `reportingLocks` in `vault.ts`) calls
`reportKeychainLocked`: a verified checkpoint moves into `keychain_locked`, logs
`control_checkpoint_denied` with that reason, and starts the retry above. A denial already in place
is kept, so a lock does not replace `store_malformed` or any other reason. Two audit rows mark the
move, one each way and none per retry: `control.keychain_locked` when the checkpoint enters the
lock (also when the gate starts locked), and `control.keychain_lock_cleared` when the retry leaves
it, with the reason `verified` or the new denial. Each row carries a hash of the reason only. A
locked vault on another keychain can flap the checkpoint and the audit log (#919).

## Inspect (read-only, safe while the gate runs)

```
EIDO_GATE_DATA_DIR=/abs/data EIDO_GATE_KEYCHAIN_PATH=/abs/gate.keychain-db \
  pnpm --filter @eido/gate control-checkpoint status
```

Exit 0 means the record verifies and matches the database. Exit 1 prints the reason.

## Recover (owner present, gate stopped)

1. Stop the gate. Recovery refuses while a gate holds the lock.
2. Run `control-checkpoint recover` with the same environment, at an interactive terminal, and
   type `RESET CONTROL STATE` when asked. Piped input is refused.
3. Recovery revokes every passkey, disables every connector (audited as
   `connector.disabled_unanchored`), supersedes unused approvals and writes a new record with no
   signed changes and a new epoch.
4. Start the gate. Enrol a passkey again, then sign each connector pin and policy change afresh. A
   connector re-enables only after a fresh signed re-pin. Until the access rules are signed again
   (Settings, Who gets what), nobody outside the Mac gets anything and eido asks before every step.

Only the audit log and the connector manifests survive; nothing signed before the reset counts.

## Not verified here

The ADR's separation claim, that a process which can write the database and WAL cannot read or
update the Keychain item, depends on running the gate and the data plane as separate OS principals
(#70). The `plane-live` job (`.github/workflows/plane-live.yml`) shows it on a macOS runner with
the real plane: as `_eidodata`, `security add-generic-password` and `-U` on the gate keychain are
refused (`PASS keychain-add`, `PASS keychain-modify`, each next to its gate-user control, for
example run 47762941389), and so are reading the gate keychain item, the control socket and the
control database (`docs/isolation-tests.md`). The probes use canary items, not the checkpoint's own
item, in a keychain the job builds; they show the data user cannot write that keychain file or
read it. The job then starts the real gate: `host keychain set` makes the gate keychain with a
generated passphrase, the gate unlocks it with no login session (`keychain_unlocked`), starts, and
logs no `control_checkpoint_denied` after the unlock (the "Verify the gate started headless" step).
What a runner does not show: the owner's login-session Keychain, a probe against the checkpoint
item itself as another user, a reboot, and `keychain rotate`. Those stay with the owner's host
(`docs/isolation-tests.md` "Recording a run"), and until then treat the checkpoint as defence
against database tampering and rollback, plus the separation CI shows, not as proof under a real
login session.

Push subscriptions are not part of the checkpointed state.
