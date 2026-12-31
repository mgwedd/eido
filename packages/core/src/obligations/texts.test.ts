import type { DatabaseSync } from "node:sqlite"
import type { MessagesMessage } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import {
  GROUP_CHAT,
  MIRA,
  MIRA_CHAT,
  TOBIN,
  TOBIN_CHAT,
  chatWith,
  everyRow,
  nameMira,
  namePeople,
  own,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { DEFAULT_BRIEF_CONFIG, generateBrief } from "../brief/index"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { DEFAULT_TRIAGE_CONFIG } from "../triage/config"
import { scanLedgerEvents } from "../triage/scan"
import {
  isDirectChat,
  looksLikePerson,
  syncTextObligations,
  textAsks,
} from "./texts"

const NOW = new Date("2030-03-01T12:00:00.000Z")
const later = (minutes: number): Date =>
  new Date(NOW.getTime() + minutes * 60_000)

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

const store = (
  messages: MessagesMessage[],
  conversations?: string[]
): Promise<void> => syncTexts(db, entityId, messages, conversations)
const run = (now = NOW, excludeSenders: string[] = [], timezone = "Etc/UTC") =>
  syncTextObligations(now, {
    db,
    ownerName: "Bram Oster",
    timezone,
    excludeSenders,
  })

const briefLines = async (now: Date): Promise<string[]> => {
  const timezone = "Etc/UTC"
  await scanLedgerEvents(db, now, { ...DEFAULT_TRIAGE_CONFIG, timezone })
  const brief = await generateBrief(db, now, {
    ...DEFAULT_BRIEF_CONFIG,
    timezone,
  })
  return brief.lines.map((line) => line.text)
}

/** Every text reply row, oldest first, by the message it was made from. */
const rows = (): string[] =>
  db
    .prepare(
      `SELECT d.source_ref, o.status, o.resolution_reason FROM obligations o
       JOIN documents d ON d.sha256 = o.doc_id ORDER BY o.id`
    )
    .all()
    .map((row) =>
      [row["source_ref"], row["status"], row["resolution_reason"]]
        .filter((part) => part !== null)
        .join(" ")
    )

const HOUR_AGO = "2030-03-01T11:00:00Z"
const question = (over: Partial<MessagesMessage> = {}): MessagesMessage =>
  text("q", HOUR_AGO, "Can you pick up the keys on Friday?", over)

describe("textAsks", () => {
  test.each([
    "Dinner on Saturday?",
    "can you bring the drill",
    "pls send me the address",
    "Running late. lmk when you leave",
    "what time are we meeting",
  ])("%j asks", (body) => {
    expect(textAsks(body)).toBe(true)
  })

  test.each([
    "ok",
    "Thanks!",
    "\u{1F44D}",
    "On my way",
    "can you believe this weather?",
    "https://shop.example.invalid/item?id=4",
    "Liked \u201cCan you come?\u201d",
    'Questioned "Can you come?"',
    "Reacted \u{1F44D} to \u201cDinner on Saturday?\u201d",
  ])("%j does not", (body) => {
    expect(textAsks(body)).toBe(false)
  })
})

describe("looksLikePerson", () => {
  test.each([MIRA, TOBIN, "555-555-0123"])("%s can be a person", (handle) => {
    expect(looksLikePerson(handle)).toBe(true)
  })
  test.each([
    "262966",
    "ACMEBANK",
    "Acme Bank",
    "no-reply@example.invalid",
    "support@example.invalid",
  ])("%s cannot", (handle) => {
    expect(looksLikePerson(handle)).toBe(false)
  })
})

test("a second sender makes a chat a group whatever its id says", () => {
  expect(isDirectChat(MIRA_CHAT, [MIRA, MIRA])).toBe(true)
  expect(isDirectChat(MIRA_CHAT, [MIRA, TOBIN])).toBe(false)
  expect(isDirectChat(GROUP_CHAT, [MIRA])).toBe(false)
})

test("the people the gate named decide over the chat's id", () => {
  const mira = { handle: MIRA, name: null }
  expect(isDirectChat("any;x;1", [], { group: false, people: [mira] })).toBe(
    true
  )
  expect(isDirectChat(MIRA_CHAT, [MIRA], { group: true, people: [mira] })).toBe(
    false
  )
  expect(
    isDirectChat(MIRA_CHAT, [MIRA], { group: false, people: [mira, mira] })
  ).toBe(false)
})

describe("what is owed", () => {
  test("a question in an approved conversation becomes one owed reply with its facts", async () => {
    await store([question()])
    expect(await run()).toEqual({ created: 1, resolved: 0, dismissed: 0 })
    expect(
      db
        .prepare(
          `SELECT o.entity_id, o.party, o.action, o.due_at, o.direction, o.status, d.source_ref
           FROM obligations o JOIN documents d ON d.sha256 = o.doc_id`
        )
        .get()
    ).toEqual({
      entity_id: entityId,
      party: MIRA,
      action: `Reply to ${MIRA}`,
      due_at: "2030-03-02",
      direction: "owed",
      status: "open",
      source_ref: "q",
    })
  })

  test.each<[string, MessagesMessage]>([
    ["an acknowledgment", text("q", HOUR_AGO, "ok thanks")],
    [
      "a redacted code",
      text("q", HOUR_AGO, { kind: "redacted", reason: "verification-code" }),
    ],
    [
      "a short code",
      question({ chat: "SMS;-;262966", sender: "262966", service: "SMS" }),
    ],
    [
      "an automated text from a full number",
      text("q", HOUR_AGO, "Can you make it? Reply YES to confirm"),
    ],
    [
      "a text older than fourteen days",
      text("q", "2030-02-15T11:59:00Z", "Can you call me?"),
    ],
    [
      "a text dated in the future",
      text("q", "2030-03-01T13:00:00Z", "Can you call me?"),
    ],
  ])("%s owes nothing", async (_name, message) => {
    await store([message], [MIRA_CHAT, "SMS;-;262966"])
    await run()
    expect(rows()).toEqual([])
  })

  test("an excluded sender owes nothing", async () => {
    await store([question()])
    await run(NOW, ["0123$"])
    expect(rows()).toEqual([])
  })

  test("a question followed by an acknowledgment is still owed", async () => {
    await store([
      question(),
      text("t", "2030-03-01T11:05:00Z", "thanks in advance"),
    ])
    await run()
    expect(rows()).toEqual(["q open"])
  })

  test("a question taken back is not", async () => {
    await store([question(), text("t", "2030-03-01T11:05:00Z", "nvm, got it")])
    await run()
    expect(rows()).toEqual([])
  })

  test("a conversation that is going on now waits until it has been quiet", async () => {
    await store([text("q", "2030-03-01T11:55:00Z", "Can you call me?")])
    await run()
    expect(rows()).toEqual([])
    await run(later(5))
    expect(rows()).toEqual(["q open"])
  })

  test("several texts in a row are one reply owed, also when more come later", async () => {
    await store([
      text("a", "2030-03-01T11:00:00Z", "Are you home?"),
      text("b", "2030-03-01T11:01:00Z", "Can I come by?"),
    ])
    await run()
    expect(rows()).toEqual(["b open"])
    await store([text("c", "2030-03-01T11:02:00Z", "Hello, are you there?")])
    await run()
    expect(rows()).toEqual(["b open"])
  })

  test("two conversations are two replies owed", async () => {
    await store([
      question(),
      text("w", HOUR_AGO, "Lunch tomorrow?", {
        chat: TOBIN_CHAT,
        sender: TOBIN,
      }),
    ])
    await run()
    expect(rows().sort()).toEqual(["q open", "w open"])
  })
})

describe("a group", () => {
  const group = { chat: GROUP_CHAT }
  test("owes nothing on a question to everyone", async () => {
    await store([question(group)])
    await run()
    expect(rows()).toEqual([])
  })

  test("owes a reply when the owner is asked by name", async () => {
    await store([text("q", HOUR_AGO, "Bram, can you drive?", group)])
    await run()
    expect(rows()).toEqual(["q open"])
  })

  test("owes a reply on a question that answers the owner's own text", async () => {
    await store([
      own("mine", "2030-03-01T10:00:00Z", "I booked the hall", group),
      question({ ...group, replyTo: "mine" }),
      text("other", HOUR_AGO, "Who is coming?", { ...group, replyTo: "x" }),
    ])
    await run()
    expect(rows()).toEqual(["q open"])
  })
})

describe("what settles it", () => {
  test("the owner's later text", async () => {
    await store([question()])
    await run()
    await store([own("mine", "2030-03-01T11:30:00Z", "Yes")])
    expect(await run()).toEqual({ created: 0, resolved: 1, dismissed: 0 })
    expect(rows()).toEqual(["q done replied"])
  })

  test("the owner's earlier text does not", async () => {
    await store([own("mine", "2030-03-01T10:00:00Z", "Hi"), question()])
    await run()
    expect(rows()).toEqual(["q open"])
  })

  test("a photo the owner sent, which has no text to index", async () => {
    await store([question()])
    await run()
    await store([own("photo", "2030-03-01T11:30:00Z", { kind: "none" })])
    await run()
    expect(rows()).toEqual(["q done replied"])
  })

  test("a new question after the answer is a new reply owed", async () => {
    await store([question()])
    await run()
    await store([
      own("mine", "2030-03-01T11:30:00Z", "Yes"),
      text("q2", "2030-03-01T11:40:00Z", "What time are you there?"),
    ])
    await run()
    expect(rows()).toEqual(["q done replied", "q2 open"])
  })

  test("fourteen days without an answer", async () => {
    await store([question()])
    await run()
    await run(later(13 * 24 * 60))
    expect(rows()).toEqual(["q open"])
    await run(later(14 * 24 * 60))
    expect(rows()).toEqual(["q dismissed"])
  })

  test("a row the owner dismissed stays dismissed, and a later question is new", async () => {
    await store([text("a", "2030-03-01T10:00:00Z", "Are you in?"), question()])
    await run()
    db.exec("UPDATE obligations SET status = 'dismissed'")
    await run()
    expect(rows()).toEqual(["q dismissed"])
    // The clock of a stored document is the machine's, so let it move on.
    await new Promise((resolve) => setTimeout(resolve, 5))
    await store([text("q2", "2030-03-01T11:40:00Z", "Any news?")])
    await run()
    expect(rows()).toEqual(["q dismissed", "q2 open"])
  })

  test("a row the owner reopened is left alone", async () => {
    await store([question()])
    await run()
    db.exec("UPDATE obligations SET status = 'dismissed'")
    await new Promise((resolve) => setTimeout(resolve, 5))
    db.exec("UPDATE obligations SET status = 'open'")
    await store([own("mine", "2030-03-01T11:30:00Z", "Yes")])
    await run()
    expect(rows()).toEqual(["q open"])
  })
})

describe("a text that goes away", () => {
  const bodyOf = (guid: string): unknown =>
    db
      .prepare(
        `SELECT t.body FROM documents d JOIN document_text t USING (sha256)
         WHERE d.source_ref = ?`
      )
      .get(guid)?.["body"]

  test("unsent: the row is dismissed and its text is gone", async () => {
    await store([question()])
    await run()
    await store([question({ content: { kind: "unsent" } })])
    await run()
    expect(rows()).toEqual(["q dismissed"])
    expect(bodyOf("q")).not.toContain("keys")
  })

  test("its conversation leaves the signed list: the row is dismissed", async () => {
    await store([question()])
    await run()
    await store([], [TOBIN_CHAT])
    await run()
    expect(rows()).toEqual(["q dismissed"])
  })

  test("edited but still asking: a new row at once, on the new text", async () => {
    await store([question()])
    await run()
    await store([
      question({
        content: { kind: "text", text: "Can you pick up the keys on Monday?" },
        editedAt: "2030-03-01T11:59:00Z",
      }),
    ])
    await run()
    expect(rows()).toEqual(["q dismissed", "q open"])
  })
})

test("it does not run inside another write", async () => {
  await store([question()])
  db.exec("BEGIN")
  await expect(run()).rejects.toThrow("transaction is active")
  db.exec("ROLLBACK")
})

describe("the action line", () => {
  const action = (): unknown =>
    db.prepare("SELECT action FROM obligations").get()?.["action"]

  test("names the person beside the handle and follows the contacts", async () => {
    await store([question()])
    nameMira(db)
    await run()
    expect(action()).toBe(`Reply to Mira Holt (${MIRA})`)
    nameMira(db, "Mira Vale")
    await run()
    expect(action()).toBe(`Reply to Mira Vale (${MIRA})`)
  })

  test("once the conversation closes, no table says who it was with, stored briefs included", async () => {
    await store([
      question(),
      question({ guid: "t", chat: TOBIN_CHAT, sender: TOBIN }),
    ])
    nameMira(db)
    await run()
    expect(await briefLines(NOW)).toContainEqual(
      expect.stringContaining("Mira Holt")
    )
    // One is done already: what is settled is forgotten too.
    db.exec("UPDATE obligations SET status = 'done' WHERE id = 1")
    await store([], [TOBIN_CHAT])
    await run()

    const stored = everyRow(db)
    expect(stored).not.toContain("Mira")
    expect(stored).not.toContain("5555550123")
    expect(await briefLines(NOW)).toEqual(
      expect.arrayContaining([
        "Reply in a closed conversation",
        expect.stringContaining(TOBIN),
      ])
    )
  })

  test("the party stays the handle, also when the contact is named like someone else's number", async () => {
    await store([question()])
    namePeople(db, [chatWith(MIRA_CHAT, { [MIRA]: "+1 (555) 555-0199" })])
    await run()
    expect(db.prepare("SELECT party, action FROM obligations").get()).toEqual({
      party: MIRA,
      action: `Reply to ${MIRA}`,
    })
  })
})

describe("an old question", () => {
  const OLD = "2030-02-21T10:00:00Z"
  const dueAt = (): unknown =>
    db.prepare("SELECT due_at FROM obligations").get()?.["due_at"]
  // The texts were stored a moment ago, so a brief of today would list a new row; one of the day
  // the texts are from would list an overdue one.
  test.each([
    ["new", () => new Date()],
    ["overdue", () => NOW],
  ])(
    "is owed without a due date, and is not %s in a brief",
    async (_name, day) => {
      await store([question({ sentAt: OLD })])
      await run()
      expect(rows()).toEqual(["q open"])
      expect(dueAt()).toBeNull()
      expect(await briefLines(day())).toEqual([])
    }
  )

  test("a question of the evening is due the next day of the owner's", async () => {
    await store([question({ sentAt: "2030-03-01T03:30:00Z" })])
    await run(NOW, [], "America/New_York")
    expect(dueAt()).toBe("2030-03-01")
  })

  test("a question that grows old loses its date, and can still be answered", async () => {
    await store([question()])
    await run()
    expect(dueAt()).toBe("2030-03-02")
    await run(later(3 * 24 * 60))
    expect(dueAt()).toBeNull()
    await store([own("mine", "2030-03-05T10:00:00Z", "Yes")])
    await run(later(5 * 24 * 60))
    expect(rows()).toEqual(["q done replied"])
  })
})

test("a question that comes back with its reopened conversation is owed again", async () => {
  await store([question()])
  await run()
  await store([], [TOBIN_CHAT])
  await run()
  await run()
  await store([question()])
  await run()
  expect(rows()).toEqual(["q dismissed", "q open"])
})
