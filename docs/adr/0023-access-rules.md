# 0023: One set of rules says who gets what

Status: accepted (2026-12-24). Replaces most of ADR 0019. Amends ADR 0005, 0009, 0012, 0015, 0017, 0018, 0021 and 0022.
Related: ADR 0003 (plane split), 0004 (web transport), 0010 (core role assertion).

## Context

eido grew one access control for each thing that needed one. A table said which tools a remote assistant saw and how each tool's proposals were approved. A second table said which kinds of change eido ran by itself. Email had rules of its own inside the first. Four problems came from that:

- **Nobody could answer "who gets what".** The answer was spread over three screens and several lists in code. Mail, texts, money and documents could not be opened at all, except as an answer written by the local model.
- **All or nothing.** A tool was on or off. There was no way to say "a summary of my mail, but nothing from my doctor", or "every word from this company".
- **Too many passkeys.** Taking access away needed the same signature as giving it. So did a to-do that nobody else sees and that can be undone. An owner who signs all day stops reading what they sign.
- **Settings went stale.** Each new feature had its own switch and its own default. An update could not offer a better default without either changing access by itself or leaving old settings behind.

## Decision

### 1. One function decides

`decide(layers, place, party)` in `packages/schemas/src/access/decide.ts` answers every question of access. The gate, core and the web app call the same code, so the screen that shows a rule and the code that enforces it cannot drift apart. The gate always decides last, on everything that leaves the Mac and again just before a change runs.

The iPhone app has the same function in Swift (`apps/ios/Eido/Access`). It only draws the rules with it and says what a change opens before Face ID signs it, from the very rules that are signed. It lets nothing through, and shared vectors (`packages/schemas/vectors/access-rules-vectors.json`) fail a build where the two differ.

A decision has three parts:

- **How much gets through** (`see`, 0 to 100).
- **What is hidden from it** (`hide`): numbers, sensitive subjects, contact details, amounts, people, places and dates.
- **What the party may do** (`act`): 0 look only, 1 asks before every change, 2 makes some changes without asking and asks for the rest.

The scale has steps where the content changes, and is continuous inside "a summary":

| `see`     | What the party gets                                                                              |
| --------- | ------------------------------------------------------------------------------------------------ |
| 0         | nothing, and no hint that anything was left out                                                  |
| 1 to 10   | only that something is there: a count, and no times, also in the calendar                        |
| 11 to 20  | who and when                                                                                     |
| 21 to 29  | what it is about: a subject or a title                                                           |
| 30 to 95  | a summary, which may be longer the higher the number: from 80 characters up to 4,000 (`view.ts`) |
| 96 to 100 | every word                                                                                       |

A date is given from 11 up, and only while dates are not hidden. Where a party gets no date, or not for all of an area, it cannot find one another way either: a request for fewer days makes no difference, items without a date come after the rest, the lists Today and Upcoming leave them out, busy times are not offered, and reply tracking gives no ages.

### 2. Parties and areas

- **A party** is who receives or changes something. There are two today. `eido` is eido's own proposals: its reading cannot be set, because it reads what the owner connected. `claude` is the remote assistant connector (ADR 0018), and one connection is one party. A new party is a row in `ACCESS_PARTIES`. A party that no rule names gets nothing.
- **An area** is a part of the owner's life: email, texts, money, documents, calendar and to-dos. To-dos include Apple Reminders. Google Drive, Proton Drive, uploads and folders on the Mac are documents.

A stranger to the rules is closed by default. A document source that no area lists is given to nobody, and a kind of change that names no party under "runs unasked" always asks.

### 3. A rule is a sentence with blanks

A rule says that a party gets this much, of this area, about this topic, from these people, with these things hidden, and may do this much. A blank left empty means any. The defaults, a rule the owner drew and an exception for one item all have this one shape, and `ruleSentence` in `words.ts` writes each as the same sentence. Clearing a blank widens a rule, so the screen marks the empty ones.

A line can start from:

- an area;
- a group, in every area or in one: a person or company, a kind of sender, or a topic;
- a topic together with who it is from;
- one item.

General blanks are the point. "Anyone I've written to" stays right as the owner writes to more people, where a list of addresses would not.

**Which line wins.**

- The closer line wins: the one that fills a blank the other leaves empty. Someone named is closer than the kind of sender they are. A line for one item is closest of all.
- When neither line is closer, the more private one wins in every respect.
- What a line does not set comes from the next wider line, and in the end from the dial. How much gets through and what may be done are decided apart.
- For a change that touches several people or items, the least that any of them allows is what counts.

### 4. People are matched exactly, topics are guessed

`groupsOf` in `packages/schemas/src/access/groups.ts` is the only matcher.

- **A person or company** is a mail address, a domain (its subdomains too) or a whole phone number with its country code, compared after look-alike and invisible characters are folded. It counts **only in email and texts**. An event, a to-do, a payment or a file names nobody eido could check, so a new line for someone there is refused when it is saved. **Only the sender opens**: whoever eido is sure an item is from, or, for mail the owner sent, whoever it is to. Everyone else on it, such as someone copied in, someone in the same group chat, or a sender eido cannot vouch for, can only close it, because anybody can put them there. An attachment gets no more than its mail does. `name+tag@` is held to whatever closes `name@`, and gets nothing that only `name@` was given.
- **A kind of sender** is a fact eido holds: someone the owner has written to, a business the owner has written to, someone new, or a newsletter and other automatic mail. The first two may open something, because only the owner's own act puts a sender there. Being new or being automatic can only close: anybody can put themselves in those. For reading, the fact comes from the owner's own sent mail and texts in the index. The table `mail_sent` names the mail that was read from a sent folder, because a From line that names the owner can be forged. With the update that brought these rules, core reads the sent folders once more to fill it. Until that is done, someone the owner is not known to have written to counts as unknown. A mail that eido sent without asking does not count, though it is in the sent folder too: otherwise an agent whose email went under a rule would put its own recipient among the people the owner has written to, and be given their mail. The gate names those mails in every poll (`mail-unasked.ts`). A mail that could be one of them, because core stored it after the gate last said or because eido never heard what became of one that day, makes its recipient unknown, not written to. For a change, the gate goes only by emails the owner approved with their passkey. When eido cannot tell, the kind counts as a weak guess, which closes and never opens.
- **A topic** is judged by the model on the Mac, from the words of the item. Those words are written by other people, who may want to be let through. So it takes a strong guess to open something (70 out of 100) and only a fair one to close it (40). A topic nobody judged counts as 55. Either guess can be wrong, so **a line that closes a topic can miss an item** that a careful reader would put under it. What has to stay closed is closed by its area, by who it is from, or item by item. A topic can never let a change run, or raise what may be done: it can only make a change wait. A topic says which areas it is looked for in.

### 5. The dial, and defaults that never change

The main dial sets where every party starts, before any line. It has six settings. Each gives every party at least what the one before gives, so turning it down only takes away. eido's own row is the same at every setting. For the remote assistant, edition 1 is:

| Setting         | Email      | Texts      | Money      | Documents  | Calendar   | To-dos     | Hidden                                              |
| --------------- | ---------- | ---------- | ---------- | ---------- | ---------- | ---------- | --------------------------------------------------- |
| Closed          | nothing    | nothing    | nothing    | nothing    | nothing    | nothing    |                                                     |
| Privacy gateway | a count    | nothing    | nothing    | nothing    | a count    | who, when  | all six kinds; four in to-dos                       |
| Guarded         | about      | a count    | a count    | about      | about      | every word | numbers, sensitive, contact, amounts; two in to-dos |
| Balanced        | summary    | about      | about      | summary    | most       | every word | the same four; two in calendar and to-dos           |
| Open            | most       | summary    | most       | most       | every word | every word | numbers and sensitive; four in texts                |
| Relay           | every word | every word | every word | every word | every word | every word | numbers                                             |

What it may do starts at "look only" in texts, money and documents at every setting. It asks before every change in the calendar from Guarded up. In email it asks before every change from Guarded, and makes some without asking from Open. In to-dos it asks before every change from Privacy gateway, and makes some without asking from Balanced. `ACCESS_EDITIONS` in `model.ts` is the record; a test holds its hash.

A set of defaults is an **edition**, and an edition never changes once it has shipped, because the owner signed the dial of the edition their rules name. Better defaults are a new edition. Rules that name an edition this eido does not have open nothing.

The rings that put a party on the Mac, near it or outside it are advice. They set where the dial starts and what the screen recommends. They never stop the owner from opening a line.

### 6. New defaults arrive as one list

An update opens nothing by itself. `accessOffers` works out what the newest edition would open that the owner's rules do not, per party and area, with what it is today beside it. The owner picks from that one list and signs once. Taking nothing opens nothing, so that answer takes a tap, and the list is not shown again until there is a newer edition. What they leave out stays exactly as it is, as a line of its own, and what the new defaults would narrow is not narrowed behind their back. The list comes from the published editions, so whoever adds a party or a default has no other place to add it.

### 7. The first rules

An update cannot sign for the owner. Until they save rules of their own, `firstRules` (`packages/gate/src/internal/access/first-rules.ts`) works them out on every read from the settings they signed before, which are verified as they always were and are read by nothing else. Where the new scale has no place that means the same, the more private place is taken:

- The dial is closed. Each area where the assistant could read gets a line as wide as before and no wider. An area where one of its reads was off is closed, except that busy times stay when only those were on. The line then says who and when with all but the times hidden.
- A Things tool that was signed to run without asking keeps running, tool by tool, and one that was not keeps waiting. Everything else that waited still waits. This is the one thing the rules cannot say in a line, so it is kept beside them. It ends when the owner signs rules, and with any closing about to-dos: a to-do line that gives or lets do less, the dial turned down, or a tap where the screen shows what still runs. From then on the lines are the whole answer. The gate marks the rules so (`linesOnly`), and only a signature takes that back. The mark is needed because a to-do line that already lets nothing be done, after one tool was off, cannot be turned down any further. Taking nothing from the list of defaults changes nothing, so it goes on.
- A tool of the assistant that the owner had switched off stays off, whatever its area's line says, until they sign rules. An area cannot say that of one tool.
- Email that needed the passkey still needs it. Rules that let some emails go carry over with their two lists. A daily limit under ten means that every email waits, because the limit is now ten for everyone. An area where the owner had eido itself wait for a kind of change waits for all of them.
- Mail, texts, money and documents stay closed to reading. That is narrower than before for an owner who had turned on reply tracking or questions to eido: both read mail, so both stop. Reply tracking comes back when a rule opens email. Questions come back when the owner has signed rules of their own that open something to answer from: they could otherwise answer from the to-dos and the calendar that were open to other tools. The page says what stopped until it is back.

So the update shows nobody anything new and lets nobody do a new kind of thing. A test builds random old settings and checks that nothing the new rules allow was refused before. Another opens a database that the gate from before the rules made (`fixtures/access`), makes every call again and compares. `chosen` says whether the owner has signed rules or answered the list. The first rules end when they sign. Closing something, or taking nothing from the list, is kept beside them and does not end them.

Three things do loosen with the update itself, by the owner's decision and without a signature:

- a tap now approves the changes listed in section 9, where most of them took the passkey;
- a Things tool that already ran without asking has no limit of 20 changes an hour any more;
- private words in a to-do no longer make it wait.

On an eido that was never set, the first rules equal the old defaults: once the connector is linked, the assistant reads to-dos and the calendar, with private details hidden, and every change it proposes waits.

### 8. Opening takes the passkey, closing never does

- **Opening** is a signed `policy.set` on target `access-rules` (ADR 0005, ADR 0015). The owner signs the whole new rules and the hash of the rules they replace, and the gate checks that hash again inside the transaction that stores them. If anything changed in between, the signature is refused.
- **Closing** takes a tap. `opensAccess` compares the rules in force with the new ones, line by line and for any mix of groups an item could be in, and the gate refuses the tap when anything opens anywhere for anyone.
- **What a group stands for** is signed too (`groupChanges`). A signature over a rule shows the name of its group and not who is in it, so an address, a domain or a number more in it, another name, another kind or other words for a topic take the passkey, also while no rule names the group. The page then names the change beside the button. A new group with the name of one that is there, or that was there when the rules were last signed, is held to that one. An address can be taken out with a tap only while no rule names the group, since one that closes the group would stop covering that address. A group nobody has a name like can be added with a tap, so that closing something for someone new needs no passkey, and a group can be taken out with its rules where nothing opens by it.

Closing without a signature is safe for three reasons:

1. What was closed is kept **beside** the signed rules, never in their place. Both have to allow a thing. Even if the comparison were wrong, an unsigned layer could not let through more than what the owner signed. A refused attempt to open something without the passkey leaves one row in the log.
2. The protected record covers it (ADR 0005, amendment). A closing that is missing, changed or tied to another signature does not verify, and then nothing leaves the Mac. Deleting the row does not reopen what it closed.
3. Signing again deletes it, in the same transaction, so there is one place to look.

What waits for the owner's yes and is closed by it is let go at once. The page says beforehand how many steps that is (`POST /access/close/drops`), and keeps the rules from before the closing as a start for new ones, which the owner signs.

The same holds for the other signed settings where "less" is plain: allowed folders, Messages conversations, model routes, the limits of the settings toolkit, Proton Drive folders and Proton Pass. `POST /control/narrow` takes a smaller value for one of them, and each says in code what smaller means. Removing a model key, removing a connector, stopping eido and turning off start at login take a tap as well.

Revoking a **passkey** still takes a passkey. It gives no party access, and it is what keeps a stolen session from locking the owner out.

If the stored rules do not verify, nobody outside the Mac gets anything, and eido asks before every step of its own. The owner can sign rules again in the same place.

### 9. A tap or the passkey

`KIND_ACCESS` lists every kind of change eido can make: its area, how strong a yes it needs, and which party may run it unasked where a rule lets some changes go without asking. A new kind does not compile until it is listed.

- **A tap** (a press inside the signed-in app) is enough where nobody else is told and eido keeps a working undo, or where nothing runs at all: the six changes to Things, an email draft, labels, archiving, marking read, creating, renaming or moving a file, and confirming a field eido read. Several of them can be approved with one tap (`POST /intents/tap`), but not an answer about a field, and nothing whose material tried to give eido orders: each of those has to be read by itself.
- **The passkey** is needed for everything others see or that cannot be taken back: sending, replying, forwarding, trashing mail, texts, every calendar event that waits, Apple reminders, deleting a file.
- **A step that was edited** takes the passkey from then on, whatever its kind takes, since its words now come from the session and not from what was proposed. Otherwise a stolen session could turn any waiting step into one of its own and approve that. The owner's own to-dos and drafts in their own mail are left out: only they see those, and can undo them. A to-do that waits is still approved with a tap after an edit. The list and the answer to an edit both say which button applies (`confirm`), and the executor works it out again from the stored row.
- **Material that tried to give eido orders** always waits, and needs the passkey, except for a to-do. A to-do waits with the warning, for a tap.

A tap is stored in its own table (`tap_approvals`), never as a signed approval. The executor works out the strength again from the kind when it runs the change, so a tap on record cannot run a kind that needs the passkey. Undoing a step that took a tap takes a tap.

Where a rule lets some changes go without asking, these are the ones:

- **To-dos** of the remote assistant run at once, however many there are and whatever words they hold. There is no hourly limit and nothing waits because of how many there are. When a party makes a hundred changes within ten minutes, the owner gets one alert for that run, however long it goes on. It says who, how many and where, and opens the run in "What eido did" (`phone/many-changes.ts`). "What eido did" shows a run by one party as one line with one undo for all of it (`POST /executions/undo`), names what cannot be undone, and lists every change in it. Stopping the party there is a closing: a tap on its line for to-dos.
- **A change never destroys the owner's words.** What a to-do held is kept with the change, field by field, and one that would replace a title, notes or tags that cannot be read first is not made. An undo puts back each field that still reads as eido left it, and names the ones it leaves (ADR 0019, `things/things-undo.ts`).
- **An email** goes only when every recipient and the text pass the email checks. Those checks are code, not settings (`assistant/email-rules.ts`): an address the owner approved before at a domain they confirmed as a business, or one their own line names; no links, secrets, or words about money, contracts, taxes, law or health; at most five people; at most ten emails in a rolling day.
- **eido's own proposals** may also draft an email, label, archive and mark read, add a to-do, create, rename and move a file, and change the owner's own calendar while nobody else is invited. One that nobody asked for waits, and so does one that core marked as private, other than a to-do.

Everything else waits.

Before a change that waited runs, the gate decides again with the rules in force now. If they have closed since, it ends as closed, whatever the owner had approved. While the rules cannot be read, because the Keychain is locked, what waits is kept and nothing runs.

### 10. What is hidden

`findPrivate` in `packages/schemas/src/access/mask.ts` is the only code that finds what to hide in a text. `maskText` is built on it, and so is the masking of Proton mail for Lumo (ADR 0012). Three older checks stay as a second line. They hide nothing: they hold back an email, or withhold a whole answer (`assistant/email-rules.ts`, `sensitivity.ts`, `address.ts`). A hidden stretch reads `[hidden]`, whatever kind it was. When the rules hide sensitive subjects, an item that is one is given only as something that is there.

**What counts as sensitive** is judged by the model on the Mac for mail, texts, money and documents, for what is waited on in reply tracking, and by a list of words and patterns that ships with eido as well (`packages/gate/config/sensitivity.default.json`). One the model has not judged yet counts as sensitive. **In what the assistant lists of the calendar and of to-dos only the word list speaks**: those titles are not judged, so a private event in words that are not on the list is shown. Nothing in the app adds words to the list yet: the gate takes an addition only with a signature that no screen asks for.

**Finding is a best effort, and the screens say so.** It works by patterns, by the names eido knows on an item, and by that list. Its secret words, street names and month names are English. It can miss a password in a phrase it does not know, a nickname, or a fact that identifies someone without naming them. It errs towards hiding, so it also hides harmless things. What the rules hide is taken out before the model on the Mac writes an answer to a question or a summary of an item, so neither can say it in other words. It is hidden again in what the model wrote. No kind is left out of that: `[hidden]` stands in the text the model reads, and it is told to leave such a place out. The more is hidden, the less a summary has to say, and an item with nothing left reads `[hidden]`. The gate names the kinds with each item it asks core for, and a summary is kept under them, so one written for a reader who may see more is never given to one who may not. When the owner hides more while a summary is being written, that summary is dropped. Judging a topic is the one time the model reads the item whole but for passwords and codes: it answers yes or no, and its answer is never given to anyone.

### 11. Three promises

No dial setting, rule, update or import changes these. Each is held in more than one place, and tests named `invariant: ...` hold them.

| Promise                                                               | How the code holds it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Tests                                                                                                                                                                                                                   |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Passwords and sign-in codes stay on the Mac.                          | The finder looks for them whatever `hide` says. There is no setting for it. It reads the title and the text of an item together, so a password that only one of them gives away is hidden in both, also where a tool gives the title alone. Every tool answer to a remote assistant goes through it in the gate. Core takes them out before a model reads the text, and out of what the model writes. A request to a remote model that holds one is refused in the gate and answered on the Mac, also when it is the owner's own question. | `mask.test.ts`, `view.test.ts`, `assistant/promises.test.ts` (every tool, under several sets of rules), `inference/proxy.test.ts` and `inference/proton-mail.test.ts` (every remote model), `core/src/access/*.test.ts` |
| Opening access takes the owner's passkey.                             | Only a verified signature writes the signed rules. Closing goes through `opensAccess`, and is a second layer that can only take away.                                                                                                                                                                                                                                                                                                                                                                                                      | `decide.test.ts` (random rules and items), `access/layers.test.ts`, `access/routes.test.ts`, `narrower.test.ts`                                                                                                         |
| An agent cannot loosen its own rules, and a guess never skips asking. | No tool, proposal or data-plane route changes the rules. A topic never raises `act`. The executor decides again before it runs anything.                                                                                                                                                                                                                                                                                                                                                                                                   | `decide.test.ts`, `decisions/places.test.ts`, `decisions/run.test.ts`, `assistant/promises.test.ts`                                                                                                                     |

The first promise is that eido always looks for them and always hides what it finds. It is not that it finds every one. That is why eido recommends a password manager: once in setup, and in one notice that can be dismissed when someone wrote a password down in a mail, a text or a note. The notice keeps which item it was and never the password.

`scripts/check-invariant-tests.ts` fails CI when code outside the access folders, in the gate, core, the web app or `infra/`, reads the settings these rules replaced, when a tool of the assistant names no area, or when one of the listed tests is gone. `infra/audit-review`, a command the owner can run, checks that every change that ran was let go as `KIND_ACCESS` asks.

### 12. What stays on the Mac

- **Judging, summing up and answering.** Topics, sensitive subjects, summaries and answers are made by the model on the Mac, on a queue that has no way to a remote provider (ADR 0012). Text from outside is fenced, and the injection evaluation (`pnpm --filter @eido/core eval-injection`) tries to steer both the summary and the topic prompt, the second with a topic that no case is about. Its report is made on `main` only. An answer to a question is no longer than the shortest summary its reader may have of anything it drew on.
- **The test bench.** `POST /access/try` runs the real judging, deciding and hiding on a text the owner types, under the rules they are editing. It stores and logs nothing.
- **The rules, and the reasons.** Core gets the rules with each job, because it has to leave out early what they close. A party is not told what a rule says. An item closed to it is left out with no trace: `look` asks core for further items until it has as many as were asked for, so a closed one leaves no gap, whatever the limit. **A search finds an item only by what the party is given of it.** Core and the gate match the words with the same code against the same view (`find.ts`), core says of each item by itself whether it holds one, and the gate checks again what goes out. A tool closed to it answers like a tool that does not exist, an email that waits does not say why, and whatever is refused gets one and the same answer. A step that ended because the owner closed its line reads to the party as one they turned down; the owner reads the real reason.
- **Content in logs.** The audit log says which area was looked at and how many items were given, with hashes, never content.

### 13. Suggestions

eido suggests a change to a rule from how the owner answered, counting answers and quoting nothing. After eight changes of one kind that they opened, read and approved within thirty days, with none turned down, it offers to ask less, and only for a kind that a tap approves and that may run unasked. After four, all turned down, it offers to stop them. An approval less than three seconds after the card was opened does not count. A suggestion does nothing by itself: asking less is an opening, which the owner signs. One that was declined is not offered again.

## What this borrows

- **From policy languages** such as XACML, Rego and Cedar: rules are data, kept apart from the code that enforces them; one place decides and many places ask; the stricter answer wins where rules clash; and two sets of rules can be compared, so "does this open anything" has an answer before the change is made.
- **From relationship-based access**, as in Zanzibar and what followed it: access follows how someone is related to the owner, such as someone they have written to, and not only a list of names.
- **From capabilities that can be weakened by whoever holds them**: taking access away needs no authority, only giving it does.

No engine was adopted. An engine answers yes or no, and eido needs how much, with what hidden. None has a place for a guess that may close and not open. It would also be a large new dependency in the one process whose dependencies are on an allowlist, for one owner and a few hundred lines of rules.

## Limits and known gaps

- **What was read cannot be taken back.** Closing stops the next answer. A remote assistant and its provider keep what they already got, under their own terms.
- **Raw content can now leave the Mac.** At "every word", mail, texts, transactions and documents go to the remote assistant as they are, less what is hidden. This is a real change of boundary. It happens only where the owner signed it, or under the first rules for to-dos and the calendar.
- **The session is worth more than before.** Someone holding the owner's signed-in session, without the passkey, can approve what a tap approves, undo it, close access, remove a connector or a model key, and stop eido. They cannot open access, send anything, delete anything or add a device. The owner gets back what was closed by signing.
- **A mistaken or misled assistant** can change every to-do its rules let it change without asking, without a limit. The owner hears of it after a hundred changes in ten minutes. The undo for the whole run in "What eido did" is the way back. It cannot put back what Things does not let a script set: a time of day is lost, and This Evening comes back as Today.
- **A search can miss an item.** Words that stand only in a summary are found once that summary is written, and one search has at most ten written for the next. `look` goes through the newest 300 items of an area, or as many as it reads in twelve seconds, and does not say when it stopped there.
- **Time still tells a little.** An item whose date is hidden leaves a list on the day it drops out of the longest window. An answer takes longer when more than a first page of items had to be left out.
- **Only email and texts name people.** The gate reads the title, time and place of an event, and of the guests only whether there are any. A line for a person or company does not hide an event with them, a payment to them, a file from them or a to-do about them. A line for the area or for one item does, one for sensitive subjects does where its words are on the list, and one that closes a kind of sender closes every event with guests. A line that closes a topic in the calendar or in to-dos closes everything the assistant lists there, because nobody judged what those are about, and one that opens a topic there opens nothing.
- **The gate decides on facts that core reports**: who an item is from, what kind of sender that is, and how sure the model is of a topic. Core reads all of this material anyway, so it is trusted with it. A core that was taken over could give an item a sender that the rules let through.
- **Reply tracking cannot tell whose thread is whose**, because core sends names and no addresses. The most private line for anyone holds for every thread, and the two counts cover all mail. The ages go with the dates.
- **A private item still leaves an outline.** To hide a sensitive event, the answer says that a private one is there and when. Whether an email went or waited hints at whether the owner wrote to that address before.
- **One item is one day of a text conversation**, one mail, one file or one transaction. A mail that names more people than eido can check is left out. In a group conversation eido knows only the people who ever wrote there, so a line for someone who only reads along does not apply.
- **A line for one item beats every other line**, the more private ones too. The owner drew it for that item.
- **On a database without the protected record** (the development vault), a closing is checked against the audit chain alone (ADR 0005).

## Consequences

- The pages for the assistant's tools, for the kinds eido may run and for email rules are gone. One card, "Who gets what" (`/?open=access`), replaces them, and the old address leads to it.
- `approved_assistant_access` and `approved_policy` stay in the database, are written by nothing, and are read only by `firstRules`.
- From these rules on, an eido refuses to start on a control database that a newer one has written, because it would not know what was closed. It says to update, or to restore the backup from before the update. The eido from just before the rules has no such check in its gate: its core refuses the newer index, and once rules were signed or something was closed its gate finds that the record no longer matches, so it gives nobody anything and runs nothing. Before that it works by the settings it knew.
- The control database gains `approved_access_rules`, `control_narrowed`, `access_suggestions_declined` and `tap_approvals`, and an intent records which party proposed it.
- Another area, party, kind of change or default is one more row in a table in `packages/schemas/src/access/model.ts`. It is not one more setting.
