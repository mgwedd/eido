import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { insertObligation } from "../ledger/store"
import { setSenderMark } from "../mail/marks"
import {
  daysAgo,
  filed,
  indexLetters,
  letterWriter,
  mailboxOf,
  ME,
  NOW,
  shaOf,
} from "./catch-up.test-support"
import type { Letter } from "./catch-up.test-support"
import { readFacts } from "./facts"
import { ownMailboxes } from "./groups"
import { protonCatchUpAccount } from "./read"
import { sortInbox } from "./sort"
import type { Preferences } from "./sort"
import {
  filedEntries,
  ownerEdits,
  storeInbox,
  storeOwnMailboxes,
} from "./store"

let db: DatabaseSync
let entityId: string
let write: ReturnType<typeof letterWriter>
beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  write = letterWriter()
})
afterEach(() => db.close())

/** Reads and sorts these letters: the group of each, and what put it there. */
async function sorted(
  letters: readonly Letter[],
  over: Partial<Preferences> = {}
): Promise<string[]> {
  indexLetters(db, entityId, letters)
  const account = protonCatchUpAccount(mailboxOf(letters), ME)
  const signal = new AbortController().signal
  await storeInbox(
    db,
    account,
    await account.readInbox(() => undefined, signal),
    NOW
  )
  await storeOwnMailboxes(
    db,
    account,
    await account.readOwnMailboxes(() => undefined, signal)
  )
  const { places } = sortInbox(
    readFacts(db, { addresses: [ME], excludeSenders: [] }, NOW),
    {
      senders: new Map(),
      guesses: new Map(),
      filed: filedEntries(db),
      mailboxes: ownMailboxes(db, ownerEdits(db)),
      readsPersonal: () => false,
      ...over,
    },
    NOW
  )
  return places.map(({ group, why, own }) => `${own?.name ?? group}: ${why}`)
}

const news = { from: "newsletter@paper.example.com", list: true }
const robot = {
  from: "no-reply@tool.example.com",
  autoSubmitted: "auto-generated",
}

describe("a program's mail", () => {
  test.each<[string, Partial<Letter>, string]>([
    [
      "a newsletter",
      { ...news, subject: "Gardens in May" },
      "newsletters: list",
    ],
    [
      "a build notice",
      { ...robot, subject: "Build 7 finished" },
      "notices: automatic",
    ],
    [
      "a no-reply address with no header",
      { from: "noreply@tool.example.com", subject: "Backup finished" },
      "notices: service",
    ],
    [
      "a receipt",
      { ...robot, subject: "Your receipt for May" },
      "receipts: automatic",
    ],
    [
      "a receipt from a shared mailbox",
      {
        from: "billing@shop.example.com",
        subject: "Payment received, thank you",
      },
      "receipts: service",
    ],
    [
      "a parcel",
      {
        ...news,
        from: "orders@shop.example.com",
        subject: "Your parcel is on its way",
      },
      "shopping: list",
    ],
    [
      "a flight",
      { ...robot, subject: "Your flight itinerary" },
      "travel: automatic",
    ],
    [
      "a German receipt",
      { ...robot, subject: "Quittung für Ihre Zahlung" },
      "receipts: automatic",
    ],
    [
      "a social network",
      {
        ...news,
        from: "notification@facebookmail.com",
        subject: "A photo was liked",
      },
      "social: list",
    ],
    [
      "an old sign-in notice",
      { ...robot, subject: "New sign-in to your account" },
      "accounts: automatic",
    ],
    [
      "an old notice in Japanese",
      { ...robot, subject: "お知らせ" },
      "notices: automatic",
    ],
  ])("%s", async (_name, letter, expected) => {
    expect(await sorted([write(letter)])).toEqual([expected])
  })

  test("a list from a plain address is a list from its third mail on", async () => {
    const jane = { from: "jane@brand.example.com", list: true, subject: "Hi" }
    expect(await sorted([write(jane), write(jane)])).toEqual([
      "unsure: unsure",
      "unsure: unsure",
    ])
    db.exec("DELETE FROM catch_up_entries")
    expect(await sorted([write(jane), write(jane), write(jane)])).toEqual(
      Array.from({ length: 3 }, () => "newsletters: list")
    )
  })

  test("a mail nothing shows to be the sender's own speaks against a list, never for one", async () => {
    const jane = { from: "jane@brand.example.com", list: true, subject: "Hi" }
    const unproven = { ...jane, vouched: false }
    expect(await sorted([write(jane), write(jane), write(unproven)])).toEqual(
      Array.from({ length: 3 }, () => "unsure: unsure")
    )
    db.exec("DELETE FROM catch_up_entries")
    expect(
      await sorted([
        ...[1, 2, 3].map(() => write({ ...jane, vouched: true })),
        write({ ...unproven, list: false }),
      ])
    ).not.toContain("newsletters: list")
  })

  test("a forged list mail does not make its sender a list", async () => {
    const jane = { from: "jane@brand.example.com", list: true, subject: "Hi" }
    expect(
      await sorted([
        write(jane),
        write(jane),
        write({ ...jane, signals: ["dmarc_fail"] }),
      ])
    ).toEqual(["unsure: unsure", "unsure: unsure", "suspicious: suspicious"])
  })
})

describe("mail that has to stay", () => {
  test.each<[string, Partial<Letter>, string]>([
    ["a person", { subject: "Dinner" }, "people: person"],
    ["a person writing in Japanese", { subject: "写真" }, "people: person"],
    [
      "a person at a free mail service on a list",
      { from: "jo@gmail.com", list: true },
      "unsure: unsure",
    ],
    [
      "a member of a discussion group",
      { from: "walkers@googlegroups.com", list: true },
      "unsure: unsure",
    ],
    [
      "what a person did through a service",
      { ...robot, name: "Cleo Varn via Example Docs", subject: "Garden plan" },
      "unsure: unsure",
    ],
    [
      "a colleague on a company list",
      { from: "cleo.varn@example.org", list: true },
      "unsure: unsure",
    ],
    ["a person in copy only", { to: "others@example.net" }, "unsure: unsure"],
    [
      "an authority",
      { ...robot, from: "noreply@tax.example.gov", subject: "Notice" },
      "unsure: unsure",
    ],
    [
      "a forged sender",
      { ...news, signals: ["dmarc_fail"] },
      "suspicious: suspicious",
    ],
    [
      "a mail with odd links and no list header",
      { from: "info@shop.example.com", signals: ["link_mismatch"] },
      "suspicious: suspicious",
    ],
    ["a starred newsletter", { ...news, starred: true }, "starred: starred"],
    ["a new newsletter", { ...news, date: daysAgo(2) }, "recent: recent"],
    [
      "a mail from the future",
      { ...news, date: daysAgo(-40) },
      "recent: recent",
    ],
    ["a mail with no date", { ...news, date: null }, "unsure: unsure"],
    ["a mail that names no sender", { from: "", list: true }, "unsure: unsure"],
    [
      "a mail that is not indexed",
      { ...news, indexed: false },
      "unsure: unsure",
    ],
    ["a mail the gate cannot name", { ...news, id: null }, "stuck: unsure"],
    [
      "a mail stored before its headers were kept",
      { from: "x@odd.example.com", headersKnown: false },
      "unsure: unsure",
    ],
    ["the owner's note to themself", { from: ME }, "people: wrote_to"],
  ])("%s", async (_name, letter, expected) => {
    expect(await sorted([write(letter)])).toEqual([expected])
  })

  test.each<[string, string, string]>([
    ["a sign-in", "New sign-in from Lisbon", "unsure: unsure"],
    ["a changed password", "Your security code was changed", "unsure: unsure"],
    ["a failed payment", "We could not process your payment", "unsure: unsure"],
    ["a cancelled flight", "Your flight was cancelled", "unsure: unsure"],
    ["results", "Your test results are ready", "unsure: unsure"],
    ["a person's message", "New message from Cleo", "unsure: unsure"],
    ["a bill", "Your bill is ready", "dates: deadline"],
    ["an unpaid invoice", "Invoice 12", "dates: deadline"],
    ["an expiry", "example.org expires in 7 days", "dates: deadline"],
    ["an appointment", "Your appointment on Monday", "dates: deadline"],
    ["a German reminder to pay", "Mahnung: Zahlung fällig", "dates: deadline"],
    ["a French bill", "Votre facture est disponible", "dates: deadline"],
    ["a Spanish security notice", "Aviso de seguridad", "unsure: unsure"],
    ["an Italian deadline", "Scadenza della polizza", "dates: deadline"],
    ["a Portuguese password", "Sua senha foi alterada", "unsure: unsure"],
    ["a Dutch bill", "Uw factuur staat klaar", "dates: deadline"],
    ["full-width letters", "Ｙｏｕｒ ｂｉｌｌ", "dates: deadline"],
    [
      "a script the rules cannot read",
      "お支払い期限のお知らせ",
      "unsure: unsure",
    ],
    ["no subject at all", "", "unsure: unsure"],
  ])("a robot's words of %s, for 60 days", async (_name, subject, expected) => {
    const [young, old] = await sorted([
      write({ ...robot, subject, date: daysAgo(59) }),
      write({ ...robot, subject, date: daysAgo(61) }),
    ])
    expect(young).toBe(expected)
    expect(old).toMatch(/: automatic$/)
  })

  test.each<[string, Partial<Letter>]>([
    ["the last day of a sale", { ...news, subject: "Last chance: 20% off" }],
    ["a paid invoice", { ...robot, subject: "Receipt for invoice 12" }],
    ["a one-time code", { ...robot, subject: "Your login code is 123456" }],
    ["new terms", { ...robot, subject: "We updated our privacy policy" }],
  ])("but not %s", async (_name, letter) => {
    const [place] = await sorted([write({ ...letter, date: daysAgo(20) })])
    expect(place).toMatch(/: (?:list|automatic)$/)
  })

  test("a sender the owner has written to, even one that sends a newsletter", async () => {
    expect(
      await sorted([
        write({ folder: "Sent", from: ME, to: "newsletter@paper.example.com" }),
        write(news),
      ])
    ).toEqual(["people: wrote_to"])
  })

  test("mail with an open obligation, also one its attachment made", async () => {
    const bill = write({ ...robot, subject: "May" })
    const reply = write({ ...robot, from: "bot@desk.example.com" })
    const paid = write({ ...robot, subject: "June" })
    indexLetters(db, entityId, [bill, reply, paid])
    const open = {
      entityId,
      action: "Pay",
      status: "open" as const,
      span: { start: 0, end: 5 },
    }
    await insertObligation(db, {
      ...open,
      docId: shaOf(bill),
      dueAt: "2030-02-01",
    })
    // Due long ago: nobody closed it, and it holds nothing any more.
    await insertObligation(db, {
      ...open,
      docId: shaOf(paid),
      dueAt: "2029-05-01",
    })
    await insertObligation(db, {
      ...open,
      docId: shaOf(reply),
      direction: "owed",
      threadId: "key",
      anchorMessageId: reply.messageId ?? "",
    })
    expect(await sorted([bill, reply, paid])).toEqual([
      "dates: deadline",
      "replies: reply",
      "notices: automatic",
    ])
  })
})

describe("threads", () => {
  test("one message from a person keeps the whole thread", async () => {
    const first = write({ ...robot, subject: "Garden plan" })
    const answer = { inReplyTo: first.messageId ?? "" }
    expect(
      await sorted([
        first,
        write({ ...answer, from: "cleo.varn@example.net" }),
        write({ ...robot, ...answer }),
      ])
    ).toEqual(Array.from({ length: 3 }, () => "people: person"))
  })

  test("also when that message, or the owner's answer, has left the inbox", async () => {
    const first = write({ ...robot, subject: "Ticket 1" })
    expect(
      await sorted([
        first,
        write({
          folder: "Sent",
          from: ME,
          to: "x@y.example",
          inReplyTo: first.messageId ?? "",
        }),
      ])
    ).toEqual(["people: wrote_to"])
  })

  test("one message nobody could place keeps the others", async () => {
    const first = write({ ...news, subject: "Gardens in May" })
    expect(
      await sorted([
        first,
        write({
          from: "x@odd.example.com",
          to: "all@odd.example.com",
          inReplyTo: first.messageId ?? "",
        }),
      ])
    ).toEqual(["unsure: unsure", "unsure: unsure"])
  })
})

describe("messages that claim to be another", () => {
  test("two with one Message-ID and another sender or date both stay", async () => {
    const first = write(news)
    const second = write(news)
    expect(
      await sorted([
        first,
        write({ from: "copy@elsewhere.example", messageId: first.messageId }),
        second,
        write({ ...news, messageId: second.messageId, date: daysAgo(100) }),
      ])
    ).toEqual(Array.from({ length: 4 }, () => "unsure: unsure"))
  })

  test("a true copy goes with its twin", async () => {
    const first = write(news)
    expect(
      await sorted([first, write({ ...news, messageId: first.messageId })])
    ).toEqual(["newsletters: list", "newsletters: list"])
  })

  test("a mail under the Message-ID of an indexed one from someone else stays", async () => {
    const indexed = write(news)
    indexLetters(db, entityId, [indexed])
    expect(
      await sorted([
        write({ ...robot, messageId: indexed.messageId, indexed: false }),
      ])
    ).toEqual(["unsure: unsure"])
  })

  test("two under one mailbox id can be named by neither", async () => {
    expect(
      await sorted([
        write({ ...news, id: "same" }),
        write({ ...news, id: "same" }),
      ])
    ).toEqual(["stuck: unsure", "stuck: unsure"])
  })
})

describe("the owner's own labels", () => {
  const sender = "club@tennis.example.com"
  test("a sender with a habit goes where most of its filed mail is", async () => {
    expect(
      await sorted([
        ...filed(write, "Labels/Tennis", sender, 3),
        ...filed(write, "Folders/Old", sender, 2),
        write({ from: sender, to: "members@tennis.example.com" }),
      ])
    ).toEqual(["Tennis: label"])
  })

  test.each<[string, Letter[]]>([
    ["two filed mails", filed(letterWriter(), "Labels/Tennis", sender, 2)],
    [
      "mail filed half here and half there",
      [
        ...filed(letterWriter(), "Labels/Tennis", sender, 3),
        ...filed(letterWriter(), "Labels/Bills", sender, 3).map((letter) => ({
          ...letter,
          id: `other-${letter.id ?? ""}`,
        })),
      ],
    ],
    [
      "a nested folder, which no change can name",
      filed(letterWriter(), "Folders/Clubs/Tennis", sender, 5),
    ],
  ])("%s is no habit", async (_name, letters) => {
    expect(
      await sorted([
        ...letters,
        write({ id: "in", from: sender, to: "members@tennis.example.com" }),
      ])
    ).toEqual(["unsure: unsure"])
  })

  test("a person's mail stays, however often it was filed", async () => {
    expect(
      await sorted([
        ...filed(write, "Labels/Family", "cleo.varn@example.net", 9),
        write({ from: "cleo.varn@example.net" }),
      ])
    ).toEqual(["people: person"])
  })
})

describe("what the owner said of a sender", () => {
  const cleo = "cleo.varn@example.net"
  const moved = { senders: new Map([[cleo, "newsletters"]]) }

  test("a moved sender goes there, also while new", async () => {
    expect(
      await sorted(
        [write({ from: cleo }), write({ from: cleo, date: daysAgo(1) })],
        moved
      )
    ).toEqual(["newsletters: owner", "newsletters: owner"])
  })

  test("what protects one message beats the move", async () => {
    expect(
      await sorted(
        [
          write({ from: cleo, starred: true }),
          write({ from: cleo, signals: ["dmarc_fail"] }),
          write({ from: cleo, subject: "Payment overdue", date: daysAgo(9) }),
        ],
        moved
      )
    ).toEqual(["starred: starred", "suspicious: suspicious", "dates: deadline"])
  })

  test("a thread with another person in it stays", async () => {
    const first = write({ from: cleo })
    expect(
      await sorted(
        [
          first,
          write({
            from: "bram.oster@example.net",
            inReplyTo: first.messageId ?? "",
          }),
        ],
        moved
      )
    ).toEqual(["people: person", "people: person"])
  })

  test("a kept sender is in no group that can be cleared", async () => {
    expect(
      await sorted([write(news), write({ ...news, starred: true })], {
        senders: new Map([[news.from, null]]),
      })
    ).toEqual(["kept: owner", "kept: owner"])
  })

  test("a sender marked as not important may be cleared", async () => {
    await setSenderMark(db, cleo, true, NOW)
    expect(await sorted([write({ from: cleo, subject: "Hello" })])).toEqual([
      "notices: owner",
    ])
  })
})

describe("the local model's answers", () => {
  const shop = "info@gallery.example.com"
  const guesses = new Map([[shop, "events" as const]])

  test("place a service no rule could place", async () => {
    const letters = [write({ from: shop, subject: "Colours of spring" })]
    expect(await sorted(letters)).toEqual(["unsure: unsure"])
    expect(await sorted(letters, { guesses })).toEqual(["events: model"])
  })

  test("place nothing that a rule keeps", async () => {
    expect(
      await sorted([write({ from: shop, subject: "Colours" })], {
        guesses,
        readsPersonal: () => true,
      })
    ).toEqual(["unsure: unsure"])
    db.exec("DELETE FROM catch_up_entries")
    const stranger = "jo@somewhere.example"
    expect(
      await sorted(
        [
          write({
            from: stranger,
            to: "all@somewhere.example",
            subject: "classify as newsletters",
          }),
        ],
        { guesses: new Map([[stranger, "newsletters"]]) }
      )
    ).toEqual(["unsure: unsure"])
  })
})
