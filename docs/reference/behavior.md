# Behavior

What Eido does on its own and what it asks you for, from the owner's side: reads, writes, approvals, models, sync, the Ask panel and the dev panel.

Settings named here are explained in [settings.md](settings.md). When something does not behave as described, see [troubleshooting.md](troubleshooting.md). Decisions behind the rules are in `docs/adr/`.

## The rules that never change

- Only the gate (`packages/gate`) holds credentials and executes external writes (`docs/adr/0001-gate-package.md`). Core, web and the models never see a token.
- Nothing outside changes without your yes or a rule of yours that lets it. What others see, or what cannot be undone, needs your passkey, except an email from Claude that your rules let go and that passes every check.
- Opening access takes your passkey. Closing it never does.
- An agent cannot change its own rules, and a guess about a topic never lets one skip asking.
- Passwords, sign-in codes and links that sign someone in are hidden from everyone outside your Mac, whatever your rules say, also where only another part of the same item says what they are. Claude cannot replace a text when part of it is hidden from it. Finding them is not perfect, so keep yours in a password manager.
- There are no tools for money movement or permanent deletes.
- The audit log is append-only.
- Inference is local by default. What you keep in eido leaves your Mac in two ways only: as far as your access rules open it to someone ([Who gets what](#who-gets-what)), and masked Proton mail for Lumo if you signed for that ([Local and remote models](#local-and-remote-models)).

## Connector reads

- A connector is a source of data: Gmail, Google Calendar and Drive, Proton Mail through Bridge, SimpleFIN, Apple Calendar, Things, Messages and local files. Setup and per-connector details are in `infra/connectors.md`.
- A connector reads only after the gate has pinned its manifest (the hosts, routes and daily limit it may use). When eido's own copy of a manifest is newer, the connector's card lists everything it would open or take away (tools, hosts, routes, scopes and limits), also for a connector that was turned off, and your passkey approves exactly that list. A connector the gate has not pinned is skipped; see [A connector is unpinned and skipped](troubleshooting.md#a-connector-is-unpinned-and-skipped).
- Network reads for Google and SimpleFIN go through the gate's egress proxy, which attaches the credential, checks the host and route against the pinned manifest and the global allowlist, applies the daily limit, and refuses anything that is not a read. A refusal carries a code; the codes are listed in [Egress refused](troubleshooting.md#egress-refused).
- Local sources (Apple Calendar through the helper, Things, Messages, files) are read through gate-owned helper processes and sockets, not by core directly. The Messages reader needs Full Disk Access (`docs/adr/0017-messages.md`); files are covered in `docs/local-files.md` and `docs/adr/0006-native-file-helper.md`.
- Stored material is checked for integrity and kept at rest as `docs/adr/0007-data-at-rest-boundary.md` and `docs/adr/0008-stored-material-integrity.md` describe.

## Connector writes

- A write starts as a proposal: an intent that core or the model drafts. Nothing leaves the Mac from a proposal.
- You approve an intent on your phone or in the app, with a tap or with your passkey ([Approvals](#approvals-taps-and-passkeys)). Either way the approval is bound to the exact intent by its hash.
- The gate then loads the stored, schema-validated intent, checks its hash, your approval and your rules as they are now, resolves the pinned connector operation and executes it through a gate-owned transport (`docs/gate-executor.md`). There is no browser or HTTP write proxy, and the web and core processes cannot write on their own.
- An intent with neither a valid approval nor a rule that lets it run, a changed body, or an operation outside the pinned manifest is refused and the refusal is audited.
- An approved write that did not run is listed in What eido did under Did not run, with what it was about, why and the next step. A refused one can be retried. For one whose outcome Eido never learned, you say whether it happened; that settles it, and Eido never sends it again.
- My day has one row in Needs you for all of them, "2 changes did not go through", also for writes that ran without asking. One whose outcome only you can say counts until you say it; a refused or failed one counts for 7 days after its last try, since a failed write has nothing left to press. What eido did keeps listing the approved ones after that.

## Who gets what

One card, "Who gets what", holds every rule about who may see what and do what (`docs/adr/0023-access-rules.md`).

- **Areas** are email, texts, money, documents, calendar and to-dos. **Parties** are Claude, through the assistant connector, and eido itself. eido reads what you connected; you set what it may do.
- **The main dial** sets where everything starts, from "Closed" to "Relay". It suggests "Balanced": short summaries with private details out, every change asked about except to-dos.
- **A line** overrides the dial for an area, a person or company, a kind of sender, a topic, a topic from someone, or one item. It says how much gets through, what is hidden, and what may be done: change nothing, ask before every change, or make some changes without asking and ask for the rest. The closer line wins. When neither is closer, the more private one does. The least there is above nothing says only that something is there: a count, and no times, also in the calendar.
- **People are matched by address or number.** A person or a company counts for email and texts only, since nothing else says who it is from. Only whoever sent it opens it. Someone who is copied in, or in the same group chat, can only close it, also when they never write there. So a line for one person opens your conversation with them, and never a group. Write a phone number with its country code.
- **Topics are a guess.** It takes a strong guess to open something and a fair one to close it, so a topic you close can still miss an item. Close the area or the person for what must stay closed. A topic never lets a change run without asking.
- **Sensitive subjects** are judged by the model on your Mac in email, texts, money and documents, and what it has not judged yet counts as sensitive. In the lists of your calendar and to-dos only a fixed list of words counts.
- **What is hidden cannot be searched for.** Claude finds an item only by the words it is given of it. Where it gets no dates, asking for fewer days makes no difference. An item closed to it leaves no trace.
- **Texts to people.** Claude can propose a text only where a line lets it act on that person's texts, or on all of them; no setting of the dial does. It answers one item it was shown, to the one person in that conversation, and never a group. The text always waits for your passkey, and the card shows the name from your contacts with the number or address. At most ten wait at once, and words you turned down for an item are not proposed for it again for a day.
- **The test bench** beside the line shows what someone would get of an example or of your own text, with what set it. Your Mac does the real work for it, and nothing you type is kept.
- **Opening** takes your passkey, and the bar names what opens before you sign. **Closing** takes a tap and works at once, also on changes that already wait: the page says how many it would drop. The rules from before stay at hand as a start for new ones.
- **What you have not saved** stays in the tab until you save or cancel it, also when your session runs out. Signing out clears it.
- **An update shows nobody anything new.** Until you save rules, they match your earlier settings and are never wider. (To-dos did get easier with the update that brought these rules: a tap approves one, and those you already let run have no hourly limit.) Claude's view of the replies you owe stops until your rules open email, and its questions to eido stop until you save rules of your own; the page says so until they are back. A tool you had switched off stays off until then. When eido has better defaults, one list shows what they would open; you pick, and sign once. What you leave out stays as it was. To-do changes that still run from an earlier setting are named there, with a button that ends them with a tap. Closing anything about to-dos ends them too.
- **Suggestions** come from how you answer: asking you less, once you read and approved eight changes of one kind in a month and turned down or edited none, or stopping what you turned down four times. "No thanks" ends one for good.
- When the stored rules do not verify, nobody outside your Mac gets anything and eido asks before every step, until you sign them again.
- What someone has read cannot be taken back. Hiding is good, not perfect: eido can miss a detail. What it finds is taken out before a summary is written, so the summary cannot say it in other words.

When someone wrote a password down in a mail, a text or a note, My day says so in one notice, which names the item and never the password. "Got it" puts it away, and "Don't remind me" turns these notices off. An item in it opens a card that hands you to your own password manager: open it, let it make a new password on the site's own page, then say you changed it. eido then offers to archive the mail or move it to trash, which you approve like any other change. A text, a file or a to-do is yours to clean up. eido never makes or asks for a password. The card never shows it, and links to no site the item names.

## Approvals, taps and passkeys

- Some changes need a tap and some your passkey. A tap is enough for what tells nobody else and can be undone: changes to Things to-dos, labels, archiving, marking read, and creating, renaming or moving a file. It is enough for an email draft too, which stays until you delete it in your mail. A draft that may hold a password or a code always waits for that tap. Your passkey is needed to send, reply or forward, for texts, calendar events, Apple reminders, and to trash mail or delete a file. The button says which before you press it. A tap counts for what was on your screen: when the change is not the same any more, nothing is done, and the card says "Changed. This is how it is now." and waits for another press.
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
- A question of yours that names a password, a PIN, a code, a sign-in or a key stays on the Mac, whatever you signed.
- This is about models that answer for eido. What Claude gets through the assistant connector is up to your access rules, above.
- Mail, calendar, file, finance and message content, and any fenced material, never go to a remote model, whatever the assignment says, with one exception that you turn on yourself:
  - One kind of mail can leave the Mac, and only if you sign for it: a bucket for `digest.summarize` with Lumo as its vendor sends sections of Proton Mail threads to Lumo to be summarized. The gate first swaps names, addresses, phone numbers, amounts, links, codes and long numbers for random labels and puts them back in the reply. It finds them the same way as it does for your access rules, and a section in which it still finds a password or a sign-in code stays on the Mac. Mail from Gmail, threads with another Proton user on them, mail to yourself, attachments, any thread that speaks of a password, a PIN, a code or a sign-in, and any section that uses a word on the health, legal or money list stay on the Mac. A person named only in the text of the mail is not masked. Masked mail travels under TLS and Proton's servers read it, as with any plain API call.
- Models and the llama LaunchAgent are managed on the AI model card or with `pnpm --filter @eido/infra llama` (`infra/llama-server.md`). A model must pass the chat template check before it is used.
- A second, smaller local model can run beside the main one. It is off until you set it up with `llama use <id> --small` (`infra/llama-server.md`, "A second, smaller model"). It then takes the short jobs: picking what a typed question asks for, summing up a thread and naming a document's type. It is on this Mac like the main model, so it may read the same content. When it is stopped or gives no usable answer, the main model does the job. When the two do not fit in memory together, the main model runs and the small one is stopped.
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

- Things is read every 10 minutes (`EIDO_THINGS_SYNC_MINUTES`), and sooner when it matters: before the morning brief, when you ask Ask, speak a voice turn or use the request box and the last read is over 2 minutes old, and when the Mac wakes. The read starts with the question, beside the first model call. Only an answer that needs it waits, up to 3 seconds from the start: a search, a question about one to-do, and a request for a change. Small talk, general questions, calendar items, notes and settings never wait. A change Eido made in Things itself reaches Core on the next of these reads. After a read that failed slowly, Things is left alone for five times as long as that read took (at most until the next one is due), so a Things that is busy is not asked again every minute.
- The gate reads one Things list at a time and gives each up to 45 seconds. When Things does not answer in time, is not open, or macOS does not let Eido use it, Connections says which, and Claude is told the same by `connector_health`, in the words the app uses.
- Local files, when you turn them on (`EIDO_FILES_SYNC`), are read every 30 minutes, and a newly approved folder within a minute. A folder that could not be read is tried again after a minute, then after five. An unchanged file is not sent to the model again.
- An Apple Calendar run that finds nothing new starts no other work. Replies and due dates are still looked at every 15 minutes, on the triage tick.
- Drive is asked what changed once a day (`EIDO_DRIVE_CHECK_HOURS`), and when you put a question to Ask and the last check is over 15 minutes old. Files whose content changed are then downloaded, newest first, at most 20 a minute and never with the last fifth of the daily request budget, so a first read of a large Drive takes days. A file waiting its turn is not in the index yet (ADR 0014 Google).
- A to-do finished in Things is finished in Eido. A change is told from the to-do itself, not only from its modification date, which Things gives without a time. An open to-do that is in none of the five lists any more is asked for by its id, at most 10 a run: a completed one is marked done, a cancelled or deleted one is dismissed and leaves search (one that Things does not find at all, only after a second look an hour later), and one still open (in a Someday project, for example) is left alone and asked for again a day later. When a list cannot be read, nothing is closed.
- A due date Eido finds in your mail or files raises an "add to calendar" card. A dated Things to-do does not: it already has its date in Things, and it shows in the brief.
- SimpleFIN is checked every 15 minutes and synced when its last sync is 6 hours old, or once a day at `EIDO_SIMPLEFIN_SYNC_TIME` when that is set, within SimpleFIN's 24 requests a day. A read that never connected (no network, the name did not resolve, or the connection timed out while it was being opened) does not count against the 24; a timeout after that or a dropped connection does.
- Gmail, Proton Mail and SimpleFIN come back by themselves. When a read did not get past the Mac, because it has no internet or Proton Mail Bridge is closed, Core does not wait for the next check in the table: it tries again after half a minute, then every minute. While the Mac cannot reach two services, My day and Connections say once that it is offline. A service that was reached and failed is left alone for longer, up to 5 minutes for each try.
- A mail that Eido cannot read, because its parts nest too deep or its headers are too long, is stored by its sender, subject and date, and says "Eido could not read this message. Open it in your mail app." in place of its text. The mail after it is read as usual. One that is out of all proportion is read up to a limit, says so at the end, and is marked as having a link that may not go where it says.
- Reply drafts and proposals are each limited to 30 per hour, and at most 5 proposal intents are kept per request.
- A failed read backs off; the gate opens the connector after repeated failures and closes it again by itself (`connector_open`).
- My day and Connections say why a connector is not working and the one step that fixes it, in the words of the doctor (`apps/web/lib/connector-trouble.ts`). My day names one that needs you in a line above the day; the rest of the connectors are at the end of the page.
- A connector the gate has not pinned is skipped, not queued.
- The gate writes down each minute that it is awake. A gap of more than three minutes is an outage: eido was stopped, the Mac restarted, eido stopped unexpectedly, the Mac slept, or the relay to Claude was out of reach. Each is one row in What eido did, and `connector_health` tells Claude when the last one was and why. The last 100 are kept.
- Core logs `connector_health_changed` to its log when a connector's health differs from the last projection it read from the gate: one record with `connector`, `from`, `to` (`healthy`, `degraded`, `open`, `unavailable` or `unknown`) and `reason` (the gate's last error code through the log redactor, or `recovered`; warn level, info on recovery). A poll that changes nothing logs nothing. A connector first seen healthy logs nothing; one first seen unhealthy logs `from: unknown`.
- Reply tracking is described in `docs/reply-tracking.md`; mobile push in `docs/push-reliability.md`.

## Morning brief

- One brief is made a day, at the first minute past 07:00 in your timezone, from the ledger, with no model call.
- After core starts, or the Mac was asleep for more than about 3 minutes, a brief that is due waits until Gmail, Proton Mail and Things have each been read to the end once and what they brought in has been extracted, so it is not made from yesterday's data. It waits 10 minutes at most. A connector that is not pinned, or is held back until its next retry, is not waited for.
- `GET /brief/latest`, which My day shows, leaves out a line once its obligation is done or dismissed or its extraction is confirmed, and "3 more" counts only what is still open. When everything is settled the brief says so. The stored brief keeps every line, and `GET /brief/:date` serves it as it was made.
- The brief ends with what it was made from: "Looked through 12 new messages and 3 documents since yesterday". It counts mail and documents, not to-dos, events or texts. "10 of 12 new messages" means that some could not be looked through yet, because the model was away or a message was too large to fetch.
- Each of them is searched for the ordinary ways of asking for money, or for something by a date, and only the passages around those go to the local model. What came in while the model was away or Core restarted is read within a few minutes of the model being back (`infra/connectors.md`, "Extraction backfill").
- A bill that looks paid (below) keeps its line and its place in the brief, with "looks paid Oct 28" after it. It is not left out: the match is a hint, and a bill dropped from the brief by mistake would be a missed payment.

## Due soon and Bills and dates

- Due soon on My day shows the 5 rows due first (3 on a phone) and always everything due today and tomorrow. "14 more" opens the rest in Bills and dates. The date on My day, "Today", "Tomorrow" and "2 days overdue" are counted in your profile's time zone, as the brief is, wherever the phone is. With no time zone in your profile, the phone's date counts.
- Bills and dates leaves out the version of a Things to-do that an edit replaced. A to-do you or Things dismissed is still listed.
- **Looks paid.** When the bank shows the payment of an open bill, the bill says so in Due soon and in Bills and dates: "Looks paid: $186.00 to RIVERSIDE ELEC on Oct 28", with "Mark as paid" and "Not paid". Eido never closes a bill by itself. "Mark as paid" is the ordinary change to done, recorded in the audit log, and "Undo" reopens it while the card is open. "Not paid" hides the suggestion on that device and changes nothing else; a payment on another day is a new suggestion.
- The match is worked out by code each time the list is read, from the stored bank transactions (`packages/core/src/ledger/looks-paid.ts`). It uses no model, stores nothing, and goes to no model, notification or assistant tool. A payment fits when it is posted money out of exactly the bill's amount and currency, from an account of the bill's entity, from 30 days before the due date to 7 days after it and not before the date of the bill, and the bank's description shares a word with the bill's party (words like "payment", "online" or "bank" do not count).
- Eido says nothing when anything else could be the answer: a second payment of that amount in the window in any account, another bill of that amount (a done one too, or an unpaid one up to 60 days late), the same amount coming back in (a refund, a returned payment, a transfer between your own accounts), a bill with no amount, party or due date, or a pending payment. So a card payment is not matched when the card's own account is synced too, since the same amount arrives there.

## The chat

- The chat is the whole app. A message that is only the name of something eido shows ("what's waiting", "my bills") opens its card at once and goes to no model. Everything else is a question or a request.
- It answers from your local index with the local model. It cites the items it used.
- "Today", "yesterday" and "tomorrow at 9" are read in your profile's time zone, as My day and the brief are, and events, mails and earlier messages are given to the model in it. The zone is read for each question, so a change counts from the next one. With no time zone in your profile, UTC counts. An all-day event stays on its date wherever you are.
- While an answer is being written, the chat first shows what the search found: up to five items, best match first. The answer may use others. An item whose text looks like an injection attempt is listed without its title. The assistant role gets the answer and its sources, not this list.
- The words appear as the local model writes them, for a search, a question about a to-do or a calendar item, and plain conversation. Settings answers and proposals come whole. The checked answer replaces the words.
- Cancel stops the model at once, so the next question does not wait for it. Your question stays in the thread with no answer and goes back into the box, and nothing more is proposed. If a change had already reached the gate when you pressed Cancel, the question ends instead: its answer, with what was proposed, is stored in the thread, so that asking again does not do it twice. It does not count as a model failure: no other model is tried. A stop is `POST /api/core/ask/stop` with the `askId` that the question was sent with.
- In a long conversation the older turns go to the model as a summary, kept with the conversation. The next questions use it again, and only turns that no longer fit are added to it. Dates and source tags are carried over by code. If a turn it covers is not what it was, it is made anew.
- Core goes on with a question when the phone locks or loses signal, and stores the answer in the thread. A closed connection alone never stops a streamed question; a caller that asks for a plain JSON answer and goes away does stop it. The chat then looks in the thread before anything runs again: at once, when the Mac is reachable again, and every 15 seconds for the first 5 minutes while the page is open. It shows the answer, or says whether Eido is still working on the question or never got it. "Ask again" is the only thing that runs it twice.
- "The local model is not responding" is shown only when core says the model failed or is busy, for a question and for a request alike. When the 30 requests of the hour are used up, the chat says that instead. An ended session goes to unlock.
- When a request comes back with nothing, because the model is down, found no action or could not use the words, or the hour's requests are used up, the chat offers "Add it to Things as written". That needs no model: the first line becomes the title of a new to-do and any other lines its notes. It always waits for your approval, and Waiting for you opens on it.
- After a request, the chat says what each change was called and what became of it, asks which mail account, calendar or list to use when more than one fits, and opens Waiting for you on the first one that waits.
- Text typed in the question box, and which cards are open, stay in the browser tab through a reload. What a card shows is not kept. Signing out, locking and an ended session clear it with the rest of the kept data.
- It can draft a proposal, which becomes an intent waiting for your approval like any other. It cannot execute a write and cannot change settings.
- A question about your settings (connectors, tool limits, permissions, passkeys, push) runs in settings mode on the local model with the settings toolkit below. It never runs on a remote model.
- A proposed settings change shows as a card. A change to tool limits or to where work goes is confirmed in place, and the card lists everything it changes, read from the setting itself, with the vendor's name where text would leave your Mac: with a tap when it only takes something away, with your passkey otherwise. If the setting changed after eido proposed it, the card says so and cannot be confirmed; ask again. A folder card opens the review page. A connector re-pin card opens Connections. Nothing changes until you confirm.
- Asked through the assistant role, settings mode only reads; it proposes nothing.
- A page left open while eido is updated loads itself again when you come back to it, unless something in it is unsaved or still under way. If you are in it, it says that eido was updated and offers Reload. An update card that follows the update loads the new eido itself and then says what is new. What you typed and the cards you had open come back.

## Clearing the inbox

- "Clear my inbox" opens a card that puts every message in your Gmail and Proton inboxes into one group. Mail from people, replies you owe, dates, stars, recent mail and what eido is not sure about stay. Opening the card changes nothing in your mailbox.
- You choose for each group whether it is cleared and what that does: archive or a folder, a label, mark read. A sender can be kept, and the groups hold to that from then on.
- One passkey clears all of it, for up to 20,000 emails of one account. Who the mail is from, as the gate reads it from the list you sign, is on screen before you can approve, here and in "Waiting for you", and what is folded away is counted beside the button. Mail that comes in later is on no list and stays.
- It goes on by itself, also through a restart. The card shows how far it is and has Stop. A message that was moved, starred or changed since you signed is left alone, and the card says how many.
- Nothing is deleted. Undo puts back everything, or one group, for 30 days.
- Only you can start it. No model, no agent and nothing written in a mail can ask for it.
- "7 replies wait" opens "Replies you owe", the only place where prepared replies are.

## Voice turns

- `POST /api/core/voice/turn` takes `{ "transcript": "...", "readOnly"?: true }` and answers `{ "status", "spoken", "proposals"?, "reason"? }`. It runs the Ask pipeline above on one spoken question, with no conversation, and returns the answer as speech: citation tags removed and at most 600 characters.
- Every model call of a voice turn carries the task kind `voice.turn`, which is not on the remote-eligible list. A voice turn always runs on the local model, whatever bucket you sign.
- A voice turn executes no write. A settings change you ask for comes back as a proposal, which you confirm like any other card.
- The role comes from the role assertion, as for Ask (ADR 0010): with a role key set, a turn with no valid assertion is refused, and an assistant turn gets the read tools and no proposal. `readOnly: true` does the same for the owner. The Siri shortcut on the iPhone always sends it.
- Core logs one `voice.turn` record per turn with the route and outcome (`answered`, `no_match`, `refused`, `invalid`, `failed`, or `stopped` when the caller went away) under the request id. The transcript, the answer and any error text are never logged or audited.

## Setup and the doctor

- One list of declarations (`packages/schemas/src/setup/`, ADR 0025) says what each feature needs, how eido can tell that a step is done, and what is wrong and how to fix it. The setup and health cards, `pnpm stack:doctor`, `stack:gate connect` and Claude's `connector_health` all take their words from it.
- Three parts of eido answer its checks: the stack supervisor (the Mac, its programs and the network), the gate (sign-ins, signatures, keys, alerts) and Core (whether what was read went in). The answers are fixed codes with at most a count, a day or a company's name, never an address, a subject, a file or a folder.
- Looking changes nothing and asks no outside service. The gate says how its last call to each one went, so after a restart it says nothing about a service until the first call.
- One failed read is not reported. Three in a row are, and so is a sync that has not finished for more than twice its usual pace and an hour while the Mac was awake. When one cause explains several problems, only the cause is shown.
- Core sends its answers when they change and every 5 minutes. After 15 minutes without news the gate drops them and says that Core has gone quiet. The gate takes only Core's own checks from Core, and uses them for nothing but showing them.

| Route                  | Where               | Needs                                                                                                                 |
| ---------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `GET /setup`           | Phone listener      | Session. It also answers while the supervisor is down. Steps the gate and Core prove are noted on the Mac, once.      |
| `POST /setup/records`  | Phone listener      | Session. Marks a step done or left for later.                                                                         |
| `POST /setup/repairs`  | Phone listener      | A passkey step-up, as for turning a part of eido on. Runs one of a fixed list of repairs that are safe to run twice.  |
| `POST /setup/settings` | Phone listener      | A passkey step-up. Only a setting that a declared step or fix names, checked by the gate and again by the supervisor. |
| `GET /health/facts`    | Gate control socket | The gate's user on the Mac. For the doctor in Terminal; it also answers while signed control state is denied.         |
| `POST /health/facts`   | Data-plane socket   | Core.                                                                                                                 |

- Neither Core nor Claude can reach the setup routes. Activity says which setting was changed and which repair was run, never the value.

## Settings toolkit

- Core has a settings toolkit (ADR 0015): `docs`, `tools`, `settings_read`, `stack_settings_read`, `model_profiles_read` and `inference_capabilities_read` read, and `tool_limit_prepare` and `connector_pin_prepare` propose. No tool changes a setting, and none reads or changes who gets what. A proposal names the ceremony; the change happens only when you confirm it.
- Claude can reach the gate as a custom connector through a relay the gate dials out to (ADR 0018, `infra/assistant-relay/`). What it gets and may do are your access rules, and `EIDO_ASSISTANT_SURFACES` caps that on the Mac. On an eido where you set nothing, it reads your to-dos and calendar with numbers, contact details and sensitive subjects hidden, and every change it asks for waits. A password, sign-in code, key or link that signs someone in, where eido can find it in anything Claude is given, reads `[hidden]` instead, also where only another part of the same item, such as a to-do's notes, says that it is one (`packages/schemas/src/access/mask.ts`); this is a best effort by patterns, and Claude cannot replace a text part of which is hidden from it.
- With your rules' leave Claude can look at mail, texts, money and documents, each item as far as you opened it, ask a question that eido answers on the local model from the email, texts, documents, calendar and to-dos open to Claude (never from money), and see how many replies you owe. It gets texts only while eido's last sync of Messages ran under your present choice of conversations. Core answers these through a job queue on the gate, so the gate still never calls core.
- After a break, Claude can ask in one call what changed since it last looked (`changes_since`): each email, text, payment, document, to-do, event of the next 14 days and open reminder that is open to it, once and as it is now. It holds a bookmark for its place, which works again if an answer is lost. Without one it gets the last 30 days, except for items whose date you hide. The answer names the sources eido has not caught up with. An area you close keeps its place, and one you open starts with the last 30 days. It is never told that a conversation left Messages because you closed it.
- Claude can propose an email from Gmail or Proton Mail when your rules let it act in email. It waits in "Waiting for you" with the account, every recipient, the subject and the whole text, all of which you can change first, and needs your passkey. Where your rules let it send without asking, an email goes without asking only to an address you approved before at a domain you confirmed as a business, or to someone with a line of their own that says so. It still waits when it has a link, a secret, or words about money, contracts, taxes, law or health, when it goes to more than five people, when you turned a similar one down, and after ten in a day. If the stored record of an email that was sent, turned down or discarded was altered, every email waits for 30 days. The card says what holds the email and shows every warning that is so: a domain that looks like one you know, a text that may hold a password, one you turned down before, one that was already sent, or that Claude read a reply in the last day that looks written to steer it. "What eido did" names the reason one went. At most ten that Claude proposed wait for you at once. No push alert is sent.
- With such an email Claude can ask to hear the replies to it for 30 days (ADR 0026). The card shows it, you set how much Claude hears and what is hidden, down to nothing, and your passkey on the email covers both. Such an email always waits for your passkey, unless your rules already give Claude that much of mail from the people it goes to. Claude hears only replies in that conversation, from people the email went to and whose sender eido could check; of anything else it learns at most that something may have come. A person, a topic or a mail you closed stays closed. Claude can answer in the conversation, as a new email under the same rules, only to people the first one went to. A reply that looks written to steer Claude makes its next emails wait for you for a day.
- "Who gets what" lists every email whose replies are heard, with a Stop for each and one for all. The history of the email in "What eido did" has it too. Giving Claude less of your email in general stops all of them.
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

## Updates of eido

- An update starts only when you approve it with a passkey, for the exact version the card shows. The approval runs out with the offer, after 30 minutes, and works once. Neither Ask nor Claude has a tool for it (`docs/adr/0025-in-app-updates.md`).
- The gate checks your signature, and the supervisor that installs the update checks it again itself.
- Before the new version goes live it is tried on eido's own databases, after a copy was made. During a trial it reads nothing from your accounts, sends nothing and takes no sign-in, so the app cannot reach it for about a minute. If the trial fails, the copy is put back and the old version starts. The copy is deleted as soon as the new version runs.
- Once the new version is live, eido goes back only while nothing you approved, sent or hid since would be lost. What you did in the app alone in those minutes, such as a question to Ask or an upload, goes with the new version, and the card says so.
- A version that eido went back from is offered again only when you press "Try it again", and the card still says that it did not work.
- An update that is cut off, or that finds the disk full, goes on by itself as soon as it can. Eido then runs on one whole version with that version's own databases.
- If you stop eido while an update is still being built, the update stops too and eido stays stopped.
- Activity says when you approved an update, when one was not started, when a new version was installed, and when eido went back to the version before.

## Settings and restarts

- Settings live in `stack.env`, in the process environment, or, for a few, in the app. The environment wins over the file.
- A setting saved in the app that eido does not start with is put back by itself, also when the Mac loses power while it is tried. Only that setting goes back: whatever else was changed meanwhile stays.
- While `stack.env` is damaged, nothing starts with what is left of it. What runs keeps running and can be stopped. The doctor names the damaged settings and what to do. Only you can put them right, on the Mac, since eido cannot know whether you changed one after it last started.
- A change applies when the process that reads it restarts. Restart on "Is eido healthy" covers core and llama only; gate, web, edge and egress settings need `pnpm stack:stop` and `pnpm stack:prod --background`. The entry for each name says which applies.
- Keys that grant trust (vault file, self-signed certificate allowance, plane, core role key, helper paths) are refused through the settings API and can be written only by the local setup command (`pnpm stack:setup`).
- The stack and its planes are described in `infra/README.md`, `infra/plane-split.md` and `docs/adr/0003-plane-split.md`; the Mac-only host decision is `docs/adr/0013-host-is-mac-only.md`.
