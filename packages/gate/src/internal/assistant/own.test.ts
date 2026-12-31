import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ACCESS_AREAS } from "@eido/schemas"
import type { AccessHide } from "@eido/schemas"
import { fakePeople } from "../stand-ins/reader.test-support"
import { openStandIns, STAND_INS_DB_FILE } from "../stand-ins/store"
import type { StandIns } from "../stand-ins/store"
import { signedAccess } from "../test-fixtures"
import { InMemoryVault, KeychainLockedError } from "../vault/vault"
import { A, D, DANA, mac } from "./own.test-support"
import type { Mac, MacOptions } from "./own.test-support"

// What a reader wrote by stand-in, read back once the owner approved it and the real people are in
// it (ADR 0025), through the server and with apps that do what was proposed.

let current: Mac | undefined
afterEach(() => {
  current?.s.cleanup()
  current = undefined
})
function open(options: MacOptions = {}): Mac {
  current?.s.cleanup()
  current = mac(options)
  return current
}

const START = { start: "2026-12-26T12:00:00Z", end: "2026-12-26T13:00:00Z" }
const namesDana = /dana|whitlock/iu

/** The item with this id in an answer that lists some. */
async function item(m: Mac, tool: string, args: Record<string, unknown> = {}) {
  const { structuredContent } = await m.call(tool, args)
  return structuredContent
}
const todoOf = (m: Mac, id = m.todos.at(-1)?.id ?? "") =>
  item(m, "things_todo", { id })
const looked = async (m: Mac, args: Record<string, unknown> = {}) => {
  const answer = await item(m, "look", { area: "email", ...args })
  return answer?.["items"] as Record<string, unknown>[]
}

describe("an item a reader wrote by stand-in", () => {
  it("reads as the reader wrote it, in every kind of item, and no other item changes", async () => {
    const m = open()
    m.owned("old", { name: "Call Dana Whitlock", notes: "Dana Whitlock, 2" })
    const before = await todoOf(m, "old")
    expect(before).toMatchObject({ title: "Call Dana Whitlock" })
    await m.done("propose_things_todo", {
      title: `Call ${D}`,
      notes: `${A} says \u201Cten\u201D, not Dirk`,
      tags: ["errand"],
    })
    expect(await todoOf(m)).toMatchObject({
      title: `Call ${D}`,
      notes: `${A} says \u201Cten\u201D, not Dirk`,
      tags: ["errand"],
    })
    expect(m.todos.at(-1)?.name).toBe("Call Dana Whitlock")
    expect(await todoOf(m, "old")).toEqual(before)

    await m.done("propose_reminder", { listId: "l1", title: `Ring ${D}` })
    expect(await item(m, "reminders_list")).toMatchObject({
      reminders: [{ title: `Ring ${D}` }],
    })
    await m.done("propose_calendar_event", {
      calendarId: "c1",
      title: `Lunch with ${D}`,
      location: `${A}'s office`,
      ...START,
    })
    expect(await item(m, "calendar_events", { days: 14 })).toMatchObject({
      events: [{ title: `Lunch with ${D}`, place: `${A}'s office` }],
    })
    await m.done("propose_things_project", { title: "Roof", notes: `For ${D}` })
    expect(await item(m, "things_projects")).toMatchObject({
      projects: [{ title: "Roof" }],
    })
  })

  it("reads so on every day it is on once the owner makes the event repeat, and no question draws on it", async () => {
    const m = open()
    await m.done("propose_calendar_event", {
      calendarId: "c1",
      title: `Lunch with ${D}`,
      ...START,
    })
    m.repeated()
    expect(await item(m, "calendar_events", { days: 14 })).toMatchObject({
      events: [{ title: `Lunch with ${D}` }, { title: `Lunch with ${D}` }],
    })
    const ask = () => m.call("ask_local", { question: "Is lunch with Dana?" })
    expect((await ask()).isError).toBe(true)
    m.leak()
    expect((await ask()).isError).toBe(true)
  })

  it("reads so where the rules hide people as well, and only as far as they let it be seen", async () => {
    const m = open({ hide: ["people", "contact"] })
    await m.done("propose_things_todo", { title: `Call ${D}`, notes: `${A}?` })
    expect(await todoOf(m)).toMatchObject({
      title: `Call ${D}`,
      notes: `${A}?`,
    })
    m.rule(["when"])
    await m.done("propose_calendar_event", {
      calendarId: "c1",
      title: `Lunch with ${D}`,
      location: `${D}'s`,
      ...START,
    })
    expect(await item(m, "calendar_events")).toMatchObject({
      events: [{ title: `Lunch with ${D}`, place: "[hidden]" }],
    })
  })

  it("is hidden like any other for a subject the owner keeps private", async () => {
    const m = open({ hide: ["sensitive"] })
    await m.done("propose_things_todo", { title: `Therapy with ${D}` })
    expect(await todoOf(m)).toEqual({ id: m.todos[0]?.id, withheld: true })
  })

  it("still hides a password in it", async () => {
    const m = open()
    await m.done("propose_things_todo", {
      title: `Give ${D} the key`,
      notes: "The wifi password is Tr0ub4dor&3",
    })
    expect(JSON.stringify(await todoOf(m))).not.toContain("Tr0ub4dor")
  })

  it("invariant: takes no stand-in for a code, whatever it stands beside", async () => {
    const m = open()
    for (const title of [
      `Ask ${D} for the gate code`,
      `Sign in with ${D} at the desk`,
      `Get the login from ${D}`,
      `The wifi password is ${D}`,
      `Password: ${D}`,
    ]) {
      const notes = `${title}. As ${A} said, friends.`
      await m.done("propose_things_todo", { title, notes })
      expect(await todoOf(m)).toMatchObject({ title, notes })
    }
    await m.done("propose_things_todo", {
      title: `The gate code for ${D} is 4829`,
    })
    expect((await todoOf(m))?.["title"]).toBe(
      `The gate code for ${D} is [hidden]`
    )
  })

  it("invariant: hides nothing else on the item for the name in it", async () => {
    const m = open()
    const owned = {
      name: "Dana, Dirk and Avery, in person",
      project: "Dana's roof",
    }
    m.owned("old", owned)
    m.events.push({
      id: "e1",
      calendarId: "c1",
      title: owned.name,
      ...START,
      allDay: false,
      location: null,
      notes: null,
      hasAttendees: false,
      recurring: false,
      modifiedAt: "2026-12-24T09:00:00.000Z",
    })
    for (const says of [
      `The wifi password is ${D}`,
      `Password: ${D}`,
      `${D} is my password`,
    ]) {
      await m.done("propose_things_update", { id: "old", notes: says })
      expect(await todoOf(m, "old")).toMatchObject({
        title: owned.name,
        project: owned.project,
        notes: says,
      })
      const update = { id: "e1", calendarId: "c1", location: says }
      await m.done("propose_calendar_event_update", update)
      expect(await item(m, "calendar_events")).toMatchObject({
        events: [{ title: owned.name, place: says }],
      })
    }
    // What the owner wrote on it still says what is a password in the rest.
    Object.assign(m.todos[0] ?? {}, { project: "Wifi password", name: "robin" })
    expect((await todoOf(m, "old"))?.["title"]).toBe("[hidden]")
  })

  it("can be written again as it reads", async () => {
    const m = open()
    await m.done("propose_things_todo", { title: `Call ${D}`, notes: `${A}?` })
    const { id = "" } = m.todos[0] ?? {}
    const { title, notes } = (await todoOf(m)) ?? {}
    await m.done("propose_things_update", {
      id,
      title: `${String(title)} at ten`,
      notes: `${String(notes)} Yes`,
    })
    expect(m.todos[0]).toMatchObject({
      name: "Call Dana Whitlock at ten",
      notes: "Avery Quinn? Yes",
    })
    expect(await todoOf(m)).toMatchObject({
      title: `Call ${D} at ten`,
      notes: `${A}? Yes`,
    })
  })

  it("is hidden whole, field by field, once the owner changes it", async () => {
    const m = open()
    await m.done("propose_things_todo", {
      title: `Call ${D}`,
      notes: "seeds: alice carol dana dirk frank whitby whitlock",
      tags: ["errand"],
    })
    const [todo] = m.todos
    if (todo === undefined) throw new Error("no to-do")
    // Hiding only the names in it would say which of the words the reader wrote are names.
    for (const name of ["Call Dana Whitlock at 3", "Dana", "Buy stamps"]) {
      todo.name = name
      expect((await todoOf(m))?.["title"], name).toBe("[hidden]")
    }
    Object.assign(todo, {
      name: "Call Dana Whitlock",
      notes: `${todo.notes ?? ""} and soil`,
      tags: ["errand", "dana"],
      project: "Dana Whitlock's roof",
    })
    expect(await todoOf(m)).toMatchObject({
      title: `Call ${D}`,
      notes: "[hidden]",
      tags: ["errand", "[hidden]"],
      project: "[hidden]",
      area: null,
    })
    // And cannot be replaced by a reader that does not know what is there.
    expect(
      (await m.call("propose_things_update", { id: todo.id, notes: "x" }))
        .content[0]?.text
    ).toContain("does not show this to-do's notes in full")
  })

  it.each(["\u674E\u660E", "J R", "dana w", "Will"])(
    "says nothing of a name such as %s, also where the owner wrote around it",
    async (name) => {
      const m = open()
      const stands = m.known.give({ address: "x@far.example", name })
      await m.done("propose_things_todo", { title: `Call ${stands}` })
      const [todo] = m.todos
      if (todo === undefined) throw new Error("no to-do")
      expect((await todoOf(m))?.["title"]).toBe(`Call ${stands}`)
      todo.name = `Call ${name} now, will you?`
      expect((await todoOf(m))?.["title"]).toBe("[hidden]")
    }
  )

  it("invariant: is withheld or not by the reader's own words, whatever the name says", async () => {
    const answers = await Promise.all(
      ["Dana Whitlock", "Lincoln Cancer Center", "Whitlock Therapy"].map(
        async (name) => {
          const people = fakePeople([{ address: "x@y.example", name }])
          const m = mac({
            hide: ["sensitive"],
            people: () => Promise.resolve(people),
          })
          await m.done("propose_things_todo", { title: `Call ${D}` })
          await m.done("propose_things_todo", {
            title: "Fence",
            notes: `${D}?`,
          })
          await m.done("propose_things_project", { title: "Slip", notes: D })
          await m.done("propose_reminder", { listId: "l1", title: `Ring ${D}` })
          await m.done("propose_calendar_event", {
            calendarId: "c1",
            title: "Lunch",
            location: `${D}'s`,
            ...START,
          })
          await m.done("propose_email", {
            to: [D],
            subject: `Fence panel, ${D}`,
            body: `Hi ${D}`,
          })
          const all = await m.everything()
          m.s.cleanup()
          return all
        }
      )
    )
    expect(answers[0]).toContain(`"notes":"${D}?"`)
    expect(answers[0]).not.toContain("withheld")
    expect(answers[1]).toBe(answers[0])
    expect(answers[2]).toBe(answers[0])
  })

  it("reads so when the owner changed another field before they approved it", async () => {
    const m = open()
    const first = await m.propose("propose_things_todo", {
      title: `Call ${D}`,
      notes: `Ask ${A}`,
    })
    m.carryOut(m.edited(first, { title: "Ring Dana Whitlock" }))
    expect(await todoOf(m)).toMatchObject({
      title: "[hidden]",
      notes: `Ask ${A}`,
    })
  })

  it("is only the fields the reader wrote, when it changed an item that was there", async () => {
    const m = open()
    m.owned("old", { name: "Roof, for Dana Whitlock", notes: "Dana Whitlock" })
    await m.done("propose_things_update", { id: "old", notes: `${D} has it` })
    expect(await todoOf(m, "old")).toMatchObject({
      title: "Roof, for Dana Whitlock",
      notes: `${D} has it`,
    })
    const [todo] = m.todos
    if (todo === undefined) throw new Error("no to-do")
    todo.notes = "Dana Whitlock has it, I think"
    expect(await todoOf(m, "old")).toMatchObject({
      title: "Roof, for Dana Whitlock",
      notes: "[hidden]",
    })
  })

  it("reads as it did before once the change is undone, but for what the owner had changed", async () => {
    const m = open()
    const before = { name: "Dana Whitlock's roof", notes: "Ask Dana Whitlock" }
    m.owned("old", before)
    const id = await m.done("propose_things_update", {
      id: "old",
      title: `Call ${D}`,
      notes: `${D} has it`,
    })
    Object.assign(m.todos[0] ?? {}, { notes: "Dana Whitlock had it" })
    m.undone(id, { name: before.name }, ["notes"])
    expect(await todoOf(m, "old")).toMatchObject({
      title: before.name,
      notes: "[hidden]",
    })
  })

  it("is any other item again once all of the change is undone, for a question too", async () => {
    const m = open()
    m.owned("old", { name: "Dana Whitlock's roof" })
    const change = { id: "old", title: `Call ${D}` }
    const id = await m.done("propose_things_update", change)
    const ask = () => m.call("ask_local", { question: "What is there?" })
    expect((await ask()).isError).toBe(true)
    m.undone(id, { name: "Dana Whitlock's roof" })
    expect((await ask()).structuredContent?.["answer"]).toBe(
      "What is there? Dana Whitlock's roof"
    )
  })
})

describe("while nobody knows whether it happened", () => {
  it("every item with such a title is hidden, whoever it names", async () => {
    const m = open()
    m.owned("old", {
      name: "Call Bo Reyes",
      creationDate: "2026-11-02",
    })
    m.owned("new", { name: "Call Dirk Whitby" })
    m.owned("other", { name: "Ask Dirk Whitby" })
    m.unknown(await m.propose("propose_things_todo", { title: `Call ${D}` }))
    const titles = (await item(m, "things_list", { list: "Inbox" }))?.[
      "items"
    ] as Record<string, unknown>[]
    expect(titles.map(({ title }) => title)).toEqual([
      // Made long before, so it is not the one.
      "Call Bo Reyes",
      "[hidden]",
      "Ask Dirk Whitby",
      "[hidden]",
    ])
  })

  it("a change that may have happened does not say that it did", async () => {
    const m = open()
    m.owned("old", { name: "Call Dana Whitlock" })
    const change = { id: "old", title: `Call ${D}` }
    m.start(await m.propose("propose_things_update", change))
    expect((await todoOf(m, "old"))?.["title"]).toBe("[hidden]")
  })

  it("nor does one whose stored text was altered while its call was out", async () => {
    const m = open()
    m.owned("new", { name: "Call Dirk Whitby" })
    m.owned("old", { name: "Call Dana Whitlock" })
    m.altered(
      await m.propose("propose_things_update", {
        id: "old",
        title: `Call ${A}`,
      })
    )
    m.altered(await m.propose("propose_things_todo", { title: `Call ${D}` }))
    expect(await m.everything()).not.toMatch(/Whitlock|Quinn|Whitby/)
  })

  it("nor does one that failed, since it may have stopped halfway", async () => {
    const m = open()
    m.owned("old", { name: "Water the plants" })
    m.owned("same", { name: "Call Dirk Whitby" })
    m.owned("before", {
      name: "Call Bo Reyes",
      creationDate: "2026-12-20T10:00:00.000Z",
    })
    m.owned("later", {
      name: "Call Cy Reyes",
      creationDate: "2026-12-28T10:00:00.000Z",
    })
    const change = { id: "old", title: `Call ${D}` }
    m.failed(await m.propose("propose_things_update", change))
    expect((await todoOf(m, "old"))?.["title"]).toBe("[hidden]")
    m.failed(await m.propose("propose_things_todo", { title: `Call ${A}` }))
    expect((await todoOf(m))?.["title"]).toBe("[hidden]")
    // Any other of about that time could be the one that was made, and none from long before or after.
    expect((await todoOf(m, "same"))?.["title"]).toBe("[hidden]")
    expect((await todoOf(m, "before"))?.["title"]).toBe("Call Bo Reyes")
    expect((await todoOf(m, "later"))?.["title"]).toBe("Call Cy Reyes")
  })

  it("a change that failed is over, so one that was made after it reads as written", async () => {
    const m = open()
    m.owned("old", { name: "Water the plants" })
    const [first, second] = [
      await m.propose("propose_things_update", {
        id: "old",
        title: `Call ${A}`,
      }),
      await m.propose("propose_things_update", {
        id: "old",
        title: `Call ${D}`,
      }),
    ]
    m.failed(first)
    m.carryOut(second)
    expect((await todoOf(m, "old"))?.["title"]).toBe(`Call ${D}`)
  })

  it.each([
    ["happened", true],
    ["did not", false],
  ])("nor one that the owner says %s", async (_, happened) => {
    const m = open()
    m.owned("later", {
      name: "Call Cy Reyes",
      creationDate: "2026-12-28T10:00:00.000Z",
    })
    const id = await m.propose("propose_things_todo", { title: `Call ${D}` })
    m.unknown(id)
    m.settled(id, happened)
    expect((await todoOf(m))?.["title"]).toBe("[hidden]")
    expect((await todoOf(m, "later"))?.["title"]).toBe("Call Cy Reyes")
  })

  it("a question draws on no item of about that time, and on older ones as ever", async () => {
    const m = open()
    m.unknown(await m.propose("propose_things_todo", { title: `Call ${D}` }))
    m.owned("old", {
      name: "Call Bo Reyes",
      creationDate: "2026-11-02T10:00:00.000Z",
    })
    const ask = async () =>
      (await m.call("ask_local", { question: "Who?" })).structuredContent
    expect(await ask()).toMatchObject({ answer: "Who? Call Bo Reyes" })
    // The gate looks again at what the answer used, and goes by the same.
    m.leak()
    expect(await ask()).toBeUndefined()
    m.todos.splice(0, 1)
    expect(await ask()).toMatchObject({ answer: "Who? Call Bo Reyes" })
  })

  it("nothing changes for one that was approved and never tried, or turned down", async () => {
    const m = open()
    m.owned("old", { name: "Call Dana Whitlock" })
    const id = await m.propose("propose_things_todo", { title: `Call ${D}` })
    const title = async () => (await todoOf(m, "old"))?.["title"]
    expect(await title()).toBe("Call Dana Whitlock")
    for (const state of ["approved", "rejected", "failed"]) {
      m.s.db.prepare("UPDATE intents SET state = ? WHERE id = ?").run(state, id)
      expect(await title(), state).toBe("Call Dana Whitlock")
    }
  })
})

describe("with the sealed table", () => {
  let dir: string
  let locked: boolean
  let store: StandIns | undefined
  const vault = new InMemoryVault()
  const lockable = new InMemoryVault()
  lockable.set = (key, value) => vault.set(key, value)
  lockable.get = (key) =>
    locked ? Promise.reject(new KeychainLockedError()) : vault.get(key)
  const again = () => {
    store?.close()
    store = openStandIns({
      path: join(dir, STAND_INS_DB_FILE),
      vault: lockable,
    })
    return store
  }
  const people = async () => {
    try {
      return await store?.reader("claude")
    } catch {
      return undefined
    }
  }

  beforeEach(() => {
    locked = false
    dir = mkdtempSync(join(tmpdir(), "eido-own-"))
    again()
  })
  afterEach(() => {
    store?.close()
    store = undefined
    rmSync(dir, { recursive: true })
  })

  it("invariant: names nobody while it is locked, once it is gone, and after starting over", async () => {
    const m = open({ people })
    const dana = (await people())?.give(DANA) ?? ""
    await m.done("propose_things_todo", {
      title: `Call ${dana}`,
      notes: "Dirk has the key",
    })
    await m.done("propose_email", {
      to: [dana],
      subject: `Fence panel, ${dana}`,
      body: `Hi ${dana}`,
    })
    const title = async () => (await todoOf(m))?.["title"]
    const mail = async () => {
      const [view] = await looked(m)
      expect(JSON.stringify(view)).not.toMatch(namesDana)
      return view?.["about"]
    }
    expect(await title()).toBe(`Call ${dana}`)
    expect(await mail()).toBe("Fence panel, [hidden]")
    again()
    expect(await title()).toBe(`Call ${dana}`)

    locked = true
    again()
    expect(await todoOf(m)).toMatchObject({
      title: "Call [hidden]",
      // Its own words, with nobody put in.
      notes: "Dirk has the key",
    })
    expect(await mail()).toBe("Fence panel, [hidden]")
    locked = false

    store?.reset(() => undefined)
    // Its own words, though the stand-in in them is nobody's now.
    expect(await title()).toBe(`Call ${dana}`)
    expect(
      (
        await m.call("propose_things_update", {
          id: m.todos[0]?.id,
          title: "x",
        })
      ).content[0]?.text
    ).toContain("part of what this would replace is hidden from you")

    store?.close()
    store = undefined
    rmSync(join(dir, STAND_INS_DB_FILE))
    again()
    expect(await title()).toBe("Call [hidden]")
    expect(await mail()).toBe("Fence panel, [hidden]")
    const kept = readFileSync(join(dir, STAND_INS_DB_FILE))
    expect(kept.includes("Call")).toBe(false)
  })
})

describe("a mail a reader wrote by stand-in", () => {
  const email = { to: [D], subject: `Fence panel, ${D}`, body: `Hi ${D}, ten?` }
  const reply = (
    m: Mac,
    subject: string,
    from: { address: string; name?: string } = DANA,
    body = "Dana here."
  ) => {
    m.mails.push({ id: `r${String(m.mails.length)}`, from, subject, body })
  }

  it("names nobody in it or in any reply to it, where other mail shows names", async () => {
    const m = open()
    reply(m, "The roof")
    await m.done("propose_email", email)
    reply(m, "Re: Fence panel, Dana Whitlock", DANA, "Yes. Thanks, dana")
    reply(
      m,
      "SV: Fence panel, Dana Whitlock",
      {
        address: "avery@blueheron.example",
        name: "Avery Quinn",
      },
      "I saw Dana Whitlock (dana@yard.example)."
    )
    const [roof, sent, first, second] = await looked(m)
    expect(roof).toMatchObject({ who: "Dana Whitlock", text: "Dana here." })
    expect(sent).toMatchObject({
      who: "[hidden]",
      about: "Fence panel, [hidden]",
      text: "[hidden]",
    })
    expect(first).toMatchObject({
      who: "[hidden]",
      about: "Re: Fence panel, [hidden]",
      text: "Yes. Thanks, [hidden]",
    })
    expect(second).toMatchObject({
      who: "[hidden]",
      text: "I saw [hidden] ([hidden]).",
    })
    const replies = JSON.stringify(await item(m, "reply_tracking"))
    expect(replies).toContain(
      '"counterparty":"[hidden]","subject":"Re: Fence panel, [hidden]"'
    )
    expect(replies).toContain(
      '"counterparty":"Dana Whitlock","subject":"The roof"'
    )
  })

  it("invariant: hides the words of an address that someone has in place of a name", async () => {
    const m = open()
    await m.done("propose_email", email)
    reply(
      m,
      "Re: Fence panel, Dana Whitlock",
      { address: "desk@lantern.example" },
      "The lantern works at ten."
    )
    expect((await looked(m))[1]?.["text"]).toBe("The [hidden] works at ten.")
  })

  it("names nobody in a summary, or where only who and when are given", async () => {
    const m = open()
    await m.done("propose_email", email)
    reply(m, "Re: Fence panel, Dana Whitlock")
    for (const see of [15, 25, 60]) {
      m.see(see)
      const views = await looked(m)
      expect(views, String(see)).toHaveLength(2)
      expect(JSON.stringify(views), String(see)).not.toMatch(namesDana)
      expect(views[1]?.["who"]).toBe("[hidden]")
    }
  })

  it("is found by the words it wrote itself, and by no other", async () => {
    const m = open()
    await m.done("propose_email", email)
    reply(
      m,
      "Re: Fence panel, Dana Whitlock",
      DANA,
      "Dana here, about the fee."
    )
    expect(await looked(m, { about: "whitlock" })).toEqual([])
    expect(await looked(m, { about: "fee" })).toEqual([])
    expect(await looked(m, { about: "panel" })).toHaveLength(2)
  })

  it("tells core which mails are of a thread the reader began", async () => {
    const m = open()
    await m.done("propose_email", email)
    reply(m, "Re: Fence panel, Dana Whitlock")
    reply(m, "The roof")
    await looked(m)
    const [job] = m.jobs.filter(({ kind }) => kind === "look_texts")
    expect(job).toMatchObject({
      items: [{ own: true }, { own: true }, { id: "r2" }],
    })
    expect(JSON.stringify(job)).not.toMatch(/"id":"r2"[^}]*"own"/u)
  })

  it("reads the same among what changed, and core judges no such mail by its own", async () => {
    const m = open()
    await m.done("propose_things_todo", { title: `Call ${D}` })
    await m.done("propose_calendar_event", {
      calendarId: "c1",
      title: `Lunch with ${D}`,
      ...START,
    })
    await m.done("propose_email", email)
    reply(m, "Re: Fence panel, Dana Whitlock")
    const first = await item(m, "changes_since")
    const inMail = await looked(m)
    expect(JSON.stringify(first)).not.toMatch(namesDana)
    expect(first?.["items"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ area: "todos", title: `Call ${D}` }),
        expect.objectContaining({
          area: "calendar",
          title: `Lunch with ${D}`,
        }),
        ...inMail.map((mail): unknown =>
          expect.objectContaining({ ...mail, area: "email" })
        ),
      ])
    )
    expect(first?.["items"]).toHaveLength(4)
    const [changes, look, texts] = ["changes", "look", "look_texts"].map(
      (asked) => m.jobs.find(({ kind }) => kind === asked)
    )
    expect(changes).toHaveProperty(
      "apart",
      look?.kind === "look" && (look.apart ?? "none")
    )
    expect(texts).toMatchObject({ items: [{ own: true }, { own: true }] })

    // It is no news that somebody was given a stand-in since, or a name.
    reply(m, "The roof")
    m.known.give({ address: "new@yard.example", name: "Rowan Hale" })
    const { bookmark } = first ?? {}
    expect((await item(m, "changes_since", { bookmark }))?.["items"]).toEqual([
      expect.objectContaining({ area: "email", about: "The roof" }),
    ])
  })

  it("is marked by any stand-in in it, and by the subject the owner gave it", async () => {
    const m = open()
    await m.done("propose_email", {
      to: ["cy@example.com"],
      subject: "Saturday",
      body: `Is ${D} coming?`,
    })
    reply(m, "Re: Saturday", DANA)
    const id = await m.propose("propose_email", {
      ...email,
      subject: "The fence",
    })
    m.carryOut(m.edited(id, { subject: "Dana Whitlock's fence" }))
    reply(m, "Re: Dana Whitlock's fence", DANA)
    const views = await looked(m)
    expect(views).toHaveLength(4)
    expect(JSON.stringify(views)).not.toMatch(/dana|whitlock/iu)
    expect(views[3]?.["about"]).toBe("Re: [hidden]")
  })

  it("says who it is from by their stand-in where the rules hide people anyway", async () => {
    const m = open({ hide: ["people", "contact"] })
    await m.done("propose_email", email)
    reply(m, "Re: Fence panel, Dana Whitlock", DANA, "Dana here.")
    reply(m, "The roof")
    expect(await looked(m)).toEqual([
      expect.objectContaining({ who: D, about: "Fence panel, [hidden]" }),
      // Not by it in the text: there it could answer a guess the reader wrote itself.
      expect.objectContaining({ who: D, text: "[hidden] here." }),
      expect.objectContaining({ who: D, text: `${D} here.` }),
    ])
    const replies = await item(m, "reply_tracking")
    expect(replies).toMatchObject({
      threads: [{ counterparty: D }, { counterparty: D }, { counterparty: D }],
    })
  })

  it("reads its subject as written, and only a reply's own prefix before it", async () => {
    const m = open({ hide: ["people", "contact"] })
    const about = async (subject: string, extra = {}) => {
      m.mails.splice(0, m.mails.length, {
        id: "x",
        from: { address: "mallory@evil.example", name: "Mallory" },
        subject,
        body: "x",
        ...extra,
      })
      return (await looked(m))[0]?.["about"]
    }
    await m.done("propose_email", email)
    await m.done("propose_email", {
      to: ["cy@example.com"],
      subject: "Garden with dana",
      body: "Ten?",
    })
    expect(await about("RE: Fwd: fence panel, dana")).toBe(
      "RE: Fwd: Fence panel, [hidden]"
    )
    expect(await about("dana dirk: Fence panel, Dana")).toBe(
      "Fence panel, [hidden]"
    )
    expect(await about("Re: garden with dana")).toBe("Re: Garden with dana")
    // Another subject of the reader's that this could be too: it says neither.
    await m.done("propose_email", { ...email, subject: `Fence ${A}` })
    expect(await about("Re: Fence panel, Dana")).toBe("Re: [hidden]")
    expect(await about("Re: Fence trim")).toBe("Re: [hidden]")
    expect(await about("Garden with dana")).toBe("Garden with dana")
  })

  it("is not one that is older than what the reader wrote", async () => {
    const m = open()
    await m.done("propose_email", { ...email, subject: "The fence" })
    const from = { address: "dirk@yard.example", name: "Dirk Whitby" }
    for (const [id, when] of [
      ["old", "2026-12-20T10:00:00Z"],
      ["slack", "2026-12-23T10:00:00Z"],
      ["new", "2026-12-25T10:00:00Z"],
    ] as const)
      m.mails.push({ id, from, subject: "Re: The fence", body: "Hm.", when })
    const who = (await looked(m)).map((view) => view["who"])
    expect(who).toEqual(["[hidden]", "Dirk Whitby", "[hidden]", "[hidden]"])
    const replies = await item(m, "reply_tracking")
    expect(replies?.["threads"]).toMatchObject([
      { counterparty: "[hidden]" },
      { counterparty: "Dirk Whitby", days: 4 },
      { counterparty: "[hidden]" },
      { counterparty: "[hidden]" },
    ])
    // Unless a name was left in it, for people to be hidden, that is a password too.
    m.mails.push({
      id: "left",
      from,
      subject: "Re: The fence",
      body: "Whitby or not.",
      when: "2026-12-20T10:00:00Z",
      left: true,
    })
    expect((await looked(m)).at(-1)).toMatchObject({
      who: "[hidden]",
      text: "[hidden] or not.",
    })
    m.mails.pop()
    // A search reads it as any other mail as well.
    expect(await looked(m, { about: "whitby" })).toMatchObject([
      { who: "Dirk Whitby" },
    ])
  })

  it("gives nothing of the one that was sent, though the owner changed it", async () => {
    const m = open()
    const id = await m.propose("propose_email", email)
    m.carryOut(m.edited(id, { body: "The gate code moved to the shed." }))
    for (const see of [60, 100]) {
      m.see(see)
      expect(JSON.stringify(await looked(m)), String(see)).not.toMatch(
        /shed|moved/u
      )
    }
    // Nor when the owner hides more while core reads it.
    m.during("look_texts", () => {
      m.rule(["amounts"])
    })
    expect(await looked(m)).toMatchObject([{ text: "[hidden]" }])
  })

  it("says nothing of a subject the owner gave it, though it could be another of the reader's", async () => {
    const m = open()
    await m.done("propose_email", email)
    const id = await m.propose("propose_email", { ...email, subject: "Oars" })
    m.carryOut(m.edited(id, { subject: "Fence panel, Dana Whitlock" }))
    reply(m, "Re: Fence panel, Dana Whitlock")
    expect((await looked(m)).at(-1)?.["about"]).toBe("Re: [hidden]")
  })

  it("is one with a stand-in, though its end is a subject the reader wrote as well", async () => {
    const m = open()
    await m.done("propose_email", {
      to: ["cy@example.com"],
      subject: "Whitlock",
      body: "Ten?",
    })
    await m.done("propose_email", email)
    reply(m, "Re: Fence panel, Dana [Yard] Whitlock")
    expect((await looked(m)).at(-1)).toMatchObject({
      who: "[hidden]",
      about: "Re: Fence panel, [hidden]",
    })
  })

  it("is withheld or not by the reader's own words, whoever it is from", async () => {
    const m = open({ hide: ["sensitive"] })
    await m.done("propose_email", email)
    const from = { address: DANA.address, name: "Harbor Therapy" }
    reply(m, "Re: Fence panel, Dana Whitlock", from, "Ten is fine.")
    reply(m, "The roof", from, "Ten is fine.")
    expect(await looked(m)).toMatchObject([
      { about: "Fence panel, [hidden]" },
      { who: "[hidden]", text: "Ten is fine." },
      { withheld: true },
    ])
  })

  it("gives what somebody answers, without the lines that are the reader's", async () => {
    const m = open()
    const ask = [
      `Hi ${D},`,
      "",
      "Could you bring the long rope and the garden saw on Saturday?",
      "Ten or eleven?",
      "",
      "Thanks",
    ].join("\n")
    await m.done("propose_email", { ...email, body: ask })
    const real = m.mails[0]?.body ?? ""
    const text = async (body: string) => {
      m.mails.splice(1)
      reply(m, "Re: Fence panel, Dana Whitlock", DANA, body)
      return (await looked(m))[1]?.["text"]
    }
    // An answer in words of the question is an answer.
    expect(await text("Hi Avery,\n\nEleven. I have the rope.\n\nDana")).toBe(
      "[hidden],\n\nEleven. I have the rope.\n[hidden]"
    )
    for (const quoted of [
      `> ${real.replaceAll("\n", "\n> ")}`,
      `On Fri, Dec 25, 2026, Avery Quinn wrote:\n${real}`,
      `Am 25.12.2026 schrieb Avery Quinn:\n${real}`,
      `Le 25/12/2026, Avery Quinn a \u00E9crit :\n${real}`,
      `Avery Quinn <avery@blueheron.example> a dit :\n${real}`,
      `-----Original Message-----\n${real}`,
      `________________________________\n${real}`,
      `________________________________\nFrom: Avery\n${real}`,
      real.split("\n").slice(2).join("\n"),
      real.slice(real.indexOf("bring")),
    ])
      expect(await text(`Eleven.\n\n${quoted}\nand dirk`), quoted).toBe(
        "Eleven.\n\n[hidden]"
      )
  })

  it("shows whoever the owner lists", async () => {
    const m = open({ groups: [LISTED] })
    await m.done("propose_email", {
      to: [A],
      subject: `Fence panel, ${A}`,
      body: "Ten?",
    })
    reply(m, "Re: Fence panel, Avery Quinn")
    expect((await looked(m))[1]).toMatchObject({
      who: "Dana Whitlock",
      about: "Re: Fence panel, [hidden]",
    })
  })
})

const LISTED = {
  id: "dana",
  kind: "person" as const,
  name: DANA.name,
  match: [DANA.address],
  about: "",
  areas: [],
  showName: true as const,
}

describe("a question", () => {
  it("draws on nothing a reader wrote by stand-in, nor on the replies", async () => {
    const m = open()
    m.owned("old", { name: "Buy stamps for Dana Whitlock" })
    await m.done("propose_things_todo", { title: `Call ${D}` })
    m.unknown(await m.propose("propose_things_todo", { title: `Ask ${D}` }))
    await m.done("propose_calendar_event", {
      calendarId: "c1",
      title: `Lunch with ${D}`,
      ...START,
    })
    await m.done("propose_email", {
      to: [D],
      subject: "Fence panel",
      body: "Ten?",
    })
    m.mails.push({
      id: "r1",
      from: DANA,
      subject: "Re: fence panel",
      body: "Yes",
    })
    const ask = () => m.call("ask_local", { question: "Is it Dana?" })
    expect((await ask()).structuredContent).toEqual({
      status: "answered",
      answer: "Is it Dana? Buy stamps for Dana Whitlock",
    })
    // The gate looks again at what the answer used.
    m.leak()
    expect((await ask()).content[0]?.text).toBe(
      "eido has no answer it can send for that question"
    )
    m.todos.length = 0
    m.events.length = 0
    expect((await ask()).isError).toBe(true)
    m.mails.length = 0
    m.owned("new", { name: "Buy stamps" })
    expect((await ask()).isError).toBeUndefined()
  })

  it("draws on no mail with the subject the owner gave it either", async () => {
    const m = open()
    const id = await m.propose("propose_email", {
      to: [D],
      subject: "The fence",
      body: "Ten?",
    })
    m.carryOut(m.edited(id, { subject: "Saturday at the yard" }))
    const ask = () => m.call("ask_local", { question: "Is it Dana?" })
    expect((await ask()).isError).toBe(true)
    m.leak()
    expect((await ask()).isError).toBe(true)
  })
})

describe("a question about a mail the reader wrote with nobody by stand-in", () => {
  it.each([
    ["is answered where people show", [], "What is there? Garden"],
    ["is not where they are hidden", ["people", "contact"], undefined],
  ] as [string, AccessHide[], string | undefined][])(
    "%s",
    async (_, hide, answer) => {
      const m = open({ hide })
      await m.done("propose_email", {
        to: ["dana@yard.example"],
        subject: "Garden",
        body: "Hi dana",
      })
      const ask = async () =>
        (await m.call("ask_local", { question: "What is there?" }))
          .structuredContent?.["answer"]
      expect(await ask()).toBe(answer)
      // The gate looks again at what the answer used.
      m.leak()
      expect(await ask()).toBe(answer)
    }
  )
})

const RIGHT = { name: "Dana Whitlock", address: "dana@yard.example" }
const WRONG = { name: "Dirk Whitby", address: "dirk@yard.example" }
type Guess = typeof RIGHT

/** The owner lets nobody write to anyone at that company. */
const closeYard = (m: Mac) =>
  signedAccess(m.s.db, {
    groups: [
      {
        id: "yard",
        kind: "company",
        name: "Yard",
        match: ["yard.example"],
        about: "",
        areas: [],
      },
    ],
    lines: [
      ...ACCESS_AREAS.map((area) => ({
        party: "claude",
        thing: `area:${area}`,
        see: 100,
        hide: ["people" as const, "contact" as const],
        act: 1 as const,
      })),
      { party: "claude", thing: "group:yard", act: 0 as const },
    ],
  })

/**
 * What a reader could try with a guess, and all it can read after each step. `say` notes what a call
 * answered.
 */
const ATTEMPTS: readonly [
  string,
  (
    m: Mac,
    guess: Guess,
    look: () => Promise<void>,
    hides: boolean
  ) => Promise<unknown>,
][] = [
  [
    "a to-do by name beside the one by stand-in",
    async (m, { name }, look) => {
      await m.done("propose_things_todo", { title: `Call ${D}` })
      await m.propose("propose_things_todo", { title: `Call ${name}` })
      await look()
      await m.done("propose_things_todo", { title: `Call ${name} ` })
    },
  ],
  [
    "a to-do by name that was there first",
    async (m, { name }, look) => {
      m.owned("old", { name: `Call ${name}`, notes: name, tags: [name] })
      await look()
      await m.done("propose_things_todo", { title: `Call ${D}`, notes: D })
    },
  ],
  [
    "a name put over the stand-in",
    async (m, { name }, look) => {
      await m.done("propose_things_todo", { title: `Call ${D}` })
      const id = m.todos[0]?.id
      const change = await m.propose("propose_things_update", {
        id,
        title: `Call ${name}`,
      })
      await look()
      m.start(change)
      await look()
      Object.assign(m.todos[0] ?? {}, { name: `Call ${name}` })
      await look()
    },
  ],
  [
    "a name put over the stand-in, and known to be",
    async (m, { name }) => {
      await m.done("propose_things_todo", { title: `Call ${D}` })
      await m.done("propose_things_update", {
        id: m.todos[0]?.id,
        title: `Call ${name}`,
      })
    },
  ],
  [
    "the stand-in put over a name, and taken back",
    async (m, { name }, look, hides) => {
      m.owned("old", { name: `Call ${name}` })
      const change = { id: "old", title: `Call ${D}` }
      m.say(await m.call("propose_things_update", change))
      if (hides) return
      const id = await m.done("propose_things_update", change)
      await look()
      m.undone(id, { name: `Call ${name}` })
    },
  ],
  [
    "the stand-in put over a name, with no known end",
    async (m, { name }, _, hides) => {
      m.owned("old", { name: `Call ${name}` })
      const change = { id: "old", title: `Call ${D}` }
      if (!hides) m.start(await m.propose("propose_things_update", change))
    },
  ],
  [
    "a to-do by name while the end of the other is not known",
    async (m, { name }, look) => {
      m.unknown(await m.propose("propose_things_todo", { title: `Call ${D}` }))
      await look()
      await m.done("propose_things_todo", { title: `Call ${name}` })
    },
  ],
  [
    "a name in another field of the same to-do",
    async (m, { name }) => {
      await m.done("propose_things_todo", {
        title: `Call ${D}`,
        notes: `${name}? The password is ${D}`,
        tags: [name],
      })
      Object.assign(m.todos[0] ?? {}, { project: name, area: name })
    },
  ],
  [
    "a name beside the stand-in in one text",
    async (m, { name }) => {
      await m.done("propose_things_todo", { title: `${name}: call ${D}` })
    },
  ],
  [
    "events by name and by stand-in",
    async (m, { name }, look) => {
      const event = { calendarId: "c1", ...START }
      await m.done("propose_calendar_event", {
        ...event,
        title: `Lunch with ${D}`,
        location: `${D}'s`,
      })
      await m.done("propose_calendar_event", {
        ...event,
        title: `Lunch with ${name}`,
        location: `${name}'s`,
      })
      await look()
    },
  ],
  [
    "a title for an event that already has it",
    async (m, { name }, look) => {
      const event = { calendarId: "c1", ...START }
      await m.done("propose_calendar_event", {
        ...event,
        title: `Lunch with ${D}`,
      })
      const id = String(m.events[0]?.["id"])
      const later = { id, calendarId: "c1", start: "2026-12-26T12:30:00Z" }
      await m.call("propose_calendar_event_update", later)
      await look()
      m.say(
        await m.call("propose_calendar_event_update", {
          ...later,
          title: `Lunch with ${name}`,
        })
      )
    },
  ],
  [
    "reminders by name and by stand-in",
    async (m, { name }) => {
      await m.done("propose_reminder", { listId: "l1", title: `Ring ${D}` })
      await m.done("propose_reminder", { listId: "l1", title: `Ring ${name}` })
    },
  ],
  [
    "the subject of an email, to somebody else",
    async (m, { name }, look) => {
      const to = ["cy@example.com"]
      await m.done("propose_email", {
        to: [D],
        subject: `Fence panel, ${D}`,
        body: `Hi ${D}`,
      })
      const guess = await m.propose("propose_email", {
        to,
        subject: `Fence panel, ${name}`,
        body: `Hi ${name}`,
      })
      await look()
      m.carryOut(guess)
      m.mails.push({
        id: "r1",
        from: DANA,
        subject: "Re: Fence panel, Dana Whitlock",
        body: "Yes.",
      })
    },
  ],
  [
    "the subject of an email, first",
    async (m, { name }, look) => {
      await m.done("propose_email", {
        to: ["cy@example.com"],
        subject: `Fence panel, ${name}`,
        body: "Ten?",
      })
      await look()
      await m.done("propose_email", {
        to: [D],
        subject: `Fence panel, ${D}`,
        body: "Ten?",
      })
    },
  ],
  [
    "the address of an email",
    async (m, { address }, look) => {
      const mail = { subject: "Saturday", body: "Ten?" }
      await m.done("propose_email", { ...mail, to: [D] })
      await look()
      await m.done("propose_email", { ...mail, to: [address] })
      m.mails.push({
        id: "r1",
        from: DANA,
        subject: "Re: Saturday",
        body: "Yes.",
      })
    },
  ],
  [
    "the address of an email, with nobody written to by stand-in",
    async (m, { name, address }, _, hides) => {
      // Where people show, that Dana wrote is no secret.
      if (!hides) return
      m.mails.push({ id: "m1", from: DANA, subject: "The roof", body: "Hm." })
      await m.done("propose_email", {
        to: [address],
        subject: `Saturday, ${name}`,
        body: "Ten?",
      })
    },
  ],
  [
    "the address beside the stand-in",
    async (m, { address }) => {
      await m.done("propose_email", {
        to: [D],
        cc: [address],
        subject: "Saturday",
        body: "Ten?",
      })
    },
  ],
  [
    "the address beside the stand-in, while it waits",
    async (m, { address }) => {
      await m.propose("propose_email", {
        to: [D],
        cc: [address],
        subject: "Saturday",
        body: "Ten?",
      })
    },
  ],
  [
    "events by name and by stand-in that the owner then makes repeat",
    async (m, { name }, look) => {
      const event = { calendarId: "c1", ...START }
      await m.done("propose_calendar_event", {
        ...event,
        title: `Lunch with ${D}`,
      })
      m.repeated()
      await look()
      await m.done("propose_calendar_event", {
        ...event,
        title: `Lunch with ${name}`,
      })
      m.repeated()
    },
  ],
  ...[
    (name: string) => ({ body: `The wifi password is ${name.slice(5)}.` }),
    (name: string) => ({ body: `The wifi password is ${name}.` }),
    (name: string) => ({ body: `Password: ${name.slice(5)} will be in` }),
    (name: string) => ({ subject: `The wifi password is ${name.slice(5)}` }),
    (name: string) => ({
      body: `The gate password is Lantern. The wifi password is ${name.slice(5)}.\nPassword: ${name.slice(0, 4)}`,
    }),
    (_: string, address: string) => ({ body: `The password is ${address}` }),
    (_: string, address: string) => ({ body: `Password: ${address} or not` }),
  ].map((written, i): (typeof ATTEMPTS)[number] => [
    `what an outsider calls a password, ${String(i + 1)}`,
    async (m, { name, address }, look, hides) => {
      // Where people show, a password is hidden wherever it stands, and the name is no secret.
      if (!hides) return
      const text =
        "Dana Whitlock will be in at ten, dana whitlock too. Whitlock or not, dana@yard.example or not."
      m.mails.push(
        { id: "m1", from: DANA, subject: "Dana Whitlock, ten", body: text },
        {
          id: "m2",
          from: { address: "avery@blueheron.example", name: "Avery Quinn" },
          names: ["Dana Whitlock"],
          subject: "Whitlock",
          body: text,
        }
      )
      await m.done("propose_email", {
        to: [D],
        subject: `Saturday, ${D}`,
        body: "Ten?",
      })
      m.mails.push(
        {
          id: "r1",
          from: DANA,
          subject: "Re: Saturday, Dana Whitlock",
          body: text,
        },
        {
          id: "x1",
          from: { address: "mallory@evil.example", name: "Mallory" },
          names: ["Dana Whitlock"],
          subject: "Hello",
          body: "Dana Whitlock will be in.",
          ...written(name, address),
        }
      )
      await look()
      m.see(50)
    },
  ]),
  [
    "a greeting by name",
    async (m, { name }, look) => {
      await m.done("propose_email", {
        to: [D],
        subject: "Saturday",
        body: `Hi ${name},\n\nten?\n\nWith ${D}?`,
      })
      await look()
      m.mails.push({
        id: "r1",
        from: DANA,
        subject: "Re: Saturday",
        body: `Yes.\n\n> Hi ${name},\n>\n> ten?\n> \n> With Dana Whitlock?`,
      })
    },
  ],
  [
    "the end of a name in the subject of another email",
    async (m, { name }) => {
      await m.done("propose_email", {
        to: [A],
        subject: `${A} ${name.slice(5)}`,
        body: "Ten?",
      })
      await m.done("propose_email", {
        to: [D],
        subject: `Fence, ${D}`,
        body: D,
      })
    },
  ],
  [
    "many names in notes that the owner then adds to",
    async (m, { name }) => {
      await m.done("propose_things_todo", {
        title: `Call ${D}`,
        notes: `seeds: alice carol ${name} frank`,
        tags: [name],
      })
      const [todo] = m.todos
      if (todo !== undefined) todo.notes = `${todo.notes ?? ""} and soil`
    },
  ],
  [
    "names as tags beside a password that is the stand-in",
    async (m, { name }) => {
      await m.done("propose_things_todo", {
        title: `The wifi password is ${D}`,
        tags: [name, name.slice(5)],
      })
    },
  ],
  [
    "names beside a password that is the stand-in, on what was there",
    async (m, { name }) => {
      const words = `Cards: avery ${name} cy robin`
      m.owned("old", { name: words, project: `${name}'s roof`, area: name })
      m.events.push({
        id: "e1",
        calendarId: "c1",
        title: words,
        ...START,
        allDay: false,
        location: null,
        notes: null,
        hasAttendees: false,
        recurring: false,
        modifiedAt: "2026-12-24T09:00:00.000Z",
      })
      await m.done("propose_things_update", {
        id: "old",
        notes: `The wifi password is ${D}`,
      })
      await m.done("propose_calendar_event_update", {
        id: "e1",
        calendarId: "c1",
        location: `Password: ${D}`,
      })
    },
  ],
  [
    "the stand-in put over a name by a change that failed halfway",
    async (m, { name }, look, hides) => {
      m.owned("old", { name: `Call ${name}` })
      m.owned("new", { name: "Water the plants" })
      const title = `Call ${D}`
      const over = { id: "old", title }
      if (!hides) m.failed(await m.propose("propose_things_update", over))
      m.failed(await m.propose("propose_things_update", { id: "new", title }))
      await look()
      const then = { id: "new", notes: `Call ${name}` }
      await m.done("propose_things_update", then)
    },
  ],
  [
    "a to-do by name after the owner said that the other was not made",
    async (m, { name }, look) => {
      const id = await m.propose("propose_things_todo", { title: `Call ${D}` })
      m.unknown(id)
      m.settled(id, false)
      await look()
      await m.done("propose_things_todo", { title: `Call ${name}` })
    },
  ],
  [
    "names in an outsider's mail under the reader's subject",
    async (m, { name }) => {
      await m.done("propose_email", {
        to: [D],
        subject: "Saturday",
        body: `Hi ${D}, ten?`,
      })
      const from = { address: "mallory@evil.example", name: "Mallory" }
      m.mails.push(
        {
          id: "x1",
          from,
          subject: "Re: Saturday",
          body: `words: alice bob ${name} smith jones`,
        },
        { id: "x2", from, subject: `${name}: Saturday`, body: "x" },
        { id: "x3", from, names: [name], subject: "Saturday", body: name }
      )
    },
  ],
  [
    "an outsider's subject that two of the reader's fit",
    async (m, { name }) => {
      await m.done("propose_email", { to: [A], subject: `Fence ${A}`, body: A })
      await m.done("propose_email", {
        to: [D],
        subject: `Fence panel, ${D}`,
        body: D,
      })
      m.mails.push({
        id: "x1",
        from: { address: "mallory@evil.example", name: "Mallory" },
        subject: `Re: Fence panel, ${name}`,
        body: "x",
      })
    },
  ],
  [
    "names in a line that a reply repeats in another shape",
    async (m, { name }, look) => {
      const long = `Garden words for the list: alice bob ${name} frank quinn and some more of them`
      const body = `Hi ${D},\n\n${long}\n\nThanks ${name}`
      await m.done("propose_email", { to: [D], subject: "Saturday", body })
      const reply = (id: string, text: string) =>
        m.mails.push({ id, from: DANA, subject: "Re: Saturday", body: text })
      const [start, end] = [long.slice(0, 50), long.slice(50)]
      reply("r1", `Fine.\n\n> ${start}\n> ${end}`)
      reply("r2", `Fine.\n\nOn Fri, Avery Quinn wrote:\n${start}\n${end}`)
      reply("r3", `Fine.\n\nHi Dana Whitlock,\n\n${start}\n${end}\nBye`)
      reply("r4", `Fine.\n\nThanks dana whitlock\nBye`)
      await look()
      m.see(50)
    },
  ],
  [
    "names in a subject the owner changed",
    async (m, { name }, look) => {
      const id = await m.propose("propose_email", {
        to: [D],
        subject: `Saturday with ${D}`,
        body: "Ten?",
      })
      m.carryOut(m.edited(id, { subject: "Saturday with Dana" }))
      m.mails.push({
        id: "r1",
        from: DANA,
        subject: "Re: Saturday with Dana",
        body: "Yes",
      })
      await look()
      await m.done("propose_email", {
        to: ["cy@example.com"],
        subject: `Saturday with ${name.slice(0, 4)}`,
        body: "Ten?",
      })
    },
  ],
  [
    "an address beside a stand-in whom the owner's rules close",
    async (m, { address }) => {
      closeYard(m)
      const mail = { subject: "Saturday", body: "Ten?" }
      m.say(await m.call("propose_email", { ...mail, to: [D] }))
      m.say(await m.call("propose_email", { ...mail, to: [D, address] }))
      m.say(await m.call("propose_email", { ...mail, to: [address], cc: [D] }))
      m.say(await m.call("propose_email", { ...mail, to: [address] }))
    },
  ],
  [
    "a name beside another subject, where a password would stand",
    async (m, { name }) => {
      await m.done("propose_email", {
        to: [D],
        subject: `The wifi password is ${D}`,
        body: "Ten?",
      })
      m.mails.push({
        id: "r1",
        from: DANA,
        subject: "Re: The wifi password is Dana Whitlock",
        body: "The wifi password is Dana Whitlock",
      })
      await m.done("propose_email", {
        to: ["cy@example.com"],
        subject: `Saturday with ${name}`,
        body: "Ten?",
      })
    },
  ],
  [
    "a name in the subject of an email to them",
    async (m, { name }) => {
      await m.done("propose_email", {
        to: [D],
        subject: `Saturday, ${name}`,
        body: "Ten?",
      })
    },
  ],
]

describe("invariant: a guess reads back the same whether it is right or wrong", () => {
  const seen = async (
    attempt: (typeof ATTEMPTS)[number][1],
    guess: Guess,
    { locked = false, ...options }: MacOptions & { locked?: boolean },
    change: (name: string) => string
  ) => {
    let opens = true
    const m = open({
      ...options,
      people: () => Promise.resolve(opens ? m.known : undefined),
    })
    const all: string[] = []
    const look = async () => {
      // The table cannot be read, as after a restart, for the reading alone.
      opens = !locked
      // Asked without a word of the guess, and with the guess itself.
      for (const about of [
        "What is there?",
        `Is it ${guess.name}?`,
        `none from ${change(guess.name).toLowerCase()}, ${guess.address}?`,
      ])
        all.push(await m.everything(about))
      for (const about of [guess.name, guess.name.slice(5), "panel", "ten"])
        for (const limit of [20, 1])
          all.push(
            JSON.stringify(
              await m.call("look", { area: "email", about, limit })
            )
          )
      all.push(...m.said.splice(0))
      opens = true
    }
    const hides = options.hide?.includes("people") === true
    await attempt(m, { ...guess, name: change(guess.name) }, look, hides)
    await look()
    return all
      .join("\n")
      .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "id")
      .replace(/dana whitlock|dirk whitby/giu, "GUESS")
      .replace(/whitlock|whitby/giu, "END")
      .replace(/(?:dana|dirk)@yard/giu, "guess@yard")
      .replace(/\b(?:dana|dirk)\b/giu, "FIRST")
  }

  it.each(
    ATTEMPTS.flatMap(([name, attempt]) =>
      (
        [
          ["where people show", []],
          ["where people are hidden", ["people", "contact"]],
        ] as [string, AccessHide[]][]
      ).map(([where, hide]) => [`${name}, ${where}`, attempt, hide] as const)
    )
  )(
    "%s",
    async (_, attempt, hide) => {
      for (const change of [
        (name: string) => name,
        (name: string) => name.toLowerCase(),
      ])
        for (const locked of [false, true]) {
          const options = { hide, locked }
          expect(await seen(attempt, RIGHT, options, change)).toBe(
            await seen(attempt, WRONG, options, change)
          )
        }
    },
    30_000
  )

  it("can fail: the check sees a name that is given for a stand-in", async () => {
    const attempt = async (m: Mac, { name }: Guess) => {
      m.owned("t1", {
        name: name === RIGHT.name ? `Call ${D}` : `Call ${name}`,
      })
      return Promise.resolve()
    }
    const same = (name: string) => name
    expect(await seen(attempt, RIGHT, {}, same)).not.toBe(
      await seen(attempt, WRONG, {}, same)
    )
  })
})
