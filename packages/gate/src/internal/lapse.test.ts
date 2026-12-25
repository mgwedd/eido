import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  ACCESS_AREAS,
  KIND_LIFETIME,
  LAPSE_REASONS,
  validateGateNotRunList,
  validateGatePendingIntentList,
  validateGatePrepareApproval,
} from "@eido/schemas"
import type { GatePrepareApproval, Intent } from "@eido/schemas"
import {
  issueNonce,
  tapApproval,
  tapApprovals,
  verifyApproval,
} from "./approvals"
import { openRules } from "./assistant/rules.test-support"
import { verifyChain } from "./audit"
import { canonicalize, payloadHash } from "./canonical"
import { createExecutor } from "./executor"
import type { WriteRequest } from "./executor"
import type { Handler, Reply } from "./http"
import {
  decidePending,
  editIntent,
  expireAllClosed,
  expireAllLapsed,
  expireLapsed,
  intentHistory,
  intentStatus,
  lapsedBy,
  lapsedIntent,
  pendingByKind,
  pendingIntents,
  propose,
  rejectWithoutWriter,
  renewIntent,
  remoteIntentStatus,
} from "./intents"
import type { ProposeInput } from "./intents"
import { COPY_MARK } from "./control-db"
import { NothingSentError } from "./mail-send"
import { settleRestored } from "./restored"
import {
  prepareMessagesAllowlist,
  setMessagesAllowlist,
} from "./messages/allowlist"
import {
  CHAT_A,
  CONVERSATIONS,
  fakeMessagesReader,
} from "./messages/fake-messages-reader.test-support"
import { phoneHandler } from "./phone-routes"
import type { PhoneState } from "./phone-routes"
import { HOST, signIn } from "./phone-undo-harness"
import type { IntentKind } from "./policy"
import {
  shownNow,
  signedAccess,
  CALENDAR_OPS,
  MAIL_OPS,
  THINGS_OPS,
  WEBAUTHN,
  assertion,
  controlAuthorization,
  deviceChallenge,
  loggedText,
  manifest,
  sample,
  setup,
  testAuthenticator,
} from "./test-fixtures"
import type { Setup, TestAuthenticator } from "./test-fixtures"

// A proposal whose time is up (#1476), driven through the phone routes, the passkey ceremony and
// the executor as the owner's device does. The clock is fake, so a test can wait for weeks.

const HOUR = 3_600_000
const DAY = 24 * HOUR
const SEND_URL = "https://mail.example.com/v1/send"

let s: Setup
let auth: TestAuthenticator
let handler: Handler
let cookie: string
let state: PhoneState
const notifyPending = vi.fn()
const transport = vi.fn((request: WriteRequest) =>
  Promise.resolve({ upstreamRef: request.idempotencyKey, result: {} })
)

const wait = (ms: number) => vi.setSystemTime(Date.now() + ms)
const from = (ms: number) => new Date(Date.now() + ms).toISOString()

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  const mail = manifest("mail", MAIL_OPS)
  const send = mail.operations.find((op) => op.intentKind === "email.send")
  if (send === undefined) throw new Error("no send operation")
  send.routes = [
    { host: "mail.example.com", method: "POST", pathPattern: "/v1/send" },
  ]
  s = setup([
    mail,
    manifest("calendar", CALENDAR_OPS),
    manifest("things", THINGS_OPS),
    manifest("messages", [
      {
        name: "send_message",
        intentKind: "messages.send",
        reversibility: "irreversible",
        defaultTier: "approval",
      },
    ]),
  ])
  transport.mockClear()
  notifyPending.mockClear()
  const executor = createExecutor(
    s.db,
    [
      {
        kind: "email.send",
        connector: "mail",
        buildRequest: (intent) => ({
          method: "POST",
          url: SEND_URL,
          body: intent,
        }),
        intentFromRequest: (request) => request.body,
        inverse: () => null,
      },
    ],
    transport
  )
  state = {
    db: s.db,
    policy: s.policy,
    webAuthn: WEBAUTHN,
    push: {
      publicKey: () => Promise.resolve("key"),
      notifyPending,
      notifyRecovery: () => Promise.resolve(),
      notifyExecution: () => Promise.resolve(),
      probe: () => Promise.resolve([]),
    },
  }
  handler = phoneHandler({
    gate: () => state,
    allowedHosts: [HOST],
    basePath: "/api/gate",
    now: () => new Date(),
    execute: (id) => executor.execute(id),
  })
  cookie = await signIn(s, handler)
  auth = testAuthenticator()
  s.db
    .prepare(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
    )
    .run(auth.credentialId, auth.publicKey, new Date().toISOString())
})
afterEach(() => {
  s.cleanup()
  vi.useRealTimers()
})

/** Ends all that waits at once. */
function endAll(how: "closed" | "restored" | "without a writer"): void {
  if (how === "closed") {
    const lines = ACCESS_AREAS.flatMap((area) =>
      ["claude", "eido"].map((party) => ({
        party,
        thing: `area:${area}`,
        see: 100,
        hide: ["when" as const],
        act: 0 as const,
      }))
    )
    signedAccess(s.db, { lines })
    expireAllClosed(s.db)
  } else if (how === "restored") {
    s.db.exec(`PRAGMA application_id = ${String(COPY_MARK)}`)
    settleRestored(s.db)
  } else rejectWithoutWriter(s.db, { ...s.policy, hasWriter: () => false })
}

function waiting(intent: Intent, extra: Partial<ProposeInput> = {}): string {
  const result = propose(s.db, s.policy, {
    intent,
    origin: "proactive",
    ...extra,
  })
  if (!result.ok || result.state !== "pending")
    throw new Error(`${intent.kind} is not waiting`)
  return result.intentId
}
const email = (): Intent => ({
  kind: "email.send",
  connector: "mail",
  args: { to: ["office@example.invalid"], subject: "Slip 22", body: "Fine." },
})
const signed = (
  prepared: Pick<GatePrepareApproval, "payloadHash" | "intentId" | "nonce">
) =>
  assertion(
    auth,
    deviceChallenge(prepared.payloadHash, prepared.intentId, prepared.nonce)
  )
function call(
  method: "GET" | "POST",
  path: string,
  body: unknown = {}
): Promise<Reply> {
  return Promise.resolve(
    handler({
      method,
      path: `/api/gate${path}`,
      query: new URLSearchParams(),
      headers: { host: HOST, contentType: "application/json", cookie },
      body: () => Promise.resolve({ ok: true, text: JSON.stringify(body) }),
    })
  )
}
/** The session ends after half a day, so a test that waits signs in again. */
const back = async () => {
  cookie = await signIn(s, handler)
}
function parsed<T>(
  result: { ok: true; value: T } | { ok: false; errors: string[] }
): T {
  if (!result.ok) throw new Error(result.errors.join("; "))
  return result.value
}
const decide = (prepared: GatePrepareApproval) =>
  call("POST", `/approvals/${prepared.intentId}/decision`, {
    intentId: prepared.intentId,
    decision: "approved",
    nonce: prepared.nonce,
    assertion: signed(prepared),
  })
const prepare = async (id: string) =>
  parsed(
    validateGatePrepareApproval(
      (await call("POST", `/approvals/${id}/nonce`)).body
    )
  )
const queue = async () =>
  parsed(validateGatePendingIntentList((await call("GET", "/approvals")).body))
const stateOf = (id: string) => intentStatus(s.db, id)?.state
const LAPSED = (reason: keyof typeof LAPSE_REASONS) => ({
  status: 409,
  body: { code: "lapsed", message: LAPSE_REASONS[reason] },
})

describe("invariant: a proposal waits no longer than its kind has", () => {
  const KINDS = (
    [
      "email.reply",
      "email.forward",
      "email.trash",
      "things.complete_todo",
      "confirm.field",
    ] satisfies IntentKind[]
  ).map((kind) => [kind, KIND_LIFETIME[kind].days] as const)

  it.each(KINDS)("%s: %i days", (kind, days) => {
    const id = waiting(sample(kind))
    expect(expireLapsed(s.db, id, Date.now() + days * DAY - 1)).toBeUndefined()
    expect(stateOf(id)).toBe("pending")
    expect(expireLapsed(s.db, id, Date.now() + days * DAY)).toBe(
      "lapsed_waited"
    )
    expect(intentHistory(s.db, id).at(-1)).toMatchObject({
      to: "rejected",
      actor: "system",
      reason: "lapsed_waited",
    })
    expect(verifyChain(s.db).ok).toBe(true)
  })

  it("a new event lapses when it begins", () => {
    const id = waiting(
      sample("calendar.create", { start: from(3 * DAY), end: from(4 * DAY) })
    )
    expect(expireAllLapsed(s.db, Date.now() + 3 * DAY - 1)).toBe(0)
    expect(expireAllLapsed(s.db, Date.now() + 3 * DAY)).toBe(1)
    expect(lapsedIntent(s.db, id)?.reason).toBe("lapsed_event_began")
  })

  it("a cancelled event lapses when the event begins, as the gate's own record has it", () => {
    s.policy.storedStart = () => from(5 * HOUR)
    const id = waiting(sample("calendar.delete"))
    wait(5 * HOUR)
    expect(expireLapsed(s.db, id, Date.now())).toBe("lapsed_event_began")
  })

  it("holds for what was stored before there were lifetimes", () => {
    const id = waiting(sample("email.forward"))
    s.db
      .prepare(
        "UPDATE intents SET created_at = ?, event_start = NULL WHERE id = ?"
      )
      .run(from(-7 * DAY), id)
    expect(expireAllLapsed(s.db, Date.now())).toBe(1)
    expect(stateOf(id)).toBe("rejected")
  })

  it("starts afresh for the owner's edit", () => {
    const id = waiting(sample("email.forward"))
    wait(6 * DAY)
    const edited = editIntent(
      s.db,
      s.policy,
      id,
      sample("email.forward", { to: ["ada@example.com"] }),
      "approver"
    )
    if (!edited.ok) throw new Error(edited.code)
    wait(6 * DAY)
    expect(expireAllLapsed(s.db, Date.now())).toBe(0)
  })

  it("tells whoever asked that it lapsed, why, and when one that waits will", () => {
    openRules(s.db, 1)
    const id = waiting(sample("things.complete_todo"), { party: "claude" })
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({
      state: "pending",
      lapsesAt: from(14 * DAY),
    })
    wait(14 * DAY)
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({
      state: "lapsed",
      reason: "lapsed_waited",
    })
  })
})

describe("invariant: a status never says when an event begins that the owner may hide", () => {
  it("tells of a change to an event only that it lapsed, and not even that where the time is hidden", () => {
    openRules(s.db, 1)
    const id = waiting(sample("calendar.delete"), {
      party: "claude",
      eventStart: from(5 * HOUR),
    })
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({ state: "pending" })
    wait(5 * HOUR)
    expect(
      remoteIntentStatus(s.db, id, "claude", undefined, () => true)
    ).toEqual({ state: "lapsed" })
    // As if it still waited, until the days of one whose event had begun before are over.
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({ state: "pending" })
    wait(28 * DAY - 5 * HOUR - 1)
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({ state: "pending" })
    wait(1)
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({ state: "lapsed" })
  })

  it.each([
    [3, undefined],
    [13, undefined],
    [17.3, undefined],
    [40, undefined],
    [undefined, undefined],
    [3, 40],
    [-1, 40],
    [40, 60],
  ])(
    "says the same of a change to an event whenever it begins, %s days on, or is moved to, %s days on",
    (days, to) => {
      openRules(s.db, 1)
      const change =
        to === undefined
          ? sample("calendar.delete")
          : sample("calendar.edit", {
              start: from(to * DAY),
              end: from(to * DAY + HOUR),
            })
      const id = waiting(change, {
        party: "claude",
        ...(days === undefined ? {} : { eventStart: from(days * DAY) }),
      })
      for (let half = 0; half < 60; half += 1) {
        expect(remoteIntentStatus(s.db, id, "claude")).toEqual({
          state: half < 56 ? "pending" : "lapsed",
        })
        wait(DAY / 2)
      }
    }
  )

  it("says the same when eido was off as the event began", () => {
    openRules(s.db, 1)
    const id = waiting(sample("calendar.delete"), {
      party: "claude",
      eventStart: from(6 * DAY),
    })
    wait(29 * DAY)
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({ state: "lapsed" })
  })

  it.each(["closed", "restored", "without a writer"] as const)(
    "ends with those that still wait when all of them are %s",
    (how) => {
      openRules(s.db, 1, { hide: ["when"] })
      const [over, live] = [5, 50].map((hours) =>
        waiting(sample("calendar.delete", { eventUid: `e${String(hours)}` }), {
          party: "claude",
          eventStart: from(hours * HOUR),
        })
      ) as [string, string]
      wait(6 * HOUR)
      expireAllLapsed(s.db, Date.now())
      const told = () =>
        [over, live].map((id) => remoteIntentStatus(s.db, id, "claude"))
      expect(told()).toEqual([{ state: "pending" }, { state: "pending" }])
      endAll(how)
      const [first, second] = told()
      expect(first).toMatchObject({ state: "rejected" })
      expect(first).toEqual(second)
      expect(verifyChain(s.db).ok).toBe(true)
    }
  )

  it.each([
    ["restored", "calendar.delete", 5, 29 * DAY],
    ["without a writer", "calendar.delete", 5, 29 * DAY],
    ["closed", "calendar.delete", 5, 29 * DAY],
  ] as const)(
    "tells no more of one that was over before everything was %s",
    (how, kind, hours, later) => {
      openRules(s.db, 1, { hide: ["when"] })
      const [over, live] = [hours, 60 * 24].map((at) =>
        waiting(sample(kind, { eventUid: `e${String(at)}` }), {
          party: "claude",
          eventStart: from(at * HOUR),
        })
      ) as [string, string]
      wait(hours * HOUR + HOUR)
      expireAllLapsed(s.db, Date.now())
      wait(later)
      endAll(how)
      expect(remoteIntentStatus(s.db, live, "claude")).toEqual({ state: "lapsed" })
      expect(remoteIntentStatus(s.db, over, "claude")).toEqual(
        remoteIntentStatus(s.db, live, "claude")
      )
    }
  )

  it.each(["restored", "without a writer", "closed"] as const)(
    "counts none of eido's own once everything is %s",
    (how) => {
      openRules(s.db, 1)
      for (const at of [5, 50])
        waiting(sample("calendar.delete", { eventUid: `e${String(at)}` }), {
          eventStart: from(at * HOUR),
        })
      waiting(
        sample("calendar.create", {
          start: from(5 * HOUR),
          end: from(6 * HOUR),
        })
      )
      const counted = () =>
        pendingByKind(s.db, Date.now(), "claude", () => ({
          count: true,
          when: false,
        })).reduce((sum, { count }) => sum + count, 0)
      wait(6 * HOUR)
      expireAllLapsed(s.db, Date.now())
      expect(counted()).toBe(3)
      endAll(how)
      expect(counted()).toBe(0)
    }
  )

  it("leaves what the party was told of its own event as it was", () => {
    openRules(s.db, 1, { hide: ["when"] })
    const id = waiting(
      sample("calendar.create", { start: from(5 * HOUR), end: from(6 * HOUR) }),
      { party: "claude" }
    )
    wait(6 * HOUR)
    expireAllLapsed(s.db, Date.now())
    const told = remoteIntentStatus(s.db, id, "claude")
    expect(told).toMatchObject({ reason: "lapsed_event_began" })
    endAll("restored")
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual(told)
  })

  it("names one that was put up again by the first id, and says no new time for it", () => {
    openRules(s.db, 1, { hide: ["when"] })
    const intent = sample("email.reply")
    const ask = () => waiting(intent, { party: "claude" })
    const id = ask()
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({ state: "pending" })
    wait(HOUR)
    decidePending(s.db, id, "rejected", "system", { reason: "lapsed_moved_on" })
    const again = renewIntent(s.db, s.policy, id, Date.now())
    if (!again.ok) throw new Error(again.code)
    expect(again.intentId).not.toBe(id)
    expect(ask()).toBe(id)
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({ state: "pending" })
  })

  it("says that one the owner approved goes on, for as long as their yes would have counted", () => {
    openRules(s.db, 1)
    const id = waiting(sample("calendar.delete"), {
      party: "claude",
      eventStart: from(5 * HOUR),
    })
    wait(HOUR)
    decidePending(s.db, id, "approved", "approver")
    wait(4 * HOUR)
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({
      state: "approved",
    })
    expect(stateOf(id)).toBe("failed")
    wait(20 * HOUR)
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({ state: "lapsed" })
  })

  it("counts it as waiting, and finds it when the same is asked for again, all that time", () => {
    openRules(s.db, 1, { hide: ["when"] })
    const intent = sample("calendar.delete")
    const ask = () =>
      propose(s.db, s.policy, {
        intent: { kind: intent.kind, args: intent.args },
        origin: "reactive",
        party: "claude",
        rationale: "",
        eventStart: new Date(Date.now() + 5 * HOUR).toISOString(),
      })
    const count = (when: boolean) =>
      pendingByKind(s.db, Date.now(), "claude", () => ({ count: true, when }))
    const first = ask()
    if (!first.ok) throw new Error(first.code)
    wait(5 * HOUR)
    expireAllLapsed(s.db, Date.now())
    expect(count(true)).toEqual([])
    expect(count(false)).toEqual([
      { kind: "calendar.delete", count: 1, oldestAt: null },
    ])
    expect(ask()).toMatchObject({
      intentId: first.intentId,
      duplicate: true,
      state: "pending",
    })
    wait(28 * DAY - 5 * HOUR)
    expect(count(false)).toEqual([])
    expect(ask()).not.toHaveProperty("duplicate")
  })

  it("tells the time of an event it proposed itself, until the owner changed it", () => {
    openRules(s.db, 1)
    const event = (hours: number) =>
      sample("calendar.create", {
        start: from(hours * HOUR),
        end: from((hours + 1) * HOUR),
      })
    const id = waiting(event(5), { party: "claude" })
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({
      state: "pending",
      lapsesAt: from(5 * HOUR),
    })
    const edited = editIntent(s.db, s.policy, id, event(3), "approver")
    expect(edited.ok).toBe(true)
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({
      state: "pending",
      edited: true,
    })
  })
})

describe("invariant: a lapsed proposal is never signed, tapped, edited or run", () => {
  it("refuses a signature that comes too late, and says why", async () => {
    const id = waiting(email())
    wait(7 * DAY - 60_000)
    await back()
    const prepared = await prepare(id)
    expect(prepared.lapsesAt).toBe(from(60_000))
    wait(60_000)
    expect(await decide(prepared)).toMatchObject(LAPSED("lapsed_waited"))
    expect(stateOf(id)).toBe("rejected")
    expect(transport).not.toHaveBeenCalled()
  })

  it("refuses it at the ceremony itself, whatever the route did", () => {
    const id = waiting(email())
    wait(7 * DAY - 60_000)
    const prepared = issueNonce(s.db, id)
    if (!prepared.ok) throw new Error(prepared.code)
    const request = {
      intentId: id,
      nonce: prepared.nonce,
      assertion: signed(prepared),
    }
    wait(60_000)
    expect(verifyApproval(s.db, WEBAUTHN, request).ok).toBe(false)
    expect(stateOf(id)).toBe("rejected")
    expect(issueNonce(s.db, id).ok).toBe(false)
  })

  it("refuses a tap, one on several, an edit and a new card", async () => {
    const [tap, several, edit, card] = [1, 2, 3, 4].map((n) =>
      waiting(sample("things.complete_todo", { id: `todo-${String(n)}` }))
    ) as [string, string, string, string]
    wait(14 * DAY)
    await back()
    expect(tapApproval(s.db, tap, shownNow(s.db, tap))).toMatchObject({
      code: "lapsed",
    })
    expect(
      tapApprovals(s.db, [{ intentId: several, ...shownNow(s.db, several) }])
    ).toMatchObject({ code: "lapsed", intentId: several })
    expect(
      await call("POST", `/approvals/${edit}/edit`, {
        intent: sample("things.complete_todo", { id: "todo-9" }),
      })
    ).toMatchObject(LAPSED("lapsed_waited"))
    expect(await call("POST", `/approvals/${card}/nonce`)).toMatchObject(
      LAPSED("lapsed_waited")
    )
    expect([tap, several, edit, card].map(stateOf)).toEqual(
      Array(4).fill("rejected")
    )
  })

  it("leaves the queue as soon as it is read, and is listed as lapsed for three days", async () => {
    const id = waiting(email())
    expect(pendingIntents(s.db)).toHaveLength(1)
    wait(7 * DAY)
    await back()
    const { intents, total, lapsed } = await queue()
    expect({ intents, total }).toEqual({ intents: [], total: 0 })
    expect(lapsed).toMatchObject([
      {
        id,
        kind: "email.send",
        title: "Email to office@example.invalid",
        reason: "lapsed_waited",
        again: true,
      },
    ])
    wait(3 * DAY + 1)
    await back()
    expect((await queue()).lapsed).toEqual([])
  })
})

describe("invariant: an approval counts for a day", () => {
  const down = () =>
    transport.mockImplementationOnce(() =>
      Promise.reject(new NothingSentError(new Error("offline")))
    )
  async function approvedWhileDown(): Promise<string> {
    const id = waiting(email())
    down()
    expect((await decide(await prepare(id))).body).toMatchObject({
      execution: "refused",
    })
    expect(stateOf(id)).toBe("approved")
    return id
  }

  it("runs on a retry within the day, with no new signature", async () => {
    const id = await approvedWhileDown()
    wait(DAY - 60_000)
    await back()
    expect((await call("POST", `/executions/${id}/retry`)).body).toMatchObject({
      execution: "executed",
    })
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it("never runs after it, and asks for a new one", async () => {
    const id = await approvedWhileDown()
    wait(DAY)
    await back()
    expect((await call("POST", `/executions/${id}/retry`)).body).toMatchObject({
      execution: "failed",
    })
    expect(transport).toHaveBeenCalledTimes(1)
    expect(lapsedIntent(s.db, id)?.reason).toBe("lapsed_approval_old")
    const again = parsed(
      validateGatePrepareApproval(
        (await call("POST", `/approvals/${id}/again`)).body
      )
    )
    expect(again.intentId).not.toBe(id)
    expect(stateOf(again.intentId)).toBe("pending")
    expect((await decide(again)).body).toMatchObject({ execution: "executed" })
  })

  it("is let go by itself, so nothing approved waits for months", async () => {
    const id = await approvedWhileDown()
    expect(expireAllLapsed(s.db, Date.now() + DAY - 1)).toBe(0)
    wait(DAY)
    expect(expireAllLapsed(s.db, Date.now())).toBe(1)
    expect(stateOf(id)).toBe("failed")
    await back()
    expect((await queue()).lapsed).toMatchObject([
      { id, reason: "lapsed_approval_old", again: true },
    ])
  })

  it("leaves alone what a run has claimed, since its call may have gone out", () => {
    const id = waiting(email())
    decidePending(s.db, id, "approved", "approver")
    s.db
      .prepare(
        "INSERT INTO execution_attempts (intent_id, direction, started_at) VALUES (?, 'execute', ?)"
      )
      .run(id, new Date().toISOString())
    expect(lapsedBy(s.db, id, Date.now() + 30 * DAY)).toBeUndefined()
    expect(expireLapsed(s.db, id, Date.now() + 30 * DAY)).toBeUndefined()
    expect(stateOf(id)).toBe("approved")
  })

  it("does not outlast the time its kind has", () => {
    const id = waiting(sample("email.reply"))
    wait(2 * DAY - HOUR)
    decidePending(s.db, id, "approved", "approver")
    expect(expireLapsed(s.db, id, Date.now() + HOUR)).toBe("lapsed_waited")
  })

  it("leaves one that is no longer what was approved to the executor, which stops it", async () => {
    const id = await approvedWhileDown()
    s.db
      .prepare("UPDATE intents SET payload_json = ? WHERE id = ?")
      .run(
        canonicalize({ ...email(), args: { ...email().args, body: "Other." } }),
        id
      )
    wait(DAY)
    expect(expireAllLapsed(s.db, Date.now())).toBe(0)
    await back()
    await call("POST", `/executions/${id}/retry`)
    expect(intentHistory(s.db, id).at(-1)).toMatchObject({
      to: "failed",
      reason: "hash_mismatch",
    })
    // It never reached the service, so what was approved can be put up again.
    expect((await call("GET", `/executions/${id}/altered`)).body).toMatchObject(
      { resend: "available" }
    )
  })

  it("is not kept from the others by one that cannot be read", () => {
    const broken = waiting(email())
    const id = waiting(sample("email.forward"))
    s.db
      .prepare("UPDATE intents SET payload_json = '{' WHERE id = ?")
      .run(broken)
    expect(expireAllLapsed(s.db, Date.now() + 7 * DAY)).toBe(1)
    expect(stateOf(id)).toBe("rejected")
  })

  it("leaves a field the owner answered as answered", () => {
    const id = waiting(sample("confirm.field"))
    decidePending(s.db, id, "approved", "approver")
    expect(expireAllLapsed(s.db, Date.now() + 90 * DAY)).toBe(0)
    expect(stateOf(id)).toBe("approved")
  })
})

describe("POST /approvals/:id/again", () => {
  const lapsed = async (intent = email(), ms = 7 * DAY) => {
    const id = waiting(intent)
    wait(ms)
    await back()
    expireAllLapsed(s.db, Date.now())
    return id
  }
  const again = (id: string) => call("POST", `/approvals/${id}/again`)

  it("puts the same change up as a new proposal that waits, and runs nothing", async () => {
    const id = await lapsed()
    const prepared = parsed(validateGatePrepareApproval((await again(id)).body))
    expect(JSON.parse(prepared.payload)).toEqual(email())
    expect(stateOf(prepared.intentId)).toBe("pending")
    expect(notifyPending).toHaveBeenCalledTimes(1)
    expect(transport).not.toHaveBeenCalled()
    expect(intentHistory(s.db, prepared.intentId)[0]).toMatchObject({
      actor: "approver",
      reason: "renewed",
    })
    const list = await queue()
    expect(list.lapsed).toEqual([])
    expect(list.intents.map((row) => row.id)).toEqual([prepared.intentId])
    // Asked twice, it is the same one.
    expect(
      parsed(validateGatePrepareApproval((await again(id)).body)).intentId
    ).toBe(prepared.intentId)
    expect(loggedText(s.db)).not.toContain("Slip 22")
  })

  it("answers 409 once that one was decided", async () => {
    const id = await lapsed()
    const prepared = parsed(validateGatePrepareApproval((await again(id)).body))
    decidePending(s.db, prepared.intentId, "rejected", "approver")
    expect(await again(id)).toMatchObject({
      status: 409,
      body: { code: "already_decided" },
    })
  })

  it("does not put up a change whose event has begun", async () => {
    const id = await lapsed(
      sample("calendar.create", { start: from(HOUR), end: from(2 * HOUR) }),
      HOUR
    )
    expect(await again(id)).toMatchObject(LAPSED("lapsed_event_began"))
    expect((await queue()).lapsed).toMatchObject([{ id, again: false }])
  })

  it("nor one whose event has begun since it lapsed for another reason", async () => {
    const id = waiting(
      sample("calendar.create", {
        start: from(30 * HOUR),
        end: from(31 * HOUR),
      })
    )
    decidePending(s.db, id, "approved", "approver")
    wait(25 * HOUR)
    expect(expireLapsed(s.db, id, Date.now())).toBe("lapsed_approval_old")
    await back()
    expect((await queue()).lapsed).toMatchObject([{ id, again: true }])
    wait(5 * HOUR)
    expect(await again(id)).toMatchObject(LAPSED("lapsed_event_began"))
    expect((await queue()).lapsed).toMatchObject([{ id, again: false }])
  })

  /** The same email, asked for again and sent. */
  const twin = async (extra: Partial<ProposeInput> = {}) => {
    const id = waiting(email(), extra)
    await decide(await prepare(id))
    expect(stateOf(id)).toBe("executed")
  }
  const ASKED_AGAIN = { status: 409, body: { code: "already_decided" } }

  it("invariant: does not send again what was asked for again and sent since", async () => {
    const id = await lapsed()
    await twin()
    expect(await again(id)).toMatchObject(ASKED_AGAIN)
    expect((await queue()).lapsed).toMatchObject([{ id, again: false }])
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["as it was", false],
    ["with its text edited and put back", true],
  ])(
    "invariant: nor when that one went out while this one waited, %s",
    async (_name, edited) => {
      openRules(s.db, 1)
      const id = await lapsed()
      let waits = parsed(
        validateGatePrepareApproval((await again(id)).body)
      ).intentId
      const edit = (to: Intent) => {
        const result = editIntent(s.db, s.policy, waits, to, "approver")
        if (!result.ok) throw new Error(result.code)
        waits = result.intentId
      }
      if (edited) edit(sample("email.send", { to: ["bea@example.invalid"] }))
      await twin({ party: "claude" })
      if (edited) edit(email())
      const prepared = await prepare(waits)
      expect(await decide(prepared)).toMatchObject(ASKED_AGAIN)
      expect(transport).toHaveBeenCalledTimes(1)
      expect(intentHistory(s.db, waits).at(-1)).toMatchObject({
        to: "rejected",
        actor: "system",
        reason: "already_again",
      })
    }
  )

  it("refuses one that was altered after its approval, whatever its row says", async () => {
    const id = waiting(email())
    decidePending(s.db, id, "approved", "approver")
    wait(DAY)
    expect(expireLapsed(s.db, id, Date.now())).toBe("lapsed_approval_old")
    const other = { ...email(), args: { ...email().args, body: "Other." } }
    s.db
      .prepare(
        "UPDATE intents SET payload_json = ?, payload_hash = ? WHERE id = ?"
      )
      .run(canonicalize(other), payloadHash(other), id)
    await back()
    expect((await again(id)).status).toBe(422)
    expect((await queue()).lapsed).toMatchObject([{ id, again: false }])
  })

  it("checks a text's conversation as it is now", async () => {
    const list = { conversations: [CHAT_A] }
    setMessagesAllowlist(
      s.db,
      list,
      controlAuthorization(
        s.db,
        prepareMessagesAllowlist(s.db, list, new Set([CHAT_A]))
      )
    )
    const text = sample("messages.send", {
      conversation: CHAT_A,
      to: "ada@example.invalid",
    })
    const id = await lapsed(text, 2 * DAY)
    expect((await again(id)).status).toBe(503)
    let conversations = CONVERSATIONS.slice(1)
    state = {
      ...state,
      messages: fakeMessagesReader({ conversations: () => conversations }),
    }
    expect((await again(id)).status).toBe(403)
    expect(pendingIntents(s.db)).toEqual([])
    conversations = CONVERSATIONS
    expect((await again(id)).status).toBe(200)
  })

  it("refuses one that waits, one the owner turned down, and one nobody knows", async () => {
    const id = waiting(email())
    expect((await again(id)).status).toBe(409)
    decidePending(s.db, id, "rejected", "approver")
    expect((await again(id)).status).toBe(409)
    expect((await again("none")).status).toBe(404)
  })

  it("refuses one whose stored text was changed since", async () => {
    const id = await lapsed()
    s.db
      .prepare("UPDATE intents SET payload_json = ? WHERE id = ?")
      .run(JSON.stringify(sample("email.forward")), id)
    expect((await again(id)).status).toBe(422)
  })

  it("refuses a body and a request with no session", async () => {
    const id = await lapsed()
    expect(
      (await call("POST", `/approvals/${id}/again`, { now: true })).status
    ).toBe(400)
    cookie = ""
    expect((await again(id)).status).toBe(401)
    expect(pendingIntents(s.db)).toEqual([])
  })

  it("takes one that lapsed when it was run off the list of what did not run", async () => {
    const id = waiting(email())
    transport.mockImplementationOnce(() =>
      Promise.reject(new NothingSentError(new Error("offline")))
    )
    await decide(await prepare(id))
    wait(DAY)
    await back()
    await call("POST", `/executions/${id}/retry`)
    const listed = async () =>
      parsed(
        validateGateNotRunList((await call("GET", "/executions/not-run")).body)
      ).items.map(({ id, code }) => [id, code])
    expect(await listed()).toEqual([[id, "lapsed_approval_old"]])
    await again(id)
    expect(await listed()).toEqual([])
  })
})
