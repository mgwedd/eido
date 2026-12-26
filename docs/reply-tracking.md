# Reply tracking configuration

## What counts as a reply owed

Core indexes sent mail (Gmail `SENT`, Proton `Sent`) as well as the inbox. Until every mail account that has synced has read its sent mail through once (for Gmail, the newest 500 messages), no row is created, and the only rows dismissed are those whose mail is older than 30 days.

A row is made only from mail that is 30 days old or newer, and only when the last message of the thread is from someone else, names the owner in To or Cc, and is not bulk, automatic or no-reply mail. A sender the owner has written to then counts as a person. Any other sender must not look like a role or service mailbox, and the message must ask something. Waiting-on rows use the same 30 days.

An open row that no longer meets these rules is dismissed. A row the owner reopened, completed or dismissed is left as it is, unless the owner marks its sender as not important (see "The Mail page").

## What counts as a text owed

Only conversations that the owner's signed choice opens are indexed, so no other conversation is looked at (ADR 0017). The rules are in `packages/core/src/obligations/texts.ts`, use no model, and run with or without a mail account.

A conversation owes a reply when a text in it meets all of these:

- It came after the owner's last message in that conversation, and after what the owner cleared (see "Texts that wait"). A photo, or a message whose code was redacted, counts as an answer too: core keeps only that it was sent, and when.
- It asks something: a question mark, or wording such as "can you", "let me know", "lmk" or "please send". "ok", "thanks", an emoji, a link and a reaction that quotes a question (`Liked "Can you come?"`) do not. A question stays owed when the same person then writes "thanks". It is dropped when they write "never mind".
- It is at most 14 days old and at least 10 minutes old, so a conversation going on now makes no row.
- Its sender can be a person: a full phone number, or a mail address that is not a role or no-reply mailbox. Short codes, alphanumeric senders and wording such as "Reply YES to confirm" do not count. `excludeSenders` applies.
- In a group, it uses the owner's first name or answers one of the owner's own messages.

One conversation has at most one open row, on the newest text that asks when the row was made. The owner's later message completes it. It is dismissed when the text is unsent, deleted or edited, when the conversation closes or the owner clears it, or when the 14 days are over. An edited text that still asks gets a new row, and so does one that comes back with its reopened conversation. A row the owner reopened, completed or dismissed is left as it is.

The row is due the day after its text, in the time zone of the owner's profile, and only while the text is at most 3 days old. After that the row stays open without a due date, so that its drafts are ready when the owner catches up. It is then in no overdue or due-soon list, raises no triage event, and no daily brief calls it new.

The action line names the person beside their number or address when the owner's contacts have a name for them. When the conversation closes, the row and the lines of the stored daily briefs keep neither the name nor the number: they say "Reply in a closed conversation".

Not known: a photo or voice message someone sent, for core keeps only texts; tapbacks, which the reader does not return; and whether a message of the owner's was delivered. A reply that failed to send still counts as an answer.

## Conversations that open and close

A conversation is kept only while the signed choice opens it. Its texts, the names of its people, its briefs and drafts, the Ask answers that cite one of its texts, and its cleared mark are removed when it closes. What is removed is overwritten in the database file.

- Core reads new messages with one cursor. A conversation that opens later is read from its start with a cursor of its own, at most 10 pages of 500 messages a run, after the new messages. A restart goes on where it was. Conversations indexed before this was kept are read from their start once; what is stored already keeps its id.
- A conversation that opens again gets its texts back. A message the owner deleted or unsent stays away, also when it is served again.
- Who is in a conversation, with their names in the owner's contacts, is read when a new conversation shows up and at most every 15 minutes otherwise. While the contacts cannot be read, the names stay as they were. A name is a label shown beside the number or address. No recipient, thread or permission is decided by it, and one that reads as an address or a phone number is not shown.
- A one-time code or a sign-in link is not stored, also when the reader on the Mac is an older one. Codes that were stored before are removed once, when core starts.
- An Ask answer that cites a text goes when that text is edited or removed, for whatever reason, and so does the summary of its chat, which is written again. The question stays. An answer that was still being written then is not kept, and the owner is told that eido could not answer. A later answer that repeats it without citing it is not found.

## Texts that wait

`GET /texts/waiting` lists the conversations that wait for the owner, for catching up. It is wider than the owed replies. The rules are in `packages/core/src/texts/waiting.ts` and use no model.

- A conversation waits when its newest text is from a person, came in the last 30 days and is not a closing remark such as "ok", "thanks", an emoji or a reaction. A question still waits when the same person then writes "thanks".
- In a group, only texts that name the owner or answer one of the owner's texts count.
- The senders that owe nothing by the rules above do not wait either: short codes, automated wording, `excludeSenders` and senders marked as not important.
- `asks` says how strongly it waits: one of the texts asks something, or they are only unanswered. The ones that ask come first, then the newest. At most 200 are listed, and `total` counts all.
- One whose owed reply the owner marked as done waits again after a new text.

A conversation that waits without an owed reply gets a brief: a topic of at most four words and one or two sentences. It is written by the local model after the owed replies, under the same task kind, checks, retries and removal as a prepared reply, and holds no draft. A topic or a summary with a link, or with an address, number or code that is not in the texts, is refused.

`POST /texts/clear` with `chats` (at most 200) and `cleared` sorts conversations. macOS gives no way to archive, label or mark a text as read, so the mark is eido's own: nothing changes in Messages and no passkey is needed. A cleared conversation does not wait, its open owed reply is dismissed, and the Mail page lists it only in a search. `cleared: false` takes the mark off, and then `chats` holds the ids alone; the reply comes back only when it still waits.

A clear covers what the owner saw and nothing else. Each row of the list has `seen`: when the conversation's newest text was sent, and the last message on the Mac that was read by then. The clear takes it back with each `chat`. A text from someone else that is not covered makes the conversation wait again, for that text only, and is owed a reply when it asks something:

- one that came in after the list was read, also before the owner pressed Clear;
- one that reaches the Mac later but was sent before the newest text the owner saw.

A text that is edited stays covered, and so does the history of a conversation that opened again, however late it is read.

On the web the `replies` card shows them. One with an owed reply is that reply's row, with the topic and the summary; the ones that ask something without one stand among the replies, and the ones that ask nothing under a heading of their own. A row without an owed reply has no drafts, only an empty box. What the owner writes there is sent like an owed text (see "Answering a text that owes no reply"). It can only be copied in a group, on a service other than iMessage and SMS, and while no local model is configured, for core then takes no reply. Clear takes one or several off the list, with one Undo for the last of them. A search and the business filter leave out the ones without an owed reply, for core can say neither for them.

Rows are matched by the conversation's id: `chat` here and on the text rows of `GET /mail`. Words begun in a box stay there when the conversation comes to owe a reply meanwhile.

### Answering a text that owes no reply

`POST /replies/draft` takes the `chat` of such a conversation in place of an `obligationId`, exactly one of the two, and only with a `body`: the owner's own words, never a model's. It proposes one `messages.send` that waits for the owner's passkey, by the rules an owed text has. The conversation, recipient and service come from the synced messages, a group or another service is refused with the reason, and the gate checks the conversation again. A conversation that is not open, or in which nobody else has written, is not found.

- A conversation has one live reply, whichever way it was asked for: `reply_drafts` keeps it by the same thread key, without an obligation. Another text is refused with `draft_exists`.
- `live` on a row of `GET /texts/waiting` names that reply, as it does on an owed one, so the row says that it waits for the owner's OK or was sent.
- Once the sent text is synced, the conversation no longer waits. From then on a later text there can be answered with a new one.
- The kept row goes when the conversation closes, for owed texts too.

## Prepared replies

After each reply sync, core prepares every open owed reply on the local model, urgent rows first and then the newest, at most 10 threads per run. Answered, dismissed and waiting-on rows are not prepared. A preparation holds a one to three sentence summary, what is asked, a deadline when the mail states one, related items and one to three drafts. A plain question gets one draft; a mail that needs a decision gets two or three with different outcomes.

- The task kind is `reply.prepare`. It runs on the models on the Mac only: an AI outside eido is asked nothing but a question you typed (ADR 0012).
- Code sets the recipient and the thread from the mail headers. The model only writes text.
- Related items come from the index, from the same entity, and each says why it is listed: `same_reference`, `same_subject`, `same_person` or `search_match`. A person's mail and texts are matched by the same address, or by a phone number written in their mail. Messages are listed for a mail reply but never used to write a mail draft.
- A draft is refused when it holds a link, or an address, number or day that is not in the material. Something the owner must fill in is marked `[[what is needed]]`.
- A mail draft follows the owner's own way of writing. The model is shown up to four short mails the owner sent, to the same person first and then to anyone, newest first, without quotes and signatures. A mail to someone else is used only when it holds no number, link or address. The examples are not material: a number, day, link or address that is only in one is refused. So are five words in a row from a mail to someone else, unless an example to this same person has them too or they are only words of a greeting or a close such as "let me know if you have any questions", the name of who it went to, and any other word it has with a capital inside a sentence. A thread or related mail with the marks of a prompt injection gets no mail to someone else as an example. A second try has no examples.
- The model is told the date, time and zone of the owner's profile, and sees the date of each mail on that clock. The dates of related items on the page are this device's days.
- A refused answer is asked for once more. After that the thread shows as failed with a reason and is tried again after 15 minutes and then after 2 hours, three attempts in all. New mail in the thread starts the count again.
- New mail in the thread marks the preparation out of date until the new one replaces it. A preparation is deleted when its thread no longer waits, or when any document it was written from is purged.

A text conversation is prepared the same way and holds the same fields, with these differences:

- The model is given the newest 30 messages at most, not the whole conversation. Related mail, documents and texts are shown to it as background, with who wrote them. Anyone can write a mail that holds the person's number, so no fact is taken from one: a number or a code in the topic, the summary, the ask or a draft must be in the conversation itself, and so must a day in a draft.
- A draft is a short text in the tone of the owner's own messages in that conversation. One with an email greeting or sign-off, or over 600 characters, is refused. That check knows English wording only.
- `topic` says in at most four words what the conversation is about. The topic, the summary and the ask hold no address, number or code that is not in the conversation.
- None of them, and no draft, holds a link. A bare host name ("example.com") and anything after a scheme ("tel:") count as one. So do a missing space after a full stop and a file name, which are asked for once more.
- `subject` is null. `to` is the other person's handle, or null for a group.
- `copyOnly` says why a draft can only be copied: `group`, or `service` when the conversation is not on iMessage or SMS.
- Mail waits until the sent mail has been read once; texts do not.

`GET /replies/prepared` returns them; `?ids=1,2` limits it to those obligations. Each row is `ready`, `preparing` or `failed`. `POST /replies/draft` with `obligationId` and `body` proposes that text as one draft, with no model call. A blank body, or one that still holds a `[[gap]]`, is refused with an error on `body`. While the thread has a live draft, another text is refused with `draft_exists`; reject or discard that draft first. The error names that draft's intent, kind, tier and state in `live`. Without `body`, the local model writes the draft as before, or the live one is returned. Nothing is proposed before the owner picks.

With `send: true` as well, a mail reply becomes one `email.reply` with exactly the text of `body` instead of a draft in the mailbox. It always waits for the owner's passkey. Code sets the recipient (Reply-To before From) and never replies to all; the gate works the recipient out again from the message and refuses a mismatch.

For a text conversation `body` is required, and becomes one `messages.send` that waits for the owner's passkey. The conversation, recipient and service come from the synced messages. A group, or a conversation on another service, is refused with the reason (ADR 0017, decision 9). Once a text was sent and its reply is closed, a later question in the same conversation can be answered with a new one.

## The Mail page

`GET /mail` lists the indexed mail and texts in groups. The rules are in `packages/core/src/mail/list.ts`, use no model, and work on threads: each thread is in the first group that fits, and in no other.

1. `needsReply`: the open owed replies above.
2. `people`: the last message is from a person, by the same sender rules, and the owner has not answered it.
3. `deadlines`: an open obligation that is not a reply, due from 14 days ago to 60 days ahead.
4. `others`: the rest, by sender.
5. `notImportant`: the rest from senders the owner marked, by sender.

- With no filter the list covers the last 30 days; `q`, `person`, `from` and `to` search everything indexed. The filters combine. `needsReply` and `deadlines` are not limited to 30 days.
- People and sender groups are made from the newest 500 matching messages. `truncated` says that there were more.
- `q` finds words in the subject, the body, the sender's name or address and the names of attachments.
- `unread` is null when core does not know the state, which is not the same as read. `accounts[].unreadKnown` says for which mailboxes the filter can work.
- Mail known to have left the inbox is not in `people`, `others` or `notImportant` unless a search or a day asks for it. Mail stored since the last read of the inbox has no known state, so it is listed.

`GET /mail/count` returns the number of threads that need a reply. `GET /mail/thread?doc=` returns the newest 100 messages of a thread or conversation, oldest first.

`PUT /mail/senders` marks a sender as not important or clears the mark. Marking dismisses the sender's open owed replies, also one the owner reopened, and both reply passes skip a marked sender, so none comes back. Clearing the mark restores none of them; new mail counts again. A marked sender's deadlines stay listed.

`POST /mail/archive` proposes one `email.archive` for a sender's newest inbox messages, at most 50 and from one account, and always waits for the owner, who approves it with a tap (ADR 0023). Core names the messages, only from mail it knows to be in the Gmail inbox. The sender's row in the list says how many and carries a hash of their ids (`archive`); the web app approves only an archive of those same messages. Proton Mail has no archive.

## The catch-up

`GET /catch-up` puts every message in the inbox of the Gmail and Proton accounts into one group, so that the counts of the groups add up to the inbox. A group can then be cleared with one approval. The code is in `packages/core/src/catch-up/`.

Core reads the inbox's list of messages from the mailbox itself, not from the index: once when the card is first opened, and again when it is opened more than an hour later or `POST /catch-up/read` asks. Gmail messages the first sync left out are indexed then. A message whose text core does not have is counted and stays.

A thread stays in the inbox, as a whole, for the first of these that fits:

1. The owner said so (`kept`), or a phishing check failed.
2. It has an open owed reply or deadline, a star, or mail from a person or to one.
3. Its mail is not indexed, or the mailbox and the index disagree about it.
4. It is at most 60 days old and its subject speaks of security, a failed payment, health, the law, or a bill, renewal or appointment.
5. It is less than three days old, unless the owner moved or marked its sender.

What is left is sorted by the first of these: the group the owner moved the sender to, the label or folder most of the sender's filed mail is in, the headers and subject of a program's mail (newsletters, promotions, receipts, notices and so on), and the sender's not-important mark. Only a sender that looks like a program and fits none of these is put to the local model, one sender at a time. The model picks a group from a list, sees subjects and no bodies, and its answers are marked `guessed`. Mail with a failed sender check, or that may not be the message it says, counts for nothing here, so a forged address does not move the sender's own mail. A sender whose mail tries to give the model orders is not put to it. Whatever is still unclear stays in `unsure`.

- `GET /catch-up/groups/:id` pages through a group, or one sender in it.
- `PUT /catch-up` renames a group, turns it off, changes what clearing it does, or moves a sender. The groups for what stays cannot be cleared.
- `POST /catch-up/clear` proposes one `email.sort` per account, with exactly the messages of the groups shown and their count. Each group comes with a `digest` of exactly which messages it holds, and the request sends it back: it answers `changed` when a group is no longer what was shown, also when as many other messages took the place of those. The approval names the senders of each group as the gate reads them from the list that is signed, not as core says, and without them there is no passkey prompt. The batches themselves come from the gate alone (`GET /mail/sort`, `docs/gate-executor.md`). Nothing runs before the owner's passkey, nothing is deleted or moved to Trash or Spam, and the change can be undone.
- `email.sort` is not offered to a model, and `POST /intents` refuses it. The gate refuses it from any party but eido (`docs/gate-executor.md`).
- When the access rules let eido only look at email, or at the mail of a sender in one of the groups, the gate refuses the batch and the card says so, with a link to "Who gets what" (ADR 0023).
- `replies` counts the conversations `GET /mail` lists under `needsReply`. The card shows only that number, as the way to "Replies you owe", which is the one place prepared replies are read, edited and sent.

## Settings

Reply tracking reads the addresses of the configured mail accounts. `EIDO_REPLIES_CONFIG` overrides that with a JSON object naming the addresses Eido acts for:

```json
{ "me": ["owner@example.com", "alias@example.com"] }
```

`repliesOwed.afterDays` defaults to `2`, `waitingOn.afterDays` defaults to `5`, and `excludeSenders` defaults to an empty array. Each delay is a whole number from 0 through 3650. `excludeSenders` contains JavaScript regular expression patterns matched case-insensitively against the counterparty address. `ownerEntityId` can name the fallback entity for old or unassigned documents; current synced documents use their stored entity.

For example:

```json
{
  "me": ["owner@example.com"],
  "ownerEntityId": "personal-id",
  "repliesOwed": { "afterDays": 3 },
  "waitingOn": { "afterDays": 7 },
  "excludeSenders": ["automated@example\\.invalid"]
}
```

Core stores the parsed `List-Unsubscribe`, `Auto-Submitted`, `Precedence`, and Bcc facts when it ingests mail. Older stored messages do not have those facts and are skipped for owed-reply detection until they are reingested. No header is inferred from a sender name or body text.

Reply due dates remain ledger calendar dates (`YYYY-MM-DD`): the message timestamp plus the configured whole-day delay is converted to the calendar date it falls on in the time zone of the owner's profile (UTC with none set).
