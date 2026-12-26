import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { createGmailClient } from "../connectors/gmail/client"
import {
  createFakeGmail,
  rfc822,
} from "../connectors/gmail/fake-gmail.test-support"
import type { FakeGmail } from "../connectors/gmail/fake-gmail.test-support"
import { parseMessage } from "../connectors/mail/parse"
import { ledgerFixture } from "../ledger/ledger.test-support"
import type { ProfileStore } from "../profile/store"
import {
  asDocument,
  asRaw,
  filed,
  harness,
  letterWriter,
  madeUpInbox,
  mailboxOf,
  ME,
  NOW,
  refOf,
} from "./catch-up.test-support"
import { gmailCatchUpAccount, protonCatchUpAccount } from "./read"
import { storedEntries } from "./store"

let db: DatabaseSync
let profile: ProfileStore
let entityId: string
beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  profile = fixture.profile
  entityId = fixture.property.id
  await profile.setDefaultEntityId(entityId)
})
afterEach(() => db.close())

const signal = new AbortController().signal
const nothing = (): void => undefined

test("the made-up letters are what Bridge would serve: parsed, they are what the harness indexes", async () => {
  const { letters } = madeUpInbox(400)
  for (const letter of letters) {
    const parsed = await parseMessage(new TextEncoder().encode(asRaw(letter)))
    const document = asDocument(letter, entityId)
    expect({
      subject: parsed.subject,
      text: parsed.text,
      messageId: parsed.messageId,
      from: parsed.from[0]?.address ?? "",
      list: parsed.listUnsubscribe,
      auto: parsed.autoSubmitted,
    }).toEqual({
      subject: document.title,
      text: document.body.trim(),
      messageId: letter.messageId ?? undefined,
      from: letter.from,
      list: letter.list,
      auto: letter.autoSubmitted,
    })
  }
})

describe("Proton", () => {
  test("a message is known by the id its header gives the index", async () => {
    const write = letterWriter()
    const letters = [write(), write({ messageId: null, seen: false })]
    const progress: number[] = []
    const { entries, uidValidity } = await protonCatchUpAccount(
      mailboxOf(letters),
      " Owner@Example.org "
    ).readInbox((read) => progress.push(read), signal)
    expect(uidValidity).toBe("7")
    expect(entries.map(({ ref }) => ref)).toEqual(letters.map(refOf))
    expect(entries[1]).toEqual({
      seq: 2,
      id: "pm-2==",
      ref: "proton:INBOX:7:2",
      threadId: null,
      sender: "ada.byron@example.net",
      date: letters[1]?.date,
      unread: true,
      starred: false,
    })
    expect(progress).toEqual([2])
  })

  test("only the newest 500 of a label are looked at, and at most 60 labels", async () => {
    const write = letterWriter()
    const source = mailboxOf([
      ...filed(write, "Labels/A", "old@example.net", 3),
      ...filed(write, "Labels/A", "new@example.net", 500),
      ...Array.from({ length: 70 }, (_, n) =>
        write({ folder: `Folders/F${String(n)}` })
      ),
    ])
    const own = await protonCatchUpAccount(source, ME).readOwnMailboxes(
      () => undefined,
      signal
    )
    expect(own.names).toHaveLength(71)
    expect(
      new Set(own.filed.filter(({ name }) => name === "A").map((f) => f.sender))
    ).toEqual(new Set(["new@example.net"]))
    expect(new Set(own.filed.map(({ name }) => name)).size).toBe(60)
  })

  test("a list out of order, or one that never ends, is not taken for an inbox", async () => {
    const source = mailboxOf([letterWriter()(), letterWriter()({ uid: 5 })])
    const account = protonCatchUpAccount(source, ME)
    const inbox = source.entries.get("INBOX")
    inbox?.entries.reverse()
    await expect(account.readInbox(nothing, signal)).rejects.toThrow(
      "not listed in order"
    )
    source.listEntries = (_folder, fromUid) =>
      Promise.resolve({ uidValidity: "7", entries: [], next: fromUid + 1 })
    await expect(account.readInbox(nothing, signal)).rejects.toThrow("no end")
  })
})

describe("Gmail", () => {
  const add = (
    gmail: FakeGmail,
    id: string,
    labelIds: string[],
    from = "newsletter@paper.example.com"
  ): void =>
    gmail.add({
      id,
      threadId: `t-${id}`,
      labelIds,
      raw: rfc822({
        messageId: `${id}@mail.example.com`,
        subject: "Gardens in May",
        body: "Lorem ipsum.",
        from: `The Paper <${from}>`,
        to: ME,
        date: "Mon, 05 Nov 2029 09:00:00 +0000",
      }).replace(
        "MIME-Version",
        "List-Unsubscribe: <https://example.net/u>\r\nMIME-Version"
      ),
    })
  const waits: number[] = []
  const accountOf = (gmail: FakeGmail, onIndexed?: () => void) =>
    gmailCatchUpAccount(
      db,
      createGmailClient(gmail.transport),
      { accountRef: ME, entities: profile },
      {
        sleep: (ms) => {
          waits.push(ms)
          return Promise.resolve()
        },
        ...(onIndexed === undefined ? {} : { onIndexed }),
      }
    )
  const slowDown = () => new Response("{}", { status: 429 })
  const at = (path: string) => (url: URL) => url.pathname.endsWith(path)

  test("lists the whole inbox with what is unread and starred", async () => {
    const gmail = createFakeGmail()
    for (let n = 0; n < 1200; n++)
      add(gmail, `g${String(n)}`, n % 2 === 0 ? ["INBOX", "UNREAD"] : ["INBOX"])
    add(gmail, "star", ["INBOX", "STARRED"])
    add(gmail, "gone", ["STARRED"])
    const { entries, uidValidity } = await accountOf(gmail).readInbox(
      nothing,
      signal
    )
    expect(uidValidity).toBeNull()
    expect(entries).toHaveLength(1201)
    expect(entries.filter(({ unread }) => unread)).toHaveLength(600)
    expect(entries.filter(({ starred }) => starred)).toEqual([
      {
        seq: 0,
        id: "star",
        ref: "star",
        threadId: "t-star",
        sender: "",
        date: null,
        unread: false,
        starred: true,
      },
    ])
  })

  test("indexes the mail the sync left out, sorts it by it, and clears it by its id", async () => {
    const gmail = createFakeGmail()
    for (let n = 0; n < 90; n++) add(gmail, `g${String(n)}`, ["INBOX"])
    add(gmail, "large", ["INBOX"])
    gmail.failOnce(at("/messages/g7"), slowDown)
    gmail.failOnce(
      at("/messages/large"),
      () => new Response('{"reason":"body_limit"}', { status: 502 })
    )
    waits.length = 0
    let indexed = 0
    const account = accountOf(gmail, () => {
      indexed += 1
    })
    const { catchUp, gate, read } = harness(db, entityId, [], {
      accounts: () => [account],
      health: {
        getConnectorHealth: () =>
          Promise.resolve([
            { name: "gmail", health: "healthy", consecutiveFailures: 0 },
          ]),
      },
    })
    const view = await read()
    expect(view.groups.map(({ id, count }) => [id, count])).toEqual([
      ["newsletters", 90],
      ["unsure", 1],
    ])
    expect(waits).toEqual([2000])
    expect(indexed).toBe(1)
    const reads = gmail.requests.length
    await account.index?.(["g1", "g2"], nothing, signal)
    expect(gmail.requests.length).toBe(reads)

    const [newsletters] = view.groups
    if (newsletters === undefined) throw new Error("no group")
    const { id, count, change, digest } = newsletters
    await catchUp.clear({ groups: [{ id, count, change, digest }] })
    expect(gate.lists[0]).toMatchObject({
      connector: "gmail",
      uidValidity: null,
    })
    // Newest first, as the index dates them; no UID, since Gmail has none.
    expect(gate.lists[0]?.groups[0]?.messages[0]).toEqual({
      id: "g89",
      from: "newsletter@paper.example.com",
    })
  })

  test("learns who filed mail is from, once per message", async () => {
    const gmail = createFakeGmail()
    gmail.addOwnLabel("L1", "Clubs")
    gmail.addOwnLabel("L2", "Clubs/Tennis")
    for (const id of ["a", "b", "c"]) add(gmail, id, ["L1"], "club@x.example")
    add(gmail, "d", ["L2"])
    const account = accountOf(gmail)
    const own = await account.readOwnMailboxes(
      (id) => (id === "a" ? "known@x.example" : undefined),
      signal
    )
    expect(own.names).toEqual([{ kind: "label", name: "Clubs" }])
    expect(own.filed.map(({ id, sender }) => [id, sender]).sort()).toEqual([
      ["a", "known@x.example"],
      ["b", "club@x.example"],
      ["c", "club@x.example"],
    ])
    expect(
      gmail.requests.filter(({ url }) => url.includes("format=metadata"))
    ).toHaveLength(2)
  })

  test("gives up on a mailbox that keeps saying to slow down", async () => {
    const gmail = createFakeGmail()
    add(gmail, "a", ["INBOX"])
    for (let n = 0; n < 5; n++) gmail.failOnce(at("/messages"), slowDown)
    waits.length = 0
    await expect(
      accountOf(gmail).readInbox(nothing, signal)
    ).rejects.toMatchObject({ status: 429 })
    expect(waits).toEqual([2000, 4000, 8000, 16_000])
  })
})

test("a read replaces what was known of its own account only", async () => {
  const write = letterWriter()
  const { catchUp, source, read } = harness(db, entityId, [write(), write()])
  await read()
  db.prepare(
    `INSERT INTO catch_up_entries SELECT 'gmail', 'other@example.org', seq, entry_id, source_ref,
       thread_id, sender, date, unread, starred FROM catch_up_entries WHERE seq = 1`
  ).run()
  source.entries.get("INBOX")?.entries.shift()
  await read()
  expect(storedEntries(db).map(({ mailbox, seq }) => [mailbox, seq])).toEqual([
    ["other@example.org", 1],
    [ME, 2],
  ])
  expect(NOW.toISOString()).toBe((await catchUp.view()).readAt)
})
