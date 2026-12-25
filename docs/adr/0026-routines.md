# 0026: Routines

Status: accepted (2026-12-25). Replaces the morning brief's own schedule.
Related: ADR 0003 (plane split), 0010 (core role assertion), 0018 (remote assistant), 0023 (access rules), 0024 (altered approvals).

## Context

The owner wants eido to do some things again and again: write to the landlord on the 1st, look up on Fridays what still needs an answer, add a to-do when mail from one person arrives. eido had one schedule, for the morning brief, and it could do nothing else.

A thing that starts by itself is where trust is easiest to lose. It can run twice after a crash. It can go on after the owner forgot about it. Mail that arrives can start it, and anybody can write mail. And one yes, given once, can come to stand for a hundred sends.

## Decision

### 1. A routine is one sentence with blanks

It says when it runs, what it does, whether it alerts the owner, and when it ends (`gate-routine.schema.json`).

- **When:** at a time on days of the week or of the month, when mail from chosen people arrives or answers the owner, or some days before a bill is due.
- **What:** up to five steps. `brief` makes the morning brief. `ask` answers a question from what eido knows. `write` has the local model write a change. `email` and `todo` say what the owner wrote, with blanks for dates only.
- **Until:** the owner stops it, a date, a number of runs, or mail from chosen people.

The words of the sentence come from one function (`packages/schemas/src/routines/words.ts`), so the card, the chat and the approval say the same.

### 2. It has no access of its own

Each change goes through `propose` like any other of eido's, and the access rules in force at that moment decide it. A step that they no longer allow does not run, and its run says why. Nothing about a routine is remembered as allowed.

An email of a routine, and every change the model wrote, waits for the owner whatever the rules say. Approving one approves that one: each run makes a new proposal with an approval of its own.

### 3. So a tap saves it

Opening access takes the passkey (ADR 0023). A routine opens nothing, so turning one on, changing it, pausing and deleting it all take a tap in the owner's session. A passkey there would only teach the owner to sign without reading.

What keeps this true is in the gate and not on the card: `inputOf` in `packages/gate/src/internal/routines/run.ts` marks every email as one that waits. If a routine's email should ever go by itself, that needs a rule the owner signs, and not a routine.

The gate keeps the list, in one row that the control checkpoint covers. A change names the list it was made from, and one made from an older list is refused. A row that does not verify counts for nothing, and the morning brief alone is then in force.

### 4. The gate holds it, core runs it

Core has the clock, the mail and the model, so it decides when a run is due. It then asks the gate for one step of one run. The gate looks the step up in its own list, fills in the owner's words itself, and checks what core could have wrong:

- the routine is there, is on, has not ended, and has this step;
- the date is one it runs on, not before it was turned on and not in the future;
- mail or a bill started it at most 20 times in a day.

Core sends no text for an `email` or `todo` step, and the gate refuses any. So neither core nor anything it has read can change whom an email goes to or what it says.

### 5. A run has a name, and happens once

A run is named by what it is for: its date in the owner's time zone, the mail, or the bill and its due date. Core writes the run down before its first step. The gate keeps one proposal for each routine, run and step. After a crash core asks again under the same name and gets the same proposal back.

- A time follows the owner's time zone, and a day has one run even when its hour comes twice.
- A run missed while the Mac slept happens once after it wakes, or is left out, as the routine says. Only the last one missed counts.
- When a run makes a new proposal, what the last one still had waiting about the same thing lapses first, so there are never two to answer.

### 6. Mail can start one, and nothing more

The owner chooses the sender. Core starts or ends a routine only for mail whose sender the receiving host vouched for, that arrived after the routine was turned on. When a mail is stored, core reads the topmost `Authentication-Results` header, and only if it is of a host it trusts, and keeps the author beside the mail's other facts when that header says their domain is behind it:

- DMARC passed for the author's domain, or for one above it;
- or the header has nothing on DMARC, and a DKIM signature or the SPF check of the envelope sender passed for that same domain.

No verdict is no proof. Nothing is kept for a header that is not well formed, or a mail that does not name exactly one author, and mail from before this was kept starts nothing. A pass for a domain below the author's says nothing either: that may be someone else's, and telling needs the public suffix list. This is stricter than the access rules (ADR 0023), which go by checks that did not fail.

A message that was read from two mailboxes starts one run. It is the same when both its Message-ID and its author are, so nobody can hold a mail back by using its id. A mail that got no run on its day is found again until it has one.

A bill is an open obligation with a date and an amount, from a document with nothing in it that reads like instructions to a model. If it came by mail, on its own or attached, the sender is held to the same. The owner's uploads, folders and Drive files need no sender.

A name in the owner's sentence stands for an address only when the owner wrote to it under that name, in a mail they began. A name that a mail gave itself never does.

The text of the mail is read by `ask` and `write` as anything else eido reads, and never fills a blank.

No tool, mail, message or file can store, change or start a routine. A remote assistant can suggest one (`propose_routine`). A suggestion is kept apart from the list, shows on My day with no alert, and does nothing until the owner turns it on. The chat can write one from the owner's own sentence. It opens as a card, and nothing is saved until the owner taps.

### 7. One schedule

The morning brief is the first routine, at 7:00 every day until the owner changes it. Its old schedule is gone. A new thing that should happen at a time becomes a step or a routine, never a second clock.

## Consequences

- The owner can see in one place what eido does by itself, when it last did it and when it will again.
- A routine that sends an email needs the owner each time. That is on purpose, and what makes the tap enough.
- Two machines take part in a run, so a run can wait for the gate. Core tells the owner when a step did not run, and why.
- Whoever holds the owner's unlocked session, but not the passkey, can save a routine. It can then put things in front of the owner to approve, and add what the rules let eido do unasked, which that session can already ask for in the chat.
