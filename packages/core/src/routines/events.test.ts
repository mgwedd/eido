import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { GateRoutine } from "@eido/schemas"
import { sha } from "../context/context.test-support"
import { MIGRATIONS, openIndex } from "../index/schema"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import { createMailReader, mailEvents, billEvents } from "./events"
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
    await tick()
    await tick()
    expect(slots()).toEqual([
      `mail:${sha("m1")}`,
      `mail:${sha("m2")}`,
      `mail:${sha("m3")}`,
    ])
    const [one, two, three] = gate.proposals.map(({ subject }) => subject)
    expect(one).toMatch(/^thread:[0-9a-f]{64}$/)
    expect(two).toBe(one)
    expect(three).not.toBe(one)
    expect(gate.asked).toBe(3)
  })

  test("from anyone else, or while the routine is paused, starts none", async () => {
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
    const day = (from: number, to: number) => {
      for (let n = from; n <= to; n += 1) arrives({ id: `m${String(n)}` })
    }
    day(1, 22)
    await tick()
    expect(gate.proposals).toHaveLength(20)
    day(23, 24)
    await tick()
    expect(gate.proposals).toHaveLength(20)
    expect(gate.alerts).toEqual([
      { routineId: "rent-note", slot: `mail:${sha("m21")}`, about: "not_run" },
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
    const { slots: found, watch } = mailEvents(db, reader, entry, new Date(at))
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

  test("is found again, oldest first, for as many days as it takes", () => {
    arrives({ id: "late", date: "2027-01-10T16:59:00.000Z" })
    arrives({ id: "early", date: "2027-01-10T09:00:00.000Z" })
    arrives({ id: "middle", date: "2027-01-10T12:00:00.000Z" })
    expect(look(NOON, 1)).toEqual(named("early", "middle", "late"))
    expect(look("2027-01-13T17:00:00.000Z", 1)).toEqual(named("middle", "late"))
    arrives({ id: "new" }, "2027-01-16T17:00:00.000Z")
    expect(look("2027-01-20T17:00:00.000Z", 0)).toEqual(named("new", "late"))
    expect(look("2027-01-20T17:01:00.000Z", 2)).toEqual(named("new", "late"))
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
      { slot: "2027-01-10", state: "skipped", steps: [] },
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
      vouched_author: null,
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
      )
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
