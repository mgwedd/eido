import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { ConnectorManifest, Intent } from "@eido/schemas"
import { beginRegistration, registerCredential } from "../credentials"
import { issueNonce, verifyApproval } from "../approvals"
import { createExecutor } from "../executor"
import { propose } from "../intents"
import { intentTier, type AttendeeRead } from "../policy"
import {
  OWNER,
  WEBAUTHN,
  assertion,
  deviceChallenge,
  registration,
  setup,
  testAuthenticator,
  type Setup,
  type TestAuthenticator,
} from "../test-fixtures"
import { InMemoryVault } from "../vault/vault"
import { BRIDGE_PASSWORD_KEY, createProtonBridge } from "./bridge"
import { PROTON_CALENDAR_CONNECTOR } from "./config"
import { startFakeBridge, type FakeBridge } from "./fake-bridge"
import {
  buildIcs,
  createMemoryCalendarTracker,
  deriveEventUid,
  type CalendarTracker,
} from "./calendar"
import { BRIDGE_WRITERS, bridgeTransport, bridgeWriters } from "./writers"

const USER = "assistant@example.invalid"
const PASSWORD = "synthetic-bridge-password-1234"

function calendarManifest(name = PROTON_CALENDAR_CONNECTOR): ConnectorManifest {
  return {
    name,
    version: 1,
    description: "Proton Calendar",
    auth: { type: "password", scopes: ["bridge-password"] },
    egress: { hosts: [] },
    operations: [
      {
        name: "event_create",
        effect: "write",
        reversibility: "reversible",
        defaultTier: "auto",
        intentKind: "calendar.create",
        sensitivity: "sensitive",
        untrustedOutput: false,
        authScopes: ["bridge-password"],
      },
      {
        name: "event_update",
        effect: "write",
        reversibility: "reversible",
        defaultTier: "auto",
        intentKind: "calendar.edit",
        sensitivity: "sensitive",
        untrustedOutput: false,
        authScopes: ["bridge-password"],
      },
      {
        name: "event_delete",
        effect: "write",
        reversibility: "reversible",
        defaultTier: "auto",
        intentKind: "calendar.delete",
        sensitivity: "sensitive",
        untrustedOutput: false,
        authScopes: ["bridge-password"],
      },
    ],
    triggers: [],
    ledgerMapping: { source: "proton-calendar", refField: "event_uid" },
    health: {
      backoff: { baseMs: 1000, maxMs: 300_000, jitter: true },
      breaker: { failureThreshold: 3, halfOpenProbeAfterMs: 60_000 },
    },
  }
}

describe("an all-day invitation", () => {
  it.each([
    ["2027-01-07T00:00:00+02:00", "2027-01-07T00:00:00+02:00", "0107", "0108"],
    ["2027-01-07T20:00:00-10:00", "2027-01-31T20:00:00-10:00", "0107", "0201"],
    ["2027-01-07T00:00:00Z", "2027-01-08T00:00:00Z", "0107", "0109"],
  ])("from %s to %s is on the dates as written", (start, end, first, after) => {
    const ics = buildIcs({
      method: "REQUEST",
      uid: "eido-cal-1",
      sequence: 0,
      title: "Workshop",
      entity: "Personal",
      start,
      end,
      allDay: true,
      organizer: { address: USER },
      attendees: [{ address: OWNER }],
    })
    expect(ics).toContain(`DTSTART;VALUE=DATE:2027${first}\r\n`)
    expect(ics).toContain(`DTEND;VALUE=DATE:2027${after}\r\n`)
  })
})

describe("Proton Calendar Gate Execution & Policy", () => {
  let s: Setup | undefined
  let fake: FakeBridge | undefined
  let tracker: CalendarTracker

  afterEach(async () => {
    s?.cleanup()
    s = undefined
    await fake?.close()
    fake = undefined
  })

  beforeEach(() => {
    tracker = createMemoryCalendarTracker()
  })

  type TestWorld = {
    db: DatabaseSync
    fake: FakeBridge
    auth: TestAuthenticator
    executor: ReturnType<typeof createExecutor>
    propose: (intent: Intent) => {
      intentId: string
      tier: string
      state: string
    }
  }

  async function createWorld(
    storedEvents: Map<string, { attendees: string[] }> = new Map(),
    ownerAddress: string = OWNER
  ): Promise<TestWorld> {
    const calendarM = calendarManifest()
    s = setup([calendarM])
    const db = s.db

    // Configure storedAttendees on policy
    s.policy.storedAttendees = (eventUid: string): AttendeeRead => {
      const found = storedEvents.get(eventUid)
      if (!found) return { ok: false, notFound: true }
      return { ok: true, attendees: found.attendees }
    }

    fake = await startFakeBridge({
      username: USER,
      password: PASSWORD,
    })

    const vault = new InMemoryVault()
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)

    const bridge = createProtonBridge({
      config: {
        host: "127.0.0.1",
        imapPort: fake.imapPort,
        smtpPort: fake.smtpPort,
        tls: "none",
        username: USER,
        searchFolders: ["INBOX"],
      },
      vault,
    })

    const transport = bridgeTransport(bridge, {
      tracker,
      ...(ownerAddress === "" ? {} : { ownerAddress }),
    })

    const executor = createExecutor(db, BRIDGE_WRITERS, transport)
    const auth = testAuthenticator()

    const begun = beginRegistration(db, "admin")
    if (begun.ok) {
      registerCredential(
        db,
        WEBAUTHN,
        "admin",
        registration(auth, begun.challenge)
      )
    }

    return {
      db,
      fake,
      auth,
      executor,
      propose: (intent) => {
        const res = propose(db, s!.policy, { intent, origin: "task" })
        if (!res.ok) throw new Error(`proposal failed: ${res.code}`)
        return { intentId: res.intentId, tier: res.tier, state: res.state }
      },
    }
  }

  function approveIntent(w: TestWorld, id: string): void {
    const prepared = issueNonce(w.db, id)
    if (!prepared.ok) throw new Error(`prepare refused: ${prepared.code}`)
    const result = verifyApproval(w.db, WEBAUTHN, {
      intentId: id,
      nonce: prepared.nonce,
      assertion: assertion(
        w.auth,
        deviceChallenge(prepared.payloadHash, id, prepared.nonce)
      ),
    })
    if (!result.ok) throw new Error(`approval refused: ${result.error}`)
  }

  describe("Tier Policy (Criteria 5, 6, 7 Table-Driven)", () => {
    it("table-driven tests for attendees, createdByEido, and operation", async () => {
      const stored = new Map<string, { attendees: string[] }>()
      const knownUidOwner = "eido-cal-known-owner"
      const knownUidGuest = "eido-cal-known-guest"
      stored.set(knownUidOwner, { attendees: [OWNER] })
      stored.set(knownUidGuest, { attendees: [OWNER, "guest@example.invalid"] })

      const w = await createWorld(stored)

      type Case = {
        name: string
        intent: Intent
        expectedTier: "auto" | "approval" | "forbidden"
        expectedReason?: string
      }

      const cases: Case[] = [
        // Create
        {
          name: "create owner only -> auto",
          intent: {
            kind: "calendar.create",
            args: {
              entity: "Astrea Labs LLC",
              title: "Solo Sync",
              start: "2026-11-20T10:00:00Z",
              end: "2026-11-20T11:00:00Z",
              allDay: false,
              guests: [],
            },
          },
          expectedTier: "auto",
        },
        {
          name: "create with owner address in guests -> auto",
          intent: {
            kind: "calendar.create",
            args: {
              entity: "Astrea Labs LLC",
              title: "Solo Sync with self",
              start: "2026-11-20T10:00:00Z",
              end: "2026-11-20T11:00:00Z",
              allDay: false,
              guests: [OWNER],
            },
          },
          expectedTier: "auto",
        },
        {
          name: "create with third party guest -> approval",
          intent: {
            kind: "calendar.create",
            args: {
              entity: "Astrea Labs LLC",
              title: "Meeting with Partner",
              start: "2026-11-20T10:00:00Z",
              end: "2026-11-20T11:00:00Z",
              allDay: false,
              guests: ["partner@example.invalid"],
            },
          },
          expectedTier: "approval",
        },

        // Edit
        {
          name: "edit owner-only known event without new guests -> auto",
          intent: {
            kind: "calendar.edit",
            args: {
              eventUid: knownUidOwner,
              title: "Updated Solo Sync",
            },
          },
          expectedTier: "auto",
        },
        {
          name: "edit owner-only known event adding third party guest -> approval",
          intent: {
            kind: "calendar.edit",
            args: {
              eventUid: knownUidOwner,
              guests: ["thirdparty@example.invalid"],
            },
          },
          expectedTier: "approval",
        },
        {
          name: "edit event with stored guest -> approval",
          intent: {
            kind: "calendar.edit",
            args: {
              eventUid: knownUidGuest,
              title: "Updated Guest Meeting",
            },
          },
          expectedTier: "approval",
        },
        {
          name: "edit of unknown event (not created by Eido) -> forbidden(event_not_found)",
          intent: {
            kind: "calendar.edit",
            args: {
              eventUid: "unknown-external-uid",
              title: "Hacked Event",
            },
          },
          expectedTier: "forbidden",
          expectedReason: "event_not_found",
        },

        // Delete
        {
          name: "delete owner-only known event -> auto",
          intent: {
            kind: "calendar.delete",
            args: {
              eventUid: knownUidOwner,
            },
          },
          expectedTier: "auto",
        },
        {
          name: "delete event with stored guest -> approval",
          intent: {
            kind: "calendar.delete",
            args: {
              eventUid: knownUidGuest,
            },
          },
          expectedTier: "approval",
        },
        {
          name: "delete of unknown event (not created by Eido) -> forbidden(event_not_found)",
          intent: {
            kind: "calendar.delete",
            args: {
              eventUid: "unknown-external-uid-2",
            },
          },
          expectedTier: "forbidden",
          expectedReason: "event_not_found",
        },
      ]

      for (const tc of cases) {
        const decision = intentTier(w.db, s!.policy, tc.intent)
        expect(decision.tier, tc.name).toBe(tc.expectedTier)
        if (tc.expectedReason) {
          expect("reason" in decision && decision.reason, tc.name).toBe(
            tc.expectedReason
          )
        }
      }
    })
  })

  describe("Executor Path & Third-Party Protection (Criterion 8)", () => {
    it("refuses to send to third parties without an approved intent, and sends once approved", async () => {
      const w = await createWorld()

      const intent: Intent = {
        kind: "calendar.create",
        args: {
          entity: "Astrea Labs LLC",
          title: "Confidential Pitch",
          start: "2026-11-22T15:00:00Z",
          end: "2026-11-22T16:00:00Z",
          allDay: false,
          guests: ["investor@example.invalid"],
        },
      }

      // Propose intent: tier is approval, state is pending
      const proposal = w.propose(intent)
      expect(proposal.tier).toBe("approval")
      expect(proposal.state).toBe("pending")

      // Attempt to execute unapproved intent: executor MUST refuse
      const unapprovedRun = await w.executor.execute(proposal.intentId)
      expect(unapprovedRun.ok).toBe(false)
      expect(unapprovedRun).toMatchObject({ code: "invalid_state" })

      // Fake SMTP server must record zero sent messages
      expect(w.fake.sent).toHaveLength(0)

      // Now approve the intent
      approveIntent(w, proposal.intentId)

      // Execute approved intent: should now succeed
      const approvedRun = await w.executor.execute(proposal.intentId)
      expect(approvedRun.ok).toBe(true)

      // Fake SMTP server records the sent message with both recipients
      expect(w.fake.sent).toHaveLength(1)
      const sent = w.fake.sent[0]!
      expect(sent.to).toContain(OWNER)
      expect(sent.to).toContain("investor@example.invalid")
      expect(sent.data).toContain("METHOD:REQUEST")
      expect(sent.data).toContain("STATUS:CONFIRMED")
      expect(sent.data).toContain("Confidential Pitch")
    })
  })

  it("sends no edit or cancellation when a stored guest is not one bare address", async () => {
    const uid = "eido-cal-1"
    const w = await createWorld(new Map([[uid, { attendees: [OWNER] }]]))
    tracker.set(uid, {
      sequence: 0,
      lastMethod: "REQUEST",
      event: {
        entity: "Personal",
        title: "Dentist",
        start: "2026-11-30T09:00:00Z",
        end: "2026-11-30T10:00:00Z",
        allDay: false,
        guests: ["pat@example.invalid, sam@example.invalid"],
      },
    })
    for (const intent of [
      { kind: "calendar.edit", args: { eventUid: uid, title: "Moved" } },
      { kind: "calendar.delete", args: { eventUid: uid } },
    ] satisfies Intent[]) {
      const { intentId } = w.propose(intent)
      expect(await w.executor.execute(intentId)).toEqual({
        ok: false,
        code: "bad_recipient",
      })
    }
    expect(w.fake.sent).toEqual([])
    expect(tracker.get(uid)?.sequence).toBe(0)
  })

  /** The invite.ics attachment, base64-decoded and with folded lines joined. */
  function decodedInvite(data: string): string {
    const part = data.split("filename=invite.ics")[1] ?? ""
    const body = part.split(/\r?\n\r?\n/)[1] ?? ""
    const encoded = body.split(/\r?\n--/)[0] ?? ""
    return Buffer.from(encoded.replace(/\s+/g, ""), "base64")
      .toString("utf8")
      .replace(/\r\n /g, "")
  }

  describe("Owner address (#946)", () => {
    const CONFIGURED = "alex.rivera@example.invalid"
    const solo: Intent = {
      kind: "calendar.create",
      args: {
        entity: "Astrea Labs LLC",
        title: "Solo Sync",
        start: "2026-11-24T10:00:00Z",
        end: "2026-11-24T11:00:00Z",
        allDay: false,
        guests: [],
      },
    }

    it("addresses the invitation to the configured owner address and to no other", async () => {
      const w = await createWorld(new Map(), CONFIGURED)
      const proposal = w.propose(solo)
      expect(proposal.state).toBe("approved")

      const run = await w.executor.execute(proposal.intentId)
      expect(run.ok).toBe(true)

      expect(w.fake.sent).toHaveLength(1)
      const sent = w.fake.sent[0]!
      expect(sent.to).toEqual([CONFIGURED])
      const ics = decodedInvite(sent.data)
      expect(ics).toContain(
        `;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${CONFIGURED}`
      )
      expect(ics).not.toContain("owner@example.invalid")
    })

    it("sends nothing when the transport has no owner address", async () => {
      const w = await createWorld(new Map(), "")
      const proposal = w.propose(solo)

      const run = await w.executor.execute(proposal.intentId)

      expect(run.ok).toBe(false)
      expect(w.fake.sent).toHaveLength(0)
    })

    it("offers the calendar writers only when an owner address is configured", () => {
      const calendarKinds = (address: string) =>
        bridgeWriters(address)
          .filter((entry) => entry.connector === PROTON_CALENDAR_CONNECTOR)
          .map((entry) => entry.kind)
          .sort()

      expect(calendarKinds(CONFIGURED)).toEqual([
        "calendar.create",
        "calendar.delete",
        "calendar.edit",
      ])
      expect(calendarKinds("")).toEqual([])
      expect(calendarKinds("   ")).toEqual([])
    })

    it("keeps the mail writers when no owner address is configured", () => {
      const mailKinds = (address: string) =>
        bridgeWriters(address)
          .filter((entry) => entry.connector !== PROTON_CALENDAR_CONNECTOR)
          .map((entry) => entry.kind)
          .sort()

      expect(mailKinds("")).toEqual([
        "email.draft",
        "email.forward",
        "email.reply",
        "email.send",
        "email.trash",
      ])
      expect(mailKinds("")).toEqual(mailKinds(CONFIGURED))
    })
  })

  describe("Undo Execution (#416)", () => {
    it("records no inverse for a create or an edit, so Undo sends nothing", async () => {
      const stored = new Map<string, { attendees: string[] }>()
      const w = await createWorld(stored)

      const createIntent: Intent = {
        kind: "calendar.create",
        args: {
          entity: "Personal",
          title: "Dentist",
          start: "2026-11-30T09:00:00Z",
          end: "2026-11-30T10:00:00Z",
          allDay: false,
          location: "Dental Clinic",
        },
      }
      const createProp = w.propose(createIntent)
      expect(createProp.tier).toBe("auto")
      const uid = deriveEventUid(createIntent.args)
      stored.set(uid, { attendees: [OWNER] })
      expect((await w.executor.execute(createProp.intentId)).ok).toBe(true)
      expect(w.fake.sent).toHaveLength(1)

      // A cancel notifies attendees: reversing it is a new signed proposal, not an Undo.
      expect(await w.executor.undo(createProp.intentId)).toEqual({
        ok: false,
        code: "no_inverse",
      })
      expect(w.fake.sent).toHaveLength(1)

      const editProp = w.propose({
        kind: "calendar.edit",
        args: { eventUid: uid, title: "Dentist - Moved", location: "Zoom" },
      })
      expect(editProp.tier).toBe("auto")
      expect((await w.executor.execute(editProp.intentId)).ok).toBe(true)
      expect(w.fake.sent).toHaveLength(2)
      expect(await w.executor.undo(editProp.intentId)).toEqual({
        ok: false,
        code: "no_inverse",
      })
      expect(w.fake.sent).toHaveLength(2)
    })
  })
})
