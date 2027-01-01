# 0028: Routines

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

A question is answered on the Mac from what the owner has, without passwords and sign-in codes. One that any item found gives away is hidden in all of them and in the answer, as in what an assistant asks (ADR 0023). So an item that calls ordinary words passwords can blank them there, and the owner sees `[hidden]` in their place. A long mail or file that started the run is read from its start. When not even that fits, or a newer file took its place, the step does not run: the answer is never about another one.

**With memories (ADR 0027).** A routine's question uses the memories that the same question of the owner's would, and a change the model writes is shaped by the wishes alone. Both are read as the prompt is built and never leave the Mac. A run saves, changes and forgets no memory, whatever its sentence says: only what the owner types in the chat counts. An answer that was written with a memory is dropped from the run when that memory is deleted or says something else, as a prepared reply is. A change that is already waiting stays, as one asked for in the chat does.

### 3. So a tap saves it

Opening access takes the passkey (ADR 0023). A routine opens nothing, so turning one on, changing it, pausing and deleting it all take a tap in the owner's session. A passkey there would only teach the owner to sign without reading.

What keeps this true is in the gate and not on the card: `inputOf` in `packages/gate/src/internal/routines/run.ts` marks every email as one that waits. If a routine's email should ever go by itself, that needs a rule the owner signs, and not a routine.

The gate keeps the list, in one row that the control checkpoint covers. With each routine the row says since when it counts, and since when its end does, so those times are covered as the routines are. A new routine, one that is resumed and one that starts differently count from the change. Another end alone counts from the change too, and leaves the rest as it was.

A change names the list it was made from, and one made from an older list is refused. The card then makes the same change to the newer list. What the owner did not touch stays as it is there, in this routine and in the others. Where the same part changed on both sides, or the routine is gone, the card says so and saves nothing until the owner taps again. A row that does not verify counts for nothing: the owner sees the morning brief alone and that the list could not be verified, and can save a new one. Core is told that the routines are unavailable. It goes on with the list it had, and since the gate proposes nothing meanwhile, its open runs wait.

### 4. The gate holds it, core runs it

Core has the clock, the mail and the model, so it decides when a run is due. It then asks the gate for one step of one run. The gate looks the step up in its own list, fills in the owner's words itself, and checks what core could have wrong:

- the routine is there, is on, has not ended, and has this step;
- the date is one it runs on, its time has come and had not passed when the routine was turned on, and it is the newest that is due;
- the bill is not past due, and not due later than the routine says;
- mail or a bill started it at most 20 times in a day.

The last date of a routine has no later one, so its run can still be made after the next would have come. A refusal says whether the time had passed (`passed`: a later date, a bill past due, a routine that ended) or the owner changed or stopped the routine (`stopped`).

An alert is sent only for a run that these allow, apart from the end and the 20 runs. That steps did not run is also told of a run whose time has passed since, and of one that proposed something before the owner paused or changed the routine. That more came than a routine may run for is told once a day.

The gate does not know the owner's time zone, so a date is refused only when it would be wrong in every one. It counts a routine's runs by what they proposed, from when the owner set the number they end after. Core counts a run from when it was done, or while it is open, so one that began before the number was set and finished after it counts for both. A run that only looked something up is known to core alone. So is mail that ended a routine, which the gate cannot see.

Core sends no text for an `email` or `todo` step, and the gate refuses any. So neither core nor anything it has read can change whom an email goes to or what it says.

### 5. A run has a name, and happens once

A run is named by what it is for: its date in the owner's time zone, the mail, or the bill and its due date. Core writes the run down before its first step. The gate keeps one proposal for each routine, run and step, under a key that nobody else can choose. After a crash core asks again under the same name and gets the same proposal back. One that was let go and never started runs then only if the routine still has the same steps.

- A time follows the owner's time zone, and a day has one run even when its hour comes twice.
- A run missed while the Mac slept happens once after it wakes, or is left out, as the routine says. Only the last one missed counts.
- A step where something went wrong in the gate is asked for again, up to 10 times, and the brief for an hour. The gate knows it by its name, so it is proposed once.
- A run written down while the clock was ahead holds up no date before its own, and its own date has no second one.
- What is more than 20 in a day, or more than 5 from one company, has no run yet. A company is a domain that is somebody's own, with every name under it. At a mail provider each address counts for itself. The owner is told once that day, and it runs on the next: a bill until it is due, a mail until it has run. Mail goes in the order it reached eido, whatever date it gives itself, and the bill that is due first before the others. When there is not room for all, the owner's own files go first. Then come the senders, whoever had the fewest runs that day before the others, and for bills those that the owner has written to before those they have not. All that the owner has not written to share the 5 of one company, those first whose vouched mail eido has had for two weeks, so a flood of new senders holds up no bill of an old one. Their bills start no routine that ends after a number of runs, which its card says. A bill that is past due before it had a run is written down as left out.
- Writing down what is due waits for nothing that a run does. Runs that need the model go one at a time, and those that do not go on beside them, so a slow model makes neither the brief nor another routine late.
- A run that a later date has overtaken goes no further. Core asks before every step, and before it hands over what the model wrote, since the Mac may have slept in between. The owner is told of the steps it is missing, as of any that did not run. A run that never began is skipped, and says why.
- A mail ends a routine only if it came after the routine was given that end. When the owner gives another end to one that had ended, it goes on, and what came in between starts nothing.
- What came by the end of a routine's last date starts it until the day after is over: eido may only find it then, because it came just before midnight or the Mac slept. That holds also when the owner gives it another end on that day. The run of the last date itself is made up for, or left out, like any that was missed.
- When a run makes a new proposal, what the last one still had waiting about the same thing lapses first, so there are never two to answer. A mail is about its thread and its sender together, so an answer from somebody else leaves what waits about the first. What lapsed for any reason is put up again only while it is the newest and the routine still has the same steps.
- A run that may have been made between a backup and its restore is known to nobody, and it may have done its steps. Its steps wait for the owner, however late they are asked for: those of a date that had come when the database was put back, those of a bill that any routine could have started for by then, which is 60 days before it is due, and those of a mail for 14 days. The owner can change such a step like any other, and it goes on waiting.

### 6. Mail can start one, and nothing more

The owner chooses the sender, by a whole address or by a domain that is somebody's own: not one of a mail provider, nor one that names are given out under, like `co.uk`. The gate takes an entry only as it is matched, in plain small letters and with nothing beside it, so what the owner reads is what counts.

Core starts or ends a routine only for mail that arrived after the routine was turned on, and only when the mailbox's provider showed that it is from its From address. That is the same check as the access rules use (ADR 0023, `senderVouched`), so there is one answer to who a mail is from. As there, a mail can hold more than one results header, and only the topmost counts, written by the provider's own server. No verdict is no proof: mail that has none, or that names more than one author, starts nothing. Mail between two Proton accounts has no such header, and Proton's own headers say so (ADR 0023). The author's name has to be in plain ASCII, and the domain is compared in the ASCII form it is registered in.

A mail answers the owner when it names one that they sent, and its author is somebody that mail went to, or has an address at the same domain. For a domain that is not somebody's own only the address counts.

A message that was read from two mailboxes starts one run. It is the same when both its Message-ID and its author are, so nobody can hold a mail back by using its id. For the same reason Proton mail with the Message-ID of a stored one is stored beside it, unless it has the same author or, where nobody is vouched for, the same content, with the HTML and every file in it. Mail stored before eido kept a hash of that is known by its title, text and date. When such a mail is read again, its check is kept only if it is the same to the last byte. Otherwise the stored one stays without, and starts nothing. No two are stored under one reference, whatever a Message-ID looks like, and the gate moves none while several have the approved one. What lies in the sent folder is always stored as the owner's. A mail that got no run on its day is found again until it has one.

A bill is an open obligation with a date and an amount, from a document with nothing in it that reads like instructions to a model. If it came by mail, on its own or attached, the sender is held to the same. The owner's uploads, folders and Drive files need no sender.

A name in the owner's sentence stands for an address only when the owner wrote to it under that name, in a mail they began. A name that a mail gave itself never does.

The text of the mail is read by `ask` and `write` as anything else eido reads, and never fills a blank.

No tool, mail, message or file can store, change or start a routine. A remote assistant can suggest one (`propose_routine`), with a mail or a bill in it only when it may do something about email. A suggestion is kept apart from the list, shows on My day with no alert, and does nothing until the owner turns it on. One that was turned down is not taken again for 30 days, whatever its name, and after three in 24 hours the assistant can suggest none until one of them is a day old. The chat can write one from the owner's own sentence. It opens as a card, and nothing is saved until the owner taps.

**With stand-ins (ADR 0025).** A suggestion may name a hidden person only by their stand-in, and only where nothing the routine makes would show them to the assistant: alone as a recipient or as a mail address to listen for, and in the name of the routine or of its people. A stand-in in a subject, a text, a title, a note or a question is refused, whoever it stands for: what the routine writes on a run is eido's own and reads like any other item, so a name there would say who the stand-in is. The gate puts the person in before it stores the suggestion, and the owner's card names whom it filled in, each with their address. Nothing the assistant is told depends on who that is: the owner's rules are asked as if the person were anyone, repeats are dropped without a word, what is wrong with a routine is said of a made-up person, and a suggestion with a stand-in is never the same one as with the person written out. The control database keeps which addresses were named that way, so that an email a run sends or copies to one vouches for nobody, as any email with a stand-in does.

### 7. One schedule

The morning brief is the first routine, at 7:00 every day until the owner changes it. Its old schedule is gone. A new thing that should happen at a time becomes a step or a routine, never a second clock.

## Consequences

- The owner can see in one place what eido does by itself, when it last did it and when it will again.
- A routine that sends an email needs the owner each time. That is on purpose, and what makes the tap enough.
- Two machines take part in a run, so a run can wait for the gate. Core tells the owner when a step did not run, and why.
- Whoever holds the owner's unlocked session, but not the passkey, can save a routine. It can then put things in front of the owner to approve, and add what the rules let eido do unasked, which that session can already ask for in the chat.
