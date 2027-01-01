import type { DatabaseSync } from "node:sqlite"
import type { MessagesMessage } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import {
  GROUP_CHAT,
  MIRA,
  MIRA_CHAT,
  TOBIN,
  chatWith,
  nameMira,
  namePeople,
  own,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { setSenderMark } from "../mail/marks"
import { syncTextObligations } from "../obligations/texts"
import { isClosingRemark, waitingConversations } from "./waiting"
import type { WaitingConversation } from "./waiting"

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

const cfg = { ownerName: "Bram Oster", excludeSenders: [] as string[] }
const waiting = (over: Partial<typeof cfg> = {}): WaitingConversation[] =>
  waitingConversations(NOW, { db, ...cfg, ...over })
const store = (
  messages: MessagesMessage[],
  conversations?: string[]
): Promise<void> => syncTexts(db, entityId, messages, conversations)
const documentOf = (guid: string): string =>
  String(
    db.prepare("SELECT sha256 FROM documents WHERE source_ref = ?").get(guid)?.[
      "sha256"
    ]
  )

describe("isClosingRemark", () => {
  test.each([
    "ok",
    "Okay thanks!",
    "Thanks so much \u{1F64F}",
    "\u{1F44D}",
    "...",
    "Sounds good, see you tomorrow",
    "you're welcome",
    "hahaha",
    "Never mind",
    "Danke dir!",
    "D'accord, merci",
    "Loved \u201cThe hall is booked\u201d",
    "Laughed at an image",
  ])("%j ends an exchange", (body) => {
    expect(isClosingRemark(body)).toBe(true)
  })

  test.each([
    "Good?",
    "ok but bring the ladder",
    "Running late",
    "I got it wrong, call me",
    "Liked the hall, booking it now",
    "ok ".repeat(20) + "then the ladder",
  ])("%j does not", (body) => {
    expect(isClosingRemark(body)).toBe(false)
  })
})

describe("who waits", () => {
  test("a text that asks nothing waits too, with who it is from and since when", async () => {
    await store([
      own("mine", "2030-02-10T08:00:00Z", "I sent the plan"),
      text("a", "2030-02-10T09:00:00Z", "Thanks!"),
      text("b", "2030-02-11T09:00:00Z", "The plan has the wrong date"),
      text("c", "2030-02-12T09:00:00Z", "And the hall is missing"),
    ])
    nameMira(db)
    expect(waiting()).toEqual([
      {
        threadId: JSON.stringify([
          "messages",
          entityId,
          `messages:${MIRA_CHAT}`,
        ]),
        entityId,
        chat: MIRA_CHAT,
        people: [{ handle: MIRA, name: "Mira Holt" }],
        group: false,
        title: null,
        since: "2030-02-11T09:00:00.000Z",
        documentId: documentOf("b"),
        newestAt: "2030-02-12T09:00:00.000Z",
        seen: { at: "2030-02-12T09:00:00.000Z", rowid: 1 },
        unanswered: 2,
        asks: false,
      },
    ])
  })

  test("the ones that ask come first, then the newest", async () => {
    const say = (chat: string, at: string, body: string) =>
      text(chat, at, body, { chat, sender: chat.slice(-12) })
    const chats = ["1", "2", "3", "4"].map((n) => `SMS;-;+1555555010${n}`)
    await store(
      [
        say(chats[0] ?? "", "2030-02-20T09:00:00Z", "Can you call?"),
        say(chats[1] ?? "", "2030-02-28T09:00:00Z", "I am back"),
        say(chats[2] ?? "", "2030-02-25T09:00:00Z", "Can you call?"),
        say(chats[3] ?? "", "2030-02-24T09:00:00Z", "I am back"),
      ],
      chats
    )
    expect(waiting().map(({ chat }) => chats.indexOf(chat))).toEqual([
      2, 0, 1, 3,
    ])
  })

  const said = "The hall is booked"
  test.each<[string, MessagesMessage[]]>([
    [
      "answered since",
      [
        text("a", "2030-03-01T09:00:00Z", said),
        own("b", "2030-03-01T10:00:00Z", "Great"),
      ],
    ],
    [
      "answered with a photo",
      [
        text("a", "2030-03-01T09:00:00Z", said),
        own("b", "2030-03-01T10:00:00Z", { kind: "none" }),
      ],
    ],
    [
      "ended with thanks",
      [
        text("a", "2030-03-01T09:00:00Z", said),
        text("b", "2030-03-01T10:00:00Z", "Thanks"),
      ],
    ],
    ["older than thirty days", [text("a", "2030-01-29T09:00:00Z", said)]],
    [
      "from a machine",
      [text("a", "2030-03-01T09:00:00Z", "Reply STOP to opt out")],
    ],
    [
      "unsent",
      [
        text("a", "2030-03-01T09:00:00Z", said),
        text("a", "2030-03-01T09:00:00Z", { kind: "unsent" }),
      ],
    ],
  ])("one that is %s does not wait", async (_name, messages) => {
    await store(messages)
    expect(waiting()).toEqual([])
  })

  test("a question still waits when a thanks follows it", async () => {
    await store([
      text("a", "2030-03-01T09:00:00Z", "Can you bring the ladder?"),
      text("b", "2030-03-01T09:01:00Z", "Thanks!"),
    ])
    expect(waiting()).toMatchObject([{ asks: true, unanswered: 2 }])
  })

  test("an edited text counts as it is now", async () => {
    await store([text("a", "2030-03-01T09:00:00Z", "Can you come?")])
    await store([
      text("a", "2030-03-01T09:00:00Z", "I can come", {
        editedAt: "2030-03-01T09:01:00Z",
      }),
    ])
    expect(waiting()).toMatchObject([{ asks: false, unanswered: 1 }])
  })

  test("a sender the owner marked or excludes does not wait", async () => {
    await store([text("a", "2030-03-01T09:00:00Z", said)])
    expect(waiting({ excludeSenders: ["0123$"] })).toEqual([])
    await setSenderMark(db, MIRA, true, NOW)
    expect(waiting()).toEqual([])
  })

  test("one whose reply the owner marked as done waits again only after a new text", async () => {
    await store([text("a", "2030-03-01T09:00:00Z", "Can you come?")])
    await syncTextObligations(NOW, {
      db,
      ...cfg,
      timezone: "Etc/UTC",
    })
    db.exec("UPDATE obligations SET status = 'done'")
    expect(waiting()).toEqual([])
    // The clock of a stored document is the machine's, so let it move on.
    await new Promise((resolve) => setTimeout(resolve, 5))
    await store([text("b", "2030-03-01T10:00:00Z", "I am at the door")])
    expect(waiting()).toHaveLength(1)
  })
})

describe("a group", () => {
  const group = { chat: GROUP_CHAT }
  const at = (minute: number) => `2030-03-01T09:0${String(minute)}:00Z`
  test("waits only for the texts that name the owner or answer one of theirs", async () => {
    await store([
      own("mine", at(0), "I booked the hall", group),
      text("a", at(1), "Who brings food?", { ...group, sender: TOBIN }),
      text("b", at(2), "The hall is too small", {
        ...group,
        sender: TOBIN,
        replyTo: "mine",
      }),
      text("c", at(3), "Bram knows the way", group),
      text("d", at(4), "See you all there", group),
    ])
    namePeople(db, [
      chatWith(
        GROUP_CHAT,
        { "+15555550177": "Ines Roth", [MIRA]: "Mira Holt", [TOBIN]: null },
        { title: "Hall crew" }
      ),
    ])
    expect(waiting()).toMatchObject([
      {
        group: true,
        title: "Hall crew",
        people: [
          { handle: MIRA, name: "Mira Holt" },
          { handle: TOBIN, name: null },
          { handle: "+15555550177", name: "Ines Roth" },
        ],
        documentId: documentOf("b"),
        unanswered: 2,
        asks: false,
      },
    ])
  })

  test("does not wait when nobody speaks to the owner", async () => {
    await store([text("a", at(1), "Who brings food?", group)])
    expect(waiting()).toEqual([])
  })
})

test("5,000 conversations are gone through in time", async () => {
  const chats = Array.from(
    { length: 5000 },
    (_, i) => `SMS;-;+1555${String(5_550_000 + i)}`
  )
  await store(
    chats.flatMap((chat, i) =>
      Array.from({ length: 6 }, (_, n) =>
        (n === 2 ? own : text)(
          `${String(i)}-${String(n)}`,
          new Date(NOW.getTime() - (i + 1) * 60_000 - (6 - n) * 1000)
            .toISOString()
            .replace(".000", ""),
          n === 5 && i % 2 === 0
            ? "Can you send me the plan for the hall?"
            : "Lorem ipsum dolor sit amet, consectetur adipiscing elit",
          {
            chat,
            service: "SMS",
            ...(n === 2 ? {} : { sender: chat.slice(6) }),
          }
        )
      )
    ),
    chats
  )
  const started = performance.now()
  const found = waiting()
  const took = performance.now() - started
  expect(found).toHaveLength(5000)
  expect(found.filter(({ asks }) => asks)).toHaveLength(2500)
  expect(took).toBeLessThan(5000)
  process.stdout.write(`5,000 conversations: ${took.toFixed(0)} ms\n`)
}, 120_000)
