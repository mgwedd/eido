import { afterEach, describe, expect, it } from "vitest"
import type { MailSortChange } from "@eido/schemas"
import { MailSortNoLabel } from "../mail-sort/no-label"
import { MailSortRefused, MailSortUnreachable } from "../mail-sort/types"
import type {
  MailSorter,
  SortBefore,
  SortItem,
  SortOutcome,
} from "../mail-sort/types"
import { InMemoryVault } from "../vault/vault"
import { BRIDGE_PASSWORD_KEY, createProtonBridge } from "./bridge"
import type { BridgeConfig } from "./config"
import { rawMessage, startFakeBridge } from "./fake-bridge"
import type {
  FakeBridge,
  FakeBridgeOptions,
  FakeMailbox,
  FakeMessage,
  Mishap,
} from "./fake-bridge"
import { createProtonSorter, PROTON_SORT_CHUNK } from "./sorter"

const PASSWORD = "bridge-password"
const USERNAME = "owner@example.com"
const NEWS = "news@shop.example.com"
const SEEN = "\\Seen"
const STAR = "\\Flagged"

const ARCHIVE: MailSortChange = { to: "archive", read: false }
const TIDY: MailSortChange = { to: "archive", label: "Receipts", read: true }
const FILE: MailSortChange = { to: "folder", folder: "Trips", read: false }
const LABEL: MailSortChange = { to: "stay", label: "Receipts", read: true }
const CHANGES: [string, MailSortChange][] = [
  ["archive", ARCHIVE],
  ["archive, label and read", TIDY],
  ["folder and label", { ...FILE, label: "Receipts" }],
  ["label and read, staying in the inbox", LABEL],
]

const box = (uidValidity: number, listFlags?: string[]): FakeMailbox => ({
  uidValidity,
  uidNext: 1,
  messages: [],
  ...(listFlags === undefined ? {} : { listFlags }),
})

const idOf = (n: number) => `Id-${String(n).padStart(5, "0")}==`

let counter = 0
function put(
  mailbox: FakeMailbox,
  id: string,
  fields: {
    from?: string
    flags?: string[]
    messageId?: string
    received?: string[]
    uid?: number
  } = {}
): FakeMessage {
  counter += 1
  const message: FakeMessage = {
    uid: fields.uid ?? mailbox.uidNext,
    flags: fields.flags ?? [],
    raw: rawMessage({
      protonId: id,
      messageId: fields.messageId ?? `<m${counter}@shop.example.com>`,
      subject: "Lorem",
      body: "Ipsum",
      from: fields.from ?? `Shop <${NEWS}>`,
      ...(fields.received === undefined ? {} : { received: fields.received }),
    }),
  }
  mailbox.uidNext = message.uid + 1
  mailbox.messages.push(message)
  return message
}

type Harness = {
  fake: FakeBridge
  config: BridgeConfig
  vault: InMemoryVault
  inbox: FakeMailbox
  clock: { now: number }
  mishaps: (command: string) => Mishap | undefined
  sorter: MailSorter
  /** A new gate process: nothing the sorter had in memory is left. */
  restart: () => MailSorter
}

const open: Harness[] = []

afterEach(async () => {
  for (const harness of open.splice(0)) {
    await harness.sorter.close()
    await harness.fake.close()
    // Whatever a test does, the sorter never deletes and never takes the risky way.
    const sent = harness.fake.imapCommands.join("\n")
    expect(sent).not.toMatch(
      /EXPUNGE|\bCLOSE\b|\\Deleted|\bDELETE\b|Trash|Spam/i
    )
    expect(harness.fake.takenOutFirst).toEqual([])
    // The only flag it changes is the read mark.
    expect(
      harness.fake.imapCommands.filter(
        (command) =>
          command.startsWith("UID STORE") &&
          !/ [+-]FLAGS\.SILENT \(\\Seen\)$/.test(command)
      )
    ).toEqual([])
  }
})

async function setup(
  options: Partial<FakeBridgeOptions> = {},
  mailboxes: Record<string, FakeMailbox> = {}
): Promise<Harness> {
  const inbox = box(11)
  const hooks: Pick<Harness, "mishaps"> = { mishaps: () => undefined }
  const fake = await startFakeBridge({
    username: USERNAME,
    password: PASSWORD,
    mishap: (command) => hooks.mishaps(command),
    mailboxes: {
      INBOX: inbox,
      Archive: box(12, ["\\Archive"]),
      Trash: box(13, ["\\Trash"]),
      Labels: box(14, ["\\Noselect"]),
      Folders: box(15, ["\\Noselect"]),
      "Labels/Receipts": box(16),
      "Folders/Trips": box(17),
      ...mailboxes,
    },
    ...options,
  })
  const vault = new InMemoryVault()
  await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
  const config: BridgeConfig = {
    host: "127.0.0.1",
    imapPort: fake.imapPort,
    smtpPort: fake.smtpPort,
    username: USERNAME,
    tls: "none",
    certificatePem: undefined,
    certificateSha256: undefined,
    searchFolders: ["INBOX"],
  }
  const clock = { now: 1_000_000 }
  const make = () => createProtonSorter({ config, vault, now: () => clock.now })
  const harness: Harness = Object.assign(hooks, {
    fake,
    config,
    vault,
    inbox,
    clock,
    sorter: make(),
    restart: () => {
      harness.sorter = make()
      return harness.sorter
    },
  })
  open.push(harness)
  return harness
}

const item = (message: FakeMessage, id: string, from = NEWS): SortItem => ({
  id,
  from,
  uid: message.uid,
})

/** Where Proton has the message, and whether it is unread. */
function truth({ fake }: Harness, message: FakeMessage): string {
  const where =
    fake.proton.get(message.raw) ??
    new Set(
      [...fake.mailboxes]
        .filter(([, { messages }]) =>
          messages.some(({ raw }) => raw === message.raw)
        )
        .map(([path]) => path)
    )
  return [
    ...[...where].sort(),
    message.flags.includes(SEEN) ? "read" : "unread",
  ].join(" ")
}

const reasons = (outcomes: readonly SortOutcome[]) =>
  outcomes.map((outcome) => (outcome.done ? "done" : outcome.reason))

const noJournal = () => {
  throw new Error("nothing should be about to change")
}

/** As the runner does: journal, try again with what was journalled as claimed. */
async function drive(
  harness: Harness,
  items: readonly SortItem[],
  change: MailSortChange,
  options: { restart?: boolean } = {}
): Promise<SortOutcome[]> {
  const journalled = new Map<string, SortBefore>()
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await harness.sorter.apply(
        items.map((entry) => {
          const claimed = journalled.get(entry.id)
          return claimed === undefined ? entry : { ...entry, claimed }
        }),
        change,
        (before) => {
          for (const [id, state] of before)
            if (!journalled.has(id)) journalled.set(id, state)
        }
      )
    } catch (error) {
      if (attempt > 3) throw error
      if (options.restart === true) harness.restart()
    }
  }
}

const toUndo = (outcomes: readonly SortOutcome[]) =>
  outcomes.flatMap((outcome) =>
    outcome.done ? [{ id: outcome.id, from: NEWS, before: outcome.before }] : []
  )

async function driveBack(
  harness: Harness,
  outcomes: readonly SortOutcome[],
  change: MailSortChange,
  options: {
    restart?: boolean
    /** What happens before the next try, with the ids that were set aside so far. */
    meanwhile?: (aside: ReadonlySet<string>) => void
  } = {}
): Promise<SortOutcome[]> {
  const items = toUndo(outcomes)
  const aside = new Set<string>()
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await harness.sorter.undo(
        items.map((entry) =>
          aside.has(entry.id) ? { ...entry, aside: true } : entry
        ),
        change,
        (ids) => ids.forEach((id) => aside.add(id))
      )
    } catch (error) {
      if (attempt > 3) throw error
      options.meanwhile?.(aside)
      if (options.restart === true) harness.restart()
    }
  }
}

/** An inbox with one message of every starting state the undo has to tell apart. */
async function mixed(options: Partial<FakeBridgeOptions> = {}) {
  const harness = await setup(options)
  const messages = [
    put(harness.inbox, idOf(1)),
    put(harness.inbox, idOf(2), { flags: [SEEN] }),
    put(harness.inbox, idOf(3), { uid: 9 }),
    put(harness.inbox, idOf(4), { flags: [SEEN] }),
  ]
  // The third and fourth have the label already.
  const labelled = harness.fake.mailboxes.get("Labels/Receipts")
  for (const message of messages.slice(2))
    labelled?.messages.push({ ...message, uid: labelled.uidNext++ })
  const items = messages.map((message, n) => item(message, idOf(n + 1)))
  return { harness, messages, items }
}

describe("what a change does", () => {
  it("labels, marks read and archives, in that order, only what needs it", async () => {
    const { harness, messages, items } = await mixed()
    const journalled: [string, SortBefore][] = []
    const outcomes = await harness.sorter.apply(items, TIDY, (before) =>
      journalled.push(...before)
    )
    const expected: [string, SortBefore][] = [
      [idOf(1), { unread: true, labelled: true, left: true }],
      [idOf(2), { unread: false, labelled: true, left: true }],
      [idOf(3), { unread: true, labelled: false, left: true }],
      [idOf(4), { unread: false, labelled: false, left: true }],
    ]
    expect(journalled).toEqual(expected)
    expect(outcomes).toEqual(
      expected.map(([id, before]) => ({ id, done: true, before }))
    )
    expect(messages.map((message) => truth(harness, message))).toEqual(
      Array.from({ length: 4 }, () => "Archive Labels/Receipts read")
    )
    expect(
      harness.fake.imapCommands.filter((command) =>
        /^UID (COPY|STORE|MOVE)/.test(command)
      )
    ).toEqual([
      'UID COPY 1:2 "Labels/Receipts"'.replaceAll('"', ""),
      "UID STORE 1,9 +FLAGS.SILENT (\\Seen)",
      "UID MOVE 1:2,9:10 Archive",
    ])
  })

  it("moves to a folder", async () => {
    const { harness, messages, items } = await mixed()
    expect(reasons(await harness.sorter.apply(items, FILE, () => undefined)))
      // prettier-ignore
      .toEqual(["done", "done", "done", "done"])
    expect(truth(harness, messages[0] ?? put(harness.inbox, "x"))).toBe(
      "Folders/Trips unread"
    )
  })

  it("journals once, before the first change, and changes nothing when that fails", async () => {
    const { harness, messages, items } = await mixed()
    const before = messages.map((message) => truth(harness, message))
    const full = new Error("disk full")
    let calls = 0
    await expect(
      harness.sorter.apply(items, TIDY, () => {
        calls += 1
        throw full
      })
    ).rejects.toBe(full)
    expect(calls).toBe(1)
    expect(messages.map((message) => truth(harness, message))).toEqual(before)
  })

  it("answers done without a journal for a message that is as the change wants it", async () => {
    const { harness, items } = await mixed()
    expect(
      await harness.sorter.apply(items.slice(3), LABEL, noJournal)
    ).toEqual([
      {
        id: idOf(4),
        done: true,
        before: { unread: false, labelled: false, left: false },
      },
    ])
  })

  it("takes at most a page of Proton's API at a time", async () => {
    const harness = await setup()
    expect(harness.sorter.chunk).toBe(PROTON_SORT_CHUNK)
    const many = Array.from({ length: 151 }, (_, n) => ({
      id: idOf(n),
      from: NEWS,
    }))
    await expect(
      harness.sorter.apply(many, ARCHIVE, noJournal)
    ).rejects.toThrow(RangeError)
  })
})

describe("which messages it touches", () => {
  it.each([
    ["the owner archived it", "moved", "Archive"],
    ["the owner put it in Trash", "moved", "Trash"],
  ])("leaves a message alone when %s", async (_, reason, to) => {
    const { harness, messages, items } = await mixed()
    const [first] = messages
    if (first === undefined) throw new Error("no message")
    harness.fake.owner.move(first.raw, to)
    expect(
      reasons(await harness.sorter.apply(items, TIDY, () => undefined))
    ).toEqual([reason, "done", "done", "done"])
    expect(truth(harness, first)).toBe(`${to} unread`)
  })

  it("leaves a message the owner moves while the change runs", async () => {
    const { harness, messages, items } = await mixed()
    const [first] = messages
    if (first === undefined) throw new Error("no message")
    // Between the copy to the label and the move: Bridge's session has not seen it.
    harness.mishaps = (command) => {
      if (command.startsWith("UID COPY"))
        setImmediate(() => harness.fake.owner.move(first.raw, "Folders/Trips"))
      return undefined
    }
    expect(
      reasons(await harness.sorter.apply(items, TIDY, () => undefined))
    ).toEqual(["moved", "done", "done", "done"])
    expect(truth(harness, first)).toBe("Folders/Trips Labels/Receipts unread")
  })

  it("leaves a message from another sender than the one approved", async () => {
    const harness = await setup()
    const forged = [
      // The approved address is only in the display name.
      put(harness.inbox, idOf(1), {
        from: `"${NEWS}" <someone@elsewhere.example.net>`,
      }),
      put(harness.inbox, idOf(2), { from: "Shop <NEWS@Shop.Example.COM>" }),
      put(harness.inbox, idOf(3), {
        from: `=?utf-8?q?J=C3=BCrgen?= <${NEWS}>`,
      }),
    ]
    const outcomes = await harness.sorter.apply(
      forged.map((message, n) => item(message, idOf(n + 1))),
      ARCHIVE,
      () => undefined
    )
    expect(reasons(outcomes)).toEqual(["sender_changed", "done", "done"])
  })

  it.each([
    [
      "several senders: the first counts",
      '((NIL NIL "News" "shop.example.com")(NIL NIL "boss" "work.example.com"))',
      "done",
    ],
    [
      "a second sender is not the approved one",
      '((NIL NIL "boss" "work.example.com")(NIL NIL "news" "shop.example.com"))',
      "sender_changed",
    ],
    [
      "a group: its first member counts",
      '((NIL NIL "Shops" NIL)(NIL NIL "news" "shop.example.com")(NIL NIL NIL NIL))',
      "done",
    ],
    ["no sender at all", "NIL", "sender_changed"],
  ])("reads From with %s", async (_, envelopeFrom, expected) => {
    const harness = await setup()
    const message = put(harness.inbox, idOf(1))
    message.envelopeFrom = envelopeFrom
    expect(
      reasons(
        await harness.sorter.apply(
          [item(message, idOf(1))],
          ARCHIVE,
          () => undefined
        )
      )
    ).toEqual([expected])
  })

  it("leaves a message starred since, and takes one that was starred on the list", async () => {
    const harness = await setup()
    const messages = [1, 2].map((n) =>
      put(harness.inbox, idOf(n), { flags: [STAR] })
    )
    const [first, second] = messages.map((message, n) =>
      item(message, idOf(n + 1))
    )
    if (first === undefined || second === undefined) throw new Error("no items")
    expect(
      reasons(
        await harness.sorter.apply(
          [first, { ...second, starred: true }],
          ARCHIVE,
          () => undefined
        )
      )
    ).toEqual(["starred", "done"])
  })

  it("leaves a message starred between the look and the change", async () => {
    const { harness, messages, items } = await mixed()
    harness.mishaps = (command) => {
      if (command === "NOOP") messages[0]?.flags.push(STAR)
      return undefined
    }
    expect(
      reasons(await harness.sorter.apply(items, ARCHIVE, () => undefined))
    ).toEqual(["starred", "done", "done", "done"])
  })

  it("goes by Proton's id, not by a copied Message-ID or a smuggled header", async () => {
    const harness = await setup()
    const approved = put(harness.inbox, idOf(1), {
      messageId: "<same@x.example>",
    })
    const copy = put(harness.inbox, idOf(2), {
      messageId: "<same@x.example>",
      // Bridge's own header stays above what the sender wrote.
      received: [`X-Pm-Internal-Id: ${idOf(1)}`],
    })
    // The list's UID points at the copy.
    const outcomes = await harness.sorter.apply(
      [{ id: idOf(1), from: NEWS, uid: copy.uid }],
      ARCHIVE,
      () => undefined
    )
    expect(reasons(outcomes)).toEqual(["done"])
    expect(truth(harness, approved)).toBe("Archive unread")
    expect(truth(harness, copy)).toBe("INBOX unread")
  })

  it("never touches a message Bridge gave no id", async () => {
    const harness = await setup()
    const message = put(harness.inbox, "")
    expect(
      reasons(
        await harness.sorter.apply([item(message, idOf(1))], ARCHIVE, noJournal)
      )
    ).toEqual(["moved"])
  })

  it("finds the messages again when Bridge numbered the inbox anew", async () => {
    const { harness, messages, items } = await mixed()
    await harness.sorter.apply(items.slice(0, 1), LABEL, () => undefined)
    harness.inbox.uidValidity += 1
    // Every UID now names another message.
    const uids = messages.map(({ uid }) => uid).reverse()
    messages.forEach((message, n) => (message.uid = uids[n] ?? 0))
    harness.inbox.messages.sort((a, b) => a.uid - b.uid)
    expect(
      reasons(
        await harness.sorter.apply(items.slice(0, 2), ARCHIVE, () => undefined)
      )
    ).toEqual(["done", "done"])
    expect(messages.map((message) => truth(harness, message))).toEqual([
      "Archive Labels/Receipts read",
      "Archive read",
      "INBOX Labels/Receipts unread",
      "INBOX Labels/Receipts read",
    ])
  })

  it("leaves one message Bridge cannot open, and does the rest", async () => {
    const { harness, messages, items } = await mixed()
    const [, second] = messages
    if (second !== undefined) second.broken = "failed to build message"
    expect(
      reasons(await harness.sorter.apply(items, ARCHIVE, () => undefined))
    ).toEqual(["done", "refused", "done", "done"])
  })
})

describe("labels and folders", () => {
  const made = ({ fake }: Harness) =>
    [...fake.mailboxes.keys()].filter((path) =>
      /^(Labels|Folders)\//.test(path)
    )

  it("makes what is missing, once", async () => {
    const harness = await setup()
    const change: MailSortChange = {
      to: "folder",
      folder: 'Été "26"',
      label: "News letters",
      read: false,
    }
    await harness.sorter.prepare(change)
    await harness.sorter.prepare(change)
    expect(made(harness)).toEqual([
      "Labels/Receipts",
      "Folders/Trips",
      "Labels/News letters",
      'Folders/Été "26"',
    ])
    const message = put(harness.inbox, idOf(1))
    await harness.sorter.apply(
      [item(message, idOf(1))],
      change,
      () => undefined
    )
    expect(truth(harness, message)).toBe(
      'Folders/Été "26" Labels/News letters unread'
    )
  })

  it("uses the label the owner has, whatever its capitals", async () => {
    const harness = await setup({}, { "Labels/NEWS": box(30) })
    const change: MailSortChange = { to: "stay", label: "News", read: false }
    await harness.sorter.prepare(change)
    const message = put(harness.inbox, idOf(1))
    await harness.sorter.apply(
      [item(message, idOf(1))],
      change,
      () => undefined
    )
    expect(truth(harness, message)).toBe("INBOX Labels/NEWS unread")
  })

  it.each<[string, MailSortChange, Partial<FakeBridgeOptions>, string]>([
    [
      "the plan has no room for a fourth label",
      { to: "stay", label: "News", read: false },
      { labelLimit: 1 },
      "label",
    ],
    [
      "a folder has the name",
      { to: "stay", label: "Trips", read: false },
      {},
      "label",
    ],
    [
      "a label has the folder's name",
      { to: "folder", folder: "Receipts", read: false },
      {},
      "folder",
    ],
    [
      "the name would make a folder in a folder",
      { to: "folder", folder: "Trips/2026", read: false },
      {},
      "folder",
    ],
  ])(
    "says the label could not be made when %s",
    async (_, change, options, what) => {
      const { harness, messages, items } = await mixed(options)
      const before = messages.map((message) => truth(harness, message))
      const error: unknown = await harness.sorter
        .prepare(change)
        .catch((reason: unknown) => reason)
      expect(error).toBeInstanceOf(MailSortNoLabel)
      expect(error).toBeInstanceOf(MailSortRefused)
      expect(error).toMatchObject({
        what,
        label: change.label ?? change.folder,
      })
      // A runner that goes on all the same changes nothing either.
      await expect(
        harness.sorter.apply(items, change, noJournal)
      ).rejects.toBeInstanceOf(MailSortNoLabel)
      expect(messages.map((message) => truth(harness, message))).toEqual(before)
    }
  )

  it("does not take a Proton that cannot be reached for a refused name", async () => {
    const harness = await setup()
    harness.mishaps = (command) =>
      command.startsWith("CREATE")
        ? { no: "network error while communicating with API: dial tcp" }
        : undefined
    await expect(
      harness.sorter.prepare({ to: "stay", label: "News", read: false })
    ).rejects.toBeInstanceOf(MailSortUnreachable)
  })

  it("finds the label a cut-off prepare made", async () => {
    const harness = await setup()
    let first = true
    harness.mishaps = (command) => {
      if (!command.startsWith("CREATE") || !first) return undefined
      first = false
      return "drop-after"
    }
    const change: MailSortChange = { to: "stay", label: "News", read: false }
    await expect(harness.sorter.prepare(change)).rejects.toBeInstanceOf(
      MailSortUnreachable
    )
    await harness.sorter.prepare(change)
    expect(made(harness)).toContain("Labels/News")
  })

  it("finds Archive by its attribute, whatever it is called", async () => {
    const harness = await setup(
      {},
      {
        Archive: box(12),
        Archiv: box(40, ["\\Archive"]),
        "Labels/Archive": box(41),
      }
    )
    const message = put(harness.inbox, idOf(1))
    await harness.sorter.prepare(ARCHIVE)
    await harness.sorter.apply(
      [item(message, idOf(1))],
      ARCHIVE,
      () => undefined
    )
    expect(truth(harness, message)).toBe("Archiv unread")
  })

  it("refuses to archive without one, also when a label is called Archive", async () => {
    const harness = await setup(
      {},
      { Archive: box(12), "Labels/Archive": box(41) }
    )
    const message = put(harness.inbox, idOf(1))
    await expect(harness.sorter.prepare(ARCHIVE)).rejects.toBeInstanceOf(
      MailSortRefused
    )
    await expect(
      harness.sorter.apply([item(message, idOf(1))], ARCHIVE, noJournal)
    ).rejects.toBeInstanceOf(MailSortRefused)
    expect(truth(harness, message)).toBe("INBOX unread")
  })
})

describe("undo", () => {
  it.each(CHANGES)("puts everything back after: %s", async (_, change) => {
    const { harness, messages, items } = await mixed()
    const before = messages.map((message) => truth(harness, message))
    const outcomes = await harness.sorter.apply(items, change, () => undefined)
    expect(messages.map((message) => truth(harness, message))).not.toEqual(
      before
    )
    const restored = await driveBack(harness, outcomes, change)
    expect(reasons(restored)).toEqual(["done", "done", "done", "done"])
    expect(messages.map((message) => truth(harness, message))).toEqual(before)
    // Again, and after Bridge heard from Proton: still the same.
    harness.fake.news()
    expect(reasons(await driveBack(harness, outcomes, change))).toEqual(
      reasons(restored)
    )
    expect(messages.map((message) => truth(harness, message))).toEqual(before)
  })

  it("works for a gate that knows nothing but the list", async () => {
    const { harness, messages, items } = await mixed()
    const before = messages.map((message) => truth(harness, message))
    const outcomes = await harness.sorter.apply(items, TIDY, () => undefined)
    harness.restart()
    // Mail that came to Archive since, more than one step of a scan.
    const archive = harness.fake.mailboxes.get("Archive")
    if (archive !== undefined)
      for (let n = 0; n < 600; n += 1) put(archive, `Other-${n}`)
    await driveBack(harness, outcomes, TIDY)
    expect(messages.map((message) => truth(harness, message))).toEqual(before)
  })

  it("finds the messages again when Bridge numbered Archive anew", async () => {
    const { harness, messages, items } = await mixed()
    const before = messages.map((message) => truth(harness, message))
    const outcomes = await harness.sorter.apply(items, ARCHIVE, () => undefined)
    await driveBack(harness, outcomes.slice(0, 1), ARCHIVE)
    const archive = harness.fake.mailboxes.get("Archive")
    if (archive === undefined) throw new Error("no Archive")
    archive.uidValidity += 1
    archive.messages.reverse()
    archive.messages.forEach((message, n) => (message.uid = n + 1))
    await driveBack(harness, outcomes.slice(1), ARCHIVE)
    expect(messages.map((message) => truth(harness, message))).toEqual(before)
  })

  it.each([
    ["archive", "Trash", TIDY],
    ["archive", "Folders/Trips", TIDY],
    ["folder", "Archive", { ...FILE, label: "Receipts" }],
    ["label", "Archive", LABEL],
  ] as [string, string, MailSortChange][])(
    "leaves a message the owner moved since (%s, then to %s)",
    async (_, to, change) => {
      const { harness, messages, items } = await mixed()
      const outcomes = await harness.sorter.apply(
        items,
        change,
        () => undefined
      )
      const [first] = messages
      if (first === undefined) throw new Error("no message")
      harness.fake.owner.move(first.raw, to)
      const now = truth(harness, first)
      const undone = await driveBack(harness, outcomes, change)
      expect(reasons(undone)).toEqual(["moved", "done", "done", "done"])
      expect(truth(harness, first)).toBe(now)
    }
  )

  it("takes the label off a message the owner put back in the inbox", async () => {
    const { harness, messages, items } = await mixed()
    const outcomes = await harness.sorter.apply(items, TIDY, () => undefined)
    const [first] = messages
    if (first === undefined) throw new Error("no message")
    harness.fake.owner.move(first.raw, "INBOX")
    await driveBack(harness, outcomes, TIDY)
    expect(truth(harness, first)).toBe("INBOX unread")
  })

  it("moves a message back when the owner took the label off, or removed the label", async () => {
    const { harness, messages, items } = await mixed()
    const outcomes = await harness.sorter.apply(items, TIDY, () => undefined)
    const [first] = messages
    if (first === undefined) throw new Error("no message")
    harness.fake.owner.label(first.raw, "Labels/Receipts", false)
    expect(
      reasons(await driveBack(harness, outcomes.slice(0, 1), TIDY))
    ).toEqual(["done"])
    harness.fake.mailboxes.delete("Labels/Receipts")
    expect(reasons(await driveBack(harness, outcomes.slice(1), TIDY))).toEqual([
      "done",
      "done",
      "done",
    ])
    expect(harness.inbox.messages).toHaveLength(4)
  })

  it("does not put back a message under this id from another sender", async () => {
    const { harness, items } = await mixed()
    await harness.sorter.apply(items, ARCHIVE, () => undefined)
    expect(
      reasons(
        await harness.sorter.undo(
          [
            {
              id: idOf(1),
              from: "other@example.com",
              before: { unread: false, labelled: false, left: true },
            },
          ],
          ARCHIVE,
          noJournal
        )
      )
    ).toEqual(["sender_changed"])
  })

  it("puts a message back in the inbox when its label will not come off", async () => {
    const { harness, messages, items } = await mixed()
    const outcomes = await harness.sorter.apply(items, LABEL, () => undefined)
    harness.mishaps = (command) =>
      /^UID MOVE \S+ INBOX/.test(command) &&
      harness.fake.imapCommands
        .filter((sent) => sent.startsWith("SELECT"))
        .at(-1) === "SELECT Labels/Receipts"
        ? { no: "operation not allowed" }
        : undefined
    await expect(driveBack(harness, outcomes, LABEL)).rejects.toBeInstanceOf(
      MailSortRefused
    )
    expect(truth(harness, messages[0] ?? put(harness.inbox, "x"))).toBe(
      "INBOX Labels/Receipts read"
    )
  })

  it("cannot take a label off in the inbox without an Archive to go by", async () => {
    const { harness, messages, items } = await mixed()
    const outcomes = await harness.sorter.apply(items, LABEL, () => undefined)
    harness.fake.mailboxes.set("Archive", box(12))
    expect(reasons(await driveBack(harness, outcomes, LABEL))).toEqual([
      "refused",
      "refused",
      "done",
      "done",
    ])
    expect(truth(harness, messages[0] ?? put(harness.inbox, "x"))).toBe(
      "INBOX Labels/Receipts read"
    )
  })
})

describe("a connection that breaks", () => {
  const UNDONE = "done done done done: INBOX unread"
  const KEPT = "moved done done done: Archive Labels/Receipts read"
  /** The commands that leave something behind; for any other, before and after are the same. */
  const CHANGES_MAIL = /^UID (COPY|MOVE|STORE) /

  /**
   * Runs the same thing with the connection cut at each of its commands, before Bridge acts on it
   * and, for one that changes something, after.
   */
  async function everyCut(
    prepare: () => Promise<{ harness: Harness; run: () => Promise<unknown> }>
  ) {
    const calm = await prepare()
    const { imapCommands } = calm.harness.fake
    const start = imapCommands.length
    const wanted = await calm.run()
    for (const [at, command] of imapCommands.slice(start).entries())
      for (const cut of ["drop-before", "drop-after"] as const) {
        if (cut === "drop-after" && !CHANGES_MAIL.test(command)) continue
        const { harness, run } = await prepare()
        let seen = 0
        harness.mishaps = () => (seen++ === at ? cut : undefined)
        expect(await run(), `${cut} ${at}: ${command}`).toEqual(wanted)
      }
  }

  it.each(
    CHANGES.flatMap(([name, change]) =>
      [false, true].map(
        (restart) =>
          [
            name,
            restart ? "the gate starts again" : "the gate goes on",
            change,
            restart,
          ] as const
      )
    )
  )(
    "ends the same at any point of: %s (%s)",
    async (_, __, change, restart) => {
      await everyCut(async () => {
        const { harness, messages, items } = await mixed()
        const now = () => messages.map((message) => truth(harness, message))
        return {
          harness,
          run: async () => {
            const outcomes = await drive(harness, items, change, { restart })
            const after = now()
            await driveBack(harness, outcomes, change, { restart })
            return { outcomes, after, back: now() }
          },
        }
      })
    },
    30_000
  )

  it.each([
    ["goes on", false],
    ["starts again", true],
  ])(
    "takes the label off mail the owner put back by hand, while the gate %s",
    async (_, restart) => {
      const change: MailSortChange = { ...FILE, label: "Receipts" }
      await everyCut(async () => {
        const { harness, messages, items } = await mixed()
        const outcomes = await harness.sorter.apply(
          items,
          change,
          () => undefined
        )
        for (const { raw } of messages.slice(0, 3))
          harness.fake.owner.move(raw, "INBOX")
        return {
          harness,
          run: async () => {
            await driveBack(harness, outcomes, change, { restart })
            return messages.map((message) => truth(harness, message))
          },
        }
      })
    },
    30_000
  )

  it("does not pull back what the owner archived while Bridge was away", async () => {
    const ends = new Set<string>()
    await everyCut(async () => {
      const { harness, messages, items } = await mixed()
      const [first] = messages
      if (first === undefined) throw new Error("no message")
      const outcomes = await harness.sorter.apply(items, LABEL, () => undefined)
      return {
        harness,
        run: async () => {
          let byHand = false
          const undone = await driveBack(harness, outcomes, LABEL, {
            restart: true,
            meanwhile: (aside) => {
              if (aside.has(idOf(1))) return
              byHand = true
              harness.fake.owner.move(first.raw, "Archive")
            },
          })
          const end = `${reasons(undone).join(" ")}: ${truth(harness, first)}`
          ends.add(end)
          return end === (byHand ? KEPT : UNDONE)
        },
      }
    })
    expect(ends).toEqual(new Set([UNDONE, KEPT]))
  }, 30_000)

  it("changes nothing when what it is about to set aside cannot be written down", async () => {
    const { harness, messages, items } = await mixed()
    const outcomes = await harness.sorter.apply(items, LABEL, () => undefined)
    const before = messages.map((message) => truth(harness, message))
    const full = new Error("disk full")
    await expect(
      harness.sorter.undo(toUndo(outcomes), LABEL, () => {
        throw full
      })
    ).rejects.toBe(full)
    expect(messages.map((message) => truth(harness, message))).toEqual(before)
  })

  it("finishes an undo cut off halfway, only for the messages it is told of", async () => {
    const { harness, messages, items } = await mixed()
    const before = messages.map((message) => truth(harness, message))
    const outcomes = await harness.sorter.apply(items, LABEL, () => undefined)
    let cut = true
    harness.mishaps = (command) => {
      if (!cut || !/^UID MOVE \S+ Archive/.test(command)) return undefined
      cut = false
      return "drop-after"
    }
    const set: string[] = []
    const undo = (told: readonly string[] = []) =>
      harness.sorter.undo(
        toUndo(outcomes).map((entry) =>
          told.includes(entry.id) ? { ...entry, aside: true } : entry
        ),
        LABEL,
        (ids) => set.push(...ids)
      )
    await expect(undo()).rejects.toBeInstanceOf(MailSortUnreachable)
    // The other two had the label before.
    expect(set).toEqual([idOf(1), idOf(2)])
    expect(reasons(await undo())).toEqual(["moved", "moved", "done", "done"])
    expect(reasons(await undo(set))).toEqual(["done", "done", "done", "done"])
    expect(messages.map((message) => truth(harness, message))).toEqual(before)
  })

  it("calls a lost connection unreachable, never refused", async () => {
    const { harness, items } = await mixed()
    harness.mishaps = (command) =>
      command.startsWith("UID MOVE") ? "drop-after" : undefined
    await expect(
      harness.sorter.apply(items, ARCHIVE, () => undefined)
    ).rejects.toBeInstanceOf(MailSortUnreachable)
  })
})

describe("an answer that says less than it should", () => {
  it.each(["no-copyuid", "short-copyuid"] as const)(
    "reads back what happened after %s",
    async (mishap) => {
      const { harness, messages, items } = await mixed()
      harness.mishaps = (command) =>
        /^UID (MOVE|COPY)/.test(command) ? mishap : undefined
      const outcomes = await harness.sorter.apply(items, TIDY, () => undefined)
      expect(reasons(outcomes)).toEqual(["done", "done", "done", "done"])
      expect(messages.map((message) => truth(harness, message))).toEqual(
        Array.from({ length: 4 }, () => "Archive Labels/Receipts read")
      )
    }
  )

  it("does not believe an OK that moved nothing", async () => {
    const { harness, messages, items } = await mixed()
    // An empty set of new UIDs: the mailbox stays as it was.
    const archive = harness.fake.mailboxes.get("Archive")
    harness.mishaps = (command) => {
      if (command.startsWith("UID MOVE")) {
        const [first] = messages
        if (first !== undefined)
          setImmediate(() => harness.fake.owner.move(first.raw, "INBOX"))
        return "no-copyuid"
      }
      return undefined
    }
    await expect(
      harness.sorter.apply(items, ARCHIVE, () => undefined)
    ).rejects.toBeInstanceOf(MailSortUnreachable)
    expect(archive?.messages).toHaveLength(3)
  })

  it("says so when the owner moved a message on at that very moment", async () => {
    const { harness, messages, items } = await mixed()
    harness.mishaps = (command) => {
      const [first] = messages
      if (!command.startsWith("UID MOVE") || first === undefined)
        return undefined
      setImmediate(() => harness.fake.owner.move(first.raw, "Folders/Trips"))
      return "no-copyuid"
    }
    expect(
      reasons(await harness.sorter.apply(items, ARCHIVE, () => undefined))
    ).toEqual(["moved", "done", "done", "done"])
  })

  it("does not archive a message whose label did not arrive", async () => {
    const { harness, messages, items } = await mixed()
    harness.mishaps = (command) => {
      const [first] = messages
      if (!command.startsWith("UID COPY") || first === undefined)
        return undefined
      setImmediate(() =>
        harness.fake.owner.label(first.raw, "Labels/Receipts", false)
      )
      return "no-copyuid"
    }
    await expect(
      harness.sorter.apply(items, TIDY, () => undefined)
    ).rejects.toBeInstanceOf(MailSortUnreachable)
    expect(harness.inbox.messages).toHaveLength(4)
  })

  it("asks again after a NO that did half the work, and undo still restores all", async () => {
    const { harness, messages, items } = await mixed()
    const before = messages.map((message) => truth(harness, message))
    const journalled = new Map<string, SortBefore>()
    const keep = (states: ReadonlyMap<string, SortBefore>) => {
      for (const [id, state] of states) journalled.set(id, state)
    }
    harness.mishaps = (command) =>
      command.startsWith("UID MOVE") ? "no-half" : undefined
    await expect(
      harness.sorter.apply(items, TIDY, keep)
    ).rejects.toBeInstanceOf(MailSortRefused)
    harness.mishaps = () => undefined
    // Bridge hears from Proton that they are in Archive, before the runner asks again.
    harness.fake.news()
    const outcomes = await harness.sorter.apply(
      items.map((entry) => {
        const claimed = journalled.get(entry.id)
        return claimed === undefined ? entry : { ...entry, claimed }
      }),
      TIDY,
      noJournal
    )
    expect(outcomes).toEqual(
      items.map(({ id }) => ({ id, done: true, before: journalled.get(id) }))
    )
    await driveBack(harness, outcomes, TIDY)
    expect(messages.map((message) => truth(harness, message))).toEqual(before)
  })

  it.each([
    ["a refusal", "Gone (Code=2501, Status=422)", MailSortRefused],
    ["a pause", "Slow down (Code=85131, Status=429)", MailSortUnreachable],
    // Skipping thousands of messages for words nobody knows would be worse than waiting.
    ["a pause", "words from a later version", MailSortUnreachable],
  ])("takes for %s the NO %j", async (_, no, kind) => {
    const { harness, items } = await mixed()
    harness.mishaps = (command) =>
      /^UID (MOVE|COPY|STORE)/.test(command) ? { no } : undefined
    for (const change of [ARCHIVE, LABEL, { to: "stay", read: true } as const])
      await expect(
        harness.sorter.apply(items, change, () => undefined)
      ).rejects.toBeInstanceOf(kind)
  })
})

describe("a move Bridge refuses after the label went on", () => {
  it.each([
    ["the first time", false],
    ["and again after a restart", true],
  ])("says what is left on each message, %s", async (_, again) => {
    const { harness, messages, items } = await mixed()
    const before = messages.map((message) => truth(harness, message))
    const journalled = new Map<string, SortBefore>()
    harness.mishaps = (command) =>
      command.startsWith("UID MOVE")
        ? { no: "Gone (Code=2501, Status=422)" }
        : undefined
    const attempt = (claimed: boolean) =>
      harness.sorter
        .apply(
          items.map((entry) => {
            const state = claimed ? journalled.get(entry.id) : undefined
            return state === undefined ? entry : { ...entry, claimed: state }
          }),
          TIDY,
          (states) => {
            for (const [id, state] of states)
              if (!journalled.has(id)) journalled.set(id, state)
          }
        )
        .catch((reason: unknown) => reason)
    let error = await attempt(false)
    if (again) {
      harness.restart()
      error = await attempt(true)
    }
    if (!(error instanceof MailSortRefused)) throw new Error("not refused")
    const part = (unread: boolean, labelled: boolean) => ({
      unread,
      labelled,
      left: false,
    })
    // The fourth was read and had the label, so nothing of the change is on it.
    expect([...error.partly]).toEqual([
      [idOf(1), part(true, true)],
      [idOf(2), part(false, true)],
      [idOf(3), part(true, false)],
    ])
    expect(messages.map((message) => truth(harness, message))).not.toEqual(
      before
    )
    harness.mishaps = () => undefined
    const outcomes = [...error.partly].map(([id, state]) => ({
      id,
      done: true as const,
      before: state,
    }))
    await driveBack(harness, outcomes, TIDY)
    expect(messages.map((message) => truth(harness, message))).toEqual(before)
  })
})

describe("a claimed message", () => {
  const claimed: SortBefore = { unread: true, labelled: true, left: true }

  it("is left alone when the owner has moved it since", async () => {
    const { harness, messages, items } = await mixed()
    const [first] = messages
    const [one] = items
    if (first === undefined || one === undefined) throw new Error("no message")
    harness.fake.owner.move(first.raw, "Folders/Trips")
    expect(
      reasons(
        await harness.sorter.apply([{ ...one, claimed }], TIDY, noJournal)
      )
    ).toEqual(["moved"])
  })

  it("is left alone when starred before anything of the change was done, and finished after", async () => {
    const { harness, messages, items } = await mixed()
    const [first] = messages
    const [one] = items
    if (first === undefined || one === undefined) throw new Error("no message")
    first.flags.push(STAR)
    const again = [{ ...one, claimed }]
    expect(reasons(await harness.sorter.apply(again, TIDY, noJournal))).toEqual(
      ["starred"]
    )
    first.flags.push(SEEN)
    expect(await harness.sorter.apply(again, TIDY, () => undefined)).toEqual([
      { id: idOf(1), done: true, before: claimed },
    ])
  })
})

describe("Bridge a step behind Proton", () => {
  /** An undone label move, which Bridge still shows in Archive. */
  async function behind() {
    const run = await mixed()
    const outcomes = await run.harness.sorter.apply(
      run.items,
      TIDY,
      () => undefined
    )
    await driveBack(run.harness, outcomes, TIDY)
    const fresh = run.items.map(({ id, from }) => ({ id, from }))
    return { ...run, fresh }
  }

  it("waits until a message is no longer in two mailboxes", async () => {
    const { harness, fresh } = await behind()
    const error: unknown = await harness.sorter
      .apply(fresh, ARCHIVE, noJournal)
      .catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(MailSortUnreachable)
    expect(error).toMatchObject({ retryAfterMs: 15_000 })
    harness.fake.news()
    expect(
      reasons(await harness.sorter.apply(fresh, ARCHIVE, () => undefined))
    ).toEqual(["done", "done", "done", "done"])
  })

  it("does not wait for ever: one that stays in two is left in the inbox", async () => {
    const { harness, fresh } = await behind()
    await expect(
      harness.sorter.apply(fresh, ARCHIVE, noJournal)
    ).rejects.toBeInstanceOf(MailSortUnreachable)
    // The runner closes before each pause.
    await harness.sorter.close()
    harness.clock.now += 3 * 60_000
    // Only the two whose label came off took the way that leaves them behind in Archive.
    expect(
      reasons(await harness.sorter.apply(fresh, ARCHIVE, () => undefined))
    ).toEqual(["refused", "refused", "done", "done"])
  })
})

describe("the session", () => {
  it("does not count as a mail read: sync goes on during a long run", async () => {
    const { harness, items } = await mixed({ fetchDelayMs: 40 })
    const bridge = createProtonBridge({
      config: harness.config,
      vault: harness.vault,
    })
    let running = true
    const run = harness.sorter
      .apply(items, TIDY, () => undefined)
      .finally(() => (running = false))
    const state = await bridge.folderState("INBOX")
    expect(running).toBe(true)
    expect(state?.uidValidity).toBe("11")
    await run
  })

  it("is cut short by close, and the next call opens a new one", async () => {
    const { harness, items } = await mixed({ fetchDelayMs: 50 })
    const under = new Promise<void>((resolve) => {
      harness.mishaps = (command) => {
        if (command.startsWith("UID FETCH")) resolve()
        return undefined
      }
    })
    const run = harness.sorter.apply(items, ARCHIVE, () => undefined)
    const ended = expect(run).rejects.toBeInstanceOf(MailSortUnreachable)
    await under
    await harness.sorter.close()
    await ended
    expect(
      reasons(await harness.sorter.apply(items, ARCHIVE, () => undefined))
    ).toEqual(["done", "done", "done", "done"])
  }, 30_000)

  it("keeps what it read of a large mailbox over a pause", async () => {
    const { harness, items } = await mixed()
    const outcomes = await harness.sorter.apply(items, ARCHIVE, () => undefined)
    const archive = harness.fake.mailboxes.get("Archive")
    if (archive === undefined) throw new Error("no Archive")
    for (let n = 0; n < 1000; n += 1) put(archive, `Other-${n}`)
    harness.restart()
    const headers = () =>
      harness.fake.imapCommands.filter((sent) => sent.includes("HEADER.FIELDS"))
        .length
    // Four pages of others lie above these; the answer about them is lost.
    harness.mishaps = (command) =>
      command.startsWith("UID MOVE") ? "drop-before" : undefined
    const undo = () => harness.sorter.undo(toUndo(outcomes), ARCHIVE, noJournal)
    const start = headers()
    await expect(undo()).rejects.toBeInstanceOf(MailSortUnreachable)
    const first = headers() - start
    await harness.sorter.close()
    harness.mishaps = () => undefined
    expect(reasons(await undo())).toEqual(["done", "done", "done", "done"])
    expect(first).toBeGreaterThan(4)
    expect(headers() - start - first).toBeLessThan(4)
  })

  it("ends a call that takes too long", async () => {
    const { harness, items } = await mixed({ fetchDelayMs: 500 })
    const impatient = createProtonSorter({
      config: harness.config,
      vault: harness.vault,
      callLimitMs: 100,
    })
    await expect(
      impatient.apply(items, ARCHIVE, noJournal)
    ).rejects.toBeInstanceOf(MailSortUnreachable)
  })

  it("does not start without MOVE and UIDPLUS", async () => {
    const { harness, items } = await mixed({
      capabilities: ["IMAP4rev1", "MOVE"],
    })
    await expect(
      harness.sorter.apply(items, ARCHIVE, noJournal)
    ).rejects.toBeInstanceOf(MailSortRefused)
  })

  it("waits for the owner when Bridge refuses the password, asking it once", async () => {
    const { harness, items } = await mixed()
    await harness.vault.set(BRIDGE_PASSWORD_KEY, "old")
    for (let n = 0; n < 2; n += 1)
      await expect(
        harness.sorter.apply(items, ARCHIVE, noJournal)
      ).rejects.toBeInstanceOf(MailSortUnreachable)
    expect(
      harness.fake.imapCommands.filter((command) => command.startsWith("LOGIN"))
    ).toHaveLength(1)
  })
})

describe("a large inbox", () => {
  /** What Bridge is asked while `chunks` full chunks are cleared, and while they are put back. */
  async function work(chunks: number) {
    const size = chunks * PROTON_SORT_CHUNK
    const harness = await setup()
    const { fake, inbox } = harness
    const messages = Array.from({ length: size }, (_, n) =>
      put(inbox, idOf(n), { flags: n % 2 === 0 ? [] : [SEEN] })
    )
    const items = messages.map((message, n) => item(message, idOf(n)))
    const parts = Array.from({ length: chunks }, (_, n) =>
      items.slice(n * PROTON_SORT_CHUNK, (n + 1) * PROTON_SORT_CHUNK)
    )
    const asked = () => [fake.imapCommands.length, fake.fetched.count] as const
    const since = ([commands, fetched]: ReturnType<typeof asked>) => ({
      commands: fake.imapCommands.length - commands,
      fetched: fake.fetched.count - fetched,
    })

    const start = asked()
    const outcomes: SortOutcome[][] = []
    for (const part of parts)
      outcomes.push(await harness.sorter.apply(part, TIDY, () => undefined))
    expect(outcomes.flat().every((outcome) => outcome.done)).toBe(true)
    expect(inbox.messages).toEqual([])
    const applied = since(start)

    harness.restart()
    fake.news()
    const middle = asked()
    for (const part of outcomes) await driveBack(harness, part, TIDY)
    expect(inbox.messages).toHaveLength(size)
    expect(fake.mailboxes.get("Labels/Receipts")?.messages).toEqual([])
    expect(messages.filter(({ flags }) => flags.includes(SEEN))).toHaveLength(
      size / 2
    )
    return { applied, undone: since(middle) }
  }

  // The same bounds for both sizes: a step that read all of a mailbox again for every chunk would
  // go past them at the larger one.
  it.each([2, 4])(
    "is cleared and put back with a few reads per message: %i chunks",
    async (chunks) => {
      const { applied, undone } = await work(chunks)
      expect(applied.commands / chunks).toBeLessThanOrEqual(22)
      expect(undone.commands / chunks).toBeLessThanOrEqual(22)
      const size = chunks * PROTON_SORT_CHUNK
      expect(applied.fetched / size).toBeLessThanOrEqual(6)
      expect(undone.fetched / size).toBeLessThanOrEqual(8)
    },
    30_000
  )
})
