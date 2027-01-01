import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
  validateGatePrepareApproval,
  validateIntent,
} from "@eido/schemas"
import type { GateAccessRules, KnownPerson } from "@eido/schemas"
import { APPLE_CONNECTOR } from "../apple/apple-routes"
import { resendApproved } from "../altered-approval"
import { runProblem } from "../decisions/run"
import { stepRules } from "../decisions/step-rules"
import { createExecutor } from "../executor"
import {
  decidePending,
  editIntent,
  expireAgain,
  expireAllClosed,
  expireLapsed,
  pendingIntents,
  propose,
  renewIntent,
  transition,
  waitingSteps,
} from "../intents"
import { mailsSentUnasked } from "../mail-unasked"
import { prepared } from "../phone/approvals"
import {
  passkeyApprover,
  setup,
  signedAccess,
  WEBAUTHN,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { createAssistantServer } from "./mcp"
import { contextOf, keyed, mailRules, openRules } from "./rules.test-support"
import { offeredTools } from "./tools"
import { AGAIN_NOTE } from "../stand-ins/card-note"
import { fakePeople } from "../stand-ins/reader.test-support"
import { NOT_FOR_YOU } from "./types"

// Proposals that name people by their stand-ins (ADR 0025), from the remote client's call to what
// is stored and shown to the owner. The table of stand-ins is a fake; every person is made up.

const NOW = Date.parse("2026-12-24T10:00:00.000Z")
const DANA = "[Person KQR13]"
const AVERY = "[Person KQR21]"
const KNOWN: readonly KnownPerson[] = [
  { address: "dana@yard.example", name: "Dana Whitlock" },
  { address: "avery@blueheron.example", name: "Avery Quinn" },
]
const EMAIL = { subject: "Saturday", body: "Could we meet at ten?" }

const open: Setup[] = []
afterEach(() => {
  for (const s of open.splice(0)) s.cleanup()
})

function reviewed(name: string) {
  const checked = validateConnectorManifest(
    structuredClone(REVIEWED_MANIFESTS[name])
  )
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

const CALENDARS = {
  calendars: [{ id: "c1", title: "Home", writable: true }],
}
const TODO = {
  id: "t1",
  name: "Call Dana Whitlock",
  status: "open",
  notes: "",
  tags: [],
  area: null,
  project: null,
  dueDate: null,
  activationDate: null,
  modificationDate: null,
  creationDate: null,
}
const BODIES: Readonly<Record<string, unknown>> = {
  "/apple/calendars": CALENDARS,
  "/apple/reminder-lists": {
    calendars: [{ id: "l1", title: "Home", writable: true }],
  },
  "/things/items/t1": TODO,
  "/things/projects": { projects: [] },
  "/things/areas": { areas: [] },
}

/** A gate where every step may run unasked, unless `rules` say otherwise. */
function made(
  people = fakePeople(KNOWN),
  {
    rules,
    readable = true,
  }: { rules?: GateAccessRules; readable?: boolean } = {}
) {
  const s = setup(["gmail", "things", APPLE_CONNECTOR].map(reviewed))
  open.push(s)
  if (rules === undefined) openRules(s.db, 2)
  else signedAccess(s.db, rules)
  const ran: string[] = []
  // A server of its own each time it is asked for, as after a restart.
  const call = async (name: string, args: Record<string, unknown>) => {
    const context = contextOf(s, {
      now: () => NOW,
      mailSenders: () =>
        Promise.resolve([
          { connector: "gmail", address: "owner@example.invalid" },
        ]),
      dataPlane: ({ path }) =>
        path in BODIES
          ? { status: 200, body: BODIES[path] }
          : { status: 404, body: {} },
      execute: (id) => {
        ran.push(id)
        transition(s.db, id, "executed", "executor")
        return Promise.resolve()
      },
    })
    const reply = await createAssistantServer({
      offers: () =>
        offeredTools(s.db, ["email", "proposals", "status", "things"], context),
      context: () => context,
      people: () => Promise.resolve(readable ? people : undefined),
    }).handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: keyed(name, args) },
    })
    if (reply === undefined || !("result" in reply))
      throw new Error(JSON.stringify(reply))
    return reply.result as {
      isError?: true
      content: { text: string }[]
      structuredContent?: Record<string, unknown>
    }
  }
  const row = (id: string) =>
    s.db.prepare("SELECT * FROM intents WHERE id = ?").get(id)
  const proposed = async (name: string, args: Record<string, unknown>) => {
    const { structuredContent, content } = await call(name, args)
    if (structuredContent === undefined) throw new Error(content[0]?.text)
    return {
      id: String(structuredContent["proposalId"]),
      state: structuredContent["state"],
      duplicate: structuredContent["duplicate"] === true,
    }
  }
  const approve = passkeyApprover(s.db)
  return {
    s,
    people,
    ran,
    call,
    propose: proposed,
    email: (args: Record<string, unknown>) =>
      proposed("propose_email", { ...EMAIL, ...args }),
    row,
    approve,
    payload: (id: string): unknown =>
      JSON.parse(String(row(id)?.["payload_json"])),
    /** The owner approves an email and it is sent. */
    send: (id: string) => {
      approve(id)
      transition(s.db, id, "executed", "executor")
    },
    /** What the owner's screen gets for the card, and what they sign. */
    card: async (id: string) => {
      const reply = await prepared(
        { db: s.db, policy: s.policy, webAuthn: WEBAUTHN },
        id,
        () => new Date()
      )
      const card = validateGatePrepareApproval(reply.body)
      if (!card.ok) throw new Error(card.errors.join("; "))
      return card.value
    },
    /** All the control database holds, byte for byte. */
    stored: () => {
      const file = join(s.dataDir, "copy.db")
      s.db.prepare("VACUUM INTO ?").run(file)
      return readFileSync(file, "latin1")
    },
  }
}

type Made = ReturnType<typeof made>

const ASKED = mailRules(1, { ask: ["dana@yard.example", "max@yard.example"] })
/** The reader may write to neither of them. */
const closed: GateAccessRules = {
  ...ASKED,
  lines: ASKED.lines.map((line) =>
    line.thing.startsWith("group:") ? { ...line, act: 0 } : line
  ),
}

describe("a proposal with stand-ins", () => {
  it("holds the real person in what is stored, shown and signed, and says so on the card", async () => {
    const m = made()
    const email = await m.email({
      to: [DANA],
      cc: ["cy@example.com"],
      subject: `Meeting ${AVERY}`,
      body: `Hi ${DANA},\n\n${AVERY} can come at ten.`,
    })
    const args = {
      to: ["dana@yard.example"],
      cc: ["cy@example.com"],
      subject: "Meeting Avery Quinn",
      body: "Hi Dana Whitlock,\n\nAvery Quinn can come at ten.",
    }
    expect(m.payload(email.id)).toMatchObject({ args })
    const card = await m.card(email.id)
    expect(JSON.parse(card.payload)).toMatchObject({
      kind: "email.send",
      from: "owner@example.invalid",
      recipientDomains: [
        { domain: "yard.example", kind: "business" },
        { domain: "example.com", kind: "business" },
      ],
      args,
    })
    expect(card).toMatchObject({
      rationaleFrom: "gate",
      rationale:
        'Proposed by Claude through the eido connector. Approve only if you asked for it. Claude knows these people only by stand-ins. eido filled in "Dana Whitlock", dana@yard.example; "Avery Quinn", avery@blueheron.example. Check that they are the right people.',
    })
    expect(m.people.kept()).toContain(
      `Hi ${DANA},\n\n${AVERY} can come at ten.`
    )
  })

  it("holds them in a to-do, an event, a reminder and a project alike", async () => {
    const m = made()
    const start = "2026-12-25T10:00:00Z"
    const end = "2026-12-25T11:00:00Z"
    for (const [name, args, stored] of [
      [
        "propose_things_todo",
        { title: "Fence", checklist: [`Ask ${DANA}`, AVERY] },
        {
          title: "Fence",
          checklist: ["Ask Dana Whitlock", "Avery Quinn"],
        },
      ],
      [
        "propose_things_project",
        { title: "Roof", notes: `With ${AVERY}` },
        { title: "Roof", notes: "With Avery Quinn" },
      ],
      [
        "propose_things_update",
        { id: "t1", notes: `Bring ${AVERY}` },
        { id: "t1", notes: "Bring Avery Quinn" },
      ],
      [
        "propose_reminder",
        { listId: "l1", title: `Ring ${DANA}`, notes: AVERY },
        { listId: "l1", title: "Ring Dana Whitlock", notes: "Avery Quinn" },
      ],
      [
        "propose_calendar_event",
        {
          calendarId: "c1",
          title: `Lunch with ${DANA}`,
          location: `${AVERY}'s office`,
          start,
          end,
        },
        {
          title: "Lunch with Dana Whitlock",
          location: "Avery Quinn's office",
        },
      ],
    ] as const) {
      const { id, state } = await m.propose(name, args)
      expect(state).toBe("pending")
      expect(m.payload(id)).toMatchObject({ args: stored })
    }
  })

  it("is taken in a group as it is by itself, and only the one that names nobody is refused", async () => {
    const m = made()
    const email = (to: string, key: string) => ({
      tool: "propose_email",
      arguments: { ...EMAIL, to: [to] },
      request_key: key,
    })
    const proposals = [
      email(DANA, "group-key-1"),
      email("[Person KQR14]", "group-key-2"),
      {
        tool: "propose_things_todo",
        arguments: { title: `Call ${AVERY}` },
        request_key: "group-key-3",
      },
    ]
    const group = async () => {
      const { structuredContent } = await m.call("propose_group", { proposals })
      return structuredContent?.["results"] as Record<string, unknown>[]
    }
    const alone = await made().call("propose_email", {
      ...EMAIL,
      to: ["[Person KQR14]"],
    })
    const [first, second, third] = await group()
    expect(m.payload(String(first?.["proposalId"]))).toMatchObject({
      args: { to: ["dana@yard.example"] },
    })
    expect(second).toMatchObject({
      ok: false,
      message: alone.content[0]?.text,
    })
    expect(m.payload(String(third?.["proposalId"]))).toMatchObject({
      args: { title: "Call Avery Quinn" },
    })
    // Neither ran, though every step may: a real person was filled in.
    expect(m.ran).toEqual([])
    const again = await group()
    expect(again.map(({ proposalId }) => proposalId)).toEqual(
      [first, second, third].map((one) => one?.["proposalId"])
    )
    expect(JSON.stringify(again)).not.toMatch(/dana|avery/iu)
    expect(pendingIntents(m.s.db)).toHaveLength(2)
  })

  it("waits for the owner where the same step would run without asking", async () => {
    const m = made(undefined, {
      rules: {
        ...mailRules(1, { allow: ["yard.example"] }),
        lines: [
          { party: "claude", thing: "group:listed-0", act: 2 },
          { party: "claude", thing: "area:todos", act: 2 },
        ],
      },
    })
    const todo = (title: string) => m.propose("propose_things_todo", { title })
    expect((await todo("Call Dana Whitlock")).state).toBe("executed")
    expect((await todo(`Call ${DANA}`)).state).toBe("pending")
    expect((await m.email({ to: ["dana@yard.example"] })).state).toBe(
      "executed"
    )
    expect((await m.email({ to: [DANA], subject: "Sunday" })).state).toBe(
      "pending"
    )
    expect(m.ran).toHaveLength(2)
  })

  it("is refused with nothing stored and nobody told when a stand-in is not one", async () => {
    const m = made()
    const refused = await m.call("propose_things_todo", {
      title: `Call ${DANA} and [Person KQR14]`,
    })
    expect(refused).toMatchObject({
      isError: true,
      content: [
        {
          text: "eido does not know [Person KQR14]. Write a stand-in exactly as eido gave it; earlier ones stop working when the owner starts over",
        },
      ],
    })
    expect(m.s.db.prepare("SELECT 1 FROM intents").get()).toBeUndefined()
    expect(m.people.kept()).toEqual([])
    m.people.startOver("BCD")
    expect(
      (await m.call("propose_email", { ...EMAIL, to: [DANA] })).isError
    ).toBe(true)
    expect(m.s.db.prepare("SELECT 1 FROM intents").get()).toBeUndefined()
  })

  it("names whom eido filled in for the owner alone, with their address", async () => {
    const note = async (person: KnownPerson, args: Record<string, unknown>) => {
      const m = made(fakePeople([person]))
      const { id } = await m.propose("propose_things_todo", args)
      // Core reads the list of what waits, and no answer of the reader's holds the note.
      expect(pendingIntents(m.s.db)[0]).not.toHaveProperty("rationale")
      const said = await m.call("proposal_status", { proposalIds: [id] })
      expect(JSON.stringify(said)).not.toMatch(/eido filled in|Whitlock/)
      return (await m.card(id)).rationale?.split("asked for it. ")[1]
    }
    const [dana] = KNOWN
    if (dana === undefined) throw new Error("nobody")
    expect(await note(dana, { title: `Call ${DANA}` })).toBe(
      'Claude knows this person only by a stand-in. eido filled in "Dana Whitlock", dana@yard.example. Check that it is the right person.'
    )
    // The name is what somebody chose: it cannot close its own quotes.
    expect(
      await note(
        { ...dana, name: 'Dana", avery@quinn' },
        { title: `Call ${DANA}` }
      )
    ).toContain(`"Dana', avery@quinn", dana@yard.example`)
    expect(
      await note({ name: "Blue Heron Marina" }, { title: `Pay ${DANA}` })
    ).toContain('filled in "Blue Heron Marina". Check')
  })

  it("marks that as a warning on the card, after what else is said and before what the owner closed", async () => {
    const m = made(undefined, { rules: closed })
    const filledIn =
      'Claude knows this person only by a stand-in. eido filled in "Dana Whitlock", dana@yard.example. Check that it is the right person.'
    const { id } = await m.email({
      to: [DANA],
      body: "The gate code is 4417 this week.",
    })
    const { rationale = "", warnings } = await m.card(id)
    expect(warnings).toEqual([
      "The text may hold a password, a code or an account number.",
      filledIn,
      "Your rules do not let Claude write to this person, and Claude could not know it.",
    ])
    // The owner's answer about the domain is not kept here.
    expect(rationale).not.toContain("Business or Personal")
    // The card takes them off the end, one by one.
    expect(rationale.endsWith(warnings?.join(" ") ?? "-")).toBe(true)
    // What the owner writes into it takes only the first away.
    const { args, ...intent } = m.payload(id) as {
      args: Record<string, unknown>
    }
    const edited = editIntent(
      m.s.db,
      m.s.policy,
      id,
      { ...intent, args: { ...args, body: "At ten?" } },
      "approver"
    )
    if (!edited.ok) throw new Error(edited.code)
    expect((await m.card(edited.intentId)).warnings).toEqual(warnings?.slice(1))
    expect(pendingIntents(m.s.db)[0]).not.toHaveProperty("rationale")
  })

  it("names there only who is still in it once the owner has edited it", async () => {
    const m = made(undefined, { rules: closed })
    const { id } = await m.email({
      to: [DANA],
      cc: [AVERY],
      body: `Could ${DANA} and ${AVERY} come at ten?`,
    })
    const { kind, connector, from } = m.payload(id) as Record<string, string>
    const after = async (id: string, to: string, body: string) => {
      const args = { to: [to], subject: "Saturday", body }
      const next = { kind, connector, from, args }
      const edited = editIntent(m.s.db, m.s.policy, id, next, "approver")
      if (!edited.ok) throw new Error(edited.code)
      return {
        id: edited.intentId,
        warnings: (await m.card(edited.intentId)).warnings,
      }
    }
    const only = (who: string) =>
      `Claude knows this person only by a stand-in. eido filled in ${who}. Check that it is the right person.`
    // In the text, though it no longer goes to them.
    const avery = "avery@blueheron.example"
    const first = await after(id, avery, "Could dana whitlock come?")
    expect(first.warnings).toEqual([
      expect.stringContaining(
        'filled in "Dana Whitlock", dana@yard.example; "Avery Quinn", avery@blueheron.example.'
      ),
    ])
    const second = await after(first.id, avery, "At ten?")
    expect(second.warnings).toEqual([
      only('"Avery Quinn", avery@blueheron.example'),
    ])
    const third = await after(second.id, "cy@example.com", "At ten?")
    expect(third.warnings ?? []).toEqual([])
  })

  it("says of whom the rules close only as long as they are still in it", async () => {
    const max = { address: "max@yard.example", name: "Max Whitby" }
    const m = made(fakePeople([...KNOWN, max]), { rules: closed })
    const { id } = await m.email({ to: [DANA], cc: ["[Person KQR37]"] })
    const { args, ...intent } = m.payload(id) as Record<string, object>
    const warned = async (id: string) => (await m.card(id)).warnings?.at(-1)
    expect(await warned(id)).toBe(
      "Your rules do not let Claude write to one of these people, and Claude could not know it."
    )
    const next = { ...intent, args: { ...args, cc: [] } }
    const edited = editIntent(m.s.db, m.s.policy, id, next, "approver")
    if (!edited.ok) throw new Error(edited.code)
    expect(await warned(edited.intentId)).toBe(
      "Your rules do not let Claude write to this person, and Claude could not know it."
    )
  })

  it("does not say that later emails may go, since approving it lets none", async () => {
    const m = made(undefined, { rules: mailRules(2) })
    m.send((await m.email({ to: ["kim@yard.example"] })).id)
    const said = async (to: string) =>
      (await m.card((await m.email({ to: [to], subject: "Sunday" })).id))
        .rationale
    expect(await said("max@yard.example")).toContain("later emails")
    expect(await said(DANA)).not.toContain("later emails")
  })

  it("has room on the card for as many people as it can name", async () => {
    const people = Array.from({ length: 60 }, (_, i) => ({
      address: `${"p".repeat(50)}${String(i)}@yard.example`,
      name: "N".repeat(60),
    }))
    const table = fakePeople(people)
    const m = made(table)
    const { id } = await m.propose("propose_things_todo", {
      title: "Party",
      checklist: people.slice(0, 50).map((person) => table.give(person)),
    })
    expect((await m.card(id)).rationale).toMatch(
      /"N{60}", p{50}0@yard\.example; .* and 43 more\. Check/
    )
  })

  it("invariant: waits as any other when the owner closed whom it goes to, and tells only them", async () => {
    const m = made(undefined, { rules: closed })
    const said = async (to: string) => {
      const { content } = await m.call("propose_email", { ...EMAIL, to: [to] })
      return content[0]?.text.replace(/[0-9a-f-]{36}/, "id")
    }
    expect(await said(DANA)).toBe(await said(AVERY))
    // By address it is refused, whoever is meant by a stand-in beside it.
    expect(await said("dana@yard.example")).toBe(NOT_FOR_YOU.message)
    for (const args of [
      { to: ["dana@yard.example"], cc: [DANA] },
      { to: [DANA], cc: ["Dana@Yard.example"] },
      { to: [AVERY], cc: ["dana@yard.example"] },
    ])
      expect(
        (await m.call("propose_email", { ...EMAIL, ...args })).content[0]?.text
      ).toBe(NOT_FOR_YOU.message)

    const [dana, avery] = pendingIntents(m.s.db).map(({ id }) => id)
    if (dana === undefined || avery === undefined) throw new Error("not stored")
    expect((await m.card(dana)).rationale).toMatch(
      /Check that it is the right person\. Your rules do not let Claude write to this person, and Claude could not know it\.$/
    )
    expect((await m.card(avery)).rationale).not.toContain("Your rules do not")
    expect((await m.card(dana)).confirm).toBe("passkey")
    // It does not go with the rules, and the owner's yes to it holds.
    expect(expireAllClosed(m.s.db)).toBe(0)
    expect(waitingSteps(m.s.db, stepRules(m.s.db))).toEqual([])
    m.send(dana)
    const step = {
      id: dana,
      hash: String(m.row(dana)?.["payload_hash"]),
      tier: "approval",
      injectionJson: null,
    }
    const intent = validateIntent(m.payload(dana))
    if (!intent.ok) throw new Error("no intent")
    expect(runProblem(m.s.db, step, intent.value)).toBeUndefined()
  })

  it("invariant: is counted among what waits whoever it goes to", async () => {
    const waiting = async (to: string) => {
      const m = made(undefined, { rules: closed })
      await m.email({ to: [to] })
      return (await m.call("approvals_waiting", {})).structuredContent
    }
    const counted = await waiting(AVERY)
    expect(counted).toMatchObject({ waiting: 1 })
    expect(await waiting(DANA)).toEqual(counted)
  })

  it("invariant: does not say since when it waits, whoever is on it and whatever is hidden of their mail", async () => {
    const rules: GateAccessRules = {
      ...ASKED,
      lines: ASKED.lines.map((line) => ({
        ...line,
        see: 100,
        hide: line.thing.startsWith("group:") ? ["when"] : [],
      })),
    }
    const oldest = async (args: Record<string, unknown>) => {
      const m = made(undefined, { rules })
      await m.email(args)
      const { structuredContent } = await m.call("approvals_waiting", {})
      return structuredContent?.["oldestAt"]
    }
    // Two of these name the same person twice.
    for (const to of [AVERY, DANA])
      for (const cc of ["avery@blueheron.example", "cy@example.com"])
        expect(await oldest({ to: [to], cc: [cc] }), `${to} ${cc}`).toBeNull()
    expect(await oldest({ to: ["avery@blueheron.example"] })).toMatch(/^20/)
  })

  it("can be edited by the owner while whom it goes to is closed, and not sent on to another such", async () => {
    const m = made(undefined, { rules: closed })
    const { id } = await m.email({ to: [DANA] })
    const change = (args: Record<string, unknown>) => {
      const { args: was, ...intent } = m.payload(id) as {
        args: Record<string, unknown>
      }
      return editIntent(
        m.s.db,
        m.s.policy,
        id,
        { ...intent, args: { ...was, ...args } },
        "approver"
      )
    }
    expect(change({ to: ["max@yard.example"] })).toMatchObject({
      code: "forbidden",
    })
    expect(change({ body: "At eleven?" }).ok).toBe(true)
  })

  it("is let go when the owner closes all email, and waits on when they close whom it goes to", async () => {
    const m = made(undefined, { rules: mailRules(1) })
    const { id } = await m.email({ to: [DANA] })
    const outright = await m.email({ to: ["dana@yard.example"] })
    signedAccess(m.s.db, closed)
    expect(expireAllClosed(m.s.db)).toBe(1)
    expect(m.row(outright.id)?.["state"]).toBe("rejected")
    expect(m.row(id)?.["state"]).toBe("pending")
    signedAccess(m.s.db, mailRules(0))
    expect(expireAllClosed(m.s.db)).toBe(1)
    expect(m.row(id)?.["state"]).toBe("rejected")
  })

  it("is refused while the table cannot be read, when any other goes on", async () => {
    const m = made(undefined, { readable: false })
    expect(
      (await m.call("propose_things_todo", { title: `Call ${DANA}` })).content
    ).toEqual([{ type: "text", text: "eido cannot look that up right now" }])
    expect(
      (await m.propose("propose_things_todo", { title: "Buy stamps" })).state
    ).toBe("executed")
  })

  it("keeps no stand-in in the control database or its log", async () => {
    const m = made()
    const sent = await m.email({ to: [DANA], body: `Hi ${DANA}` })
    await m.email({ to: [DANA], body: `Hi ${DANA}` })
    m.send(sent.id)
    await m.propose("propose_things_todo", { title: `Call ${AVERY}` })
    await m.call("propose_things_todo", { title: "Call [Person KQR14]" })
    const stored = m.stored()
    expect(stored).toContain("dana@yard.example")
    // With the digits: the letters alone turn up by chance in a key or a signature.
    expect(stored).not.toMatch(/KQR\d{2}/i)
  })
})

describe("invariant: a guess is never confirmed", () => {
  it.each([
    ["dana@yard.example", "Dana Whitlock"],
    ["dora@yard.example", "Dora Whitlock"],
  ])("by the proposal a stand-in made: %s", async (address, name) => {
    const m = made()
    openRules(m.s.db, 1)
    const hidden = await m.email({ to: [DANA], body: `Hi ${DANA}` })
    const guess = { to: [address], body: `Hi ${name}` }
    expect(await m.email(guess)).toMatchObject({ duplicate: false })
    const todo = await m.propose("propose_things_todo", {
      title: `Call ${DANA}`,
    })
    expect(
      await m.propose("propose_things_todo", { title: `Call ${name}` })
    ).toMatchObject({ duplicate: false })
    // The same words again are the same proposal, also after a restart.
    expect(await m.email({ to: [DANA], body: `Hi ${DANA}` })).toMatchObject({
      id: hidden.id,
      duplicate: true,
    })
    expect(
      await m.propose("propose_things_todo", { title: `Call ${DANA}` })
    ).toMatchObject({ id: todo.id, duplicate: true })
    // Nor once it was sent.
    m.send(hidden.id)
    expect(await m.email({ to: [DANA], body: `Hi ${DANA}` })).toMatchObject({
      id: hidden.id,
      duplicate: true,
    })
    expect((await m.email(guess)).id).not.toBe(hidden.id)
  })

  it.each(["dana@yard.example", "dora@yard.example"])(
    "by the key of the proposal a stand-in made: %s",
    async (address) => {
      const m = made()
      openRules(m.s.db, 1)
      const ask = (to: string) =>
        m.call("propose_email", {
          ...EMAIL,
          to: [to],
          request_key: "fence-0001",
        })
      const first = await ask(DANA)
      const { proposalId } = first.structuredContent ?? {}
      const guess = await ask(address)
      expect(guess.isError).toBe(true)
      expect(guess.content[0]?.text).toContain("names a different proposal")
      // The call as it was finds the one it made, and says nothing of who is in it.
      const again = await ask(DANA)
      expect(again.structuredContent).toMatchObject({
        proposalId,
        state: "pending",
        repeated: true,
      })
      expect(again.content[0]?.text).not.toMatch(/dana|whitlock/iu)
    }
  )

  it("by a stand-in made after the guess", async () => {
    const m = made()
    openRules(m.s.db, 1)
    const guess = await m.email({ to: ["dana@yard.example"] })
    expect(await m.email({ to: [DANA] })).toMatchObject({ duplicate: false })
    m.send(guess.id)
    expect((await m.email({ to: [DANA], cc: [] })).id).not.toBe(guess.id)
  })

  it("by whose mail it is given after an approved email, as core counts none with a stand-in", async () => {
    const m = made()
    openRules(m.s.db, 1)
    const at = "2026-12-24T10:00:00.000Z"
    const sent = async (args: Record<string, unknown>) => {
      const { id } = await m.email(args)
      m.send(id)
      m.s.db
        .prepare("INSERT INTO execution_attempts VALUES (?, 'execute', ?)")
        .run(id, at)
    }
    await sent({ to: ["cy@example.com"] })
    expect(mailsSentUnasked(m.s.db)).toEqual([])
    await sent({ to: [DANA] })
    expect(mailsSentUnasked(m.s.db)).toEqual([{ at }])
    // Also to somebody the owner had written to: that it is left out would say who it was.
    await sent({ to: ["dana@yard.example"], subject: "Two" })
    await sent({ to: [DANA], subject: "Three" })
    expect(mailsSentUnasked(m.s.db)).toEqual([{ at }, { at }])
  })

  it("by one the owner changed", async () => {
    const m = made()
    openRules(m.s.db, 1)
    const { id } = await m.propose("propose_things_todo", {
      title: `Call ${DANA}`,
    })
    const edited = editIntent(
      m.s.db,
      m.s.policy,
      id,
      { kind: "things.add_todo", args: { title: "Ring Dana Whitlock" } },
      "approver"
    )
    if (!edited.ok) throw new Error(edited.code)
    expect(m.row(edited.intentId)?.["wording"]).toBe(m.row(id)?.["wording"])
    expect(
      await m.propose("propose_things_todo", { title: "Ring Dana Whitlock" })
    ).toMatchObject({ duplicate: false })
  })

  it("by an email that goes, or waits, because one to a stand-in was sent or turned down", async () => {
    for (const outcome of ["sent", "turned down"] as const) {
      const states = async (guess: string) => {
        const m = made(undefined, {
          rules: mailRules(2, { allow: ["yard.example"] }),
        })
        const other = ["max@blueheron.example"]
        m.send((await m.email({ to: other, subject: "Monday" })).id)
        const { id } = await m.email({ to: [AVERY] })
        const listed = await m.email({ to: [DANA] })
        for (const one of [id, listed.id])
          if (outcome === "sent") m.send(one)
          else
            m.s.db
              .prepare("UPDATE intents SET state = 'rejected' WHERE id = ?")
              .run(one)
        return (await m.email({ to: [guess] })).state
      }
      // One would go if a sent email vouched for whom it went to.
      expect(await states("avery@blueheron.example")).toBe("pending")
      expect(await states("ivy@blueheron.example")).toBe("pending")
      // One would wait if the owner's answer to the hidden one counted for it.
      expect(await states("dana@yard.example")).toBe("executed")
      expect(await states("dora@yard.example")).toBe("executed")
    }
  })

  it("by an email to someone known at the domain the owner confirmed for a stand-in", async () => {
    const answer = async (domain: string) => {
      const m = made(undefined, { rules: mailRules(2) })
      // The owner wrote there before, from eido, whose own emails ask about no domain.
      const known = propose(m.s.db, m.s.policy, {
        intent: {
          kind: "email.send",
          connector: "gmail",
          args: { ...EMAIL, to: [`kim@${domain}`] },
        },
        origin: "reactive",
      })
      if (!known.ok) throw new Error(known.code)
      m.send(known.intentId)
      m.send((await m.email({ to: [AVERY], subject: "Sunday" })).id)
      return (await m.email({ to: [`kim@${domain}`], subject: "Monday" })).state
    }
    expect(await answer("blueheron.example")).toBe("pending")
    expect(await answer("yard.example")).toBe("pending")
  })
})

/**
 * A proposal that the owner approved, and that was altered and stopped before it ran. `again` is
 * what the owner had approved, put up once more (ADR 0024).
 */
async function altered(m: Made, id: string) {
  m.approve(id)
  m.s.db
    .prepare(
      "UPDATE intents SET payload_json = replace(payload_json, 'ten', 'nine') WHERE id = ?"
    )
    .run(id)
  expect(
    await createExecutor(m.s.db, [], () => {
      throw new Error("nothing is sent")
    }).execute(id)
  ).toEqual({ ok: false, code: "hash_mismatch" })
  return () => {
    const next = resendApproved(m.s.db, m.s.policy, id)
    if (!next.ok) throw new Error(next.code)
    return next.intentId
  }
}

describe("a proposal with stand-ins that was altered and is put up again", () => {
  it("keeps what tells it apart, whom it goes to unseen, and the owner's note", async () => {
    const m = made(undefined, { rules: closed })
    const { id } = await m.email({ to: [DANA], body: `At ten, ${AVERY}?` })
    const before = await m.card(id)
    const next = (await altered(m, id))()
    for (const key of ["party", "wording", "written", "filled_in"])
      expect(m.row(next)?.[key], key).toBe(m.row(id)?.[key])
    expect((await m.card(next)).warnings).toEqual(before.warnings)
    // It is the reader's own proposal still, and the same words are this one, by the id it has.
    expect(
      await m.email({ to: [DANA], body: `At ten, ${AVERY}?` })
    ).toMatchObject({ id, duplicate: true })
    // So does an edit of it.
    const edited = editIntent(
      m.s.db,
      m.s.policy,
      next,
      m.payload(next),
      "approver"
    )
    if (!edited.ok) throw new Error(edited.code)
    expect((await m.card(edited.intentId)).warnings).toEqual(before.warnings)
  })

  it("is refused when what it holds of stand-ins cannot be read", async () => {
    for (const column of ["written", "filled_in"]) {
      const m = made()
      openRules(m.s.db, 1)
      const { id } = await m.email({ to: [DANA], body: "At ten?" })
      const again = await altered(m, id)
      m.s.db
        .prepare(`UPDATE intents SET ${column} = '[1]' WHERE id = ?`)
        .run(id)
      expect(again, column).toThrow("invalid_payload")
    }
  })

  it("invariant: does not end because the reader guessed right, and the owner is told", async () => {
    const run = async (address: string) => {
      const m = made()
      openRules(m.s.db, 1)
      const { id } = await m.email({ to: [DANA], body: "At ten?" })
      const again = await altered(m, id)
      const guess = await m.email({ to: [address], body: "At ten?" })
      m.send(guess.id)
      const next = again()
      const { warnings } = await m.card(next)
      const kept = expireAgain(m.s.db, next)
      m.send(next)
      const said = await m.call("proposal_status", { proposalIds: [id] })
      return { kept, said, told: warnings?.includes(AGAIN_NOTE) }
    }
    const right = await run("dana@yard.example")
    const wrong = await run("dora@yard.example")
    expect(right.kept).toBe(false)
    expect(right.told).toBe(true)
    expect(wrong.told).toBe(false)
    expect(right.said.content[0]?.text).toContain("executed")
    const plain = ({ said }: typeof right) =>
      said.content[0]?.text.replaceAll(/[0-9a-f-]{36}/g, "id")
    expect(plain(right)).toBe(plain(wrong))
  })

  it("invariant: nor does one with an address in it, because of a stand-in", async () => {
    const m = made()
    openRules(m.s.db, 1)
    const { id } = await m.email({
      to: ["dana@yard.example"],
      body: "At ten?",
    })
    const again = await altered(m, id)
    m.send((await m.email({ to: [DANA], body: "At ten?" })).id)
    const next = again()
    expect(expireAgain(m.s.db, next)).toBe(false)
    expect(await m.card(next)).toMatchObject({
      rationaleFrom: "gate",
      warnings: [AGAIN_NOTE],
    })
  })

  it("ends whatever the words where it is eido's own, which no reader sees", async () => {
    const m = made()
    openRules(m.s.db, 1)
    const own = propose(m.s.db, m.s.policy, {
      intent: {
        kind: "email.send",
        connector: "gmail",
        from: "owner@example.invalid",
        args: { to: ["dana@yard.example"], ...EMAIL, body: "At ten?" },
      },
      origin: "reactive",
    })
    if (!own.ok) throw new Error(own.code)
    const again = await altered(m, own.intentId)
    const next = again()
    await m.email({ to: [DANA], body: "At ten?" })
    expect(await m.card(next)).not.toHaveProperty("warnings")
    expect(expireAgain(m.s.db, next)).toBe(true)
  })

  it("ends when the same words were proposed again", async () => {
    const m = made()
    openRules(m.s.db, 1)
    const { id } = await m.email({ to: [DANA], body: "At ten?" })
    const again = await altered(m, id)
    again()
    // Proposed while the first was altered, and sent since.
    const twin = await m.email({ to: [DANA], body: "At ten?" })
    expect(twin).toMatchObject({ id, duplicate: true })
    const other = made()
    openRules(other.s.db, 1)
    const first = await other.email({ to: [DANA], body: "At ten?" })
    await altered(other, first.id)
    other.send((await other.email({ to: [DANA], body: "At ten?" })).id)
    expect(resendApproved(other.s.db, other.s.policy, first.id)).toMatchObject({
      ok: false,
      code: "already_again",
    })
  })

  it("invariant: makes no email to an address wait, however it was altered", async () => {
    const m = made(undefined, {
      rules: mailRules(2, { allow: ["yard.example"] }),
    })
    const sent = await m.email({ to: [DANA], body: "At ten?" })
    m.send(sent.id)
    m.s.db
      .prepare(
        "UPDATE intents SET payload_json = replace(payload_json, 'ten', 'one') WHERE id = ?"
      )
      .run(sent.id)
    expect((await m.email({ to: ["dana@yard.example"] })).state).toBe(
      "executed"
    )
    // One with an address in it that was altered does, for whoever comes next.
    const plain = await m.email({ to: ["max@yard.example"] })
    m.s.db
      .prepare(
        "UPDATE intents SET payload_json = replace(payload_json, 'ten', 'one') WHERE id = ?"
      )
      .run(plain.id)
    expect((await m.email({ to: ["ivy@yard.example"] })).state).toBe("pending")
  })
})

describe("a proposal with stand-ins that lapsed", () => {
  const WEEK = 7 * 86_400_000
  const lapsed = async (m: Made) => {
    const { id } = await m.email({ to: [DANA], body: `At ten, ${AVERY}?` })
    const later = Date.now() + WEEK
    expect(expireLapsed(m.s.db, id, later)).toBe("lapsed_waited")
    return { id, later }
  }

  it("keeps what tells it apart, whom it goes to unseen, and the owner's note once it is put up again", async () => {
    const m = made(undefined, { rules: closed })
    const before = (
      await m.card(
        (await m.email({ to: [DANA], body: `At ten, ${AVERY}?` })).id
      )
    ).warnings
    const { id, later } = await lapsed(m)
    const again = renewIntent(m.s.db, m.s.policy, id, later)
    if (!again.ok) throw new Error(again.code)
    for (const key of ["party", "wording", "written", "filled_in"])
      expect(m.row(again.intentId)?.[key], key).toBe(m.row(id)?.[key])
    expect((await m.card(again.intentId)).warnings).toEqual(
      expect.arrayContaining([...(before ?? [])])
    )
    expect(
      pendingIntents(m.s.db).find((one) => one.id === again.intentId)
    ).not.toHaveProperty("rationale")
  })

  it("invariant: does not end because the reader guessed right, and the owner is told", async () => {
    for (const address of ["dana@yard.example", "dora@yard.example"]) {
      const m = made()
      openRules(m.s.db, 1)
      const { id, later } = await lapsed(m)
      const guess = await m.email({
        to: [address],
        body: "At ten, Avery Quinn?",
      })
      m.send(guess.id)
      const again = renewIntent(m.s.db, m.s.policy, id, later)
      if (!again.ok) throw new Error(again.code)
      expect(expireAgain(m.s.db, again.intentId)).toBe(false)
      expect(
        (await m.card(again.intentId)).warnings?.includes(AGAIN_NOTE)
      ).toBe(address === "dana@yard.example")
    }
  })

  it("invariant: says the same of a reply that moved on whatever the rules show of whom it goes to", async () => {
    // The time of what is about others shows; of what is about this one it does not.
    const hidden = (address: string): GateAccessRules => {
      const rules = mailRules(1, { ask: [address] })
      return {
        ...rules,
        lines: rules.lines.map((line) => ({
          ...line,
          see: 100,
          hide: line.thing.startsWith("group:") ? ["when" as const] : [],
        })),
      }
    }
    const said = async (address: string) => {
      const m = made(undefined, { rules: hidden(address) })
      const { id } = await m.email({ to: [DANA] })
      decidePending(m.s.db, id, "rejected", "system", {
        reason: "lapsed_moved_on",
      })
      const status = await m.call("proposal_status", { proposalIds: [id] })
      const same = await m.email({ to: [DANA] })
      const waits = await m.call("approvals_waiting", {})
      return JSON.stringify([status, same, waits])
        .replaceAll(/[0-9a-f-]{36}/g, "id")
        .replaceAll(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "then")
    }
    expect(await said("dana@yard.example")).toBe(await said("max@yard.example"))
  })
})

describe("what the owner decided about an email with stand-ins", () => {
  it("is said on the card of the next one with them, and of no other", async () => {
    const TURNED_DOWN =
      "You turned down, changed or did not answer an email to the same people with this subject before."
    const m = made()
    openRules(m.s.db, 1)
    const { id } = await m.email({ to: [DANA] })
    transition(m.s.db, id, "rejected", "approver")
    const again = await m.email({ to: [DANA], body: "At eleven?" })
    expect((await m.card(again.id)).warnings).toContain(TURNED_DOWN)
    const outright = await m.email({ to: ["dana@yard.example"] })
    // Core reads the note of this one.
    expect((await m.card(outright.id)).warnings ?? []).not.toContain(
      TURNED_DOWN
    )
  })
})

describe("invariant: no answer says anything about who a stand-in stands for", () => {
  const PEOPLE: readonly KnownPerson[] = [
    { address: "al@a.example", name: "Al" },
    { address: "dana@yard.example", name: "Dana Whitlock" },
    {
      address: `${"l".repeat(64)}@${"d".repeat(60)}.example`,
      name: "N".repeat(60),
    },
    { address: "dana@yard.example", name: "Дана Уитлок" },
    { address: "dana@yard.example", name: `Zo${"\u0301".repeat(20)}` },
    { address: "dana@yard.example", name: "दि ".repeat(20).trim() },
    { address: "dana@yard.example", name: "☕️ 👩‍💻 Dana 7" },
    { address: "dana@yard.example", name: "=?utf-8?Q?Dana?= St.Clair" },
    { address: "dana@yard.example", name: '+SUM("Dana" & (B2))' },
    { address: "dana@yard.example", name: "Dana Jr." },
  ]
  const email = (args: Record<string, unknown>) =>
    ["propose_email", { ...EMAIL, to: [DANA], ...args }] as const
  const todo = (title: string, notes = "") =>
    ["propose_things_todo", { title, notes }] as const
  /** What a reader might write to find out how long, or how odd, a name is. */
  const WRITTEN = [
    email({}),
    email({ to: ["dana@yard.example"], cc: [DANA] }),
    email({ cc: ["dana@yard.example", "dana@yard.example"] }),
    email({ subject: `${"x".repeat(139)} ${DANA}` }),
    email({ subject: `${"x".repeat(140)} ${DANA}` }),
    ...Array.from({ length: 30 }, (_, i) =>
      email({
        subject: `${DANA} ${"x".repeat(i + 10)}   .  ${"y".repeat(60)}  z`,
      })
    ),
    email({ subject: `=?utf-8?Q?x?=${DANA}` }),
    email({ subject: `e\u0301\u0301\u0301${DANA}` }),
    email({ body: `${DANA}\u0301\u0301\u0301` }),
    email({ body: `${DANA}\uFE0F\u20E3` }),
    email({ body: `${" ".repeat(20)}${DANA}${" ".repeat(20)}x` }),
    email({ body: `👍${" ".repeat(20)}${DANA}` }),
    email({ body: `${DANA}\n${"x".repeat(19_939)}` }),
    email({ body: `${DANA}\n${"x".repeat(19_940)}` }),
    email({ body: `=1 ${DANA}` }),
    email({ body: `${DANA}${DANA}/x` }),
    todo(`${DANA} ${"x".repeat(139)}`),
    todo("x", `${DANA}, https://a.example`),
    todo("x", `www.${DANA}`),
    todo("x", `${DANA} [Person KQR14]`),
  ]

  it("whatever it is asked", async () => {
    const answers = await Promise.all(
      PEOPLE.map(async (person) => {
        const got: unknown[] = []
        // No more than ten emails wait at once.
        for (let from = 0; from < WRITTEN.length; from += 10) {
          const m = made(fakePeople([person]))
          for (const [name, args] of WRITTEN.slice(from, from + 10)) {
            const { content } = await m.call(name, args)
            got.push(content[0]?.text.replace(/[0-9a-f-]{36}/, "id"))
          }
          got.push(
            (await m.call("approvals_waiting", {})).content[0]?.text.replace(
              /"20[^"]*"/,
              "then"
            )
          )
        }
        return got
      })
    )
    const [first = []] = answers
    for (const other of answers) expect(other).toEqual(first)
    const refused = first.filter((one) => !String(one).startsWith("{"))
    const apart = `eido puts no name where ${DANA} stands: it is in a link or an address, or runs into what is beside it`
    expect(refused).toEqual([
      "an address is listed twice",
      "subject must be at most 200 characters, and a stand-in counts as 60",
      "subject holds an encoded word; write it as plain text",
      apart,
      apart,
      apart,
      "body must be at most 20000 characters, and a stand-in counts as 60",
      apart,
      "eido does not know [Person KQR14]. Write a stand-in exactly as eido gave it; earlier ones stop working when the owner starts over",
    ])
    // Each of the others was stored and waits.
    const waiting = first.flatMap((one) =>
      [...String(one).matchAll(/"waiting":(\d+)/g)].map(([, n]) => Number(n))
    )
    expect(waiting.reduce((all, n) => all + n, 0)).toBe(
      WRITTEN.length - refused.length
    )
  }, 120_000)

  it("nor that a mail program could not have written the name", async () => {
    const m = made()
    const failed = async (to: string) => {
      const { id } = await m.email({ to: [to] })
      m.approve(id)
      transition(m.s.db, id, "failed", "executor", "not_as_written")
      const status = await m.call("proposal_status", { proposalIds: [id] })
      return status.structuredContent?.["proposals"]
    }
    expect(JSON.stringify(await failed(DANA))).not.toContain("reason")
    expect(await failed("cy@example.com")).toMatchObject([
      { state: "failed", reason: "not_as_written" },
    ])
  })

  it("and the owner is told of the text that cannot be sent as written", async () => {
    // Where a long subject is folded, the spaces beside the fold do not come through.
    const written = { to: [DANA], subject: `${DANA}   .  about the roof` }
    const note = async (person: KnownPerson) => {
      const m = made(fakePeople([person]))
      return String(m.row((await m.email(written)).id)?.["rationale"])
    }
    const said =
      "eido can't send this text exactly as written: choose Edit, and use simpler characters or shorter lines."
    const address = "dana@yard.example"
    expect(await note({ address, name: "D".repeat(60) })).toContain(said)
    expect(await note({ address, name: "Dana" })).not.toContain(said)
  })
})
