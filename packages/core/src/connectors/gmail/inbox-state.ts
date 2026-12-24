import { INBOX_STATE_DAYS, dayBefore } from "../mail/inbox-state"
import type { InboxState } from "../mail/inbox-state"
import type { GmailClient } from "./client"

/** Gmail's largest list page. */
const PAGE_SIZE = 500
/** Inbox pages one read takes, so the newest 1000 messages. */
const INBOX_PAGES = 2
/** One more than the inbox: mail arriving between the two listings must not cut this one short. */
const UNREAD_PAGES = INBOX_PAGES + 1

/** Ids of the messages with every label received after `after` (epoch seconds), newest first. */
async function listIds(
  client: Pick<GmailClient, "searchMessages">,
  labelIds: string[],
  after: number,
  pages: number
): Promise<{ ids: string[]; truncated: boolean }> {
  const ids: string[] = []
  let pageToken: string | undefined
  for (let page = 0; page < pages; page++) {
    const listed = await client.searchMessages(`after:${after}`, {
      limit: PAGE_SIZE,
      labelIds,
      ...(pageToken === undefined ? {} : { pageToken }),
    })
    ids.push(...listed.messages.map((message) => message.id))
    pageToken = listed.nextPageToken
    if (pageToken === undefined) return { ids, truncated: false }
  }
  return { ids, truncated: true }
}

/**
 * The inbox state of the last `INBOX_STATE_DAYS` days, in two list calls for most mailboxes and
 * five at most. An inbox longer than its bound is covered from the day after its oldest listed
 * message.
 */
export async function readGmailInboxState(
  client: Pick<GmailClient, "searchMessages" | "getReceivedAt">,
  now: Date
): Promise<InboxState> {
  let since = dayBefore(now, INBOX_STATE_DAYS)
  // A day more than is claimed, for mail whose Date header is ahead of when Gmail received it.
  let after = Date.parse(dayBefore(now, INBOX_STATE_DAYS + 1)) / 1000
  const inbox = await listIds(client, ["INBOX"], after, INBOX_PAGES)
  if (inbox.truncated) {
    const oldest = inbox.ids.at(-1)
    if (oldest === undefined) throw new Error("Gmail listed no inbox message")
    const received = await client.getReceivedAt(oldest)
    since = dayBefore(received, -1)
    if (since > dayBefore(now, 0))
      throw new Error("the inbox listing covers no full day")
    after = Math.floor(received.getTime() / 1000) - 1
  }
  const unread = await listIds(client, ["INBOX", "UNREAD"], after, UNREAD_PAGES)
  if (unread.truncated) throw new Error("the unread listing is incomplete")
  return {
    since,
    unread: new Map([
      ...inbox.ids.map((id) => [id, false] as const),
      ...unread.ids.map((id) => [id, true] as const),
    ]),
  }
}
