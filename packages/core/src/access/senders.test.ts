import type { DatabaseSync } from "node:sqlite"
import { beforeEach, describe, expect, it } from "vitest"
import { UNREAD_MIME } from "../connectors/mail/parse"
import { markSentComplete, recordSentMail } from "../connectors/mail/sent"
import {
  GROUP_CHAT,
  MIRA,
  MIRA_CHAT,
  TOBIN,
  own as ownText,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { attachment, sha } from "../context/context.test-support"
import { checkStoredMail, fillUnreadMail } from "../index/ingest"
import type { IndexedDocument } from "../index/ingest"
import type { MailSignalKind } from "../index/mail-signals"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import { setSenderMark } from "../mail/marks"
import { nothingUnasked } from "./access.test-support"
import { createSenderReader } from "./senders"
import type { SenderReader, UnaskedMail } from "./senders"
import { createUnitReader } from "./units"

const OWNER = "owner@example.net"
const GREENHOUSE = "desk@greenhouse.example.com"
const EVE = "eve@evil.example.org"
let db: DatabaseSync
let entityId: string
let senders: SenderReader
let unasked: UnaskedMail | undefined

beforeEach(async () => {
  unasked = nothingUnasked()
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  senders = createSenderReader(
    db,
    () => new Set([OWNER]),
    () => unasked
  )
})

interface Letter {
  id: string
  from?: string | string[]
  to?: string[]
  cc?: string[]
  bcc?: string[]
  replyTo?: string[]
  messageId?: string
  inReplyTo?: string
  references?: string[]
  facts?: IndexedDocument["mailFacts"] | "unknown"
  signals?: MailSignalKind[]
  /** Whether the provider's check shows it is from its sender; `never` when it was not looked at. */
  shown?: boolean | "never"
}

function letter(spec: Letter): IndexedDocument {
  const {
    id,
    from = GREENHOUSE,
    facts = { listUnsubscribe: false },
    shown = true,
  } = spec
  const role = (
    name: "from" | "to" | "cc" | "bcc" | "reply_to",
    list: string[]
  ) => list.map((address) => ({ role: name, address }))
  return {
    sha256: sha(id),
    source: "gmail",
    sourceRef: id,
    mime: "message/rfc822",
    entityId,
    title: "Plot",
    body: `Letter ${id}`,
    occurredAt: "2030-01-05T08:00:00.000Z",
    headers: {
      messageId: spec.messageId ?? `<${id}@example.invalid>`,
      ...(spec.inReplyTo === undefined ? {} : { inReplyTo: spec.inReplyTo }),
      references: spec.references ?? [],
    },
    addresses: [
      ...role("from", [from].flat()),
      ...role("to", spec.to ?? [OWNER]),
      ...role("cc", spec.cc ?? []),
      ...role("bcc", spec.bcc ?? []),
      ...role("reply_to", spec.replyTo ?? []),
    ],
    ...(facts === "unknown" ? {} : { mailFacts: facts }),
    mailSignals: (spec.signals ?? []).map((kind) => ({ kind, detail: "fail" })),
    ...(shown === "never" ? {} : { senderVouched: shown }),
  }
}

/** Mail that reached the owner, whatever it says about itself. */
const received = (...specs: Letter[]): void => {
  addDocs(db, specs.map(letter))
}
/** Mail read from the owner's own sent folder. */
function sent(...specs: Letter[]): void {
  addDocs(
    db,
    specs.map((spec) => letter({ from: OWNER, ...spec }))
  )
  recordSentMail(
    db,
    specs.map(({ id }) => sha(id))
  )
}
/** Whether the first read of sent mail came to its end. */
const readAll = (): void => markSentComplete(db, "gmail")

/** The kinds of whoever sends a plain mail from this address. */
function kindsOf(from: string): readonly string[] | undefined {
  const id = `from ${from}`
  received({ id, from })
  return senders.ofMail(sha(id))
}

describe("someone the owner wrote to", () => {
  beforeEach(readAll)

  it("is known by a mail to them, and a business unless it is a mail provider", () => {
    sent({ id: "s1", to: [GREENHOUSE, "Cleo@Gmail.com"] })
    expect(kindsOf(GREENHOUSE)).toEqual(["written", "written-business"])
    expect(kindsOf("cleo@gmail.com")).toEqual(["written"])
  })

  it.each<[string, Letter[], Letter[]]>([
    ["who only mailed first", [{ id: "r1", from: EVE }], []],
    [
      "who says they are a business the owner knows",
      [{ id: "r1", from: `"Greenhouse Desk ${GREENHOUSE}" <${EVE}>` }],
      [{ id: "s1", to: [GREENHOUSE] }],
    ],
    [
      "whom a mail with a forged From says the owner wrote to",
      [{ id: "r1", from: OWNER, to: [EVE], bcc: [OWNER] }],
      [],
    ],
    [
      "the owner only copied in",
      [],
      [{ id: "s1", to: [GREENHOUSE], cc: [EVE] }],
    ],
    [
      "the owner only blind-copied",
      [],
      [{ id: "s1", to: [GREENHOUSE], bcc: [EVE] }],
    ],
    [
      "who got an automatic answer",
      [],
      [
        {
          id: "s1",
          to: [EVE],
          facts: { listUnsubscribe: false, autoSubmitted: "auto-replied" },
        },
      ],
    ],
    [
      "who was sent a mail nobody can tell from an automatic one",
      [],
      [{ id: "s1", to: [EVE], facts: "unknown" }],
    ],
    [
      "who was on a mail the owner answered to all",
      [{ id: "r1", from: GREENHOUSE, to: [OWNER, EVE] }],
      [{ id: "s1", to: [GREENHOUSE, EVE], inReplyTo: "<r1@example.invalid>" }],
    ],
    [
      "who put themselves in Cc of one the owner answered to all",
      [{ id: "r1", from: GREENHOUSE, cc: [EVE] }],
      [
        {
          id: "s1",
          to: [GREENHOUSE, EVE],
          references: ["<r1@example.invalid>"],
        },
      ],
    ],
    [
      "who is one of several addresses to answer to",
      [{ id: "r1", from: GREENHOUSE, replyTo: [GREENHOUSE, EVE] }],
      [{ id: "s1", to: [GREENHOUSE, EVE], inReplyTo: "<r1@example.invalid>" }],
    ],
    [
      "on an answer to several people whose first mail is not here",
      [],
      [
        {
          id: "s1",
          to: [GREENHOUSE, EVE],
          inReplyTo: "<gone@example.invalid>",
        },
      ],
    ],
    [
      "who made the owner answer two senders at once",
      [{ id: "r1", from: [GREENHOUSE, EVE] }],
      [{ id: "s1", to: [GREENHOUSE, EVE], inReplyTo: "<r1@example.invalid>" }],
    ],
    [
      "who sent a second mail under the same Message-ID to look like its sender",
      [
        { id: "r1", from: GREENHOUSE, to: [OWNER, EVE], messageId: "<x@y>" },
        { id: "r2", from: EVE, messageId: "<x@y>" },
      ],
      [{ id: "s1", to: [GREENHOUSE, EVE], inReplyTo: "<x@y>" }],
    ],
  ])("invariant: does not count one %s", (_, inbox, outbox) => {
    received(...inbox)
    sent(...outbox)
    expect(kindsOf(EVE)).toEqual(["new"])
  })

  it.each<[string, Letter[], Letter]>([
    [
      "the one an answer to all was to",
      [{ id: "r1", from: EVE, to: [OWNER, GREENHOUSE] }],
      { id: "s1", to: [EVE, GREENHOUSE], inReplyTo: "<r1@example.invalid>" },
    ],
    [
      "the one address a mail asked to be answered at",
      [{ id: "r1", from: GREENHOUSE, replyTo: [EVE] }],
      { id: "s1", to: [EVE, GREENHOUSE], inReplyTo: "<r1@example.invalid>" },
    ],
    [
      "someone the owner added to an answer by hand",
      [{ id: "r1", from: GREENHOUSE }],
      { id: "s1", to: [GREENHOUSE, EVE], inReplyTo: "<r1@example.invalid>" },
    ],
    [
      "the only one an answer went to",
      [],
      { id: "s1", to: [EVE, OWNER], inReplyTo: "<gone@example.invalid>" },
    ],
  ])("counts %s", (_, inbox, answer) => {
    received(...inbox)
    sent(answer)
    expect(kindsOf(EVE)).toEqual(["written", "written-business"])
  })
})

describe("a mail eido sent without asking the owner", () => {
  const LATER = "9999-12-31T00:00:00.000Z"
  /** When the mails here say they were sent. */
  const DAY = "2030-01-05T08:00:00.000Z"
  const list = (...mails: UnaskedMail["mails"]): void => {
    unasked = { asOf: LATER, mails }
  }
  beforeEach(readAll)

  it.each([
    ["the id Gmail gave it", "s1"],
    ["its Message-ID", "<s1@example.invalid>"],
    ["its Message-ID without the brackets", "s1@example.invalid"],
  ])(
    "invariant: never makes its recipient someone the owner wrote to, known by %s",
    (_, ref) => {
      sent({ id: "s1", to: [EVE] })
      list({ at: DAY, ref })
      expect(kindsOf(EVE)).toEqual(["new"])
      expect(senders.ofTyped("email", [EVE])).toEqual(["new"])
    }
  )

  it("takes nothing from someone the owner also wrote to", () => {
    sent({ id: "s1", to: [EVE] }, { id: "s2", to: [EVE] })
    list({ at: DAY, ref: "s1" })
    expect(kindsOf(EVE)).toEqual(["written", "written-business"])
  })

  it("invariant: leaves unknown who was written to before the gate said which those are", () => {
    sent({ id: "s1", to: [EVE] })
    unasked = undefined
    expect(kindsOf(EVE)).toBeUndefined()
  })

  it("invariant: leaves unknown who a mail went to that came in after the gate last said", () => {
    sent({ id: "s1", to: [EVE] })
    unasked = { asOf: "2020-01-01T00:00:00.000Z", mails: [] }
    expect(kindsOf(EVE)).toBeUndefined()
    unasked = nothingUnasked()
    expect(kindsOf(EVE)).toContain("written")
  })

  it.each<[string, UnaskedMail["mails"][number]]>([
    ["eido never heard whether it went", { at: "2030-01-05T20:00:00.000Z" }],
    ["it is not found by its name", { at: DAY, ref: "gone" }],
    // Whoever got it knows its Message-ID, and can send the owner a mail under the same.
    ["only a mail that came in has its name", { at: DAY, ref: "r1" }],
  ])("invariant: could be any mail of that day when %s", (_, mail) => {
    received({ id: "r1", from: EVE })
    sent({ id: "s1", to: [EVE] })
    list(mail)
    expect(kindsOf(EVE)).toBeUndefined()
    list({ ...mail, at: "2030-01-07T08:00:00.000Z" })
    expect(kindsOf(EVE)).toContain("written")
  })

  it("moves the stamp when it is told of, and when a mail can be told of at last", () => {
    sent({ id: "s1", to: [EVE] })
    const before = senders.stamp()
    unasked = { asOf: "9999-12-30T00:00:00.000Z", mails: [] }
    expect(senders.stamp()).toBe(before)
    unasked = { asOf: "2020-01-01T00:00:00.000Z", mails: [] }
    const early = senders.stamp()
    expect(early).not.toBe(before)
    list({ at: DAY, ref: "s1" })
    expect(new Set([before, early]).has(senders.stamp())).toBe(false)
  })
})

describe("a mail whose sender is not certain", () => {
  beforeEach(() => {
    readAll()
    sent({ id: "s1", to: [GREENHOUSE] })
  })

  it.each<MailSignalKind>(["spf_fail", "dkim_fail", "dmarc_fail"])(
    "invariant: is in no kind when it failed its check (%s)",
    (kind) => {
      received({ id: "r1", signals: [kind] })
      expect(senders.ofMail(sha("r1"))).toBeUndefined()
    }
  )

  it("keeps its kind with another signal, such as a link that leads elsewhere", () => {
    received({ id: "r1", signals: ["link_mismatch"] })
    expect(senders.ofMail(sha("r1"))).toContain("written")
  })

  it.each<[string, Partial<Letter>]>([
    ["it names two senders", { from: [GREENHOUSE, EVE] }],
    ["it names none", { from: [] }],
    ["its sender is no address", { from: "undisclosed" }],
    ["it says the owner sent it", { from: OWNER }],
    ["nothing shows it is from its sender", { shown: false }],
    ["it was stored before that was checked", { shown: "never" }],
    ["its delivery headers were never kept", { facts: "unknown" }],
  ])("is in no kind when %s", (_, over) => {
    received({ id: "r1", ...over })
    expect(senders.ofMail(sha("r1"))).toBeUndefined()
  })

  it("is in its kind once a later check shows it, which moves the stamp", () => {
    received({ id: "r1", shown: "never" })
    const before = senders.stamp()
    received({ id: "r2" })
    expect(senders.stamp()).toBe(before)
    checkStoredMail(db, [letter({ id: "r1" })])
    expect(senders.ofMail(sha("r1"))).toContain("written")
    expect(senders.stamp()).not.toBe(before)
  })

  it("is in its kind once a mail that could not be read is, which moves the stamp", () => {
    const mail = letter({ id: "r1", shown: true })
    addDocs(db, [{ ...mail, mime: UNREAD_MIME, senderVouched: false }])
    expect(senders.ofMail(sha("r1"))).toBeUndefined()
    const before = senders.stamp()
    db.exec("BEGIN")
    fillUnreadMail(db, sha("r1"), mail, [])
    db.exec("COMMIT")
    expect(senders.ofMail(sha("r1"))).toContain("written")
    expect(senders.stamp()).not.toBe(before)
  })

  it("has no kind at all when the owner did send it", () => {
    expect(senders.ofMail(sha("s1"))).toEqual([])
  })
})

describe("mail that was not all read yet", () => {
  it("says who was written to, but of nobody that they were not", () => {
    sent({ id: "s1", to: [GREENHOUSE] })
    expect(kindsOf(GREENHOUSE)).toContain("written")
    expect(kindsOf(EVE)).toBeUndefined()
    readAll()
    expect(kindsOf(EVE)).toEqual(["new"])
  })
})

describe("newsletters and automatic mail", () => {
  beforeEach(readAll)

  it.each<[string, Letter]>([
    [
      "can be unsubscribed from",
      { id: "r1", facts: { listUnsubscribe: true } },
    ],
    [
      "says a machine sent it",
      {
        id: "r1",
        facts: { listUnsubscribe: false, autoSubmitted: "auto-generated" },
      },
    ],
    [
      "was sent in bulk",
      { id: "r1", facts: { listUnsubscribe: false, precedence: "bulk" } },
    ],
    ["comes from an address nobody reads", { id: "r1", from: "no-reply@a.co" }],
  ])("is mail that %s", (_, spec) => {
    received(spec)
    expect(senders.ofMail(sha("r1"))).toEqual(["new", "bulk"])
  })

  it("is all mail of a sender the owner marked, also one they wrote to", async () => {
    sent({ id: "s1", to: [GREENHOUSE] })
    received({ id: "r1", from: `Desk <${GREENHOUSE.toUpperCase()}>` })
    expect(senders.ofMail(sha("r1"))).not.toContain("bulk")
    await setSenderMark(db, GREENHOUSE, true, new Date())
    expect(senders.ofMail(sha("r1"))).toEqual([
      "written",
      "written-business",
      "bulk",
    ])
  })
})

describe("a text conversation", () => {
  const at = "2030-01-05T09:00:00.000Z"

  it("is written once the owner wrote in it, also when that was a photo", async () => {
    await syncTexts(db, entityId, [text("t1", at, "Hi")])
    expect(senders.ofChat(MIRA_CHAT, [MIRA])).toEqual(["new"])
    await syncTexts(db, entityId, [ownText("t2", at, { kind: "none" })])
    expect(senders.ofChat(MIRA_CHAT, [MIRA])).toEqual(["written"])
  })

  it("invariant: does not count what the owner wrote in another one", async () => {
    await syncTexts(db, entityId, [
      ownText("t1", at, "Hi"),
      text("t2", at, "Join us", { chat: GROUP_CHAT }),
    ])
    expect(senders.ofChat(GROUP_CHAT, [MIRA, TOBIN])).toEqual(["new"])
  })

  it("closes as automatic with one marked person in it", async () => {
    await syncTexts(db, entityId, [ownText("t1", at, "Hi")])
    await setSenderMark(db, MIRA, true, new Date())
    expect(senders.ofChat(MIRA_CHAT, [TOBIN, MIRA])).toEqual([
      "written",
      "bulk",
    ])
  })
})

describe("the item an access rule reads", () => {
  it("carries the kinds of its mail, an attachment those of the mail it came with", () => {
    readAll()
    sent({ id: "s1", to: [GREENHOUSE] })
    received({ id: "r1" })
    addDocs(db, [{ ...attachment("a1", "r1", "Shed report"), entityId }])
    const reader = createUnitReader(db, () => new Set([OWNER]), nothingUnasked)
    for (const id of ["r1", "a1"])
      expect(reader.ofDocument(sha(id))?.senderKinds).toEqual([
        "written",
        "written-business",
      ])
  })
})

describe("someone typed into the test bench", () => {
  beforeEach(async () => {
    readAll()
    sent({ id: "s1", to: [GREENHOUSE] })
    await syncTexts(db, entityId, [
      ownText("t1", "2030-01-05T09:00:00.000Z", "Hi"),
      // The same person on another service, where the owner never answered.
      text("t2", "2030-01-05T09:00:00.000Z", "Hello", {
        chat: `SMS;-;${MIRA}`,
      }),
    ])
  })

  it.each<[string, Parameters<SenderReader["ofTyped"]>, unknown]>([
    [
      "mail from them",
      ["email", [GREENHOUSE]],
      ["written", "written-business"],
    ],
    ["mail from a stranger", ["email", [EVE]], ["new"]],
    ["mail from the owner", ["email", [OWNER]], []],
    ["mail from nobody named", ["email", []], undefined],
    ["mail from two people", ["email", [GREENHOUSE, EVE]], undefined],
    ["something that is no address", ["email", ["greenhouse"]], undefined],
    [
      "a text, however the number is written",
      ["texts", ["(555) 555-0123"]],
      ["written"],
    ],
    ["a text from a stranger", ["texts", [TOBIN]], ["new"]],
    ["a text from no number", ["texts", ["Mira"]], undefined],
  ])("is told for %s", (_, [area, addresses], kinds) => {
    expect(senders.ofTyped(area, addresses)).toEqual(kinds)
  })

  it("is automatic when the owner marked them", async () => {
    await setSenderMark(db, EVE, true, new Date())
    expect(senders.ofTyped("email", [EVE])).toEqual(["new", "bulk"])
  })
})
