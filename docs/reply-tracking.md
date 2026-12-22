# Reply tracking configuration

## What counts as a reply owed

Core indexes sent mail (Gmail `SENT`, Proton `Sent`) as well as the inbox. Until every mail account that has synced has read its sent mail through once (for Gmail, the newest 500 messages), no row is created, and the only rows dismissed are those whose mail is older than 30 days.

A row is made only from mail that is 30 days old or newer, and only when the last message of the thread is from someone else, names the owner in To or Cc, and is not bulk, automatic or no-reply mail. A sender the owner has written to then counts as a person. Any other sender must not look like a role or service mailbox, and the message must ask something. Waiting-on rows use the same 30 days.

An open row that no longer meets these rules is dismissed. A row the owner reopened, completed or dismissed is left as it is.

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
