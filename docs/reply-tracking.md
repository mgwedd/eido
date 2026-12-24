# Reply tracking configuration

## What counts as a reply owed

Core indexes sent mail (Gmail `SENT`, Proton `Sent`) as well as the inbox. Until every mail account that has synced has read its sent mail through once (for Gmail, the newest 500 messages), no row is created, and the only rows dismissed are those whose mail is older than 30 days.

A row is made only from mail that is 30 days old or newer, and only when the last message of the thread is from someone else, names the owner in To or Cc, and is not bulk, automatic or no-reply mail. A sender the owner has written to then counts as a person. Any other sender must not look like a role or service mailbox, and the message must ask something. Waiting-on rows use the same 30 days.

An open row that no longer meets these rules is dismissed. A row the owner reopened, completed or dismissed is left as it is, unless the owner marks its sender as not important (see "The Mail page").

## What counts as a text owed

Only conversations on the owner's signed list are indexed, so no other conversation is looked at (ADR 0017). The rules are in `packages/core/src/obligations/texts.ts`, use no model, and run with or without a mail account.

A conversation owes a reply when a text in it meets all of these:

- It came after the owner's last message in that conversation. A photo, or a message whose code was redacted, counts as an answer too: core keeps only that it was sent, and when.
- It asks something: a question mark, or wording such as "can you", "let me know", "lmk" or "please send". "ok", "thanks", an emoji and a link do not. A question stays owed when the same person then writes "thanks". It is dropped when they write "never mind".
- It is at most 3 days old and at least 10 minutes old, so a conversation going on now makes no row.
- Its sender can be a person: a full phone number, or a mail address that is not a role or no-reply mailbox. Short codes, alphanumeric senders and wording such as "Reply YES to confirm" do not count. `excludeSenders` applies.
- In a group, it uses the owner's first name or answers one of the owner's own messages.

One conversation has at most one open row, on the newest text that asks when the row was made. The row is due the day after that text. The owner's later message completes it. It is dismissed when the text is unsent, deleted or edited, when the conversation leaves the signed list, or when the 3 days are over. An edited text that still asks gets a new row. A row the owner reopened, completed or dismissed is left as it is.

Not known: tapbacks, which the reader does not return, and whether a message of the owner's was delivered. A reply that failed to send still counts as an answer.

## Prepared replies

After each reply sync, core prepares every open owed reply on the local model, urgent rows first and then the newest, at most 10 threads per run. Answered, dismissed and waiting-on rows are not prepared. A preparation holds a one to three sentence summary, what is asked, a deadline when the mail states one, related items and one to three drafts. A plain question gets one draft; a mail that needs a decision gets two or three with different outcomes.

- The task kind is `reply.prepare`. It is not on the remote-eligible list, so no signed assignment can send it off the Mac (ADR 0012).
- Code sets the recipient and the thread from the mail headers. The model only writes text.
- Related items come from the index, from the same entity, and each says why it is listed: `same_reference`, `same_subject`, `same_person` or `search_match`. A person's mail and texts are matched by the same address, or by a phone number written in their mail. Messages are listed for a mail reply but never used to write a mail draft.
- A draft is refused when it holds a link, or an address, number or day that is not in the material. Something the owner must fill in is marked `[[what is needed]]`.
- A mail draft follows the owner's own way of writing. The model is shown up to four short mails the owner sent, to the same person first and then to anyone, newest first, without quotes and signatures. A mail to someone else is used only when it holds no number, link or address. The examples are not material: a number, day, link or address that is only in one is refused. So are five words in a row from a mail to someone else, unless a second example has them too, the name of who it went to, and any other word it has with a capital inside a sentence. A thread or related mail with the marks of a prompt injection gets no mail to someone else as an example. A second try has no examples.
- A refused answer is asked for once more. After that the thread shows as failed with a reason and is tried again after 15 minutes and then after 2 hours, three attempts in all. New mail in the thread starts the count again.
- New mail in the thread marks the preparation out of date until the new one replaces it. A preparation is deleted when its reply is no longer owed, or when any document it was written from is purged.

A text conversation is prepared the same way and holds the same fields, with these differences:

- The model is given the newest 30 messages at most, not the whole conversation, and may use related mail, documents and texts.
- A draft is a short text in the tone of the owner's own messages in that conversation. One with an email greeting or sign-off, or over 600 characters, is refused. That check knows English wording only.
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

`POST /mail/archive` proposes one `email.archive` for a sender's newest inbox messages, at most 50 and from one account, and waits for the owner's passkey. Core names the messages, only from mail it knows to be in the Gmail inbox. Proton Mail has no archive.

## The catch-up

`GET /catch-up` puts every message in the inbox of the Gmail and Proton accounts into one group, so that the counts of the groups add up to the inbox. A group can then be cleared with one approval. The code is in `packages/core/src/catch-up/`.

Core reads the inbox's list of messages from the mailbox itself, not from the index: once when the page is first opened, and again when it is opened more than an hour later or `POST /catch-up/read` asks. Gmail messages the first sync left out are indexed then. A message whose text core does not have is counted and stays.

A thread stays in the inbox, as a whole, for the first of these that fits:

1. The owner said so (`kept`), or a phishing check failed.
2. It has an open owed reply or deadline, a star, or mail from a person or to one.
3. Its mail is not indexed, or the mailbox and the index disagree about it.
4. It is at most 60 days old and its subject speaks of security, a failed payment, health, the law, or a bill, renewal or appointment.
5. It is less than three days old, unless the owner moved or marked its sender.

What is left is sorted by the first of these: the group the owner moved the sender to, the label or folder most of the sender's filed mail is in, the headers and subject of a program's mail (newsletters, promotions, receipts, notices and so on), and the sender's not-important mark. Only a sender that looks like a program and fits none of these is put to the local model, one sender at a time. The model picks a group from a list, sees subjects and no bodies, and its answers are marked `guessed`. Mail with a failed sender check, or that may not be the message it says, counts for nothing here, so a forged address does not move the sender's own mail. A sender whose mail tries to give the model orders is not put to it. Whatever is still unclear stays in `unsure`.

- `GET /catch-up/groups/:id` pages through a group, or one sender in it.
- `PUT /catch-up` renames a group, turns it off, changes what clearing it does, or moves a sender. The groups for what stays cannot be cleared.
- `POST /catch-up/clear` proposes one `email.sort` per account, with exactly the messages of the groups shown and their count. Each group comes with a `digest` of exactly which messages it holds, and the request sends it back: it answers `changed` when a group is no longer what was shown, also when as many other messages took the place of those. The approval names the senders of each group as the gate reads them from the list that is signed, not as core says, and without them there is no passkey prompt. Nothing runs before the owner's passkey, nothing is deleted or moved to Trash or Spam, and the change can be undone.
- `email.sort` is not offered to a model, and `POST /intents` refuses it.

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

Reply due dates remain ledger calendar dates (`YYYY-MM-DD`): the message timestamp plus the configured whole-day delay is converted to its UTC calendar date.
