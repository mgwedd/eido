import { afterEach, describe, expect, it, vi } from "vitest"
import {
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
  validateGatePrepareApproval,
} from "@eido/schemas"
import type { Intent } from "@eido/schemas"
import {
  createMemoryCalendarTracker,
  executeCalendarIntent,
} from "../bridge/calendar"
import type { CalendarIntent, CalendarTracker } from "../bridge/calendar"
import type { OutgoingMail, ProtonBridge } from "../bridge/bridge"
import { hashCanonicalString } from "../canonical"
import { propose, transition } from "../intents"
import type { ProposeInput } from "../intents"
import { mailSummary } from "../mail-summary"
import { phoneHandler } from "../phone-routes"
import { call, HOST, NOW, signIn } from "../phone-undo-harness"
import { mailRules } from "../assistant/rules.test-support"
import {
  OWNER,
  passkeyApprover,
  setup,
  signedAccess,
  WEBAUTHN,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { aboutApproval } from "./about"
import type { AboutSources } from "./about"

// What an approval says beside its payload. Every person, place and text is made up.

const EVENT = "eido-cal-1"
const ADA = "ada@example.com"
const EVE = "eve@example.invalid"
const STORED = {
  entity: "personal",
  category: "boat",
  title: "Slip walk-through",
  start: "2030-03-04T09:00:00Z",
  end: "2030-03-04T10:00:00Z",
  allDay: false,
  location: "Home, 5 Elm St",
  description: "Dial-in PIN 4412",
  guests: [ADA],
}
const SEEN = {
  title: "[personal - boat] Slip walk-through",
  start: STORED.start,
  end: STORED.end,
  allDay: false,
  location: STORED.location,
  description: STORED.description,
  guests: [ADA],
}

let s: Setup | undefined
afterEach(() => {
  s?.cleanup()
  s = undefined
})

function reviewed(name: string) {
  const checked = validateConnectorManifest(REVIEWED_MANIFESTS[name])
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

/** A gate with these connectors on, and a calendar that holds one event. */
function gate(...connectors: string[]) {
  const fixture = setup(
    connectors.map(reviewed),
    // Someone else is on the event, so each change to it waits.
    () => ({ ok: true, attendees: [ADA] })
  )
  s = fixture
  const tracker = createMemoryCalendarTracker()
  tracker.set(EVENT, { sequence: 0, lastMethod: "REQUEST", event: STORED })
  const waiting = (intent: Intent, more: Partial<ProposeInput> = {}) => {
    const proposed = propose(fixture.db, fixture.policy, {
      intent,
      origin: "reactive",
      ...more,
    })
    if (!proposed.ok) throw new Error(proposed.errors.join("; "))
    if (proposed.state !== "pending") throw new Error("it does not wait")
    return proposed.intentId
  }
  const about = (id: string, sources: AboutSources, waitMs?: number) =>
    aboutApproval(fixture, sources, id, {
      now: NOW,
      ...(waitMs === undefined ? {} : { waitMs }),
    })
  return { ...fixture, tracker, waiting, about }
}

const edit = (args: Record<string, unknown>): CalendarIntent => ({
  kind: "calendar.edit",
  args: { eventUid: EVENT, ...args },
})
const cancel: Intent = { kind: "calendar.delete", args: { eventUid: EVENT } }

/** The mail that running a calendar change sends. */
async function mailOf(intent: CalendarIntent, tracker: CalendarTracker) {
  const sent: OutgoingMail[] = []
  const bridge = {
    identity: "assistant@example.invalid",
    send: (mail: OutgoingMail) => {
      sent.push(mail)
      return Promise.resolve({ messageId: "<sent@example.invalid>" })
    },
  } satisfies Pick<ProtonBridge, "identity" | "send">
  await executeCalendarIntent(bridge as unknown as ProtonBridge, intent, {
    tracker,
    ownerAddress: OWNER,
  })
  const [mail] = sent
  if (mail === undefined) throw new Error("nothing was sent")
  return mail
}

describe("what an approval says of an event", () => {
  it("shows a changed event whole, as each guest is then sent it", async () => {
    const g = gate("proton-calendar")
    const intent = edit({ guests: [ADA, EVE] })
    const about = await g.about(g.waiting(intent), { calendar: g.tracker })
    expect(about).toEqual({
      version: 1,
      event: {
        now: SEEN,
        sent: { ...SEEN, guests: [ADA, EVE] },
        joins: [EVE],
      },
      notes: [
        {
          text: "Each guest gets the whole event by email: its title, place, notes and time.",
          warns: false,
        },
      ],
    })
    const mail = await mailOf(intent, g.tracker)
    expect(mail.subject).toBe(about?.event?.sent?.title)
    expect(mail.to).toEqual([OWNER, ADA, EVE])
    expect(mail.text).toContain(STORED.location)
    expect(mail.text).toContain(STORED.description)
  })

  it("names who is taken off, whatever the letter case of the rest", async () => {
    const g = gate("proton-calendar")
    g.tracker.set(EVENT, {
      sequence: 0,
      lastMethod: "REQUEST",
      event: { ...STORED, guests: [ADA, EVE] },
    })
    const id = g.waiting(edit({ guests: ["Ada@example.com"] }))
    const about = await g.about(id, { calendar: g.tracker })
    expect(about?.event).toMatchObject({ leaves: [EVE] })
    expect(about?.event).not.toHaveProperty("joins")
    expect(about?.notes?.map(({ text }) => text)).toContain(
      "Who is taken off the event gets no email about it."
    )
  })

  it("names a cancelled event and says that its guests are told", async () => {
    const g = gate("proton-calendar")
    expect(await g.about(g.waiting(cancel), { calendar: g.tracker })).toEqual({
      version: 1,
      event: { now: SEEN },
      notes: [
        {
          text: "Each guest gets an email that it is cancelled.",
          warns: false,
        },
      ],
    })
  })

  it("says that a changed event was cancelled, and that everyone on it is asked anew", async () => {
    const g = gate("proton-calendar")
    const intent = edit({ guests: [ADA, EVE] })
    const id = g.waiting(intent)
    await mailOf(
      { kind: "calendar.delete", args: { eventUid: EVENT } },
      g.tracker
    )
    const about = await g.about(id, { calendar: g.tracker })
    expect(about).toMatchObject({
      event: { now: SEEN, sent: { guests: [ADA, EVE] }, joins: [ADA, EVE] },
    })
    expect(about?.event).not.toHaveProperty("leaves")
    expect(about?.notes?.[0]).toEqual({
      text: "This event was cancelled. This change puts it back on.",
      warns: true,
    })
    expect(await mailOf(intent, g.tracker)).toHaveProperty(
      "icalEvent.method",
      "REQUEST"
    )
    expect(await g.about(id, { calendar: g.tracker })).not.toHaveProperty(
      "notes.0.warns",
      true
    )
  })

  it("says that an event to cancel is cancelled already", async () => {
    const g = gate("proton-calendar")
    const id = g.waiting(cancel)
    g.tracker.set(EVENT, { sequence: 1, lastMethod: "CANCEL", event: STORED })
    const about = await g.about(id, { calendar: g.tracker })
    expect(about?.event).toEqual({ now: SEEN })
    expect(about?.notes).toEqual([
      {
        text: "This event is already cancelled. This cancels it again.",
        warns: true,
      },
      { text: "Each guest gets an email that it is cancelled.", warns: false },
    ])
  })

  it("shows the title the guests of a new event get, and nothing when it has none", async () => {
    const g = gate("proton-calendar")
    const args = {
      ...STORED,
      title: "Catch-up",
      category: "fertility clinic",
    }
    const about = await g.about(g.waiting({ kind: "calendar.create", args }), {
      calendar: g.tracker,
    })
    expect(about?.event?.sent?.title).toBe(
      "[personal - fertility clinic] Catch-up"
    )
    const alone = g.waiting(
      { kind: "calendar.create", args: { ...args, guests: [] } },
      { waits: true }
    )
    expect(await g.about(alone, { calendar: g.tracker })).toBeUndefined()
  })

  it.each([
    ["is not in eido's record", () => createMemoryCalendarTracker()],
    [
      "can't be read",
      (): CalendarTracker => ({
        get: () => {
          throw new Error("unreadable")
        },
        set: () => undefined,
        has: () => false,
      }),
    ],
  ])("keeps Approve off when the event %s", async (_, tracker) => {
    const g = gate("proton-calendar")
    for (const intent of [cancel, edit({ title: "Other" })]) {
      const about = await g.about(g.waiting(intent), { calendar: tracker() })
      expect(about?.missing?.waits).toBe(true)
      expect(about?.event).toBeUndefined()
    }
  })
})

const trash = (...messageIds: string[]): Intent => ({
  kind: "email.trash",
  connector: "gmail",
  args: { messageIds },
})
const LETTER = mailSummary({
  subject: "Slip 22, before you renew",
  from: "Harbor Marina <office@harbormarina.example.com>",
  date: "Mon, 01 Oct 2029 09:00:00 +0200",
})

describe("the date an email is shown with", () => {
  it.each([
    ["1 Jan 12026 09:00:00 +0000"],
    [new Date(Date.UTC(-1, 0, 1))],
    ["not a date"],
  ])("leaves %s out", (date) => {
    const summary = mailSummary({ subject: "Slip 22", from: undefined, date })
    expect(summary).toEqual({ subject: "Slip 22" })
  })
})

describe("what an approval says of an email or a reminder", () => {
  it("names each email that would go to the trash", async () => {
    const g = gate("gmail")
    const gmail = vi.fn(() => Promise.resolve(new Map([["m1", LETTER]])))
    expect(await g.about(g.waiting(trash("m1")), { mail: { gmail } })).toEqual({
      version: 1,
      emails: [
        {
          id: "m1",
          subject: "Slip 22, before you renew",
          from: "Harbor Marina <office@harbormarina.example.com>",
          date: "2029-10-01T07:00:00.000Z",
        },
      ],
    })
    expect(gmail).toHaveBeenCalledWith(["m1"])
  })

  it("keeps Approve off while one of them has no name, and still names the rest", async () => {
    const g = gate("gmail")
    const gmail = () => Promise.resolve(new Map([["m1", LETTER]]))
    const about = await g.about(g.waiting(trash("m1", "m2", "m3")), {
      mail: { gmail },
    })
    expect(about?.emails?.map(({ id }) => id)).toEqual(["m1"])
    expect(about?.missing).toEqual({
      text: "eido can't find 2 of these 3 emails, so it can't say what they are.",
      waits: true,
    })
  })

  it.each<[string, AboutSources]>([
    ["fails", { mail: { gmail: () => Promise.reject(new Error("down")) } }],
    ["takes too long", { mail: { gmail: () => new Promise(() => undefined) } }],
    ["is not set up", {}],
  ])("keeps Approve off when the mailbox %s", async (_, sources) => {
    const g = gate("gmail")
    const about = await g.about(g.waiting(trash("m1")), sources, 5)
    expect(about?.missing).toEqual({
      text: "eido can't read this email right now, so it can't say which one it is.",
      waits: true,
    })
  })

  it("does not read a mailbox the owner turned off", async () => {
    const g = gate("gmail")
    const id = g.waiting(trash("m1"))
    g.db.exec("UPDATE connectors SET enabled = 0")
    const gmail = vi.fn(() => Promise.resolve(new Map([["m1", LETTER]])))
    expect((await g.about(id, { mail: { gmail } }))?.missing?.waits).toBe(true)
    expect(gmail).not.toHaveBeenCalled()
  })

  const reminders = (id: string): NonNullable<AboutSources["reminders"]> => ({
    listReminderLists: () =>
      Promise.resolve({
        calendars: [
          { id: "l1", title: "Work", writable: true },
          { id: "l2", title: "Boat", writable: true },
        ],
        skipped: 0,
      }),
    listReminders: (listId) =>
      Promise.resolve({
        reminders:
          listId === "l2"
            ? [
                {
                  id,
                  listId,
                  title: "Call the marina",
                  notes: null,
                  due: "2030-01-02T09:00:00Z",
                  completed: false,
                  completedAt: null,
                  modifiedAt: null,
                },
              ]
            : [],
        skipped: 0,
      }),
  })

  it("names a reminder, and says so when it can't without keeping Approve off", async () => {
    const g = gate("apple-eventkit")
    const id = g.waiting({
      kind: "apple.reminder_complete",
      args: { id: "rem-1" },
    })
    expect(await g.about(id, { reminders: reminders("rem-1") })).toEqual({
      version: 1,
      reminder: {
        title: "Call the marina",
        list: "Boat",
        due: "2030-01-02T09:00:00Z",
      },
    })
    expect(await g.about(id, { reminders: reminders("rem-2") })).toEqual({
      version: 1,
      missing: {
        text: "eido can't find this reminder, so it can't say which one it is.",
        waits: false,
      },
    })
    expect((await g.about(id, {}))?.missing?.waits).toBe(false)
  })
})

describe("what the gate says of who a change reaches", () => {
  const letter = (args: Record<string, unknown>): Intent => ({
    kind: "email.send",
    connector: "gmail",
    args: { to: ["billing@example.com"], subject: "Fees", body: "Hi", ...args },
  })
  const ALIKE = {
    text: "examp1e.com looks like example.com, which you know, but it is another address.",
    warns: true,
  }

  /** A gate whose owner wrote to billing@example.com once. */
  function known() {
    const g = gate("gmail", "proton-calendar")
    const id = g.waiting(letter({}))
    passkeyApprover(g.db)(id)
    transition(g.db, id, "executed", "executor")
    return g
  }

  it("warns of a domain that is easy to take for one the owner knows, whoever proposed it", async () => {
    const g = known()
    for (const intent of [
      letter({ to: ["kai@gmail.com"], cc: ["billing@examp1e.com"] }),
      edit({ guests: [ADA, "billing@examp1e.com"] }),
    ]) {
      const about = await g.about(g.waiting(intent), { calendar: g.tracker })
      expect(about?.notes?.[0]).toEqual(ALIKE)
    }
    const right = g.waiting(letter({ subject: "Other" }))
    expect(await g.about(right, {})).toBeUndefined()
  })

  it("says beside the button why an assistant's email waits, and judges it again after an edit", async () => {
    const g = known()
    signedAccess(g.db, mailRules(1, { allow: ["example.com"] }))
    const handler = phoneHandler({
      gate: () => ({ db: g.db, policy: g.policy, webAuthn: WEBAUTHN }),
      allowedHosts: [HOST],
      basePath: "/api/gate",
      now: () => NOW,
    })
    const cookie = await signIn(g, handler)
    const LINK = { text: "It has a link in it.", warns: false }
    const id = g.waiting(
      letter({ subject: "Plans", body: "See https://example.com/x" }),
      { party: "claude", rationale: "Proposed by Claude." }
    )
    const read = async (path: string, body: unknown = {}) => {
      const reply = await call(handler, path, cookie, "POST", body)
      const parsed = validateGatePrepareApproval(reply.body)
      if (!parsed.ok) throw new Error(parsed.errors.join("; "))
      return parsed.value
    }
    const first = await read(`/approvals/${id}/nonce`)
    expect(first.about?.notes).toEqual([LINK])
    expect(first.rationale).toBe(`Proposed by Claude. ${LINK.text}`)
    // Beside the payload, never in it.
    expect(first.payloadHash).toBe(hashCanonicalString(first.payload))
    expect(first.payload).not.toContain(LINK.text)

    const typo = await read(`/approvals/${id}/edit`, {
      intent: letter({ subject: "Plan", body: "See https://example.com/x" }),
    })
    expect(typo.about?.notes).toEqual([LINK])
    expect(typo.rationale).toBe(`Proposed by Claude. ${LINK.text}`)

    // Its earlier wordings are this same email, not others the owner turned down.
    const clean = await read(`/approvals/${typo.intentId}/edit`, {
      intent: letter({ subject: "Plan", body: "See you there" }),
    })
    expect(clean.about).toBeUndefined()
    expect(clean.rationale).toBe("Proposed by Claude.")

    const alike = await read(`/approvals/${clean.intentId}/edit`, {
      intent: letter({ to: ["billing@examp1e.com"], subject: "Plan" }),
    })
    expect(alike.about?.notes?.[0]).toEqual(ALIKE)
  })
})
