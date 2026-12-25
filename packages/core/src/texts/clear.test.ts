import type { DatabaseSync } from "node:sqlite"
import type { CoreApiTextsSeen, MessagesMessage } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { readHistory } from "../connectors/messages/history"
import {
  FakeMessages,
  GROUP_CHAT,
  MIRA_CHAT,
  TOBIN,
  TOBIN_CHAT,
  own,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { syncMessages } from "../connectors/messages/sync"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { mailList } from "../mail/list"
import { parseMailFilter } from "../mail/filter"
import { OWNER } from "../mail/mail.test-support"
import { syncTextObligations } from "../obligations/texts"
import { clearConversations, restoreConversations } from "./clear"
import { waitingConversations } from "./waiting"

const NOW = new Date("2030-03-01T12:00:00.000Z")

let db: DatabaseSync
let entityId: string
beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
})
afterEach(() => {
  db.close()
})

const cfg = () => ({
  db,
  ownerName: "Bram Oster",
  timezone: "Etc/UTC",
  excludeSenders: [],
})
const store = (
  messages: MessagesMessage[],
  conversations?: string[]
): Promise<void> => syncTexts(db, entityId, messages, conversations)
const owe = () => syncTextObligations(NOW, cfg())
const waiting = (): string[] =>
  waitingConversations(NOW, cfg()).map(({ chat }) => chat)
const rows = (): string[] =>
  db
    .prepare(
      `SELECT d.source_ref, o.status FROM obligations o
       JOIN documents d ON d.sha256 = o.doc_id ORDER BY o.id`
    )
    .all()
    .map((row) => `${String(row["source_ref"])} ${String(row["status"])}`)
const listed = (query: string): number => {
  const parsed = parseMailFilter(new URLSearchParams(query), NOW, "Etc/UTC")
  if (!parsed.ok) throw new Error("bad query")
  const { list } = mailList(db, parsed.filter, OWNER, NOW, "Etc/UTC")
  return list.needsReply.length + list.people.length + list.others.length
}

type Seen = CoreApiTextsSeen
/** What the list says of a conversation now. */
const seenNow = (chat: string): Seen =>
  waitingConversations(NOW, cfg()).find((row) => row.chat === chat)?.seen ?? {
    at: NOW.toISOString(),
    rowid: 1,
  }
/** Clears what the list shows, or what it showed when `seen` was read. */
const clear = (chats: string[], seen?: Seen): Promise<string[]> =>
  clearConversations(
    db,
    chats.map((chat) => ({ chat, seen: seen ?? seenNow(chat) }))
  )

const question = text("q", "2030-03-01T09:00:00Z", "Can you bring the ladder?")
const remark = text("w", "2030-03-01T09:00:00Z", "The hall is booked", {
  chat: TOBIN_CHAT,
  sender: TOBIN,
})

describe("a cleared conversation", () => {
  beforeEach(async () => {
    await store([question, remark])
    await owe()
  })

  test("does not wait, and its owed reply is dismissed and stays away", async () => {
    expect(await clear([MIRA_CHAT])).toEqual([MIRA_CHAT])
    expect(waiting()).toEqual([TOBIN_CHAT])
    expect(rows()).toEqual(["q dismissed"])
    await owe()
    expect(rows()).toEqual(["q dismissed"])
  })

  test("is not in the mail list unless the owner searches", async () => {
    expect(listed("texts=1")).toBe(2)
    await clear([MIRA_CHAT, TOBIN_CHAT])
    expect(listed("texts=1")).toBe(0)
    expect(listed("q=ladder")).toBe(1)
  })

  test("waits again by itself when someone writes, for the new text only", async () => {
    await clear([MIRA_CHAT])
    await store([text("n", "2030-03-01T10:00:00Z", "It is the tall one")])
    expect(waitingConversations(NOW, cfg())[0]).toMatchObject({
      chat: MIRA_CHAT,
      unanswered: 1,
      asks: false,
      since: "2030-03-01T10:00:00.000Z",
    })
    expect(listed("texts=1")).toBe(2)
  })

  test("a text of the same second that came in later lifts it, an edit of what was seen does not", async () => {
    await store([text("w2", "2030-03-01T08:00:00Z", "It is for the hall")])
    await clear([MIRA_CHAT])
    const editedAt = "2030-03-01T11:00:00Z"
    await store([
      { ...question, editedAt },
      text("w2", "2030-03-01T08:00:00Z", "Is it for the hall?", { editedAt }),
    ])
    expect(waiting()).toEqual([TOBIN_CHAT])
    expect(listed("texts=1")).toBe(1)
    await store([text("n", question.sentAt, "The tall one", { rowid: 2 })])
    expect(waiting()).toContain(MIRA_CHAT)
  })

  test("a text that reaches the Mac after it waits, also when it was sent before", async () => {
    await clear([MIRA_CHAT])
    await store([
      text("late", "2030-03-01T08:00:00Z", "Are you there?", { rowid: 2 }),
    ])
    await owe()
    expect(waitingConversations(NOW, cfg())[0]).toMatchObject({
      chat: MIRA_CHAT,
      unanswered: 1,
      since: "2030-03-01T08:00:00.000Z",
    })
    expect(rows()).toEqual(["q dismissed", "late open"])
    expect(listed("texts=1")).toBe(2)
  })

  test("in a group, what was not for the owner is cleared with it", async () => {
    const group = { chat: GROUP_CHAT, sender: TOBIN }
    await store([
      text("g1", "2030-03-01T09:00:00Z", "Bram, the keys are here", group),
      text("g2", "2030-03-01T10:00:00Z", "The hall smells of paint", group),
    ])
    await clear([GROUP_CHAT])
    expect(waiting()).not.toContain(GROUP_CHAT)
    expect(listed("texts=1")).toBe(2)
  })

  test("the owner's own later text does not bring it back", async () => {
    await clear([MIRA_CHAT])
    await store([own("mine", "2030-03-01T10:00:00Z", "Will do")])
    expect(waiting()).toEqual([TOBIN_CHAT])
    expect(listed("texts=1")).toBe(1)
  })

  test("the mark goes when the conversation closes", async () => {
    await clear([MIRA_CHAT])
    await store([], [TOBIN_CHAT])
    expect(db.prepare("SELECT * FROM message_clears").all()).toEqual([])
  })

  test("one that is not open is left out, and nothing is stored for it", async () => {
    expect(await clear(["SMS;-;+15555550166", TOBIN_CHAT])).toEqual([
      TOBIN_CHAT,
    ])
    expect(db.prepare("SELECT chat FROM message_clears").all()).toEqual([
      { chat: TOBIN_CHAT },
    ])
  })
})

describe("a list the owner saw a while ago", () => {
  const later = text("q2", "2030-03-01T10:00:00Z", "Any news?", { rowid: 2 })

  test("clears what it showed: a reply that is owed since stays", async () => {
    await store([text("w", "2030-03-01T09:00:00Z", "The hall is booked")])
    const seen = seenNow(MIRA_CHAT)
    await store([later])
    await owe()
    expect(await clear([MIRA_CHAT], seen)).toEqual([MIRA_CHAT])
    expect(rows()).toEqual(["q2 open"])
    expect(waitingConversations(NOW, cfg())).toMatchObject([{ unanswered: 1 }])
  })

  test("a question that came in since is owed a reply, in place of the cleared one", async () => {
    await store([question])
    await owe()
    const seen = seenNow(MIRA_CHAT)
    await store([later])
    await clear([MIRA_CHAT], seen)
    await owe()
    expect(rows()).toEqual(["q dismissed", "q2 open"])
  })

  test("one that was sent before what it showed, and came in since, waits", async () => {
    await store([question])
    const seen = seenNow(MIRA_CHAT)
    await store([{ ...later, sentAt: "2030-03-01T08:00:00Z" }])
    await clear([MIRA_CHAT], seen)
    expect(waitingConversations(NOW, cfg())).toMatchObject([
      { chat: MIRA_CHAT, since: "2030-03-01T08:00:00.000Z" },
    ])
  })

  test("takes back nothing that was cleared from a newer one", async () => {
    await store([question])
    const seen = seenNow(MIRA_CHAT)
    await store([later])
    await clear([MIRA_CHAT])
    await clear([MIRA_CHAT], seen)
    expect(waiting()).toEqual([])
  })
})

test("the history of a conversation that is opened again does not lift a mark made before it is read", async () => {
  const mac = new FakeMessages()
  const from = {
    db,
    client: mac.client,
    entities: { getDefaultEntityId: () => Promise.resolve(entityId) },
  }
  mac.open = [MIRA_CHAT, TOBIN_CHAT]
  mac.write(question, remark)
  await syncMessages(from)
  mac.open = [TOBIN_CHAT]
  await syncMessages(from)
  mac.open = [MIRA_CHAT, TOBIN_CHAT]
  mac.write(text("n", "2030-03-01T10:00:00Z", "The tall one"))
  await syncMessages(from)
  expect(waiting()).toContain(MIRA_CHAT)
  await clear([MIRA_CHAT])

  expect(await readHistory(from)).toMatchObject({ ingested: 1 })
  await owe()
  expect(waiting()).toEqual([TOBIN_CHAT])
  expect(rows()).toEqual([])
})

describe("restoring", () => {
  const restore = async (): Promise<string[]> => {
    const restored = await restoreConversations(db, [MIRA_CHAT])
    await owe()
    return restored
  }
  beforeEach(async () => {
    await store([question])
    await owe()
    await clear([MIRA_CHAT])
  })

  test("brings back the reply, and code can settle it as before", async () => {
    expect(await restore()).toEqual([MIRA_CHAT])
    expect(waiting()).toEqual([MIRA_CHAT])
    expect(rows()).toEqual(["q open"])
    await store([own("mine", "2030-03-01T10:00:00Z", "Yes")])
    await owe()
    expect(rows()).toEqual(["q done"])
  })

  test("does not bring back one that was answered meanwhile", async () => {
    await store([own("mine", "2030-03-01T10:00:00Z", "Yes")])
    await restore()
    expect(rows()).toEqual(["q done"])
    expect(waiting()).toEqual([])
  })

  test("undoes two clears at once, and opens no second reply beside a newer one", async () => {
    await clear([MIRA_CHAT])
    await restore()
    expect(rows()).toEqual(["q open"])

    await clear([MIRA_CHAT])
    await store([text("q2", "2030-03-01T10:00:00Z", "Any news?")])
    await owe()
    await restore()
    expect(rows()).toEqual(["q dismissed", "q2 open"])
  })

  test("one without a mark is not changed", async () => {
    expect(await restoreConversations(db, [TOBIN_CHAT])).toEqual([])
  })
})
