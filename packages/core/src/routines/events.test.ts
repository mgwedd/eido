import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { GateRoutine } from "@eido/schemas"
import { sha } from "../context/context.test-support"
import { MIGRATIONS, openIndex } from "../index/schema"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import {
  billEvents,
  createMailReader,
  mailEvents,
  nextBill,
  soonestBill,
  takeTurns,
} from "./events"
import type { RoutineEvent } from "./events"
import {
  DAILY,
  EMAIL,
  EVE,
  OWNER,
  ROWAN,
  SINCE,
  TODO,
  fakeRoutineGate,
  inForce,
  owe,
  receive,
  routine,
  runsOf,
  scheduled,
  send,
} from "./routines.test-support"
import type { FakeRoutineGate, Letter } from "./routines.test-support"
import { insertRun, readWatch, writeWatch } from "./store"

let db: DatabaseSync
let entityId: string
let gate: FakeRoutineGate

const HILL = { name: "Rowan Hill", match: ["hill.example"] }
const FROM_ROWAN: GateRoutine["when"] = {
  type: "mail",
  answers: false,
  people: HILL,
}
const ANSWERS: GateRoutine["when"] = { type: "mail", answers: true }

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  const fixture = await ledgerFixture()
  ;({ db } = fixture)
  entityId = fixture.property.id
  gate = fakeRoutineGate(inForce(routine({ when: FROM_ROWAN, steps: [TODO] })))
  // The mailbox was read long before.
  receive(db, entityId, "2026-12-01T08:00:00.000Z", {
    id: "first",
    from: "news@lake.example",
    date: "2026-11-30T08:00:00.000Z",
  })
})
afterEach(() => {
  vi.useRealTimers()
})

const NOON = "2027-01-10T17:00:00.000Z"
const arrives = (spec: Partial<Letter> & { id: string }, at = NOON) =>
  receive(db, entityId, at, { date: "2027-01-10T16:58:00.000Z", ...spec })
const slots = () => gate.proposals.map(({ slot }) => slot)

/** One tick, a minute after noon on January 10. */
async function tick(): Promise<void> {
  const h = scheduled(db, gate, "2027-01-10T17:01:00.000Z")
  await h.settled()
  h.s.stop()
  expect(h.errors).toEqual([])
}

describe("mail that arrives", () => {
  test("starts a run for each mail once, about its conversation", async () => {
    arrives({ id: "m1", threadId: "t1" })
    arrives({ id: "m2", threadId: "t1", from: `Rowan <${ROWAN}>` })
    arrives({ id: "m3", threadId: "t2", from: "office@mail.hill.example" })
    arrives({ id: "m4", threadId: "t1", from: "office@mail.hill.example" })
    await tick()
    await tick()
    expect(slots()).toEqual([
      `mail:${sha("m1")}`,
      `mail:${sha("m2")}`,
      `mail:${sha("m3")}`,
      `mail:${sha("m4")}`,
    ])
    const [one, two, three, four] = gate.proposals.map(({ subject }) => subject)
    expect(one).toMatch(/^thread:[0-9a-f]{64}$/)
    expect(two).toBe(one)
    // Another thread, and somebody else in the first one.
    expect(new Set([one, three, four]).size).toBe(3)
    expect(gate.asked).toBe(4)
  })

  test("invariant: mail from anyone else, or while the routine is paused, starts none", async () => {
    arrives({ id: "m1", from: "rowan@nothill.example" })
    arrives({ id: "m2", from: "ada@lake.example", to: [OWNER, ROWAN] })
    await tick()
    gate.routines = [
      inForce(routine({ when: FROM_ROWAN, steps: [TODO], on: false })),
    ]
    arrives({ id: "m3" })
    await tick()
    expect(slots()).toEqual([])
  })

  test("an answer to a mail of the owner counts, whichever header names it", async () => {
    gate.routines = [inForce(routine({ when: ANSWERS, steps: [TODO] }))]
    send(db, entityId, "2027-01-10T15:00:00.000Z", {
      id: "mine",
      to: ["Ada <Ada@lake.example>", ROWAN],
      date: "2027-01-10T14:00:00.000Z",
    })
    const mine = "<mine@example.invalid>"
    arrives({ id: "m1", from: "ada@lake.example", inReplyTo: mine })
    arrives({
      id: "m2",
      from: "bo@lake.example",
      references: [mine, "<other@example.invalid>"],
    })
    arrives({ id: "m3", inReplyTo: "mine@example.invalid" })
    arrives({ id: "m4", inReplyTo: "<other@example.invalid>" })
    arrives({ id: "away", inReplyTo: mine, autoSubmitted: "auto-replied" })
    await tick()
    expect(slots()).toEqual(["m1", "m2", "m3"].map((id) => `mail:${sha(id)}`))
  })

  test("an answer counts only from who that mail went to, or a colleague of theirs", async () => {
    gate.routines = [inForce(routine({ when: ANSWERS, steps: [TODO] }))]
    send(db, entityId, "2027-01-10T15:00:00.000Z", {
      id: "mine",
      from: "me@shore.example",
      to: [
        ROWAN,
        "ada@gmail.com",
        "bo@agency.co.uk",
        "cy@co.uk",
        OWNER,
        "undisclosed-recipients:;",
      ],
      date: "2027-01-10T14:00:00.000Z",
    })
    const answer = (from: string) =>
      arrives({ id: from, from, inReplyTo: "<mine@example.invalid>" })
    const yes = [
      ROWAN,
      "office@hill.example",
      "ada@gmail.com",
      "di@agency.co.uk",
      "cy@co.uk",
    ]
    const no = [
      EVE,
      "eve@gmail.com",
      "eve@co.uk",
      "eve@other.co.uk",
      "eve@mail.hill.example",
      // A colleague of the owner, who the mail only went to as a copy.
      `eve@${OWNER.split("@")[1] ?? ""}`,
    ]
    for (const from of [...no, ...yes]) answer(from)
    await tick()
    expect(slots()).toEqual(yes.map((from) => `mail:${sha(from)}`))
  })

  test("200 answers from as many addresses of one company hold up none of another", async () => {
    gate.routines = [inForce(routine({ when: ANSWERS, steps: [TODO] }))]
    send(db, entityId, "2027-01-10T15:00:00.000Z", {
      id: "mine",
      to: [ROWAN, "ada@lake.example"],
      date: "2027-01-10T14:00:00.000Z",
    })
    const inReplyTo = "<mine@example.invalid>"
    for (let n = 0; n < 200; n += 1)
      arrives({
        id: `h${String(n)}`,
        from: `desk${String(n)}@hill.example`,
        inReplyTo,
      })
    arrives({ id: "ada", from: "ada@lake.example", inReplyTo })
    await tick()
    expect(slots()).toHaveLength(6)
    expect(slots()).toContain(`mail:${sha("ada")}`)
  })

  test("an answer counts when the owner wrote to a domain in another script", async () => {
    gate.routines = [inForce(routine({ when: ANSWERS, steps: [TODO] }))]
    send(db, entityId, "2027-01-10T15:00:00.000Z", {
      id: "mine",
      to: ["Ada <Ada@hügel.example>"],
      date: "2027-01-10T14:00:00.000Z",
    })
    arrives({
      id: "m1",
      from: "ada@xn--hgel-0ra.example",
      inReplyTo: "<mine@example.invalid>",
    })
    await tick()
    expect(slots()).toEqual([`mail:${sha("m1")}`])
  })

  test("an answer is still found when the mail it answers is read from the sent folder later", async () => {
    gate.routines = [
      inForce(routine({ when: { ...ANSWERS, people: HILL }, steps: [TODO] })),
    ]
    arrives({ id: "m1", inReplyTo: "<mine@example.invalid>" })
    await tick()
    expect(slots()).toEqual([])
    send(db, entityId, NOON, { id: "mine", date: "2027-01-10T14:00:00.000Z" })
    await tick()
    expect(slots()).toEqual([`mail:${sha("m1")}`])
  })

  test("is looked through once a day has passed, and new mail is found after that", async () => {
    arrives({ id: "m1" })
    const h = scheduled(db, gate, "2027-01-10T17:01:00.000Z")
    await h.settled()
    await h.at("2027-01-12T17:00:00.000Z")
    const scanned = () =>
      Number(db.prepare("SELECT scanned FROM routine_watch").get()?.["scanned"])
    expect(scanned()).toBe(
      Number(db.prepare("SELECT max(rowid) AS n FROM documents").get()?.["n"])
    )
    arrives(
      { id: "m2", date: "2027-01-12T17:00:00.000Z" },
      "2027-01-12T17:00:30.000Z"
    )
    await h.at("2027-01-12T17:01:00.000Z")
    expect(slots()).toEqual([`mail:${sha("m1")}`, `mail:${sha("m2")}`])
  })

  test("read from two mailboxes starts one run, together or days apart", async () => {
    const copy = (id: string, of: string, at?: string) =>
      arrives(
        {
          id,
          messageId: `${of}@example.invalid`,
          source: "proton",
          mailbox: "owner@example.org",
        },
        at
      )
    receive(db, entityId, "2026-12-02T08:00:00.000Z", {
      id: "first-proton",
      source: "proton",
      mailbox: "owner@example.org",
      date: "2026-12-01T08:00:00.000Z",
    })
    arrives({ id: "m1" })
    copy("m1-copy", "m1")
    await tick()
    expect(slots()).toEqual([`mail:${sha("m1")}`])
    copy("m1-late", "m1", "2027-01-13T17:00:00.000Z")
    const h = scheduled(db, gate, "2027-01-13T17:01:00.000Z")
    await h.settled()
    await h.at("2027-01-15T17:01:00.000Z")
    expect(slots()).toEqual([`mail:${sha("m1")}`])
  })

  test("invariant: another mail with the same Message-ID does not hold a mail back", async () => {
    const messageId = "<m1@example.invalid>"
    arrives({ id: "taken", from: "eve@hill.example", messageId })
    arrives({ id: "claimed", messageId, vouched: false })
    arrives({ id: "m1", messageId })
    await tick()
    expect(slots()).toEqual([`mail:${sha("taken")}`, `mail:${sha("m1")}`])
  })

  test("without a Message-ID each counts for itself", async () => {
    arrives({ id: "m1", messageId: "" })
    arrives({ id: "m2", messageId: "" })
    await tick()
    expect(slots()).toEqual([`mail:${sha("m1")}`, `mail:${sha("m2")}`])
  })

  test("runs 20 times a day, tells once that it was more, and starts again the next day", async () => {
    const desks = Array.from(
      { length: 6 },
      (_, n) => `hill${String(n)}.example`
    )
    const people = { name: "The street", match: ["hill.example", ...desks] }
    gate.routines = [
      inForce(routine({ when: { ...FROM_ROWAN, people }, steps: [TODO] })),
    ]
    const day = (from: number, to: number) => {
      for (let n = from; n <= to; n += 1)
        arrives({
          id: `m${String(n)}`,
          from: `desk@hill${String(n % 6)}.example`,
        })
    }
    day(1, 22)
    await tick()
    expect(gate.proposals).toHaveLength(20)
    day(23, 24)
    await tick()
    expect(gate.proposals).toHaveLength(20)
    expect(gate.alerts).toEqual([
      { routineId: "rent-note", slot: `mail:${sha("m21")}`, about: "more" },
    ])
    // Nothing is written down for the ones too many: they wait for the next day.
    expect(runsOf(db)[0]?.slot).toBe(`mail:${sha("m20")}`)
    const h = scheduled(db, gate, "2027-01-11T17:02:00.000Z")
    await h.settled()
    expect(slots().slice(20)).toEqual(
      ["m21", "m22", "m23", "m24"].map((id) => `mail:${sha(id)}`)
    )
    arrives(
      { id: "next", date: "2027-01-11T17:02:00.000Z" },
      "2027-01-11T17:02:30.000Z"
    )
    await h.at("2027-01-11T17:03:00.000Z")
    expect(gate.proposals).toHaveLength(25)
    expect(gate.alerts).toHaveLength(1)
  })

  test("ends a routine after so many runs, also when more arrive at once", async () => {
    gate.routines = [
      inForce(
        routine({
          when: FROM_ROWAN,
          steps: [TODO],
          ends: { type: "runs", runs: 2 },
        })
      ),
    ]
    for (const id of ["m1", "m2", "m3"]) arrives({ id })
    await tick()
    await tick()
    expect(gate.proposals).toHaveLength(2)
    expect(runsOf(db)).toHaveLength(2)
  })
})

describe("whose turn it is", () => {
  /** The events that get a run, each written as its sender and a number: `a1` is the first of `a`. */
  const turns = (waiting: string[], today: string[] = []) =>
    takeTurns(
      waiting.map((slot): RoutineEvent => ({
        slot,
        at: new Date(NOON),
        ...(slot.startsWith("-") ? {} : { sender: slot.charAt(0) }),
      })),
      today.map((sender) => (sender === "-" ? {} : { sender }))
    ).map(({ slot }) => slot)
  const many = (sender: string, count: number) =>
    Array.from({ length: count }, (_, n) => `${sender}${String(n + 1)}`)
  const ran = (sender: string, count: number) =>
    Array.from({ length: count }, () => sender)

  test("one sender has five a day, the first to come before the others", () => {
    expect(turns(many("a", 9))).toEqual(many("a", 5))
    expect(turns(many("a", 9), ran("a", 3))).toEqual(["a1", "a2"])
    expect(turns(many("a", 9), ran("a", 5))).toEqual([])
  })

  test("there are twenty a day, and what has no sender counts among them", () => {
    expect(turns(many("-", 30))).toEqual(many("-", 20))
    expect(turns(many("-", 9), [...ran("-", 13), ...ran("a", 5)])).toEqual([
      "-1",
      "-2",
    ])
    expect(turns(["a1"], ran("-", 21))).toEqual([])
  })

  test("whoever had the fewest goes first when not all can", () => {
    const today = [...ran("a", 4), ...ran("b", 2), ...ran("-", 13)]
    expect(turns(["a1", "b1", "b2", "c1"], today)).toEqual(["c1"])
    expect(turns(["a1", "b1", "b2"], today)).toEqual(["b1"])
    expect(
      turns([...many("a", 5), ...many("b", 5), "c1"], ran("-", 15))
    ).toEqual(["a1", "a2", "b1", "b2", "c1"])
  })

  /** The same with whole addresses, each named by its place. */
  const turnsOf = (
    senders: (string | undefined)[],
    { today = [], room }: { today?: string[]; room?: number } = {}
  ) =>
    takeTurns(
      senders.map((sender, at): RoutineEvent => ({
        slot: String(at),
        at: new Date(NOON),
        ...(sender === undefined ? {} : { sender }),
      })),
      today.map((sender) => ({ sender })),
      room
    ).map(({ slot }) => senders[Number(slot)])

  test.each([
    [
      "a company, from however many addresses",
      "x@hill.example",
      "y@hill.example",
    ],
    [
      "a company and the names under it",
      "x@a.hill.example",
      "x@b.hill.example",
    ],
    ["one under a country's suffix", "x@hill.co.uk", "y@mail.hill.co.uk"],
    [
      "one in another script",
      "x@xn--hgel-0ra.example",
      "y@xn--hgel-0ra.example",
    ],
    [
      "one person at a mail provider with their tags",
      "x+1@gmail.com",
      "x+2@gmail.com",
    ],
  ])("five a day are for %s", (_who, one, other) => {
    expect(turnsOf([one, other, one, other, one, other])).toHaveLength(5)
    expect(turnsOf([one], { today: Array<string>(5).fill(other) })).toEqual([])
  })

  test.each([
    ["people at a mail provider", "x@gmail.com", "y@gmail.com"],
    ["companies under one suffix", "x@hill.co.uk", "x@lake.co.uk"],
    ["companies", "x@hill.example", "x@lake.example"],
  ])("two %s have five each", (_who, one, other) => {
    expect(turnsOf([one, other])).toHaveLength(2)
    expect(turnsOf([one], { today: Array<string>(5).fill(other) })).toEqual([
      one,
    ])
  })

  test("the owner's own files go before all, and strangers after all", () => {
    const event = (slot: string, more: Partial<RoutineEvent>) => ({
      slot,
      at: new Date(NOON),
      ...more,
    })
    const waiting = [
      event("stranger", { sender: "x@evil.example.org", stranger: true }),
      event("known", { sender: "x@hill.example" }),
      event("file", {}),
    ]
    const taken = (room: number, today: string[] = []) =>
      takeTurns(
        waiting,
        today.map((sender) => ({ sender })),
        room
      ).map(({ slot }) => slot)
    expect(taken(1)).toEqual(["file"])
    // Somebody the owner wrote to goes first also after four runs that day.
    expect(taken(2, Array<string>(4).fill("x@hill.example"))).toEqual([
      "known",
      "file",
    ])
    expect(taken(3)).toEqual(["stranger", "known", "file"])
  })

  test("five a day are for all strangers together, whatever others had", () => {
    const from = (n: number, stranger = true) => ({
      sender: `x@s${String(n)}.example`,
      ...(stranger ? { stranger } : {}),
    })
    const waiting = Array.from({ length: 9 }, (_, n) => ({
      slot: String(n),
      at: new Date(NOON),
      ...from(n, n < 8),
    }))
    const taken = (today: Parameters<typeof takeTurns>[1]) =>
      takeTurns(waiting, today).map(({ slot }) => slot)
    expect(taken([])).toEqual(["0", "1", "2", "3", "4", "8"])
    expect(taken([from(20), from(21), from(22)])).toEqual(["0", "1", "8"])
    expect(taken(Array.from({ length: 5 }, () => from(20, false)))).toEqual(
      taken([])
    )
  })

  test("within a company whoever had the fewest goes first", () => {
    expect(
      turnsOf(["news@hill.example", "rowan@hill.example"], {
        today: Array<string>(4).fill("news@hill.example"),
      })
    ).toEqual(["rowan@hill.example"])
  })
})

describe("mail that got no run on the day it came", () => {
  const entry = {
    routine: routine({ when: FROM_ROWAN, steps: [TODO] }),
    since: new Date(SINCE),
    endsSince: new Date(SINCE),
  }
  const version = entry.since.toISOString()
  /** A look that writes down a run for the first so many mails and leaves the others. */
  function look(at: string, runs: number): string[] {
    const reader = createMailReader(db, () => new Set([OWNER]))
    const { events, watch } = mailEvents(db, reader, entry, new Date(at))
    const found = events.map(({ slot }) => slot)
    writeWatch(db, entry.routine.id, version, watch)
    for (const slot of found.slice(0, runs))
      insertRun(db, {
        routine: entry.routine,
        slot,
        at: new Date(at),
        state: "done",
      })
    return found
  }
  const named = (...ids: string[]) => ids.map((id) => `mail:${sha(id)}`)

  test("is found again, in the order it came, for as many days as it takes", () => {
    arrives({ id: "first-in", date: "2027-01-10T16:59:00.000Z" })
    // Whatever date a mail gives itself.
    arrives({ id: "second", date: "2027-01-10T09:00:00.000Z" })
    arrives({ id: "third", date: "2027-01-10T12:00:00.000Z" })
    expect(look(NOON, 1)).toEqual(named("first-in", "second", "third"))
    expect(look("2027-01-13T17:00:00.000Z", 1)).toEqual(
      named("second", "third")
    )
    arrives({ id: "new" }, "2027-01-16T17:00:00.000Z")
    expect(look("2027-01-20T17:00:00.000Z", 0)).toEqual(named("third", "new"))
    expect(look("2027-01-20T17:01:00.000Z", 2)).toEqual(named("third", "new"))
    expect(look("2027-01-20T17:02:00.000Z", 0)).toEqual([])
  })

  test("keeps the next look from starting after it, and nothing else does", () => {
    arrives({ id: "other", from: "ada@lake.example" })
    arrives({ id: "m1" })
    arrives({ id: "m2" })
    const place = (id: string) =>
      Number(
        db
          .prepare("SELECT rowid FROM documents WHERE sha256 = ?")
          .get(sha(id))?.["rowid"]
      )
    const scanned = () => readWatch(db, entry.routine.id, version).scanned
    look("2027-01-13T17:00:00.000Z", 1)
    expect(scanned()).toBe(place("other"))
    look("2027-01-13T17:01:00.000Z", 0)
    expect(scanned()).toBe(place("m1"))
    look("2027-01-13T17:02:00.000Z", 1)
    look("2027-01-13T17:03:00.000Z", 0)
    expect(scanned()).toBe(place("m2"))
  })
})

describe("a routine whose last day is over", () => {
  beforeEach(() => {
    gate.routines = [
      inForce(
        routine({
          when: FROM_ROWAN,
          steps: [TODO],
          ends: { type: "date", date: "2027-01-10" },
        })
      ),
    ]
  })
  /** Five minutes to midnight in New York on the last day. */
  const EVENING = "2027-01-11T04:55:00.000Z"

  test("still runs for the mail that came before, found after midnight or a night's sleep", async () => {
    const h = scheduled(db, gate, "2027-01-11T04:54:00.000Z")
    await h.settled()
    // As many as one sender has runs for in a day, and none of them takes one.
    for (const id of ["1", "2", "3", "4", "5"])
      arrives(
        { id: `after-${id}`, date: "2027-01-11T05:00:10.000Z" },
        "2027-01-11T05:00:30.000Z"
      )
    arrives({ id: "m1", date: EVENING }, "2027-01-11T05:00:30.000Z")
    await h.at("2027-01-11T05:01:00.000Z")
    expect(slots()).toEqual([`mail:${sha("m1")}`])
    arrives({ id: "m2", date: EVENING }, "2027-01-11T14:00:00.000Z")
    await h.at("2027-01-11T14:01:00.000Z")
    expect(slots()).toEqual([`mail:${sha("m1")}`, `mail:${sha("m2")}`])
    expect(gate.alerts).toEqual([])
  })

  describe("and that gets another end on the day after", () => {
    const FROM = "2027-01-10T00:00:00.000Z"
    const CHANGED = "2027-01-11T18:00:00.000Z"
    const until = (when: GateRoutine["when"], date: string, endsSince = FROM) =>
      inForce(
        routine({ when, steps: [TODO], ends: { type: "date", date } }),
        FROM,
        endsSince
      )

    test("still runs for the mail of the last day, and for none of the time between", async () => {
      gate.routines = [until(FROM_ROWAN, "2027-01-10")]
      const h = scheduled(db, gate, "2027-01-11T04:54:00.000Z")
      await h.settled()
      await h.at("2027-01-11T05:01:00.000Z")
      // Found before the change, five of them, so that the one found after it has to wait a day.
      for (const id of ["1", "2", "3", "4", "5", "6"])
        arrives({ id, date: EVENING }, "2027-01-11T14:00:00.000Z")
      arrives(
        { id: "between", date: "2027-01-11T13:00:00.000Z" },
        "2027-01-11T14:00:00.000Z"
      )
      await h.at("2027-01-11T14:01:00.000Z")
      const named = (...ids: string[]) => ids.map((id) => `mail:${sha(id)}`)
      expect(slots()).toEqual(named("1", "2", "3", "4", "5"))
      gate.routines = [until(FROM_ROWAN, "2027-01-20", CHANGED)]
      await h.at("2027-01-11T18:01:00.000Z")
      arrives({ id: "late", date: EVENING }, "2027-01-11T19:00:00.000Z")
      arrives(
        { id: "late-between", date: "2027-01-11T17:00:00.000Z" },
        "2027-01-11T19:00:00.000Z"
      )
      arrives(
        { id: "after", date: "2027-01-11T18:30:00.000Z" },
        "2027-01-11T19:00:00.000Z"
      )
      // Another change of the end leaves nothing out that came since the first.
      gate.routines = [
        until(FROM_ROWAN, "2027-01-25", "2027-01-11T19:30:00.000Z"),
      ]
      for (const at of ["11T19:31", "12T14:02", "13T14:03"])
        await h.at(`2027-01-${at}:00.000Z`)
      expect(slots().slice(5)).toEqual(named("6", "late", "after"))
      expect(h.errors).toEqual([])
    })

    test("still runs for the bill of the last day, and for none of the time between", async () => {
      const bills = { type: "bill" as const, daysBefore: 3, time: "09:00" }
      receive(db, entityId, "2027-01-06T08:00:00.000Z", {
        id: "water",
        from: "billing@water.example",
        date: "2027-01-06T08:00:00.000Z",
      })
      gate.routines = [until(bills, "2027-01-10")]
      const h = scheduled(db, gate, "2027-01-11T05:01:00.000Z")
      await h.settled()
      gate.routines = [until(bills, "2027-01-20", CHANGED)]
      const owed = async (due: string) =>
        `bill:${String(await owe(db, entityId, sha("water"), due))}:${due}`
      vi.setSystemTime(new Date("2027-01-10T14:00:00.000Z"))
      const last = await owed("2027-01-13")
      await owed("2027-01-14")
      const after = await owed("2027-01-15")
      await h.at("2027-01-11T18:01:00.000Z")
      expect(slots()).toEqual([last])
      await h.at("2027-01-12T14:00:00.000Z")
      expect(slots()).toEqual([last, after])
    })

    test("runs at no time that passed in between", async () => {
      gate.routines = [until(DAILY, "2027-01-10")]
      const h = scheduled(db, gate, "2027-01-10T14:00:00.000Z")
      await h.settled()
      await h.at("2027-01-11T14:00:00.000Z")
      gate.routines = [until(DAILY, "2027-01-20", CHANGED)]
      await h.at("2027-01-11T18:01:00.000Z")
      expect(slots()).toEqual(["2027-01-10"])
      await h.at("2027-01-12T14:00:00.000Z")
      expect(slots()).toEqual(["2027-01-10", "2027-01-12"])
    })
  })

  test("is over for good when the day after it is", async () => {
    arrives({ id: "m1", date: EVENING }, "2027-01-12T04:58:00.000Z")
    const h = scheduled(db, gate, "2027-01-12T05:00:00.000Z")
    await h.settled()
    expect(slots()).toEqual([])
  })

  test("still runs for a bill whose time came that day", async () => {
    gate.routines = [
      inForce(
        routine({
          when: { type: "bill", daysBefore: 3, time: "09:00" },
          steps: [TODO],
          ends: { type: "date", date: "2027-01-10" },
        })
      ),
    ]
    receive(db, entityId, "2027-01-06T08:00:00.000Z", {
      id: "water",
      from: "billing@water.example",
      date: "2027-01-06T08:00:00.000Z",
    })
    const due = await owe(db, entityId, sha("water"), "2027-01-13")
    await owe(db, entityId, sha("water"), "2027-01-14")
    const h = scheduled(db, gate, "2027-01-11T15:00:00.000Z")
    await h.settled()
    expect(slots()).toEqual([`bill:${String(due)}:2027-01-13`])
  })
})

describe("a routine that ends with a mail", () => {
  const until: Partial<GateRoutine> = {
    when: { ...DAILY, time: "12:00" },
    steps: [EMAIL],
    ends: { type: "mail", people: HILL },
  }

  test("goes on until it arrives", async () => {
    gate.routines = [inForce(routine(until), "2027-01-09T00:00:00.000Z")]
    const h = scheduled(db, gate, "2027-01-09T17:00:00.000Z")
    await h.settled()
    expect(slots()).toEqual(["2027-01-09"])
    arrives({ id: "m1" })
    await h.at(NOON)
    await h.at("2027-01-11T17:00:00.000Z")
    expect(slots()).toEqual(["2027-01-09"])
  })

  test("does not run for the time it missed when the mail came in the meantime", async () => {
    gate.routines = [inForce(routine(until), "2027-01-10T00:00:00.000Z")]
    let ready = false
    const h = scheduled(db, gate, "2027-01-10T17:05:00.000Z", {
      inputsReady: () => Promise.resolve(ready),
    })
    await h.settled()
    expect(gate.proposals).toEqual([])
    arrives({ id: "m1" })
    ready = true
    await h.at("2027-01-10T17:06:00.000Z")
    expect(gate.proposals).toEqual([])
    expect(runsOf(db)).toEqual([
      { slot: "2027-01-10", state: "skipped", leftOut: "ended", steps: [] },
    ])
  })

  test("that also starts it runs once more", async () => {
    gate.routines = [
      inForce(routine({ ...until, when: FROM_ROWAN, steps: [TODO] })),
    ]
    arrives({ id: "m1" })
    await tick()
    arrives({ id: "m2" })
    await tick()
    expect(slots()).toEqual([`mail:${sha("m1")}`])
  })

  test("goes on when the owner gave it another end after that mail, which ends it no more", async () => {
    gate.routines = [inForce(routine(until), "2027-01-10T00:00:00.000Z")]
    arrives({ id: "m1" })
    await tick()
    const CHANGED = "2027-01-11T18:00:00.000Z"
    gate.routines = [
      inForce(routine(until), "2027-01-10T00:00:00.000Z", CHANGED),
    ]
    const h = scheduled(db, gate, "2027-01-11T18:01:00.000Z")
    await h.settled()
    // Noon on the 11th passed while it had ended.
    expect(slots()).toEqual([])
    await h.at("2027-01-12T17:00:00.000Z")
    expect(slots()).toEqual(["2027-01-12"])
    arrives(
      { id: "m2", date: "2027-01-12T18:00:00.000Z" },
      "2027-01-12T18:01:00.000Z"
    )
    await h.at("2027-01-13T17:00:00.000Z")
    expect(slots()).toEqual(["2027-01-12"])
  })

  test("is ended by no mail from before it had that end, however late it is read", async () => {
    gate.routines = [
      inForce(
        routine(until),
        "2027-01-09T00:00:00.000Z",
        "2027-01-10T16:59:00.000Z"
      ),
    ]
    arrives({ id: "m1" })
    const h = scheduled(db, gate, "2027-01-10T17:01:00.000Z")
    await h.settled()
    expect(slots()).toEqual(["2027-01-10"])
  })

  test("goes on when the owner turned it on again after that mail", async () => {
    gate.routines = [inForce(routine(until), "2027-01-10T00:00:00.000Z")]
    arrives({ id: "m1" })
    await tick()
    gate.routines = [inForce(routine(until), "2027-01-10T18:00:00.000Z")]
    const h = scheduled(db, gate, "2027-01-11T17:00:00.000Z")
    await h.settled()
    expect(slots()).toEqual(["2027-01-11"])
  })
})

describe("when the end of a routine changed", () => {
  const entry = {
    routine: routine({
      when: DAILY,
      steps: [TODO],
      ends: { type: "mail", people: HILL },
    }),
    since: new Date(SINCE),
  }
  const endedAt = (endsSince: string, at: string) =>
    mailEvents(
      db,
      createMailReader(db, () => new Set([OWNER])),
      { ...entry, endsSince: new Date(endsSince) },
      new Date(at)
    ).watch.endedAt

  test("only mail from then on ends it", () => {
    arrives({ id: "m1" })
    expect(endedAt(SINCE, NOON)).toBe(NOON)
    expect(endedAt("2027-01-10T18:00:00.000Z", NOON)).toBeUndefined()
    writeWatch(db, entry.routine.id, SINCE, { scanned: 0, endedAt: NOON })
    expect(endedAt(SINCE, "2027-01-11T17:00:00.000Z")).toBe(NOON)
  })
})

describe("invariant: a routine starts only for a sender eido can vouch for", () => {
  beforeEach(() => {
    gate.routines = [
      inForce(routine({ when: FROM_ROWAN, steps: [TODO] })),
      inForce(routine({ id: "answered", when: ANSWERS, steps: [TODO] })),
      inForce(
        routine({
          id: "until",
          when: { ...DAILY, time: "12:00" },
          ends: { type: "mail", people: HILL },
        }),
        "2027-01-10T00:00:00.000Z"
      ),
    ]
    send(db, entityId, "2027-01-10T15:00:00.000Z", {
      id: "mine",
      date: "2027-01-10T14:00:00.000Z",
    })
  })

  test.each<[string, Partial<Letter>]>([
    ["a forged From that SPF gives away", { signals: ["spf_fail"] }],
    ["one that DKIM gives away", { signals: ["dkim_fail"] }],
    ["one that DMARC gives away", { signals: ["dmarc_fail"] }],
    ["a From with two people in it", { from: [ROWAN, EVE] }],
    ["a mail that says it is from the owner", { from: OWNER }],
    ["one whose host does not vouch for its sender", { vouched: false }],
  ])("%s starts nothing and ends nothing", async (_what, spec) => {
    arrives({ id: "m1", inReplyTo: "<mine@example.invalid>", ...spec })
    await tick()
    expect(slots()).toEqual(["2027-01-10"])
  })

  test("a name that looks like theirs starts nothing and ends nothing", async () => {
    arrives({ id: "m1", from: `"${ROWAN}" <${EVE}>`, name: "Rowan Hill" })
    await tick()
    expect(slots()).toEqual(["2027-01-10"])
  })

  test("a mail that the owner, or eido for them, sent starts nothing", async () => {
    send(db, entityId, NOON, {
      id: "again",
      // From an address that eido does not know as the owner's yet.
      from: "me@hill.example",
      inReplyTo: "<mine@example.invalid>",
      date: "2027-01-10T16:59:00.000Z",
    })
    await tick()
    expect(slots()).toEqual(["2027-01-10"])
  })
})

describe("invariant: old mail starts nothing", () => {
  test("mail stored before eido kept who is vouched for, and the update loses nothing", () => {
    const path = join(mkdtempSync(join(tmpdir(), "eido-events-")), "data.db")
    const before = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 28)) before.exec(migration)
    before.exec("PRAGMA user_version = 28")
    before
      .prepare(
        `INSERT INTO documents (sha256, source, source_ref, mime, ingested_at)
         VALUES (?, 'gmail', 'm1', 'message/rfc822', ?)`
      )
      .run(sha("m1"), NOON)
    before
      .prepare(
        `INSERT INTO document_text (sha256, body, occurred_at) VALUES (?, 'Hello', ?)`
      )
      .run(sha("m1"), NOON)
    before
      .prepare(
        "INSERT INTO mail_addresses (sha256, role, position, address) VALUES (?, 'from', 0, ?)"
      )
      .run(sha("m1"), ROWAN)
    before
      .prepare(
        `INSERT INTO mail_message_facts (sha256, list_unsubscribe, auto_submitted, precedence)
         VALUES (?, 1, 'no', 'bulk')`
      )
      .run(sha("m1"))
    before.close()
    const after = openIndex(path)
    expect({
      ...after.prepare("SELECT * FROM mail_message_facts").get(),
    }).toEqual({
      sha256: sha("m1"),
      list_unsubscribe: 1,
      auto_submitted: "no",
      precedence: "bulk",
      content_hash: null,
      hidden_text: null,
    })
    const reader = createMailReader(after, () => new Set([OWNER]))
    expect(reader.since(0, new Date(SINCE))).toEqual([])
    after.close()
  })

  test("mail from before the routine, read by a first sync after it", async () => {
    arrives({ id: "m1", date: "2027-01-05T11:59:00.000Z" })
    arrives({ id: "m2", date: "2019-03-01T08:00:00.000Z" })
    await tick()
    expect(slots()).toEqual([])
  })

  test("mail stored before the routine, whatever date it claims", async () => {
    arrives(
      { id: "m1", date: "2027-02-01T08:00:00.000Z" },
      "2027-01-05T11:00:00.000Z"
    )
    await tick()
    expect(slots()).toEqual([])
  })

  test("mail with no date, or one that is none", async () => {
    arrives({ id: "m1", date: "yesterday" })
    await tick()
    expect(slots()).toEqual([])
  })

  test("mail of an account that was connected after it, from before that", async () => {
    // Everything of the new mailbox is newer than the routine, and old all the same.
    const mailbox = "second@example.net"
    for (const day of ["06", "07", "08"])
      arrives({
        id: `old-${day}`,
        mailbox,
        date: `2027-01-${day}T08:00:00.000Z`,
      })
    await tick()
    expect(slots()).toEqual([])
    arrives(
      { id: "fresh", mailbox, date: "2027-01-10T17:01:00.000Z" },
      "2027-01-10T17:02:00.000Z"
    )
    const h = scheduled(db, gate, "2027-01-10T17:03:00.000Z")
    await h.settled()
    expect(slots()).toEqual([`mail:${sha("fresh")}`])
  })
})

describe("a bill that comes due", () => {
  const BILL = {
    type: "bill" as const,
    daysBefore: 3,
    time: "09:00",
  }
  let docs = 0

  async function bill(
    due: string,
    learnt = "2027-01-01T08:00:00.000Z",
    over: Parameters<typeof owe>[4] = {}
  ): Promise<number> {
    docs += 1
    const id = `bill-${String(docs)}`
    receive(db, entityId, learnt, {
      id,
      from: "billing@water.example",
      date: learnt,
    })
    return owe(db, entityId, sha(id), due, over)
  }

  /** A file, from the owner or attached to a mail. */
  function file(id: string, source: string, attachmentOf?: string): string {
    addDocs(db, [
      {
        sha256: sha(id),
        source,
        sourceRef: id,
        mime: "application/pdf",
        entityId,
        body: "Amount due",
        ...(attachmentOf === undefined ? {} : { headers: { attachmentOf } }),
      },
    ])
    return sha(id)
  }

  beforeEach(() => {
    gate.routines = [inForce(routine({ when: BILL, steps: [TODO] }))]
  })

  test("starts a run that many days before, at the time, once", async () => {
    const id = await bill("2027-01-20")
    const h = scheduled(db, gate, "2027-01-17T13:59:00.000Z")
    await h.settled()
    expect(slots()).toEqual([])
    await h.at("2027-01-17T14:00:00.000Z")
    await h.at("2027-01-18T14:00:00.000Z")
    expect(gate.proposals).toEqual([
      {
        routineId: "rent-note",
        id: "int_1",
        slot: `bill:${String(id)}:2027-01-20`,
        step: 0,
        date: "2027-01-17",
        subject: `bill:${String(id)}`,
      },
    ])
  })

  test("learnt of later starts one at once until the day it is due", async () => {
    const late = await bill("2027-01-11", "2027-01-10T17:00:00.000Z")
    await bill("2027-01-09", "2027-01-10T17:00:00.000Z")
    await tick()
    expect(slots()).toEqual([`bill:${String(late)}:2027-01-11`])
  })

  test("known, and past its time when the routine was turned on, starts none", async () => {
    await bill("2027-01-07")
    const h = scheduled(db, gate, SINCE)
    await h.settled()
    expect(slots()).toEqual([])
  })

  test("runs again for a new due date, and not once it is paid", async () => {
    const id = await bill("2027-01-11")
    await tick()
    vi.setSystemTime(new Date("2027-01-10T18:00:00.000Z"))
    db.prepare(
      "UPDATE obligations SET due_at = '2027-01-13', updated_at = '2027-01-10T18:00:00.000Z' WHERE id = ?"
    ).run(id)
    const paid = await bill("2027-01-13")
    db.prepare("UPDATE obligations SET status = 'done' WHERE id = ?").run(paid)
    const h = scheduled(db, gate, "2027-01-10T18:01:00.000Z")
    await h.settled()
    expect(slots()).toEqual([
      `bill:${String(id)}:2027-01-11`,
      `bill:${String(id)}:2027-01-13`,
    ])
  })

  test("a reply that is owed, or a dated to-do that a routine may have added, is no bill", async () => {
    await bill("2027-01-11", undefined, { direction: "owed" })
    await owe(db, entityId, file("todo", "things"), "2027-01-11")
    await tick()
    expect(slots()).toEqual([])
  })

  test("a date without an amount is no bill", async () => {
    await bill("2027-01-11", undefined, { amount: null })
    await bill("2027-01-11", undefined, { amount: "a lot" })
    await bill("2027-01-11", undefined, { amount: "$0.00" })
    await tick()
    expect(slots()).toEqual([])
  })

  test("in the owner's files runs first, then five of one sender, earliest due first", async () => {
    gate.routines = [
      inForce(routine({ when: { ...BILL, daysBefore: 30 }, steps: [TODO] })),
    ]
    const ids: string[] = []
    for (let day = 17; day >= 11; day -= 1) {
      const due = `2027-01-${String(day)}`
      const id = await bill(due, "2027-01-09T16:00:00.000Z")
      ids.unshift(`bill:${String(id)}:${due}`)
    }
    const mine = await owe(db, entityId, file("scan", "upload"), "2027-01-20")
    await tick()
    expect(slots()).toEqual([
      `bill:${String(mine)}:2027-01-20`,
      ...ids.slice(0, 5),
    ])
  })

  test("200 bills from as many addresses of a stranger hold up no other", async () => {
    const at = "2027-01-10T16:00:00.000Z"
    const from = async (sender: string, id: string) => {
      receive(db, entityId, at, { id, from: sender, date: at })
      return `bill:${String(await owe(db, entityId, sha(id), "2027-01-11"))}:2027-01-11`
    }
    for (let n = 0; n < 200; n += 1)
      await from(
        `desk${String(n)}@${n % 2 === 0 ? "" : `n${String(n)}.`}evil.example.org`,
        `e${String(n)}`
      )
    vi.setSystemTime(new Date("2027-01-10T16:30:00.000Z"))
    const water = await from("billing@water.example", "w")
    const mine = `bill:${String(await owe(db, entityId, file("scan", "upload"), "2027-01-11"))}:2027-01-11`
    await tick()
    expect(slots()).toHaveLength(6)
    expect(slots()).toEqual(expect.arrayContaining([water, mine]))
  })

  test("a sender the owner has written to has room after five of those they have not", async () => {
    const at = "2027-01-10T16:00:00.000Z"
    for (let n = 0; n < 24; n += 1) {
      const id = `s${String(n)}`
      const sender = `billing@shop${String(n)}.example`
      receive(db, entityId, at, { id, from: sender, date: at })
      await owe(db, entityId, sha(id), "2027-01-11")
    }
    await tick()
    expect(slots()).toHaveLength(5)
    send(db, entityId, "2027-01-02T08:00:00.000Z", {
      id: "mine",
      to: ["office@water.example"],
      date: "2027-01-02T08:00:00.000Z",
    })
    vi.setSystemTime(new Date("2027-01-10T16:30:00.000Z"))
    const ids = []
    for (const id of ["w1", "w2"]) {
      receive(db, entityId, "2027-01-10T16:30:00.000Z", {
        id,
        from: "billing@water.example",
        date: at,
      })
      ids.push(await owe(db, entityId, sha(id), "2027-01-11"))
    }
    await tick()
    expect(slots().slice(5)).toEqual(
      ids.map((id) => `bill:${String(id)}:2027-01-11`)
    )
  })

  test("a flood of new senders holds up no bill of one eido has known for long", async () => {
    const mail = (id: string, from: string, at: string) =>
      receive(db, entityId, at, { id, from, date: at })
    const made = async (id: string, from: string, due: string) => {
      mail(id, from, "2027-01-10T16:00:00.000Z")
      return `bill:${String(await owe(db, entityId, sha(id), due))}:${due}`
    }
    mail("before", "news@water.example", "2026-12-20T16:00:00.000Z")
    for (let n = 0; n < 35; n += 1)
      await made(
        `f${String(n)}`,
        `pay@f${String(n)}.example`,
        n < 30 ? "2027-01-31" : "2027-01-12"
      )
    const known = await made("w", "billing@water.example", "2027-01-31")
    const soon = await made("s", "pay@soon.example", "2027-01-11")
    gate.routines = [
      inForce(routine({ when: { ...BILL, daysBefore: 30 }, steps: [TODO] })),
    ]
    await tick()
    expect(slots()).toHaveLength(5)
    expect(slots()).toEqual(expect.arrayContaining([known, soon]))
  })

  test("one that is past due without a run is on the card as left out, once", async () => {
    await bill("2027-01-09", "2027-01-10T17:00:00.000Z")
    const id = await bill("2027-01-12", "2027-01-10T17:00:00.000Z")
    const paid = await bill("2027-01-12", "2027-01-10T17:00:00.000Z")
    db.prepare("UPDATE obligations SET status = 'done' WHERE id = ?").run(paid)
    // The Mac was off in between.
    const h = scheduled(db, gate, "2027-01-13T17:00:00.000Z")
    await h.settled()
    await h.at("2027-01-14T17:00:00.000Z")
    expect(runsOf(db)).toMatchObject([
      {
        slot: `bill:${String(id)}:2027-01-12`,
        state: "skipped",
        leftOut: "overdue",
        steps: [],
      },
    ])
    expect(gate.proposals).toEqual([])
  })

  test("from somebody the owner has not written to uses up none of a number of runs", async () => {
    const at = "2027-01-10T16:00:00.000Z"
    receive(db, entityId, at, { id: "e", from: EVE, date: at })
    const id = await owe(db, entityId, sha("e"), "2027-01-11")
    await owe(db, entityId, sha("e"), "2027-01-20")
    const counted = routine({
      when: BILL,
      steps: [TODO],
      ends: { type: "runs", runs: 9 },
    })
    gate.routines = [inForce(counted)]
    const next = () =>
      nextBill(db, counted, "America/New_York", new Date(NOON))?.toISOString()
    const first = () =>
      soonestBill(db, counted, "America/New_York", new Date(NOON))
    await tick()
    expect([slots(), next(), first()]).toEqual([[], undefined, undefined])
    expect(gate.alerts).toEqual([])
    send(db, entityId, at, { id: "mine", to: [EVE], date: at })
    await tick()
    const slot = `bill:${String(id)}:2027-01-11`
    expect([slots(), next(), first()]).toEqual([
      [slot],
      "2027-01-17T14:00:00.000Z",
      slot,
    ])
  })

  test("the owner's own is the one run that a routine has left", async () => {
    const at = "2027-01-10T16:00:00.000Z"
    receive(db, entityId, at, { id: "e", from: EVE, date: at })
    await owe(db, entityId, sha("e"), "2027-01-11")
    vi.setSystemTime(new Date("2027-01-10T16:30:00.000Z"))
    const mine = await owe(db, entityId, file("scan", "upload"), "2027-01-11")
    gate.routines = [
      inForce(
        routine({ when: BILL, steps: [TODO], ends: { type: "runs", runs: 1 } })
      ),
    ]
    await tick()
    expect(slots()).toEqual([`bill:${String(mine)}:2027-01-11`])
    expect(gate.alerts).toEqual([])
  })

  test("is found again until the day it is due, earliest due first", async () => {
    const [last, first, middle] = [
      await bill("2027-01-13"),
      await bill("2027-01-11"),
      await bill("2027-01-12"),
    ]
    const found = (at: string) =>
      billEvents(
        db,
        {
          routine: routine({ when: BILL, steps: [TODO] }),
          since: new Date("2027-01-01T00:00:00.000Z"),
        },
        "America/New_York",
        new Date(at)
      ).map(({ slot }) => slot)
    const all = [
      `bill:${String(first)}:2027-01-11`,
      `bill:${String(middle)}:2027-01-12`,
      `bill:${String(last)}:2027-01-13`,
    ]
    expect(found(NOON)).toEqual(all)
    expect(found("2027-01-12T17:00:00.000Z")).toEqual(all.slice(1))
  })

  describe("invariant: a bill counts only from the owner's files or a sender eido can vouch for", () => {
    test("one that came by mail from anyone else starts nothing", async () => {
      const at = "2027-01-01T08:00:00.000Z"
      const water = { from: "billing@water.example", date: at }
      receive(db, entityId, at, { ...water, id: "real" })
      receive(db, entityId, at, { ...water, id: "no-word", vouched: false })
      receive(db, entityId, at, {
        ...water,
        id: "failed",
        signals: ["dkim_fail"],
      })
      const due = "2027-01-11"
      const good = await owe(db, entityId, sha("real"), due)
      const attached = await owe(
        db,
        entityId,
        file("real#0", "gmail", "real"),
        due
      )
      for (const mail of ["no-word", "failed", "nowhere"]) {
        if (mail !== "nowhere") await owe(db, entityId, sha(mail), due)
        await owe(db, entityId, file(`${mail}#0`, "gmail", mail), due)
      }
      await tick()
      expect(slots()).toEqual([
        `bill:${String(good)}:${due}`,
        `bill:${String(attached)}:${due}`,
      ])
    })

    test.each(["upload", "file", "drive", "proton-drive"])(
      "one from the owner's own files (%s) needs no sender",
      async (source) => {
        const id = await owe(db, entityId, file("scan", source), "2027-01-11")
        await tick()
        expect(slots()).toEqual([`bill:${String(id)}:2027-01-11`])
      }
    )

    test("none counts from a document that a model was to be steered by", async () => {
      const doc = file("scan", "upload")
      await owe(db, entityId, doc, "2027-01-11")
      await owe(db, entityId, doc, "2027-01-12", { suspected: true })
      await tick()
      expect(slots()).toEqual([])
    })
  })
})
