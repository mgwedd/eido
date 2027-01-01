# 0024: A copy of what was approved is kept, so an altered change can be shown and approved again

Status: accepted (#1466). Built: `packages/gate/src/internal/altered-approval.ts`.
Related: ADR 0001, 0005, 0008, 0019, 0023, 0025. Behaviour: [Gate executor](../gate-executor.md#altered-after-it-was-approved).

## Context

The gate stores one payload and its signed hash for each intent. When the stored payload no longer matches that hash the executor stops the write, records `alert.hash_mismatch` and fails the intent. That is right, and it left the owner with nothing: the text they had approved was gone, and all the list could say was that something did not match.

## Decision

1. **The approved payload is kept with the approval.** `approved_payloads` holds, for each intent approved with a passkey or a tap, the exact canonical bytes the approval was checked against. It is written in the approval's own transaction, one row per item of a batch, and never updated. It is deleted when the write is done (a trigger on `executed`), when the owner discards the altered change, when the new intent made from it is approved or turned down (triggers too), and with its intent.
2. **The copy is trusted no more than the row.** Whoever could write one could write the other. The copy is shown as what the owner approved only when its recomputed hash equals the hash in the approval **and** the one bound into the audit row of that approval. If not, the gate says so and offers nothing to send.
3. **It is sent only under a new signature.** "Send what I approved" makes a new pending intent whose payload is the copy, byte for byte, and answers with an ordinary prepared approval. The owner signs that through `POST /approvals/:id/decision`. The first signature covers another intent id and a spent nonce, so it cannot be used, and the failed intent stays failed. This, not the copy, is what an attacker would have to get past.
4. **Today's rules apply.** Policy runs again on the new intent: a forbidden kind or a connector that is off refuses it, and a text goes back through the Messages reader's checks on the conversation. Whatever the kind's own tier, and also where a tap approved it the first time, the new intent waits for a passkey: the gate refuses a tap for it, and for an edit of it, when it is approved and again before it runs, and tells the device so (`confirm: "passkey"`). The executor then makes its usual checks before it sends.
5. **Once.** `altered_resends` links the altered intent to the new one, keyed by the altered one and written in the same transaction. Asking again while it waits returns the same intent with a fresh nonce; once it is decided, asking again is refused. The link is not `edited_from`: that says the owner reworded a proposal, and the email rules read the original's text through it, which here is the altered text.
6. **Never where a call may have gone out.** See "No second send" below.
7. **Or it is discarded.** That records `altered.discarded`, deletes the copy, rejects a new intent that still waits, and takes the change off the list. Nothing is sent. When the new intent was turned down already there is nothing left to reject, and discarding still works; when it was approved or reworded it is refused, since something may come of it.
8. **Only the owner's session reaches it.** The three routes are on the phone listener. The data plane, the control socket and the remote assistant have none of them and no route that returns the copy. A remote assistant that asks about its proposal is told the state of the new intent, so it does not suggest the same thing twice. It is not told that the owner discarded an altered change, or that a new intent ended because the same change was asked for again, which another party may have done.
9. **A record that was altered closes, and never opens.** What the owner answered before is read from stored emails, so an altered one must not quietly drop out of it (`packages/gate/src/internal/assistant/email-rules.ts`):
   - An approved email that was altered may have been the one that called a domain personal. So it ends every answer that called a domain a business before it, and a card from before it cannot bring one back. Answers that said personal stay.
   - An email that was turned down, changed, sent, or discarded after it was altered, and of which neither the stored text nor the approved copy still matches its hash, may have been like the next one. For 30 days after it was decided (`ALTERED_RECORD_ASKS_MS`) every email waits, whoever it goes to and whatever its subject, and the card says "The record of an earlier email was altered, so eido asks about every email for a while." The exact same email is still known by its hash, with no limit of time.
   - An email written with stand-ins is left out of all this, altered or not, as it is where nothing was altered: what became of it may not show in what happens to another (ADR 0025).

## No second send

The executor compares hashes in three places, all before it claims the write (`execution_attempts`) and so before any call:

| Where                                                      | Why nothing has been sent                                                                                                                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare`: the stored row against its hash and kind        | Runs before `build`, and again inside the claiming transaction. A claimed write has already been refused as `outcome_unresolved`.                                               |
| `build`: the request, decoded again, against the same hash | Writers build a request in memory; only the transport calls out, and it runs after the claim. The restore comparison there belongs to Undo, which leaves the intent `executed`. |
| `runFile`: the same check of the row for a file change     | The helper's reads and writes for an execute come after the claim. An earlier run may hold a claim, so the check looks for one first.                                           |

Another run may still hold the claim, for a file change retried after an unknown outcome or for two gates on one database. Then the mismatch is logged as an alert, the intent stays `approved` with its outcome unknown, and the owner says whether it happened, as for any unknown write. So an intent that failed as `hash_mismatch` was never claimed. `changed_during_execution`, where the row was found changed after the call returned, is another code and is offered nothing.

The resend check does not rest on that alone. It also refuses when a claim or a result is recorded, when the audit log's last word on the claim is that it was taken (it is given up only when nothing was sent), and when the same change was proposed again since and waits, runs, ran or may have run. A failed one counts from its claim on, unless the owner said that it did not happen, and it is compared by its approved copy and signed hash too, since a row altered while its call is out fails as `changed_during_execution`.

Where a remote assistant named people by their stand-ins, only a proposal in the same words counts as the same change, and the card warns the owner of any other: it sees what became of its proposal, and an end would confirm whom it guessed (ADR 0025, section 4).

That last check is repeated, because the new intent can wait for days: when the owner approves it, where it ends as `already_again` in place of being approved, and in the transaction that claims it, where it fails with the same code before any call. The other proposal stays as it is, for the owner to decide.

## Consequences

- The gate holds an approved payload twice until the write is done. The gate deletes no intent payloads today; if it ever does, the copy goes with them.
- The new intent leaves out the altered row's note, sources and context pack, which no signature covers. Its injection warning is kept, and so is what it holds of stand-ins (ADR 0025). If either cannot be read, the resend is refused. What the gate itself warns of in an email or a draft is worked out again from the approved text, as after an edit, never taken from the altered row. The altered card does not show such a warning, so it opens the new intent in "Waiting for you", where it is read before the passkey.
- Discarding an altered email deletes its copy, so nothing says any more who it was for, and every email waits for the 30 days. After them, an email in other words like one whose record was altered may go without asking when the rules let it.
- A change approved before this has no copy, and neither has one that ran without asking. Both can only be discarded and asked for again.
- Someone who can rewrite the whole database, the audit chain included, could still make a false copy pass as the approved one. They cannot send it: the owner reads it on the card and signs it, or does not.
