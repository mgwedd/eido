# Reply tracking configuration

## What counts as a reply owed

Core indexes sent mail (Gmail `SENT`, Proton `Sent`) as well as the inbox. Until every mail account that has synced has read its sent mail through once (for Gmail, the newest 500 messages), no row is created, and the only rows dismissed are those whose mail is older than 30 days.

A row is made only from mail that is 30 days old or newer, and only when the last message of the thread is from someone else, names the owner in To or Cc, and is not bulk, automatic or no-reply mail. A sender the owner has written to then counts as a person. Any other sender must not look like a role or service mailbox, and the message must ask something. Waiting-on rows use the same 30 days.

An open row that no longer meets these rules is dismissed. A row the owner reopened, completed or dismissed is left as it is.

## Prepared replies

After each reply sync, core prepares every open owed reply on the local model, urgent rows first and then the newest, at most 10 threads per run. Answered, dismissed and waiting-on rows are not prepared. A preparation holds a one to three sentence summary, what is asked, a deadline when the mail states one, related items and one to three drafts. A plain question gets one draft; a mail that needs a decision gets two or three with different outcomes.

- The task kind is `reply.prepare`. It is not on the remote-eligible list, so no signed assignment can send it off the Mac (ADR 0012).
- Code sets the recipient and the thread from the mail headers. The model only writes text.
- Related items come from the index, from the same entity, and each says why it is listed: `same_reference`, `same_subject`, `same_person` or `search_match`. Messages are listed but never used to write a draft.
- A draft is refused when it holds a link, or an address, number or day that is not in the material. Something the owner must fill in is marked `[[what is needed]]`.
- A refused answer is asked for once more. After that the thread shows as failed with a reason and is tried again after 15 minutes and then after 2 hours, three attempts in all. New mail in the thread starts the count again.
- New mail in the thread marks the preparation out of date until the new one replaces it. A preparation is deleted when its reply is no longer owed, or when any document it was written from is purged.

`GET /replies/prepared` returns them; `?ids=1,2` limits it to those obligations. Each row is `ready`, `preparing` or `failed`. `POST /replies/draft` with `obligationId` and `body` proposes that text as one draft, with no model call. A blank body, or one that still holds a `[[gap]]`, is refused with an error on `body`. While the thread has a live draft, another text is refused with `draft_exists`; reject or discard that draft first. Without `body`, the local model writes the draft as before, or the live one is returned. Nothing is proposed before the owner picks.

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
