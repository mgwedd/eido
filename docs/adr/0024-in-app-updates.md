# 0024: eido installs its own updates, on the owner's signature

Status: accepted.
Built in: `infra/update/` (the offer and the runner), `packages/gate/src/internal/stack-update.ts`, `packages/gate/src/internal/phone/update.ts`, `packages/gate/src/internal/control-assertion.ts`, `packages/gate/src/internal/trial.ts`, `packages/core/src/trial.ts`.
Related: ADR 0001, 0003, 0005, 0009, 0016, 0018.

## Context

Until now a new version meant a terminal on the Mac: pull, build, restart. The owner mostly holds a phone. A version that does not start also left the Mac without eido until somebody sat down at it, and a database that had already been migrated could not simply be opened by the version before.

Installing code is the largest authority there is here. What is installed becomes the gate, so whoever can choose the next version can have every credential. Two things have to hold: only the owner can start an update, and an update that fails leaves the Mac as it was.

## Decision

1. **The supervisor offers and installs; the gate approves.** The stack supervisor already owns starting and stopping eido (ADR 0009, decision 6). It finds a version, offers it, and runs the update. The gate has the passkeys, so it prepares the approval, verifies it and writes the audit rows. It installs nothing and reads no repository.
2. **What may be offered.** Only a commit on this project's own `main` that descends from the running one and whose tests passed on GitHub. There is no setting for another repository or branch. Looking is off until the owner turns it on, or presses the button, once a minute at most; nothing is ever installed without an approval. A version that eido went back from is offered again only when the owner asks for it; a newer one is offered as usual.
   "Passed" means exactly this: every GitHub Actions run that the push of that commit to `main` started has ended and none failed, `.github/workflows/ci.yml` is one of them, and its job `check`, which runs every check of the repository, ended with success. Jobs that were cancelled or skipped are named on the card as tests that did not run. Runs of any other event are not looked at: anybody can open a pull request that ends in a commit of `main`, and its runs stand on the same commit. The two other checks that `main` requires of a pull request, its title (`title`) and the search for leaked secrets (GitGuardian), are settled before the merge and do not run on `main`, so the updater does not ask for them.
3. **What is signed.** One control ceremony (ADR 0005) with purpose `policy.set` and target `stack_update:install`. The payload is the canonical JSON of the action, the exact commit, the commit it replaces, the offer's random id and the time it runs out. It names a commit, never "the newest". An offer lives 30 minutes and is used once. Control approvals have no expiry of their own, so the gate refuses a signature after the offer's.
4. **The approval is an event, not a setting.** `update.approved`, `update.refused`, `update.installed` and `update.went_back` are audit rows with the commit as their target. None of them is one of the checkpoint's control actions, and no signed value table holds an update. The control checkpoint therefore does not move, and the version before can open the database after an update goes back.
5. **The supervisor checks the signature itself.** The gate hands on the payload and the whole approval, and the supervisor takes nothing from it on trust. It compares the payload with its own unspent offer, reads the credential from the gate's control database (opened read-only, so a revoked key is seen), and verifies type, origin, relying party, presence, verification and the ES256 signature. Both sides call one function, `verifyControlAssertion`, which hashes the payload and builds the challenge itself. Then the offer is spent, on disk, before anything starts.
6. **The new version is tried on the real database.** The old version stops, its databases are copied, and the new gate and core start with `EIDO_TRIAL=1`. They open and migrate the databases, hold them to the control checkpoint, read their settings as a live start would, answer `GET /trial` on their own loopback ports with their schema version, and answer 503 to everything else. A trial starts no socket, connector, session, model call, push or egress proxy. It never writes the Keychain, and it leaves no row beyond the migrations. The checks that would write run in a transaction that is rolled back.
7. **Going back.** When anything fails before the new version is live, the copies are put back and the old version starts. Once the new version is live its database may hold an approval, a sent message or an answer that happened in the world, so the copies are put back only while the gate's audit log shows nothing since the trial but what eido writes by itself: a start's own rows, and background reads that worked (`GATE_AUDIT_READ_ACTIONS`, by exact name). Such a read changed nothing outside the Mac, and the version before makes it again. Otherwise going back would forget something eido did, and could do it a second time. The rows of those reads go with the database that held them, and so does what core alone wrote in those minutes: a sync comes back by itself, a question typed into Ask does not.
   A part of the new version that dies right after the start ends the wait at once. One that only does not answer has four minutes.
8. **The copies do not outlive their use.** They hold everything the owner may delete the next moment, so they are deleted as soon as the end of the update is written down, before anything else is tidied. Only an update that is stuck keeps them, for a week, because whoever repairs it may need them. The version before keeps its directory for a week and needs no copy: by then the databases belong to the new one.
9. **One list of databases.** `DATABASES` in `infra/update/databases.ts` says which databases there are, where, and where their migrations are; a later one is one more line. Each may be missing, and each has its own schema version, read from the file. The new version says before the switch which databases it has itself, so one that only it knows is copied, or known to be missing, too. The journal holds the paths, because the version that finishes an update after a power cut may not be the one that began it.
10. **The version that runs is never touched.** The directory `current` names is not removed and not made again, whatever is found about it: it may be all that can start. It is gone back to as it was, also when the web settings changed since it was built; its next own start then builds it again.
11. **A cut anywhere is finished.** The journal says what is about to happen. An update whose end is written but whose journal is still there is tidied by the supervisor within a minute, and before a new one starts. When the updater's process dies five times, it loads the login agent again, whose supervisor goes on for as long as it takes.
12. **A stop counts.** `stack:stop` while the new version is being made ready ends the update: nothing is changed and eido stays stopped. Installing it would have to start eido on the owner's databases against that word. From the moment eido is replaced a stop is refused until that is over.
13. **What the owner sees.** The card says what changes in plain words, whether the Mac needs a step afterwards and which tests did not run, and it says how the update ended. The gate writes the ending to the audit log once, from the supervisor's answer, after a live start.

## Who could try to start one

| Who                                        | What stops them                                                                                                                                                                                                       |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core, a model, or text in a mail or a page | No update route exists on the data-plane or the control socket, no intent kind names an update, and `update_install` is on the list of tools Ask can never have                                                       |
| The remote assistant                       | No tool names an update (ADR 0018); a test reads the whole tool list                                                                                                                                                  |
| A stolen session cookie                    | It can look and read. Installing needs a new passkey signature                                                                                                                                                        |
| A page that asks the owner to sign         | The device builds the payload from the card on screen and refuses another one. The signature is bound to the origin                                                                                                   |
| Somebody who kept an old signature         | The nonce is used once, the offer runs out, and the supervisor spends each offer                                                                                                                                      |
| A revoked key                              | The gate and the supervisor both read `revoked_at` at the time of use                                                                                                                                                 |
| A gate that was taken over                 | It can lie on the card and withhold an update. It cannot start one: the supervisor wants a signature by an enrolled key. A gate that can write its own database could enrol a key, but it already has the credentials |
| Somebody who opens a pull request          | Its runs are not asked about, so they can neither hold an update back nor stand in for a test                                                                                                                         |
| The supervisor's own settings route        | It refuses the settings that say which database and which address a signature is checked against                                                                                                                      |
| Somebody who can push to `main`            | Nothing here. The tests must pass, and the owner sees the titles of the changes, but the project's own repository is trusted                                                                                          |

## The limit

Code that already runs as the owner's user on the Mac can change eido without any of this: it can write the version directories, the login agent or the control database, or run the terminal command. The signature protects the way in from the app and the network. It does not protect the Mac from itself, and this ADR does not claim that it does. The plane split (ADR 0003), where the gate has a user of its own, is the answer to that, and an update on a split Mac stays in the terminal.

## Consequences

- An update takes eido away for about a minute.
- A migration may no longer assume that the database never goes back: the version before gets its own file back, whole. Tables that core makes outside the numbered migrations go back with it.
- A trial that is wrong about something blocks an update that would have worked. A live start only logs a refused `pass-cli` pin or a missing APNs key, so a trial does not look at them.
- `EIDO_TRIAL` takes `1` or nothing. Any other value stops the start, core keeps the name when it scrubs its environment, and `stack.env` refuses it.
- The supervisor now reads the control database. It opens it read-only and reads three columns of one row, all public.

## Out of scope

- Updates without an approval, at night or otherwise.
- Signed releases and a build made elsewhere. The Mac builds from source, from the lockfile.
- The plane split, Windows and Linux without a login agent: the terminal command.
- Updating the native app, the model, or the helpers that macOS has to trust again. The card names those as steps.
