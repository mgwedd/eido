import type { DatabaseSync } from "node:sqlite"
import type { MessagesMessage } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import {
  MIRA_CHAT,
  TOBIN,
  TOBIN_CHAT,
  own,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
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

const cfg = () => ({ db, ownerName: "Bram Oster", excludeSenders: [] })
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
    expect(await clearConversations(db, [MIRA_CHAT], NOW)).toEqual([MIRA_CHAT])
    expect(waiting()).toEqual([TOBIN_CHAT])
    expect(rows()).toEqual(["q dismissed"])
    await owe()
    expect(rows()).toEqual(["q dismissed"])
  })

  test("is not in the mail list unless the owner searches", async () => {
    expect(listed("texts=1")).toBe(2)
    await clearConversations(db, [MIRA_CHAT, TOBIN_CHAT], NOW)
    expect(listed("texts=1")).toBe(0)
    expect(listed("q=ladder")).toBe(1)
  })

  test("waits again by itself when someone writes, for the new text only", async () => {
    await clearConversations(db, [MIRA_CHAT], NOW)
    await store([text("n", "2030-03-01T10:00:00Z", "It is the tall one")])
    expect(waitingConversations(NOW, cfg())[0]).toMatchObject({
      chat: MIRA_CHAT,
      unanswered: 1,
      asks: false,
      since: "2030-03-01T10:00:00.000Z",
    })
    expect(listed("texts=1")).toBe(2)
  })

  test("a text of the same second that came in later lifts it, the last one repeated does not", async () => {
    const cleared = new Date()
    await clearConversations(db, [MIRA_CHAT], cleared)
    await store([{ ...question, editedAt: "2030-03-01T11:00:00Z" }])
    expect(waiting()).toEqual([TOBIN_CHAT])
    await new Promise((resolve) => setTimeout(resolve, 5))
    await store([text("n", question.sentAt, "The tall one")])
    expect(waiting()).toContain(MIRA_CHAT)
  })

  test("the owner's own later text does not bring it back", async () => {
    await clearConversations(db, [MIRA_CHAT], NOW)
    await store([own("mine", "2030-03-01T10:00:00Z", "Will do")])
    expect(waiting()).toEqual([TOBIN_CHAT])
    expect(listed("texts=1")).toBe(1)
  })

  test("the mark goes when the conversation closes", async () => {
    await clearConversations(db, [MIRA_CHAT], NOW)
    await store([], [TOBIN_CHAT])
    expect(db.prepare("SELECT * FROM message_clears").all()).toEqual([])
  })

  test("one that is not open is left out, and nothing is stored for it", async () => {
    expect(
      await clearConversations(db, ["SMS;-;+15555550166", TOBIN_CHAT], NOW)
    ).toEqual([TOBIN_CHAT])
    expect(db.prepare("SELECT chat FROM message_clears").all()).toEqual([
      { chat: TOBIN_CHAT },
    ])
  })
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
    await clearConversations(db, [MIRA_CHAT], NOW)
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
    await clearConversations(db, [MIRA_CHAT], NOW)
    await restore()
    expect(rows()).toEqual(["q open"])

    await clearConversations(db, [MIRA_CHAT], NOW)
    await new Promise((resolve) => setTimeout(resolve, 5))
    await store([text("q2", "2030-03-01T10:00:00Z", "Any news?")])
    await owe()
    await restore()
    expect(rows()).toEqual(["q dismissed", "q2 open"])
  })

  test("one without a mark is not changed", async () => {
    expect(await restoreConversations(db, [TOBIN_CHAT])).toEqual([])
  })
})
