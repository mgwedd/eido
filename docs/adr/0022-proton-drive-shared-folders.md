# 0022: Proton Drive is read through view-only folder links, in a process of its own

Status: accepted. Built: `packages/proton-drive/`, `packages/proton-crypto/`, `packages/gate/src/internal/proton-drive/`, `packages/core/src/connectors/proton-drive/`.
Related: ADR 0001, 0003, 0005, 0015, 0019. Setup: [Proton Drive](../proton-drive.md).

## Context

The owner keeps files in Proton Drive and wants eido to search some of them. Drive is end-to-end encrypted, so eido has to hold a key. A signed-in session holds the key to everything, and Proton offers no way to limit one to a folder: its Drive command-line tool and the account path of its SDK both open the whole drive, with write access. Proton's Drive SDK (MIT) can also open a share link, which carries the key to one folder and nothing else.

## Decision

1. **A share link per folder, never an account.** The owner makes a link to a folder in Proton Drive and pastes it. No Proton account is signed in and no Proton password is asked for. The limit to that folder is Proton's own cryptography and not a check of eido's.
2. **View only.** The reader checks the permission number in Proton's answer when it opens the link and refuses anything but "view". The SDK is not trusted for this: it reads a number it does not know as "viewer".
3. **Off by default; what is signed.** `approved_proton_drive` holds `{folders: [{id, name, token}]}`, the whole replacement each time, under a `policy.set` ceremony on target `proton-drive` (ADR 0005, ADR 0015). `token` is the public half of the link. The secret half, and the owner's own password on the link, travel once in the completion body into the gate vault, stored with the token they belong to. Removing a folder deletes them. _Amended (ADR 0023):_ removing a folder takes a tap; adding or changing one is signed.
4. **Proton's code runs in a process of its own.** The SDK and the OpenPGP library under it are far more code than the gate's allowlist admits, so the gate does not import them. It starts Node on `packages/proton-drive`, sends the link on standard input, and validates each reply as untrusted. The process gets an empty environment, a memory and a time limit, and Node's permission model: it can read its own source and packages, write no file and start no process. It ends after a minute without a question. Node 24 cannot limit its network.
5. **Reads only, three times over.** The link cannot write. The reader's HTTP client sends only the five requests a read takes, to `drive-api.proton.me`, and fetches blocks only from `*.proton.me`. The crypto module it hands the SDK has no encrypting or signing half: those operations throw.
6. **Only what the walk met.** A file is read by id, and only if this process's own walk down from the shared folder met it. A listing visits at most 2,000 items, 20 levels deep, and a file is at most 8 MiB. Each operation has a fixed number of requests, so a server whose pages never end is cut off.
7. **Core asks by folder id.** The data-plane socket gains the signed folders' ids and names, a listing, and a file's content. It never carries a link. Core indexes the files as it does a local folder's, lists each folder every six hours, fetches only files whose revision, name or place changed, and drops a folder from the index within five minutes of its removal.
8. **Audit.** Each listing and each file read appends `drive.list` or `drive.read`, with `.failed.<code>` after it when it did not work, with the folder id and a hash of the outcome.
9. **eido's own `@protontech/crypto`.** The SDK is MIT but wants Proton's crypto package, which is GPL-3.0 and cannot be shipped under eido's licence. `packages/proton-crypto` takes its place under the same name: the reading half only, on `openpgp` (LGPL-3.0) and `bcryptjs` (BSD), with SRP written from Proton's `go-srp` (MIT). Its proofs match Proton's own library on a fixed vector, which is in the tests.

## What this loosens

- Two packages outside the gate's dependency allowlist see the link and the files: Proton's SDK and `openpgp`, pinned to exact versions. The process they run in cannot reach the gate's files, but it can reach the network.
- The gate user may reach one more host, whether or not a folder is signed.
- The data-plane socket returns file content from Drive for signed folders.
- The files join the index, so whatever may search the index may find them. That includes Ask, and the remote assistant as far as the access rules open documents to it (ADR 0023), as for Google Drive files.

## Consequences

- Nothing can be uploaded, changed or shared from eido. That would take the owner's account, and is not built.
- A share link does not come with its owner's key, so eido cannot check who wrote a file. It does check that content arrived as Proton's record of it says. A file's text is untrusted either way.
- Anyone who has the link can read the folder. The owner can put a password and an expiry on it in Proton Drive.
- Proton asks other clients to use its events and not to poll. A share link has no events, hence six hours.
- Proton names the storage hosts only in its answers. When the gate runs as its own user, the pf allowlist has to name them; the gate logs the host it could not reach.
- The SDK is at version 0.25 and its share-link access is marked experimental. The version is pinned.
- Not verified against real Proton Drive: tests run the real SDK against a stand-in that encrypts with `openpgp`.
