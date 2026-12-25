# Behavior

What Eido does on its own and what it asks you for, from the owner's side: reads, writes, approvals, models, sync, the Ask panel and the dev panel.

Settings named here are explained in [settings.md](settings.md). When something does not behave as described, see [troubleshooting.md](troubleshooting.md). Decisions behind the rules are in `docs/adr/`.

## The rules that never change

- Only the gate (`packages/gate`) holds credentials and executes external writes (`docs/adr/0001-gate-package.md`). Core, web and the models never see a token.
- Nothing outside changes without your yes or a rule of yours that lets it. What others see, or what cannot be undone, needs your passkey, except an email from Claude that your rules let go and that passes every check.
- Opening access takes your passkey. Closing it never does.
- An agent cannot change its own rules, and a guess about a topic never lets one skip asking.
- Passwords and sign-in codes are hidden from everyone outside your Mac, whatever your rules say. Finding them is not perfect, so keep yours in a password manager.
- There are no tools for money movement or permanent deletes.
- The audit log is append-only.
- Inference is local by default. What you keep in eido leaves your Mac in two ways only: as far as your access rules open it to someone ([Who gets what](#who-gets-what)), and masked Proton mail for Lumo if you signed for that ([Local and remote models](#local-and-remote-models)).

## Connector reads

- A connector is a source of data: Gmail, Google Calendar and Drive, Proton Mail through Bridge, SimpleFIN, Apple Calendar, Things, Messages and local files. Setup and per-connector details are in `infra/connectors.md`.
- A connector reads only after the gate has pinned its manifest (the hosts, routes and daily limit it may use). A connector the gate has not pinned is skipped; see [A connector is unpinned and skipped](troubleshooting.md#a-connector-is-unpinned-and-skipped).
- Network reads for Google and SimpleFIN go through the gate's egress proxy, which attaches the credential, checks the host and route against the pinned manifest and the global allowlist, applies the daily limit, and refuses anything that is not a read. A refusal carries a code; the codes are listed in [Egress refused](troubleshooting.md#egress-refused).
- Local sources (Apple Calendar through the helper, Things, Messages, files) are read through gate-owned helper processes and sockets, not by core directly. The Messages reader needs Full Disk Access (`docs/adr/0017-messages.md`); files are covered in `docs/local-files.md` and `docs/adr/0006-native-file-helper.md`.
- Stored material is checked for integrity and kept at rest as `docs/adr/0007-data-at-rest-boundary.md` and `docs/adr/0008-stored-material-integrity.md` describe.

## Connector writes

- A write starts as a proposal: an intent that core or the model drafts. Nothing leaves the Mac from a proposal.
- You approve an intent on your phone or in the app, with a tap or with your passkey ([Approvals](#approvals-taps-and-passkeys)). Either way the approval is bound to the exact intent by its hash.
- The gate then loads the stored, schema-validated intent, checks its hash, your approval and your rules as they are now, resolves the pinned connector operation and executes it through a gate-owned transport (`docs/gate-executor.md`). There is no browser or HTTP write proxy, and the web and core processes cannot write on their own.
- An intent with neither a valid approval nor a rule that lets it run, a changed body, or an operation outside the pinned manifest is refused and the refusal is audited.
- An approved write that did not run is listed in What eido did under Did not run, with what it was about, why and the next step. A refused one can be retried. For one whose outcome Eido never learned, you say whether it happened; that settles it, and Eido never sends it again.
- My day has one row in Needs you for all of them, "2 changes did not go through", also for writes that ran without asking. One whose outcome only you can say counts until you say it; a refused or failed one counts for 7 days after its last try, since a failed write has nothing left to press. Activity keeps listing the approved ones after that.

## Who gets what

One card, "Who gets what", holds every rule about who may see what and do what (`docs/adr/0023-access-rules.md`).

- **Areas** are email, texts, money, documents, calendar and to-dos. **Parties** are Claude, through the assistant connector, and eido itself. eido reads what you connected; you set what it may do.
- **The main dial** sets where everything starts, from "Closed" to "Relay". It suggests "Balanced": short summaries with private details out, every change asked about except to-dos.
- **A line** overrides the dial for an area, a person or company, a kind of sender, a topic, a topic from someone, or one item. It says how much gets through, what is hidden, and what may be done: change nothing, ask before every change, or make some changes without asking and ask for the rest. The closer line wins. When neither is closer, the more private one does. The least there is above nothing says only that something is there: a count, and no times, also in the calendar.
- **People are matched by address or number.** A person or a company counts for email and texts only, since nothing else says who it is from. Only whoever sent it opens it. Someone who is copied in, or in the same group chat, can only close it. Write a phone number with its country code.
- **Topics are a guess.** It takes a strong guess to open something and a fair one to close it, so a topic you close can still miss an item. Close the area or the person for what must stay closed. A topic never lets a change run without asking.
- **Sensitive subjects** are judged by the model on your Mac in email, texts, money and documents, and what it has not judged yet counts as sensitive. In the lists of your calendar and to-dos only a fixed list of words counts.
- **What is hidden cannot be searched for.** Claude finds an item only by the words it is given of it. Where it gets no dates, asking for fewer days makes no difference. An item closed to it leaves no trace.
- **The test bench** beside the line shows what someone would get of an example or of your own text, with what set it. Your Mac does the real work for it, and nothing you type is kept.
- **Opening** takes your passkey, and the bar names what opens before you sign. **Closing** takes a tap and works at once, also on changes that already wait: the page says how many it would drop. The rules from before stay at hand as a start for new ones.
- **An update shows nobody anything new.** Until you save rules, they match your earlier settings and are never wider. (To-dos did get easier with the update that brought these rules: a tap approves one, and those you already let run have no hourly limit.) Claude's view of the replies you owe stops until your rules open email, and its questions to eido stop until you save rules of your own; the page says so until they are back. A tool you had switched off stays off until then. When eido has better defaults, one list shows what they would open; you pick, and sign once. What you leave out stays as it was. To-do changes that still run from an earlier setting are named there, with a button that ends them with a tap. Closing anything about to-dos ends them too.
- **Suggestions** come from how you answer: asking you less, once you read and approved eight changes of one kind in a month and turned none down, or stopping what you turned down four times. "No thanks" ends one for good.
- When the stored rules do not verify, nobody outside your Mac gets anything and eido asks before every step, until you sign them again.
- What someone has read cannot be taken back. Hiding is good, not perfect: eido can miss a detail. What it finds is taken out before a summary is written, so the summary cannot say it in other words.

When someone wrote a password down in a mail, a text or a note, My day says so in one notice, which names the item and never the password. "Got it" puts it away, and "Don't remind me" turns these notices off.

## Approvals, taps and passkeys

- Some changes need a tap and some your passkey. A tap is enough for what tells nobody else and can be undone: changes to Things to-dos, email drafts, labels, archiving, marking read, and creating, renaming or moving a file. Your passkey is needed to send, reply or forward, for texts, calendar events, Apple reminders, and to trash mail or delete a file. The button says which before you press it.
- Text that tried to give eido orders is marked on its card and always waits, for your passkey. A to-do like that waits for a tap.
- A change you edited takes your passkey, except a to-do or a mail draft. Several that take a tap can be approved together with one tap, but not one that tried to give orders, nor an answer about a fact. Several to-dos, reminders and events can be approved together with one passkey, up to 10, after you have seen every field.
- To-dos that your rules let run have no limit on how many run in an hour, and private words in one do not make it wait. When someone makes a hundred changes in ten minutes you get one alert for that run, however long it goes on. It opens the run in "What eido did".
- Eido never overwrites the words of a to-do it could not read and keep first. Undo puts back each part that still reads as eido left it, also when you changed another part since, and says what it left.
- A passkey approval and an opening control change need a WebAuthn assertion from an enrolled, non-revoked passkey. The web app never holds the signing key; the browser asks the device.
- Control changes that give something are signed: pinning a connector manifest (`manifest.pin`) and opening a setting (`policy.set`) each need a fresh assertion. Taking something away takes a tap: a folder, a conversation, a route, a model key, a connector, stopping eido, or start at login (`docs/gate-signed-control-changes.md`). Removing a passkey still takes a passkey. Control state is anchored to a checkpoint; if it does not verify, the gate routes nothing (`docs/adr/0005-control-state-anchor.md`, `infra/control-checkpoint.md`).
- Enrolling a new device uses a single-use enrolment code, valid for ten minutes. Revoking a device in "Passkeys and devices" stops its approvals from then on.
- The approval queue lists pending approvals. When enough wait at once, the gate sends a nudge push (`EIDO_APPROVAL_NUDGE_THRESHOLD` and `EIDO_APPROVAL_NUDGE_WINDOW_MS`).
- Today and the queue name each waiting to-do, reminder and event by its title. A proposal to complete, cancel or schedule a to-do holds only the to-do's id, so its card also shows what Things calls it, read from core's last sync. That name is there to recognize the to-do by; it is marked as not part of what you sign, and an id core does not know shows nothing extra. When the to-do is already completed or cancelled in Things, or gone from it, the card says so and Turn down becomes the main button, and a schedule date that has passed is pointed out. None of this changes what an approval does.
- A proposal that no longer needs deciding leaves the queue by itself: completing or cancelling a to-do that Things says is completed or cancelled, and completing a reminder that Apple Reminders says is completed. Nothing runs. It ends as rejected by the gate, with one audit row, and "What eido did" says "Already done in Things, so eido let it go". There is no alert. The gate goes only by what Things or Reminders answered it, never by what core says. It reads nothing on a timer for this: after Things was read it asks for a waiting proposal's to-do by id when that to-do has not been in a list for 25 minutes, then hourly, at most ten at a time. A reminder is checked only when its list is read.
- A proposal is left alone for ten minutes after it was made and after its card was last opened, so none goes away while you read or sign it. One that is kept longer on screen and then left the queue answers "Already decided" and signs nothing. A to-do that Things does not find or that is in its Trash, or an event that has passed, proves nothing, so those proposals wait for you, and no proposal goes because of its age.
- After a decision its row says what happened, with Undo when the change has one, and the next waiting card opens; after the last one, the first of those still waiting. Skip does the same without deciding: the card stays in the queue.
- Coming back to the app reads the open cards, the count of what waits and the writes that did not run again, behind what is on screen: rows stay until the new ones arrive, and stay if they cannot be read. A look away of less than 30 seconds reads nothing. Tapping a notification, or the Mac coming back in reach, always reads. Nothing changes under you while you confirm, edit, choose a reason to reject or approve several, and a request that was decided elsewhere in the meantime is said to be gone before another takes its place.
- When the web app opens but core or the gate behind it does not answer, one line above the page says which part, and what could not be read is read again as soon as it answers. The app notices from its own requests: it asks that part once more to be sure, then every 15 seconds while the page is visible. It asks neither while both answer.
- When the alerts you turned on for a device stop by themselves, because the phone or its push service dropped them, My day says so on that device, with a link to turn them on again (which needs your passkey, as the first time) and "Leave them off", which hides the line. A device whose alerts were never on, were turned off in Settings, or are blocked in its own settings shows nothing. Eido asks the gate only on a device that had them on.
- "Approve several" starts with nothing ticked. "Select all" ticks every proposal that may be approved together, up to 10, except those whose to-do is already finished in Things when you press it. Each one that has to be approved on its own says why. You review every field before you confirm.
- Sign-in to the web app is separate from approval and is set up as `docs/adr/0011-web-sign-in-secrets.md` and `docs/auth0-setup.md` describe.

## Routines

A routine is something eido does by itself: at a time that repeats, when mail from someone arrives or answers you, or before a bill is due (`docs/adr/0026-routines.md`). The morning brief is the one it starts with.

- **Turning one on, changing, pausing and deleting it take a tap**, since a routine opens nothing.
- **Changed on two devices:** a save keeps what you changed elsewhere meanwhile. If the same part changed in both places, the card says so and waits for a second tap. A routine that was deleted elsewhere does not come back unless you turn it on.
- **A routine may do no more than eido may.** Each change it wants is decided by your access rules at that moment. A to-do runs if you let eido add those. An email waits for your passkey every single time. Anything the model wrote waits for you too.
- **Emails and to-dos in your own words stay your words.** Only dates are filled in, such as {month} or {next 5}. Nothing from a mail or a file gets into them.
- **It runs once for each day, mail or bill it is for**, however often the Mac restarts. Mail or bills start one at most 20 times a day, and what is more waits for the next day.
- **Only the newest waits.** When a routine runs again before you answered, the older change is let go, and What eido did says so. For mail that is per conversation and sender: an answer from somebody else leaves the first waiting. The same happens when you change what a routine does, or delete it. Pausing keeps what waits. An older change cannot be proposed again either. It stays in the list of what lapsed for three days when it was about a mail or a bill, or when you had edited it.
- **After a restore from a backup** what a routine wants to change waits for you when it may have been done after the backup was made: for a date up to the day of the restore, for a bill due up to 60 days after it, and for mail for 14 days. You can edit it before you approve it.
- The approval says which routine asked, and when the same was last carried out. When you changed what the routine does since, it says that instead.
- **You hear of it** when something waits for you or a step did not run. When it only has something to show, you choose. The alert names no routine.
- Claude can suggest a routine, if your rules let it ask for what is in it. It does nothing until you turn it on, and at most five of its suggestions wait. One that listens for mail or bills needs that it may do something about your email. One you turned down does not come back for 30 days under another name, and after three in 24 hours Claude can suggest none for the rest of them.
- If the stored routines cannot be verified, Routines shows only the morning brief and says so. Nothing they want to change goes through until you save your routines again.

## What eido did and "Done automatically"

- This card lists what eido changed, what it asked you, what was refused or failed, and every sign-in or settings change, newest first, in plain words. Open a row for its exact time, code, id and hash.
- Background reads that worked are left out: they are nearly the whole audit log. Turn on **Show reads** to see every row. Reads that were refused or failed always show. The log itself holds everything either way.
- Every row about one of your to-dos, reminders or events says which one: its title, or, when the change holds only a to-do's id, what Things calls it. The gate reads the name from the stored change when the card is opened and never writes it to the log. Mail, messages and files are not named.
- Many changes in a row that one agent made without asking show as one line, with one Undo for all of them. It names the first few that cannot be undone, and opens to every change in it.
- "Done automatically" on My day shows the last three changes eido made on its own that can be undone or were, with what each was about and the day and time, however long ago they happened.
- Rows written before this version do not say in their code when a file read, a Proton Drive read or a request to a connected service failed, so those older failures show only with **Show reads** on.

## Local and remote models

- Every request runs on the local model (llama-server under a LaunchAgent on the Mac) unless all of these hold: the task kind is on the remote-eligible list in code, you signed an assignment for it, and the request goes through the gate (`docs/adr/0012-remote-inference-buckets.md`, `docs/adr/0014-google-stays-on-rest.md` for the Google boundary).
- With no signed assignment, every request runs locally. This is the shipped state.
- This is about models that answer for eido. What Claude gets through the assistant connector is up to your access rules, above.
- Mail, calendar, file, finance and message content, and any fenced material, never go to a remote model, whatever the assignment says, with one exception that you turn on yourself:
  - One kind of mail can leave the Mac, and only if you sign for it: a bucket for `digest.summarize` with Lumo as its vendor sends sections of Proton Mail threads to Lumo to be summarized. The gate first swaps names, addresses, phone numbers, amounts, links, codes and long numbers for random labels and puts them back in the reply. It finds them the same way as it does for your access rules, and a section in which it still finds a password or a sign-in code stays on the Mac. Mail from Gmail, threads with another Proton user on them, mail to yourself, attachments, any thread in which someone wrote down a password, and any section that uses a word on the health, legal or money list stay on the Mac. A person named only in the text of the mail is not masked. Masked mail travels under TLS and Proton's servers read it, as with any plain API call.
- Models and the llama LaunchAgent are managed on the AI model card or with `pnpm --filter @eido/infra llama` (`infra/llama-server.md`). A model must pass the chat template check before it is used.
- Text read from outside (mail bodies, web pages, messages) is treated as untrusted when it reaches a model. How well that holds is measured in `docs/injection-eval.md` and `docs/eval.md`.

## Sync

Core pulls from each pinned connector on a timer. Intervals in the code (`packages/core/src/main.ts`):

| Job                                | Interval   |
| ---------------------------------- | ---------- |
| Gmail, Proton Mail, Apple Calendar | 5 minutes  |
| Things                             | 10 minutes |
| Messages                           | 60 seconds |
| Local files                        | 30 minutes |
| Drive                              | 24 hours   |
| SimpleFIN check                    | 15 minutes |
| Conversation digest sweep          | 60 seconds |
| Triage tick                        | 15 minutes |
| Extraction backfill tick           | 5 minutes  |

- Things is read every 10 minutes (`EIDO_THINGS_SYNC_MINUTES`), and sooner when it matters: before a routine reads it, the morning brief among them, when you ask Ask, speak a voice turn or use the request box and the last read is over 2 minutes old, and when the Mac wakes. The read starts with the question, beside the first model call. Only an answer that needs it waits, up to 3 seconds from the start: a search, a question about one to-do, and a request for a change. Small talk, general questions, calendar items, notes and settings never wait. A change Eido made in Things itself reaches Core on the next of these reads. After a read that failed slowly, Things is left alone for five times as long as that read took (at most until the next one is due), so a Things that is busy is not asked again every minute.
- The gate reads one Things list at a time and gives each up to 45 seconds. When Things does not answer in time, is not open, or macOS does not let Eido use it, Connections says which, and Claude is told the same by `connector_health` (`timeout`, `app_not_open`, `access_refused`).
- Local files, when you turn them on (`EIDO_FILES_SYNC`), are read every 30 minutes, and a newly approved folder within a minute. A folder that could not be read is tried again after a minute, then after five. An unchanged file is not sent to the model again.
- An Apple Calendar run that finds nothing new starts no other work. Replies and due dates are still looked at every 15 minutes, on the triage tick.
- Drive is asked what changed once a day (`EIDO_DRIVE_CHECK_HOURS`), and when you put a question to Ask and the last check is over 15 minutes old. Files whose content changed are then downloaded, newest first, at most 20 a minute and never with the last fifth of the daily request budget, so a first read of a large Drive takes days. A file waiting its turn is not in the index yet (ADR 0014 Google).
- A to-do finished in Things is finished in Eido. A change is told from the to-do itself, not only from its modification date, which Things gives without a time. An open to-do that is in none of the five lists any more is asked for by its id, at most 10 a run: a completed one is marked done, a cancelled or deleted one is dismissed and leaves search (one that Things does not find at all, only after a second look an hour later), and one still open (in a Someday project, for example) is left alone and asked for again a day later. When a list cannot be read, nothing is closed.
- A due date Eido finds in your mail or files raises an "add to calendar" card. A dated Things to-do does not: it already has its date in Things, and it shows in the brief.
- SimpleFIN is checked every 15 minutes and synced when its last sync is 6 hours old, or once a day at `EIDO_SIMPLEFIN_SYNC_TIME` when that is set, within SimpleFIN's 24 requests a day. A read that never connected (no network, the name did not resolve, or the connection timed out while it was being opened) does not count against the 24; a timeout after that or a dropped connection does.
- Gmail, Proton Mail and SimpleFIN come back by themselves. When a read did not get past the Mac, because it has no internet or Proton Mail Bridge is closed, Core does not wait for the next check in the table: it tries again after half a minute, then every minute. While the Mac cannot reach two services, My day and Connections say once that it is offline. A service that was reached and failed is left alone for longer, up to 5 minutes for each try.
- Reply drafts and proposals are each limited to 30 per hour, and at most 5 proposal intents are kept per request.
- A failed read backs off; the gate opens the connector after repeated failures and closes it again by itself (`connector_open`).
- My day and Connections say why a connector is not working and the one step that fixes it, from the same rule (`apps/web/lib/connector-problem.ts`). My day names one that needs you in a line above the day; the rest of the connectors are at the end of the page.
- A connector the gate has not pinned is skipped, not queued.
- Core logs `connector_health_changed` to its log when a connector's health differs from the last projection it read from the gate: one record with `connector`, `from`, `to` (`healthy`, `degraded`, `open`, `unavailable` or `unknown`) and `reason` (the gate's last error code through the log redactor, or `recovered`; warn level, info on recovery). A poll that changes nothing logs nothing. A connector first seen healthy logs nothing; one first seen unhealthy logs `from: unknown`.
- Reply tracking is described in `docs/reply-tracking.md`; mobile push in `docs/push-reliability.md`.

## Morning brief

- The brief is the first of the routines (below), and the one there is before you change anything: every day at 07:00 in your timezone, from the ledger, with no model call. Change its time, pause it or delete it like any other routine. It is made at that time also while the gate is down.
- One brief is made a day. A brief that was there when routines arrived counts as that day's.
- `GET /brief/latest`, which My day shows, leaves out a line once its obligation is done or dismissed or its extraction is confirmed, and "3 more" counts only what is still open. When everything is settled the brief says so. The stored brief keeps every line, and `GET /brief/:date` serves it as it was made.
- A bill that looks paid (below) keeps its line and its place in the brief, with "looks paid Oct 28" after it. It is not left out: the match is a hint, and a bill dropped from the brief by mistake would be a missed payment.

## When a routine runs

Core keeps the clock of the routines you saved (`packages/core/src/routines/`, `docs/adr/0026-routines.md`). It looks every minute, and asks the gate for each change.

- **Times** are in your timezone, also when it changes. A time that the clocks skip in spring runs right after the gap, and one that comes twice in autumn runs once. Day 31 is the last day of a shorter month.
- **Once for each day, mail or bill.** The run is written down before its first step, and each step before the next, so a restart goes on where it stopped and does nothing twice.
- **Missed while the Mac slept or was off:** the routine says whether it runs once when the Mac is back, however many times it missed, or skips it. A run that comes more than 15 minutes after its time is shown as late. A daily brief missed on an earlier day is not made up for: today's takes its place. The last date of a routine is one it can miss like any other. The last runs of a routine say why one was left out: the Mac was asleep, the routine had ended, a newer run came first, or a bill was past due.
- **Nothing waits for the model.** A run that has come to a step for the model on the Mac waits its turn there, one at a time. The clock, the morning brief and every step that needs no model go on meanwhile.
- **What it reads is fresh.** After a start or a sleep of more than about 3 minutes, each run that reads your mail or files waits until Gmail, Proton Mail and Things have each been read to the end once and what they brought in has been extracted. It waits 10 minutes at most. A connector that is not pinned, or is held back until its next retry, is not waited for.
- **Mail starts one** only when it came in after you turned the routine on, and only from a sender that Gmail or Proton vouched for when it arrived. That takes a check that passed for the sender's own domain (DMARC, or DKIM or SPF for a domain without a DMARC policy). Mail from a domain that proves nothing about its senders, that failed a check, that names two senders, or that was already in a mailbox when eido first read it, starts and ends nothing. Neither does mail stored before eido kept this. The same message in two accounts starts one run. An automatic reply is no answer. A mail that answers you is told from the thread of a mail you sent, and has to come from somebody that mail went to, or from the same company: at a mail provider only the address itself counts. Write a sender as one address or as a company's own domain, in small letters; a mail provider's domain, or one like `co.uk`, is nobody's own.
- **A bill** starts one the days before it is due that you chose, or as soon as eido learns of it when that is later. A bill has an amount and a date. One that came by mail counts only from a sender that was vouched for, as above, so bills from mail stored before eido kept this start nothing. Your own files need no sender. Nothing counts from a document with text in it that tries to steer a model, and dated to-dos of Things are no bills.
- Mail and bills start a routine at most 20 times in 24 hours, and at most 5 times for one company, however many addresses it writes from. A company is its own domain with every name under it. At a mail provider each address counts for itself. What comes after that waits, you are told once that day, and it runs when there is room again: a bill until it is due, a mail until it has run. Mail goes in the order it reached eido, and the bill that is due first goes before the others. When there is not room for all, bills in your own files go first, then senders take turns, so one who writes a lot holds up nobody else. Bills from senders you have written to go before bills from others. All those others together have 5 a day, first the ones whose mail eido has had for two weeks, and their bills start no routine that ends after a number of runs. A bill that is past due before it got its run is on the routine's card as left out.
- **An end** counts from when you set it: mail from before does not end the routine. Give a routine that has ended another end and it goes on from then; what came in between starts nothing. A number of runs counts from then too, with a run that was under way and finished after. Mail that came on the last day still gets its run when eido finds it the day after, for instance because the Mac slept that evening, and so does a bill whose time came that day. That stays so when you move the end on the day after.
- **Looking something up** and **writing something new** use the model on the Mac and nothing else, whatever you allow other models. What it reads has passwords taken out. An answer is text: nothing in a mail, a text message or a file can make, change or start a routine.
- **When a step cannot run,** the reason is written down and you are told, and the next steps still run. While the gate is down a run waits for it, until the next one is due: then what is missing did not run, and you are told once the gate is back. A run also goes no further when the Mac slept through one of its steps until the next one was due. A step is tried once a minute, 10 times, when the model does not answer, when the brief cannot be made, or when something goes wrong in the gate; an email or a to-do is still proposed once. What the gate refuses is not tried again.
- **Changing** when a routine runs or what it does stops a run that is under way. Another time or another end starts its count of runs again, and other steps leave it as it was. A new name changes neither.
- While the gate cannot be reached, or cannot verify the routines, core goes on with the list it last read, and what they want to change waits.
- **Try it** does each step for real except the changes: the gate says what would become of each. **A sentence in the chat** such as "every month on the 1st email Rowan that the rent goes out on the 5th" comes back as a filled-in card. Neither saves anything. The model only fills in the form: an address has to be in your sentence or belong to the one person of that name you have written to, and a date has to be in the sentence. What is missing the card asks for.
- `GET /routines` on core's API says when each runs next and what its last runs came to. `POST /routines/try` and `POST /routines/draft` are the two above. All three are for the owner alone.

## Due soon and Bills and dates

- Due soon on My day shows the 5 rows due first (3 on a phone) and always everything due today and tomorrow. "14 more" opens the rest in Bills and dates. The date on My day, "Today", "Tomorrow" and "2 days overdue" are counted in your profile's time zone, as the brief is, wherever the phone is. With no time zone in your profile, the phone's date counts.
- Bills and dates leaves out the version of a Things to-do that an edit replaced. A to-do you or Things dismissed is still listed.
- **Looks paid.** When the bank shows the payment of an open bill, the bill says so in Due soon and in Bills and dates: "Looks paid: $186.00 to RIVERSIDE ELEC on Oct 28", with "Mark as paid" and "Not paid". Eido never closes a bill by itself. "Mark as paid" is the ordinary change to done, recorded in the audit log, and "Undo" reopens it while the card is open. "Not paid" hides the suggestion on that device and changes nothing else; a payment on another day is a new suggestion.
- The match is worked out by code each time the list is read, from the stored bank transactions (`packages/core/src/ledger/looks-paid.ts`). It uses no model, stores nothing, and goes to no model, notification or assistant tool. A payment fits when it is posted money out of exactly the bill's amount and currency, from an account of the bill's entity, from 30 days before the due date to 7 days after it and not before the date of the bill, and the bank's description shares a word with the bill's party (words like "payment", "online" or "bank" do not count).
- Eido says nothing when anything else could be the answer: a second payment of that amount in the window in any account, another bill of that amount (a done one too, or an unpaid one up to 60 days late), the same amount coming back in (a refund, a returned payment, a transfer between your own accounts), a bill with no amount, party or due date, or a pending payment. So a card payment is not matched when the card's own account is synced too, since the same amount arrives there.

## The chat

- The chat is the whole app. A message that is only the name of something eido shows ("what's waiting", "my bills") opens its card at once and goes to no model. Everything else is a question or a request.
- It answers from your local index with the local model. It cites the items it used.
- While an answer is being written, the chat first shows what the search found: up to five items, best match first. The answer may use others. An item whose text looks like an injection attempt is listed without its title. The assistant role gets the answer and its sources, not this list.
- The words appear as the local model writes them, for a search, a question about a to-do or a calendar item, and plain conversation. Settings answers and proposals come whole. The checked answer replaces the words.
- Cancel stops the model at once, so the next question does not wait for it. Your question stays in the thread with no answer and goes back into the box, and nothing more is proposed. If a change had already reached the gate when you pressed Cancel, the question ends instead: its answer, with what was proposed, is stored in the thread, so that asking again does not do it twice. It does not count as a model failure: no other model is tried. A stop is `POST /api/core/ask/stop` with the `askId` that the question was sent with.
- In a long conversation the older turns go to the model as a summary, kept with the conversation. The next questions use it again, and only turns that no longer fit are added to it. Dates and source tags are carried over by code. If a turn it covers is not what it was, it is made anew.
- Core goes on with a question when the phone locks or loses signal, and stores the answer in the thread. A closed connection alone never stops a streamed question; a caller that asks for a plain JSON answer and goes away does stop it. The chat then looks in the thread before anything runs again: at once, when the Mac is reachable again, and every 15 seconds for the first 5 minutes while the page is open. It shows the answer, or says whether Eido is still working on the question or never got it. "Ask again" is the only thing that runs it twice.
- "The local model is not responding" is shown only when core says the model failed or is busy, for a question and for a request alike. When the 30 requests of the hour are used up, the chat says that instead. An ended session goes to unlock.
- When a request comes back with nothing, because the model is down, found no action or could not use the words, or the hour's requests are used up, the chat offers "Add it to Things as written". That needs no model: the first line becomes the title of a new to-do and any other lines its notes. It always waits for your approval, and Waiting for you opens on it.
- After a request, the chat says what each change was called and what became of it, asks which mail account, calendar or list to use when more than one fits, and opens Waiting for you on the first one that waits.
- Text typed in the question box, and which cards are open, stay in the browser tab through a reload. What a card shows is not kept. Signing out, locking and an ended session clear it with the rest of the kept data.
- A sentence that asks for something again and again is answered with a filled-in routine card, whose words are not the model's. It begins when you turn it on there. The card stays until the page is loaded again; what the conversation keeps is the text.
- It can draft a proposal, which becomes an intent waiting for your approval like any other. It cannot execute a write and cannot change settings.
- A question about your settings (connectors, tool limits, permissions, passkeys, push) runs in settings mode on the local model with the settings toolkit below. It never runs on a remote model.
- A proposed settings change shows as a card with its from and to values. A tool-limit card is confirmed in place: with a tap when it only tightens something, with your passkey otherwise. A connector re-pin card opens Connections. Nothing changes until you confirm.
- Asked through the assistant role, settings mode only reads; it proposes nothing.

## Voice turns

- `POST /api/core/voice/turn` takes `{ "transcript": "...", "readOnly"?: true }` and answers `{ "status", "spoken", "proposals"?, "reason"? }`. It runs the Ask pipeline above on one spoken question, with no conversation, and returns the answer as speech: citation tags removed and at most 600 characters.
- Every model call of a voice turn carries the task kind `voice.turn`, which is not on the remote-eligible list. A voice turn always runs on the local model, whatever bucket you sign.
- A voice turn executes no write. A settings change you ask for comes back as a proposal, which you confirm like any other card.
- The role comes from the role assertion, as for Ask (ADR 0010): with a role key set, a turn with no valid assertion is refused, and an assistant turn gets the read tools and no proposal. `readOnly: true` does the same for the owner. The Siri shortcut on the iPhone always sends it.
- Core logs one `voice.turn` record per turn with the route and outcome (`answered`, `no_match`, `refused`, `invalid`, `failed`, or `stopped` when the caller went away) under the request id. The transcript, the answer and any error text are never logged or audited.

## Settings toolkit

- Core has a settings toolkit (ADR 0015): `docs`, `tools`, `settings_read`, `stack_settings_read`, `model_profiles_read` and `inference_capabilities_read` read, and `tool_limit_prepare` and `connector_pin_prepare` propose. No tool changes a setting, and none reads or changes who gets what. A proposal names the ceremony; the change happens only when you confirm it.
- Claude can reach the gate as a custom connector through a relay the gate dials out to (ADR 0018, `infra/assistant-relay/`). What it gets and may do are your access rules, and `EIDO_ASSISTANT_SURFACES` caps that on the Mac. On an eido where you set nothing, it reads your to-dos and calendar with numbers, contact details and sensitive subjects hidden, and every change it asks for waits.
- With your rules' leave Claude can look at mail, texts, money and documents, each item as far as you opened it, ask a question that eido answers on the local model from the email, texts, documents, calendar and to-dos open to Claude (never from money), and see how many replies you owe. Core answers these through a job queue on the gate, so the gate still never calls core.
- Claude can propose an email from Gmail or Proton Mail when your rules let it act in email. It waits in "Waiting for you" with the account, every recipient, the subject and the whole text, all of which you can change first, and needs your passkey. Where your rules let it send without asking, an email goes without asking only to an address you approved before at a domain you confirmed as a business, or to someone with a line of their own that says so. It still waits when it has a link, a secret, or words about money, contracts, taxes, law or health, when it goes to more than five people, when you turned a similar one down, and after ten in a day. If the stored record of an email that was sent, turned down or discarded was altered, every email waits for 30 days. The card says what holds the email and shows every warning that is so: a domain that looks like one you know, a text that may hold a password, one you turned down before, or one that was already sent. Activity names the reason one went. No push alert is sent.
- `settings_read` reads what the gate reports for connectors, what eido itself may do under your rules, devices, push and tool limits. It carries no account, credential, token or message content.
- `stack_settings_read` reads which `stack.env` settings are set. It shows a value only for a port, a 0 or 1 flag, a count, a time of day or a fixed word; a path, host, address, URL, identifier, key or hash shows as set or unset. Ask never changes a stack setting.
- `model_profiles_read` reads the local model profiles: id, size, whether the file is on disk at the right size, whether it passed the template check, whether it ships with Eido or was added, and which is active. The model name shows only for a profile that ships with Eido. `inference_capabilities_read` reads which task kinds may leave the Mac, the vendors, whether each has a key (never the key) and the list limits. Ask changes neither: models are switched on the Mac, and routes are proposed with `inference_route_prepare`.
- Each tool's limits (on or off, and the approval a change needs) are a table you sign; turning a tool off or making it stricter takes a tap. With none signed, every tool has its default. A signed table can turn a tool off or ask for a stronger approval, never a weaker one. When the gate cannot read or verify the table, only the read tools are offered.
- Passkey revocation, access changes, money movement and permanent deletes are never tools.
- A turn that holds fenced mail, message, file or calendar text is offered the read tools only.
- Every call writes an audit row with the tool, the outcome and a request id, never its arguments. If the gate does not write the row, the call fails.

## Dev panel

- The dev panel exists only under `next dev` (`NODE_ENV` is `development`). A production build has no `/dev/diagnostics` route and no Dev tab.
- It shows redacted gate, core and web logs (at most 200 rows per file, refreshed every 10 seconds), connector health with the egress hint for each code, probes of the gate and core, and the `EIDO_*` setting names the web process sees as set or unset. It never shows a value.
- It is read-only: it cannot restart a process or change a setting.

## Settings and restarts

- Settings live in `stack.env`, in the process environment, or, for a few, in the app. The environment wins over the file.
- A change applies when the process that reads it restarts. Restart on "Is eido healthy" covers core and llama only; gate, web, edge and egress settings need `pnpm stack:stop` and `pnpm stack:prod --background`. The entry for each name says which applies.
- Keys that grant trust (vault file, self-signed certificate allowance, plane, core role key, helper paths) are refused through the settings API and can be written only by the local setup command (`pnpm stack:setup`).
- The stack and its planes are described in `infra/README.md`, `infra/plane-split.md` and `docs/adr/0003-plane-split.md`; the Mac-only host decision is `docs/adr/0013-host-is-mac-only.md`.
