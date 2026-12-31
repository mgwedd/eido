import { afterEach, describe, expect, it } from "vitest"
import { REVIEWED_MANIFESTS, validateConnectorManifest } from "@eido/schemas"
import type { ConnectorManifest, MailSortChange } from "@eido/schemas"
import { configureGoogleDailyRequestLimit } from "./connector-quota"
import { createGmailSorter, GMAIL_SORT_CHUNK } from "./gmail-sorter"
import { MailSortNoLabel } from "./mail-sort/no-label"
import { MailSortRefused, MailSortUnreachable } from "./mail-sort/types"
import type { SortBefore, SortItem, SortOutcome } from "./mail-sort/types"
import { setup, signedPin } from "./test-fixtures"
import type { Setup } from "./test-fixtures"
import { InMemoryVault } from "./vault/vault"

const NEWS = "news@shop.example.com"
const ME = "/gmail/v1/users/me"
const ARCHIVE: MailSortChange = { to: "archive", read: false }
const TIDY: MailSortChange = { to: "archive", label: "Receipts", read: true }
const FILE: MailSortChange = {
  to: "folder",
  folder: "Trips",
  label: "Receipts",
  read: true,
}
const LABEL: MailSortChange = { to: "stay", label: "Receipts", read: true }

type Answer = Response | "drop-before" | "drop-after" | undefined

/** A Gmail account behind fetch, as its reference describes these four calls. */
class FakeGmail {
  readonly messages = new Map<string, { from: string; labels: Set<string> }>()
  readonly labels = [
    { id: "INBOX", name: "INBOX", type: "system" },
    { id: "TRASH", name: "TRASH", type: "system" },
    { id: "Label_1", name: "Receipts", type: "user" },
    { id: "Label_2", name: "Trips", type: "user" },
  ]
  readonly calls: string[] = []
  readonly bodies: unknown[] = []
  atOnce = { now: 0, peak: 0 }
  mishap: (call: string, n: number) => Answer = () => undefined

  put(id: string, labels: string[], from = `Shop <${NEWS}>`) {
    this.messages.set(id, { from, labels: new Set(labels) })
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const call = `${init?.method ?? "GET"} ${url.pathname}`
    this.calls.push(call)
    const mishap = this.mishap(call, this.calls.length)
    if (mishap instanceof Response) return mishap
    if (mishap === "drop-before") throw new TypeError("fetch failed")
    this.atOnce.now += 1
    this.atOnce.peak = Math.max(this.atOnce.peak, this.atOnce.now)
    await new Promise((resolve) => setImmediate(resolve))
    this.atOnce.now -= 1
    init?.signal?.throwIfAborted()
    const body: unknown =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined
    const answer = this.answer(call, body)
    if (mishap === "drop-after") throw new TypeError("terminated")
    return answer
  }

  private answer(call: string, body: unknown): Response {
    if (call === `GET ${ME}/labels`)
      return Response.json({ labels: this.labels })
    const read = /^GET .*\/messages\/([^/]+)$/.exec(call)?.[1]
    if (read !== undefined) {
      const message = this.messages.get(read)
      return message === undefined
        ? Response.json({}, { status: 404 })
        : Response.json({
            id: read,
            ...(message.labels.size === 0
              ? {}
              : { labelIds: [...message.labels] }),
            payload: { headers: [{ name: "From", value: message.from }] },
          })
    }
    this.bodies.push(body)
    if (call === `POST ${ME}/labels`) {
      const name = String(Reflect.get(Object(body), "name"))
      if (
        this.labels.some(
          (label) => label.name.toLowerCase() === name.toLowerCase()
        )
      )
        return Response.json({}, { status: 409 })
      if (name.length > 50) return Response.json({}, { status: 400 })
      const label = { id: `Label_${this.labels.length}x`, name, type: "user" }
      this.labels.push(label)
      return Response.json(label)
    }
    if (call === `POST ${ME}/messages/batchModify`) {
      const list = (key: string): string[] => {
        const value: unknown = Reflect.get(Object(body), key)
        return Array.isArray(value) ? value.map(String) : []
      }
      const ids = new Set(this.labels.map((label) => label.id))
      const [add, remove] = [list("addLabelIds"), list("removeLabelIds")]
      if ([...add, ...remove].some((id) => /^Label/.test(id) && !ids.has(id)))
        return Response.json({}, { status: 400 })
      for (const id of list("ids")) {
        const labels = this.messages.get(id)?.labels
        for (const label of add) labels?.add(label)
        for (const label of remove) labels?.delete(label)
      }
      return new Response(null, { status: 204 })
    }
    throw new Error(`unexpected call ${call}`)
  }
}

function manifest(): ConnectorManifest {
  const checked = validateConnectorManifest(
    structuredClone(REVIEWED_MANIFESTS["gmail"])
  )
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

const open: { setup: Setup; gmail: FakeGmail }[] = []
afterEach(() => {
  for (const { setup: gate, gmail } of open.splice(0)) {
    gate.cleanup()
    // Whatever a test does, nothing goes to Trash or Spam and nothing is deleted.
    expect(JSON.stringify(gmail.bodies)).not.toMatch(/TRASH|SPAM/)
    expect(gmail.calls.join("\n")).not.toMatch(/DELETE|batchDelete|trash/)
  }
})

async function account(pinned = manifest()) {
  const gate = setup([])
  signedPin(gate.db, pinned)
  const gmail = new FakeGmail()
  open.push({ setup: gate, gmail })
  const vault = new InMemoryVault()
  await vault.set(
    { connector: "gmail", kind: "access_token", client: "write" },
    "token-for-tests"
  )
  const clock = { now: new Date(2026, 11, 1, 12).getTime() }
  const make = () =>
    createGmailSorter({
      db: gate.db,
      vault,
      fetch: gmail.fetch,
      now: () => clock.now,
      random: () => 0,
    })
  return { gate, gmail, vault, clock, make, sorter: make() }
}

const item = (id: string, from = NEWS): SortItem => ({ id, from })
const reasons = (outcomes: readonly SortOutcome[]) =>
  outcomes.map((outcome) => (outcome.done ? "done" : outcome.reason))
const labelsOf = (gmail: FakeGmail) =>
  Object.fromEntries(
    [...gmail.messages].map(([id, { labels }]) => [id, [...labels].sort()])
  )
const noJournal = () => {
  throw new Error("nothing should be about to change")
}

/** One message of every starting state that undo has to tell apart. */
function mixed(gmail: FakeGmail): SortItem[] {
  gmail.put("a", ["INBOX", "UNREAD", "CATEGORY_UPDATES"])
  gmail.put("b", ["INBOX"])
  gmail.put("c", ["INBOX", "UNREAD", "Label_1"])
  gmail.put("d", ["INBOX", "Label_1", "Label_2"])
  return ["a", "b", "c", "d"].map((id) => item(id))
}

const undoItems = (outcomes: readonly SortOutcome[]) =>
  outcomes.flatMap((outcome) =>
    outcome.done ? [{ id: outcome.id, from: NEWS, before: outcome.before }] : []
  )

describe("what a change does", () => {
  it("makes the whole change of a message in one call, after one journal", async () => {
    const { gmail, sorter } = await account()
    const items = mixed(gmail)
    const journalled: [string, SortBefore][] = []
    const outcomes = await sorter.apply(items, FILE, (before) => {
      expect(gmail.bodies).toEqual([])
      journalled.push(...before)
    })
    const expected: [string, SortBefore][] = [
      ["a", { unread: true, labelled: true, left: true, filed: true }],
      ["b", { unread: false, labelled: true, left: true, filed: true }],
      ["c", { unread: true, labelled: false, left: true, filed: true }],
      ["d", { unread: false, labelled: false, left: true, filed: false }],
    ]
    expect(journalled).toEqual(expected)
    expect(outcomes).toEqual(
      expected.map(([id, before]) => ({ id, done: true, before }))
    )
    expect(labelsOf(gmail)).toEqual({
      a: ["CATEGORY_UPDATES", "Label_1", "Label_2"],
      b: ["Label_1", "Label_2"],
      c: ["Label_1", "Label_2"],
      d: ["Label_1", "Label_2"],
    })
  })

  it("asks for messages with the same change together", async () => {
    const { gmail, sorter } = await account()
    const items = Array.from({ length: GMAIL_SORT_CHUNK }, (_, n) => {
      gmail.put(`m${n}`, ["INBOX", ...(n % 2 === 0 ? ["UNREAD"] : [])])
      return item(`m${n}`)
    })
    expect(sorter.chunk).toBe(GMAIL_SORT_CHUNK)
    const outcomes = await sorter.apply(items, TIDY, () => undefined)
    expect(outcomes.every((outcome) => outcome.done)).toBe(true)
    expect(outcomes.map(({ id }) => id)).toEqual(items.map(({ id }) => id))
    expect(gmail.bodies).toEqual([
      {
        ids: items.filter((_, n) => n % 2 === 0).map(({ id }) => id),
        addLabelIds: ["Label_1"],
        removeLabelIds: ["INBOX", "UNREAD"],
      },
      {
        ids: items.filter((_, n) => n % 2 === 1).map(({ id }) => id),
        addLabelIds: ["Label_1"],
        removeLabelIds: ["INBOX"],
      },
    ])
    expect(gmail.atOnce.peak).toBeGreaterThan(1)
    expect(gmail.atOnce.peak).toBeLessThanOrEqual(8)
    await expect(
      sorter.apply([...items, item("x")], TIDY, noJournal)
    ).rejects.toThrow(RangeError)
  })

  it("changes nothing when the journal cannot be written, and none is needed for nothing", async () => {
    const { gmail, sorter } = await account()
    const items = mixed(gmail)
    const full = new Error("disk full")
    await expect(
      sorter.apply(items, TIDY, () => {
        throw full
      })
    ).rejects.toBe(full)
    expect(gmail.bodies).toEqual([])
    expect(reasons(await sorter.apply([item("d")], LABEL, noJournal))).toEqual([
      "done",
    ])
  })
})

describe("which messages it touches", () => {
  it.each<[string, string[], string | undefined, string]>([
    ["archived since", ["UNREAD"], undefined, "moved"],
    ["put in Trash", ["TRASH", "INBOX"], undefined, "moved"],
    ["called spam", ["SPAM", "INBOX"], undefined, "moved"],
    ["starred since", ["INBOX", "STARRED"], undefined, "starred"],
    [
      "from another sender under the approved name",
      ["INBOX"],
      `"${NEWS}" <someone@elsewhere.example.net>`,
      "sender_changed",
    ],
    ["with no sender", ["INBOX"], "", "sender_changed"],
    [
      "from two, the approved one second",
      ["INBOX"],
      `boss@work.example.com, ${NEWS}`,
      "sender_changed",
    ],
    [
      "from two, the approved one first",
      ["INBOX"],
      `News@Shop.example.com, boss@work.example.com`,
      "done",
    ],
    ["from a group", ["INBOX"], `Shops: ${NEWS};`, "done"],
    [
      "with a name in other letters",
      ["INBOX"],
      `=?utf-8?q?J=C3=BCrgen=2C_=3Cx=40y=2Eexample=3E?= <${NEWS}>`,
      "done",
    ],
  ])("a message %s", async (_, labels, from, expected) => {
    const { gmail, sorter } = await account()
    gmail.put("a", labels, from)
    expect(
      reasons(await sorter.apply([item("a")], ARCHIVE, () => undefined))
    ).toEqual([expected])
    if (expected !== "done")
      expect(labelsOf(gmail)["a"]).toEqual([...labels].sort())
  })

  it("a message that is gone, or was starred on the list", async () => {
    const { gmail, sorter } = await account()
    gmail.put("b", ["INBOX", "STARRED"])
    expect(
      reasons(
        await sorter.apply(
          [item("a"), { ...item("b"), starred: true }],
          ARCHIVE,
          () => undefined
        )
      )
    ).toEqual(["gone", "done"])
  })
})

describe("labels", () => {
  it("makes what is missing once, and finds one whatever its capitals", async () => {
    const { gmail, sorter } = await account()
    const change: MailSortChange = {
      to: "folder",
      folder: "Été",
      label: "RECEIPTS",
      read: false,
    }
    await sorter.prepare(change)
    await sorter.prepare(change)
    expect(gmail.bodies).toEqual([
      {
        name: "Été",
        labelListVisibility: "labelShow",
        messageListVisibility: "show",
      },
    ])
    gmail.put("a", ["INBOX"])
    await sorter.apply([item("a")], change, () => undefined)
    expect(labelsOf(gmail)["a"]).toEqual(["Label_1", "Label_4x"])
  })

  it("makes one label when the label and the folder have the same name", async () => {
    const { gmail, sorter } = await account()
    await sorter.prepare({
      to: "folder",
      folder: "News",
      label: "news",
      read: false,
    })
    expect(gmail.labels.map((label) => label.name)).toContain("news")
    expect(gmail.bodies).toHaveLength(1)
  })

  it.each([
    ["has a name of Gmail's own", "Trash"],
    ["is too long for Gmail", "x".repeat(60)],
  ])(
    "says so when a label could not be made because it %s",
    async (_, name) => {
      const { gmail, sorter } = await account()
      const items = mixed(gmail)
      const change: MailSortChange = { to: "stay", label: name, read: false }
      const error: unknown = await sorter
        .prepare(change)
        .catch((reason: unknown) => reason)
      expect(error).toBeInstanceOf(MailSortNoLabel)
      expect(error).toMatchObject({ what: "label", label: name })
      await expect(
        sorter.apply(items, change, noJournal)
      ).rejects.toBeInstanceOf(MailSortNoLabel)
    }
  )

  it("finds the label a cut-off prepare made", async () => {
    const { gmail, sorter } = await account()
    const change: MailSortChange = { to: "stay", label: "News", read: false }
    gmail.mishap = (call) =>
      call === `POST ${ME}/labels` ? "drop-after" : undefined
    await expect(sorter.prepare(change)).rejects.toBeInstanceOf(
      MailSortUnreachable
    )
    await sorter.prepare(change)
    expect(gmail.bodies).toHaveLength(1)
  })

  it("looks a label up again when Gmail no longer knows it", async () => {
    const { gmail, sorter } = await account()
    const items = mixed(gmail)
    await sorter.apply(items.slice(0, 1), LABEL, () => undefined)
    // The owner deleted the label and made it anew.
    gmail.labels.splice(2, 1, { id: "Label_9", name: "Receipts", type: "user" })
    await expect(
      sorter.apply(items.slice(1, 2), LABEL, () => undefined)
    ).rejects.toBeInstanceOf(MailSortRefused)
    await sorter.apply(items.slice(1, 2), LABEL, () => undefined)
    expect(labelsOf(gmail)["b"]).toEqual(["INBOX", "Label_9"])
  })
})

describe("undo", () => {
  it.each<[string, MailSortChange]>([
    ["archive", ARCHIVE],
    ["archive, label and read", TIDY],
    ["folder, label and read", FILE],
    ["label and read, staying in the inbox", LABEL],
  ])("puts everything back after: %s", async (_, change) => {
    const { gmail, sorter, make } = await account()
    const items = mixed(gmail)
    const before = labelsOf(gmail)
    const outcomes = await sorter.apply(items, change, () => undefined)
    expect(labelsOf(gmail)).not.toEqual(before)
    const again = make()
    for (let n = 0; n < 2; n += 1) {
      const undone = await again.undo(undoItems(outcomes), change, noJournal)
      expect(reasons(undone)).toEqual(["done", "done", "done", "done"])
      expect(labelsOf(gmail)).toEqual(before)
    }
  })

  it("leaves what the owner moved since, and one that is gone", async () => {
    const { gmail, sorter } = await account()
    const items = mixed(gmail)
    const outcomes = await sorter.apply(items, FILE, () => undefined)
    gmail.put("a", ["TRASH", "Label_2"])
    gmail.put("b", ["Label_7"])
    gmail.messages.delete("c")
    const after = labelsOf(gmail)
    expect(
      reasons(await sorter.undo(undoItems(outcomes), FILE, noJournal))
    ).toEqual(["moved", "moved", "gone", "done"])
    expect(labelsOf(gmail)).toEqual({
      ...after,
      d: ["INBOX", "Label_1", "Label_2"],
    })
  })

  it("leaves a message that only got a label when the owner archived it since", async () => {
    const { gmail, sorter } = await account()
    const outcomes = await sorter.apply(
      mixed(gmail).slice(0, 1),
      LABEL,
      () => undefined
    )
    gmail.messages.get("a")?.labels.delete("INBOX")
    expect(
      reasons(await sorter.undo(undoItems(outcomes), LABEL, noJournal))
    ).toEqual(["moved"])
  })

  it("keeps the folder's label when nothing says that eido added it", async () => {
    const { gmail, sorter } = await account()
    gmail.put("a", ["Label_2"])
    await sorter.undo(
      [
        {
          id: "a",
          from: NEWS,
          before: { unread: false, labelled: false, left: true },
        },
      ],
      { to: "folder", folder: "Trips", read: false },
      noJournal
    )
    expect(labelsOf(gmail)["a"]).toEqual(["INBOX", "Label_2"])
  })

  it("puts a message back when the owner deleted the label, and checks the sender", async () => {
    const { gmail, sorter } = await account()
    const items = mixed(gmail).slice(0, 2)
    const outcomes = await sorter.apply(items, FILE, () => undefined)
    gmail.labels.splice(2, 2)
    for (const { labels } of gmail.messages.values()) {
      labels.delete("Label_1")
      labels.delete("Label_2")
    }
    gmail.put("b", [], "other@example.com")
    await sorter.close()
    expect(
      reasons(await sorter.undo(undoItems(outcomes), FILE, noJournal))
    ).toEqual(["done", "sender_changed"])
    expect(labelsOf(gmail)["a"]).toEqual([
      "CATEGORY_UPDATES",
      "INBOX",
      "UNREAD",
    ])
  })
})

describe("a connection that breaks", () => {
  it.each<[string, MailSortChange]>([
    ["archive", ARCHIVE],
    ["folder, label and read", FILE],
    ["label and read", LABEL],
  ])("ends the same at any point of: %s", async (_, change) => {
    const run = async (cut: Answer, at: number) => {
      const { gmail, make } = await account()
      let sorter = make()
      const items = mixed(gmail)
      gmail.mishap = (_call, n) => (n === at ? cut : undefined)
      const journalled = new Map<string, SortBefore>()
      const attempt = async (): Promise<SortOutcome[]> => {
        try {
          return await sorter.apply(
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
          expect(error).toBeInstanceOf(MailSortUnreachable)
          sorter = make()
          return attempt()
        }
      }
      const outcomes = await attempt()
      const after = labelsOf(gmail)
      const back = await sorter
        .undo(undoItems(outcomes), change, noJournal)
        .catch(() => make().undo(undoItems(outcomes), change, noJournal))
      return {
        outcomes,
        after,
        back,
        end: labelsOf(gmail),
        calls: gmail.calls,
      }
    }
    const { calls, ...calm } = await run(undefined, 0)
    for (const [index, call] of calls.entries())
      for (const cut of ["drop-before", "drop-after"] as const) {
        // Gmail does nothing for a read, so before and after its answer are the same.
        if (cut === "drop-after" && !call.startsWith("POST")) continue
        expect(
          await run(cut, index + 1),
          `${cut} ${String(index + 1)}: ${call}`
        ).toMatchObject(calm)
      }
  })

  it("tells its own finished change from an owner's", async () => {
    const { gmail, sorter } = await account()
    const claimed: SortBefore = { unread: true, labelled: true, left: true }
    gmail.put("a", ["Label_1"])
    gmail.put("b", [])
    gmail.put("c", ["Label_1", "UNREAD"])
    gmail.put("d", ["INBOX", "UNREAD", "STARRED"])
    gmail.put("e", ["INBOX", "STARRED"])
    const items = ["a", "b", "c", "d", "e"].map((id) => ({
      ...item(id),
      claimed,
    }))
    expect(reasons(await sorter.apply(items, TIDY, () => undefined))).toEqual([
      "done",
      "moved",
      "moved",
      "starred",
      "done",
    ])
  })
})

describe("Gmail saying no", () => {
  const limit = (headers: Record<string, string> = {}) =>
    new Response(
      JSON.stringify({
        error: { errors: [{ reason: "userRateLimitExceeded" }] },
      }),
      { status: 403, headers }
    )

  it.each<[string, () => Response, number]>([
    [
      "429 with a delay",
      () => new Response("", { status: 429, headers: { "retry-after": "90" } }),
      90_000,
    ],
    ["403 for the rate", () => limit({ "retry-after": "120" }), 120_000],
  ])("waits as long as asked: %s", async (_, answer, retryAfterMs) => {
    const { gmail, sorter } = await account()
    const items = mixed(gmail)
    gmail.mishap = (call) => (call.startsWith("POST") ? answer() : undefined)
    const error: unknown = await sorter
      .apply(items, ARCHIVE, () => undefined)
      .catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(MailSortUnreachable)
    expect(error).toMatchObject({ retryAfterMs })
  })

  it.each([
    [400, MailSortRefused],
    [403, MailSortRefused],
    [401, MailSortUnreachable],
    [500, MailSortUnreachable],
    [503, MailSortUnreachable],
  ])("takes %i for %o", async (status, kind) => {
    const { gmail, sorter } = await account()
    const items = mixed(gmail)
    gmail.mishap = (call) =>
      call.startsWith("POST") ? new Response("{}", { status }) : undefined
    await expect(
      sorter.apply(items, ARCHIVE, () => undefined)
    ).rejects.toBeInstanceOf(kind)
  })

  it.each([
    ["not JSON", "<html>"],
    ["about another message", '{"id":"z","labelIds":["INBOX"]}'],
    ["with labels that are none", '{"id":"a","labelIds":[1]}'],
  ])("does not act on an answer that is %s", async (_, text) => {
    const { gmail, sorter } = await account()
    gmail.mishap = (call) =>
      call.includes("/messages/a") ? new Response(text) : undefined
    await expect(
      sorter.apply([item("a")], ARCHIVE, noJournal)
    ).rejects.toBeInstanceOf(MailSortUnreachable)
  })

  it("stops reading at the first failure", async () => {
    const { gmail, sorter } = await account()
    const items = Array.from({ length: 100 }, (_, n) => item(`m${n}`))
    for (const { id } of items) gmail.put(id, ["INBOX"])
    gmail.mishap = (call) =>
      call.endsWith("/m4") ? new Response("", { status: 500 }) : undefined
    await expect(
      sorter.apply(items, ARCHIVE, noJournal)
    ).rejects.toBeInstanceOf(MailSortUnreachable)
    await new Promise((resolve) => setTimeout(resolve, 50))
    // The first, then eight at a time: what was under way ends and no more is asked.
    expect(gmail.calls.length).toBeLessThan(20)
  })

  it("does not act on a label list it cannot read", async () => {
    const { gmail, sorter } = await account()
    gmail.mishap = () => Response.json([])
    await expect(sorter.prepare(LABEL)).rejects.toBeInstanceOf(
      MailSortUnreachable
    )
  })

  it("refuses under a setup the owner approved before sorting existed", async () => {
    const old = manifest()
    old.operations = old.operations.filter((op) => op.name !== "sort")
    const { gmail, sorter } = await account(old)
    const items = mixed(gmail)
    await expect(
      sorter.apply(items, ARCHIVE, noJournal)
    ).rejects.toBeInstanceOf(MailSortRefused)
    await expect(
      sorter.undo(
        [
          {
            id: "a",
            from: NEWS,
            before: { unread: false, labelled: false, left: true },
          },
        ],
        ARCHIVE,
        noJournal
      )
    ).rejects.toBeInstanceOf(MailSortRefused)
    expect(gmail.calls).toEqual([])
  })
})

describe("the daily budget", () => {
  const HOURS = 3_600_000

  it("keeps a fifth of the day's requests for sync", async () => {
    const { gate, gmail, clock, sorter } = await account()
    configureGoogleDailyRequestLimit(gate.db, 20)
    const items = Array.from({ length: 24 }, (_, n) => {
      gmail.put(`m${n}`, ["INBOX"])
      return item(`m${n}`)
    })
    await sorter.apply(items.slice(0, 8), ARCHIVE, () => undefined)
    const error: unknown = await sorter
      .apply(items.slice(8, 16), ARCHIVE, noJournal)
      .catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(MailSortUnreachable)
    expect(error).toMatchObject({ retryAfterMs: 12 * HOURS })
    expect(gmail.calls).toHaveLength(9)
    clock.now += 13 * HOURS
    expect(
      reasons(await sorter.apply(items.slice(8, 16), ARCHIVE, () => undefined))
    ).toEqual(Array.from({ length: 8 }, () => "done"))
  })

  it("lets undo have the rest, and waits for the next day at the limit itself", async () => {
    const { gate, gmail, sorter } = await account()
    configureGoogleDailyRequestLimit(gate.db, 12)
    const items = mixed(gmail)
    const outcomes = await sorter.apply(items, ARCHIVE, () => undefined)
    expect(
      reasons(await sorter.undo(undoItems(outcomes), ARCHIVE, noJournal))
    ).toEqual(["done", "done", "done", "done"])
    const error: unknown = await sorter
      .undo(undoItems(outcomes), ARCHIVE, noJournal)
      .catch((reason: unknown) => reason)
    expect(error).toMatchObject({
      name: "MailSortUnreachable",
      retryAfterMs: 12 * HOURS,
    })
  })
})

describe("close", () => {
  it("cuts a running call short, and the next one works", async () => {
    const { gmail, sorter } = await account()
    const items = mixed(gmail)
    let ask = () => new Response("", { status: 429 })
    gmail.mishap = (call) => (call.startsWith("POST") ? ask() : undefined)
    // The pause Gmail asked for is waited out in place; close ends it.
    ask = () =>
      new Response("", { status: 429, headers: { "retry-after": "25" } })
    const run = expect(
      sorter.apply(items, ARCHIVE, () => undefined)
    ).rejects.toBeInstanceOf(MailSortUnreachable)
    await new Promise((resolve) => setTimeout(resolve, 100))
    await sorter.close()
    await run
    gmail.mishap = () => undefined
    expect(
      reasons(await sorter.apply(items, ARCHIVE, () => undefined))
    ).toEqual(["done", "done", "done", "done"])
  })
})
