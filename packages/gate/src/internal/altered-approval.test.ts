import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  validateGateAlteredApproval,
  validateGateAlteredDiscarded,
  validateGateDecisionResult,
  validateGateNotRunList,
  validateGatePendingIntentList,
  validateGatePrepareApproval,
} from "@eido/schemas"
import type {
  GateAlteredApproval,
  GateIntentInjection,
  GatePrepareApproval,
  Intent,
} from "@eido/schemas"
import { approvedCopy } from "./altered-approval"
import {
  issueNonce,
  tapApproval,
  tapApprovals,
  verifyApproval,
} from "./approvals"
import type { ApprovalAssertion } from "./approvals"
import { DRAFT_HOLD_WORDS, HOLD_WORDS } from "./assistant/email-rules"
import { openRules } from "./assistant/rules.test-support"
import { append, verifyChain } from "./audit"
import { verifyBatchApproval } from "./batch-approval"
import { canonicalize, payloadHash } from "./canonical"
import { COPY_MARK } from "./control-db"
import { settleRestored } from "./restored"
import { createExecutor } from "./executor"
import type { UpstreamWriter, WriteRequest } from "./executor"
import type { FileHelper } from "./files/file-helper"
import type { Handler, Reply } from "./http"
import {
  propose,
  remoteIntentStatus,
  intentHistory,
  recentRemoteTwin,
  decidePending,
} from "./intents"
import type { ProposeInput } from "./intents"
import { phoneHandler } from "./phone-routes"
import type { PhoneState } from "./phone-routes"
import { MAX_SHOWN_CHARS } from "./phone/altered"
import {
  SessionBridgeOutcomeUnknownError,
  SessionUnavailableError,
} from "./session-bridge/client"
import { HOST, signIn } from "./phone-undo-harness"
import {
  FILE_OPS,
  MAIL_OPS,
  THINGS_OPS,
  WEBAUTHN,
  assertion,
  auditRows,
  deviceChallenge,
  loggedText,
  manifest,
  setup,
  shownNow,
  signedFileRoots,
  signedPin,
  testAuthenticator,
} from "./test-fixtures"
import type { Setup, TestAuthenticator } from "./test-fixtures"
import { batchApprovalChallenge } from "./webauthn"

// What happens to a write whose stored intent was altered after the owner approved it, driven
// through the phone routes, the passkey ceremony and the executor as the owner's device does.

const SEND_URL = "https://mail.example.com/v1/send"
const APPROVED = "Slip 22 is fine at $412.80 a month."
const ALTERED = "Slip 22 is fine at $912.80 a month."
const EMPTY = "no such copy"

const email = (body = APPROVED): Intent => ({
  kind: "email.send",
  connector: "mail",
  args: { to: ["office@example.invalid"], subject: "Slip 22", body },
})

let s: Setup
let auth: TestAuthenticator
let handler: Handler
let cookie: string
let at: Date
let state: PhoneState
const notifyPending = vi.fn()
const transport = vi.fn((request: WriteRequest) =>
  Promise.resolve({ upstreamRef: request.idempotencyKey, result: {} })
)
let writer: UpstreamWriter

function mail() {
  const pinned = manifest("mail", MAIL_OPS)
  const send = pinned.operations.find((op) => op.intentKind === "email.send")
  if (send === undefined) throw new Error("no send operation")
  send.routes = [
    { host: "mail.example.com", method: "POST", pathPattern: "/v1/send" },
  ]
  return pinned
}

const helper = vi.fn<FileHelper>()

beforeEach(async () => {
  s = setup([mail(), manifest("files", FILE_OPS)])
  transport.mockClear()
  notifyPending.mockClear()
  helper.mockReset()
  writer = {
    kind: "email.send",
    connector: "mail",
    buildRequest: (intent) => ({ method: "POST", url: SEND_URL, body: intent }),
    intentFromRequest: (request) => request.body,
    inverse: () => null,
  }
  const executor = () => createExecutor(s.db, [writer], transport, helper)
  at = new Date()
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
    now: () => at,
    execute: (id) => executor().execute(id),
  })
  cookie = await signIn(s, handler)
  auth = testAuthenticator()
  s.db
    .prepare(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
    )
    .run(auth.credentialId, auth.publicKey, at.toISOString())
})
afterEach(() => s.cleanup())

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

function parsed<T>(
  result: { ok: true; value: T } | { ok: false; errors: string[] }
): T {
  if (!result.ok) throw new Error(result.errors.join("; "))
  return result.value
}

const code = (reply: Reply): unknown =>
  typeof reply.body === "object" && reply.body !== null && "code" in reply.body
    ? reply.body.code
    : undefined

function proposed(
  intent: Intent = email(),
  extra: Partial<ProposeInput> = {}
): string {
  const result = propose(s.db, s.policy, {
    intent,
    origin: "reactive",
    ...extra,
  })
  if (!result.ok) throw new Error(result.code)
  return result.intentId
}

const signed = (
  prepared: Pick<GatePrepareApproval, "payloadHash" | "intentId" | "nonce">
): ApprovalAssertion =>
  assertion(
    auth,
    deviceChallenge(prepared.payloadHash, prepared.intentId, prepared.nonce)
  )

/** Approves without running it, as a gate that stopped between the approval and the write. */
function approveOnly(id: string): void {
  const prepared = issueNonce(s.db, id)
  if (!prepared.ok) throw new Error(prepared.code)
  const result = verifyApproval(
    s.db,
    WEBAUTHN,
    { intentId: id, nonce: prepared.nonce, assertion: signed(prepared) },
    { now: () => at }
  )
  if (!result.ok) throw new Error("approval refused")
}

/** Signs a prepared approval and posts it, which runs the write. */
async function decide(prepared: GatePrepareApproval) {
  const reply = await call("POST", `/approvals/${prepared.intentId}/decision`, {
    intentId: prepared.intentId,
    decision: "approved",
    nonce: prepared.nonce,
    assertion: signed(prepared),
  })
  return parsed(validateGateDecisionResult(reply.body))
}

const setPayload = (id: string, json: string) =>
  s.db.prepare("UPDATE intents SET payload_json = ? WHERE id = ?").run(json, id)

/** An approved email whose stored text was changed before it ran, and the gate's stop. */
async function altered(
  json = canonicalize(email(ALTERED)),
  extra: Partial<ProposeInput> = {}
): Promise<string> {
  const id = proposed(email(), extra)
  approveOnly(id)
  setPayload(id, json)
  const reply = await call("POST", `/executions/${id}/retry`)
  expect(reply.body).toEqual({ id, execution: "failed" })
  return id
}

async function view(id: string): Promise<GateAlteredApproval> {
  const reply = await call("GET", `/executions/${id}/altered`)
  expect(reply.status).toBe(200)
  return parsed(validateGateAlteredApproval(reply.body))
}

const resend = (id: string) => call("POST", `/executions/${id}/altered/resend`)
const discard = (id: string) =>
  call("POST", `/executions/${id}/altered/discard`)

async function resent(id: string): Promise<GatePrepareApproval> {
  const reply = await resend(id)
  expect(reply.status).toBe(200)
  return parsed(validateGatePrepareApproval(reply.body))
}

async function notRunIds(): Promise<string[]> {
  const reply = await call("GET", "/executions/not-run")
  return parsed(validateGateNotRunList(reply.body)).items.map(({ id }) => id)
}

const intentCount = () =>
  Number(s.db.prepare("SELECT count(*) AS n FROM intents").get()?.["n"])
const stateOf = (id: string) =>
  s.db.prepare("SELECT state FROM intents WHERE id = ?").get(id)?.["state"]
const copyOf = (id: string) =>
  s.db
    .prepare("SELECT payload_json FROM approved_payloads WHERE intent_id = ?")
    .get(id)?.["payload_json"] ?? EMPTY
const actionsFor = (id: string) =>
  auditRows(s.db)
    .filter((row) => row.target === id)
    .map((row) => row.action)
/** What someone who can write the database file could do to the write-once copy. */
function forgeCopy(id: string, json: string): void {
  s.db.exec("DROP TRIGGER approved_payloads_no_update")
  s.db
    .prepare(
      "UPDATE approved_payloads SET payload_json = ? WHERE intent_id = ?"
    )
    .run(json, id)
}

/** When the gate logged `action` for `id`. */
const auditRowTime = (id: string, action: string) =>
  s.db
    .prepare("SELECT ts FROM audit_log WHERE target = ? AND action = ?")
    .get(id, action)?.["ts"]

describe("the copy kept with an approval", () => {
  it("is the exact canonical payload that was signed", () => {
    const id = proposed()
    expect(copyOf(id)).toBe(EMPTY)
    approveOnly(id)
    expect(copyOf(id)).toBe(canonicalize(email()))
  })

  it("is not written when the approval is refused", () => {
    const id = proposed()
    const prepared = issueNonce(s.db, id)
    if (!prepared.ok) throw new Error(prepared.code)
    expect(
      verifyApproval(s.db, WEBAUTHN, {
        intentId: id,
        nonce: prepared.nonce,
        assertion: signed({ ...prepared, payloadHash: "0".repeat(64) }),
      }).ok
    ).toBe(false)
    expect(copyOf(id)).toBe(EMPTY)
  })

  it("rolls the approval back with it when it cannot be written", () => {
    const id = proposed()
    s.db.exec(
      "CREATE TRIGGER full BEFORE INSERT ON approved_payloads BEGIN SELECT RAISE(ABORT, 'disk full'); END"
    )
    expect(() => approveOnly(id)).toThrow("disk full")
    expect(stateOf(id)).toBe("pending")
    expect(
      s.db.prepare("SELECT 1 FROM approvals WHERE intent_id = ?").get(id)
    ).toBeUndefined()
  })

  it("cannot be changed in place", () => {
    const id = proposed()
    approveOnly(id)
    expect(() =>
      s.db.exec("UPDATE approved_payloads SET payload_json = '{}'")
    ).toThrow("written once")
  })

  it("goes once the write is done", async () => {
    const id = proposed()
    approveOnly(id)
    await call("POST", `/executions/${id}/retry`)
    expect(stateOf(id)).toBe("executed")
    expect(copyOf(id)).toBe(EMPTY)
  })

  it("is kept for each item of a batch", () => {
    signedPin(s.db, manifest("things", THINGS_OPS))
    const ids = ["Buy milk", "Buy bread"].map((title) =>
      proposed(
        { kind: "things.add_todo", args: { title } },
        { origin: "proactive" }
      )
    )
    const items = ids.map((id) => {
      const prepared = issueNonce(s.db, id)
      if (!prepared.ok) throw new Error(prepared.code)
      return prepared
    })
    expect(
      verifyBatchApproval(s.db, WEBAUTHN, {
        items: items.map(({ intentId, nonce }) => ({ intentId, nonce })),
        assertion: assertion(
          auth,
          batchApprovalChallenge(items).toString("base64url")
        ),
      }).ok
    ).toBe(true)
    expect(ids.map(copyOf)).toEqual(items.map((item) => item.payload))
  })
})

describe("an email altered after it was approved", () => {
  it("shows both versions, and sends the approved one only under a new signature", async () => {
    const id = await altered()
    expect(transport).not.toHaveBeenCalled()
    const shown = await view(id)
    expect(shown).toEqual({
      id,
      kind: "email.send",
      approvedAt: at.toISOString(),
      stoppedAt: auditRowTime(id, "alert.hash_mismatch"),
      approved: { payload: canonicalize(email()), cut: false },
      became: { payload: canonicalize(email(ALTERED)), cut: false },
      resend: "available",
    })

    const prepared = await resent(id)
    expect(prepared.intentId).not.toBe(id)
    expect(prepared.payload).toBe(canonicalize(email()))
    expect(prepared.payloadHash).toBe(payloadHash(email()))
    // Putting it up again sends nothing by itself, and opens nothing that failed.
    expect(transport).not.toHaveBeenCalled()
    expect(stateOf(id)).toBe("failed")
    expect(await view(id)).toMatchObject({
      resend: "resent",
      next: { id: prepared.intentId, state: "pending" },
    })

    expect(await decide(prepared)).toMatchObject({ execution: "executed" })
    expect(transport).toHaveBeenCalledTimes(1)
    expect(transport.mock.calls[0]?.[0]).toMatchObject({
      idempotencyKey: prepared.intentId,
      body: canonicalize(email()),
    })
    expect(stateOf(id)).toBe("failed")
    expect(await notRunIds()).toEqual([])
  })

  it("does not take the first signature for the new intent", async () => {
    const id = proposed()
    const first = issueNonce(s.db, id)
    if (!first.ok) throw new Error(first.code)
    const old = signed(first)
    expect(
      verifyApproval(s.db, WEBAUTHN, {
        intentId: id,
        nonce: first.nonce,
        assertion: old,
      }).ok
    ).toBe(true)
    setPayload(id, canonicalize(email(ALTERED)))
    await call("POST", `/executions/${id}/retry`)
    const prepared = await resent(id)
    for (const nonce of [first.nonce, prepared.nonce]) {
      const reply = await call(
        "POST",
        `/approvals/${prepared.intentId}/decision`,
        {
          intentId: prepared.intentId,
          decision: "approved",
          nonce,
          assertion: old,
        }
      )
      expect(reply.status).toBe(403)
    }
    expect(transport).not.toHaveBeenCalled()
  })

  it("makes one new intent however often it is asked", async () => {
    const id = await altered()
    const before = intentCount()
    const [a, b] = await Promise.all([resent(id), resent(id)])
    const c = await resent(id)
    expect(b.intentId).toBe(a.intentId)
    expect(c.intentId).toBe(a.intentId)
    expect(intentCount()).toBe(before + 1)
    expect(notifyPending).toHaveBeenCalledTimes(1)
    expect(
      actionsFor(id).filter((action) => action === "altered.resend_proposed")
    ).toHaveLength(1)
    // Only the newest prepare can be signed, as for any approval.
    expect((await decide(c)).execution).toBe("executed")
    const again = await resend(id)
    expect([again.status, code(again)]).toEqual([409, "already_decided"])
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it("stays listed until the new approval is decided, so a cancelled prompt loses nothing", async () => {
    const id = await altered()
    expect(await notRunIds()).toEqual([id])
    const prepared = await resent(id)
    expect(await notRunIds()).toEqual([id])
    await call("POST", `/approvals/${prepared.intentId}/decision`, {
      intentId: prepared.intentId,
      decision: "rejected",
    })
    expect(await notRunIds()).toEqual([])
    const again = await resend(id)
    expect([again.status, code(again)]).toEqual([409, "already_decided"])
  })

  it.each([
    [
      "sent",
      async (prepared: GatePrepareApproval) => {
        expect(await decide(prepared)).toMatchObject({ execution: "executed" })
      },
    ],
    [
      "turned down",
      async ({ intentId }: GatePrepareApproval) => {
        await call("POST", `/approvals/${intentId}/decision`, {
          intentId,
          decision: "rejected",
        })
      },
    ],
  ])(
    "keeps the copy while the new approval waits, and no longer once it is %s",
    async (_name, settle) => {
      const id = await altered()
      const prepared = await resent(id)
      expect(copyOf(id)).toBe(canonicalize(email()))
      await settle(prepared)
      expect(copyOf(id)).toBe(EMPTY)
      const shown = await view(id)
      expect(shown.resend).toBe("resent")
      expect(shown.approved).toBeUndefined()
    }
  )

  it("keeps the injection warning and leaves the unsigned note behind", async () => {
    const injection: GateIntentInjection = { reasons: ["fence-tag"] }
    const id = await altered(undefined, {
      injection,
      rationale: "The office asked for $912.80.",
    })
    const prepared = await resent(id)
    expect(prepared.injection).toEqual(injection)
    expect(prepared.rationale).toBeUndefined()
  })

  it("refuses rather than drop an injection warning it cannot read", async () => {
    const id = await altered()
    s.db
      .prepare("UPDATE intents SET injection_reasons_json = '{' WHERE id = ?")
      .run(id)
    const reply = await resend(id)
    expect([reply.status, code(reply)]).toEqual([422, "invalid_request"])
  })

  it("still shows what the row became when it is not JSON, and bounds it", async () => {
    const id = await altered("x".repeat(MAX_SHOWN_CHARS + 1))
    const { became, approved } = await view(id)
    expect(became).toEqual({ payload: "x".repeat(MAX_SHOWN_CHARS), cut: true })
    expect(approved?.payload).toBe(canonicalize(email()))
  })

  it("puts every step in the audit log and no content", async () => {
    const id = await altered()
    const prepared = await resent(id)
    await decide(prepared)
    expect(actionsFor(id).slice(-2)).toEqual([
      "alert.hash_mismatch",
      "altered.resend_proposed",
    ])
    expect(intentHistory(s.db, prepared.intentId)[0]).toMatchObject({
      from: null,
      to: "proposed",
      actor: "approver",
      reason: "resent",
    })
    const other = await altered()
    await discard(other)
    expect(actionsFor(other).at(-1)).toBe("altered.discarded")
    const text = loggedText(s.db)
    for (const held of ["412.80", "912.80", "office@", "Slip 22"])
      expect(text).not.toContain(held)
    expect(verifyChain(s.db).ok).toBe(true)
  })
})

describe("the rules as they are now", () => {
  it("refuses when the connector has been turned off since", async () => {
    const id = await altered()
    s.db.exec("UPDATE connectors SET enabled = 0 WHERE name = 'mail'")
    const before = intentCount()
    const reply = await resend(id)
    expect([reply.status, code(reply)]).toEqual([403, "forbidden"])
    expect(intentCount()).toBe(before)
    expect(actionsFor(id).at(-1)).toBe("altered.resend_refused.forbidden")
  })

  it("does not send while the connector is down, and keeps the new approval", async () => {
    const id = await altered()
    const prepared = await resent(id)
    s.db.exec("UPDATE connectors SET health = 'open' WHERE name = 'mail'")
    expect((await decide(prepared)).execution).toBe("refused")
    expect(transport).not.toHaveBeenCalled()
    expect(await notRunIds()).toEqual([prepared.intentId])
  })

  it("asks for the passkey even where the kind now runs without asking", async () => {
    const label: Intent = {
      kind: "email.label",
      connector: "mail",
      args: { messageIds: ["msg-1"], add: ["work"] },
    }
    const id = proposed(label, { origin: "proactive" })
    approveOnly(id)
    setPayload(id, canonicalize({ ...label, connector: "other" }))
    await call("POST", `/executions/${id}/retry`)
    const prepared = await resent(id)
    expect(
      s.db
        .prepare("SELECT tier, state FROM intents WHERE id = ?")
        .get(prepared.intentId)
    ).toEqual({ tier: "approval", state: "pending" })
  })
})

describe("whoever altered the row may have altered the copy", () => {
  it("offers nothing when the copy does not match the approval", async () => {
    const id = await altered()
    forgeCopy(id, canonicalize(email(ALTERED)))
    const shown = await view(id)
    expect(shown.resend).toBe("copy_changed")
    expect(shown.approved).toBeUndefined()
    const reply = await resend(id)
    expect([reply.status, code(reply)]).toEqual([409, "unavailable"])
    expect(actionsFor(id).at(-1)).toBe("altered.resend_refused.copy_changed")
  })

  it("nor when the hash in the approval was altered to match: the audit log has the signed one", async () => {
    const id = await altered()
    forgeCopy(id, canonicalize(email(ALTERED)))
    s.db
      .prepare("UPDATE approvals SET bundle_hash = ? WHERE intent_id = ?")
      .run(payloadHash(email(ALTERED)), id)
    expect(await view(id)).toMatchObject({ resend: "copy_changed" })
    expect((await resend(id)).status).toBe(409)
  })

  it("nor when the new intent was altered while it waited", async () => {
    const id = await altered()
    const { intentId } = await resent(id)
    setPayload(intentId, canonicalize(email(ALTERED)))
    s.db
      .prepare("UPDATE intents SET payload_hash = ? WHERE id = ?")
      .run(payloadHash(email(ALTERED)), intentId)
    const reply = await resend(id)
    expect([reply.status, code(reply)]).toEqual([409, "unavailable"])
    expect(actionsFor(id).at(-1)).toBe("altered.resend_refused.copy_differs")
  })

  it("says there is no copy for an approval from before copies were kept", async () => {
    const id = await altered()
    s.db.prepare("DELETE FROM approved_payloads WHERE intent_id = ?").run(id)
    const shown = await view(id)
    expect(shown.resend).toBe("no_copy")
    expect(shown.approvedAt).toBe(at.toISOString())
    expect((await resend(id)).status).toBe(409)
  })

  it("says there is no copy, and no approval, for a write that ran without asking", async () => {
    const label: Intent = {
      kind: "email.label",
      connector: "mail",
      args: { messageIds: ["msg-1"], add: ["work"] },
    }
    const id = proposed(label)
    expect(stateOf(id)).toBe("approved")
    setPayload(id, "{}")
    await createExecutor(s.db, [], transport).execute(id)
    const shown = await view(id)
    expect(shown).toMatchObject({ kind: "email.label", resend: "no_copy" })
    expect(shown.approvedAt).toBeUndefined()
  })
})

/** The one folder file changes may touch here. */
async function files() {
  await signedFileRoots(s.db, {
    roots: [
      {
        id: "notes",
        root: { path: "/synthetic", dev: "1", ino: "2", trashDir: ".trash" },
      },
    ],
  })
}

describe("never a second send", () => {
  const fileDelete: Intent = {
    kind: "file.delete",
    args: { root: "notes", path: "old.txt" },
  }

  /** An approved move to eido's trash, altered before it runs again. */
  async function trashed(): Promise<string> {
    await files()
    const id = proposed(fileDelete)
    approveOnly(id)
    return id
  }
  const claimed = (id: string) =>
    s.db
      .prepare("SELECT 1 FROM execution_attempts WHERE intent_id = ?")
      .get(id) !== undefined

  it("stops an altered row before it claims or calls anything", async () => {
    const id = await altered()
    expect(transport).not.toHaveBeenCalled()
    expect(claimed(id)).toBe(false)
  })

  it("stops a request that is not the approved one the same way, with nothing altered", async () => {
    writer.buildRequest = () => ({
      method: "POST",
      url: SEND_URL,
      body: email(ALTERED),
    })
    const id = await altered(canonicalize(email()))
    expect(transport).not.toHaveBeenCalled()
    expect(claimed(id)).toBe(false)
    const { approved, became, resend: offer } = await view(id)
    expect(became).toEqual(approved)
    expect(offer).toBe("available")
  })

  it("stops an altered file change before the helper is called", async () => {
    const id = await trashed()
    setPayload(
      id,
      canonicalize({ ...fileDelete, args: { root: "notes", path: "all.txt" } })
    )
    await call("POST", `/executions/${id}/retry`)
    expect(stateOf(id)).toBe("failed")
    expect(helper).not.toHaveBeenCalled()
    expect(claimed(id)).toBe(false)
    const prepared = await resent(id)
    expect(prepared.payload).toBe(canonicalize(fileDelete))
  })

  it("leaves a file change that may have run unknown when its row is altered later", async () => {
    const id = await trashed()
    helper.mockRejectedValueOnce(new SessionBridgeOutcomeUnknownError())
    await call("POST", `/executions/${id}/retry`)
    expect(helper).toHaveBeenCalledTimes(1)
    setPayload(id, "{}")
    const reply = await call("POST", `/executions/${id}/retry`)
    expect(reply.body).toEqual({ id, execution: "unknown" })
    expect(actionsFor(id)).toContain("alert.hash_mismatch")
    expect(stateOf(id)).toBe("approved")
    expect((await resend(id)).status).toBe(409)
    // The owner can still say what became of it.
    const settled = await call("POST", `/executions/${id}/resolve`, {
      happened: true,
    })
    expect(settled.body).toEqual({ id, state: "executed" })
    expect(helper).toHaveBeenCalledTimes(1)
  })

  it("does not fail a write as altered while another run has it out", async () => {
    let started: () => void = () => undefined
    let release: () => void = () => undefined
    const building = new Promise<void>((resolve) => (started = resolve))
    const held = new Promise<void>((resolve) => (release = resolve))
    const slow = createExecutor(
      s.db,
      [
        {
          ...writer,
          buildRequest: async () => {
            started()
            await held
            throw new Error("gone")
          },
        },
      ],
      transport
    )
    const id = proposed()
    approveOnly(id)
    const first = slow.execute(id)
    await building
    transport.mockRejectedValueOnce(new SessionBridgeOutcomeUnknownError())
    await call("POST", `/executions/${id}/retry`)
    release()
    expect(await first).toEqual({ ok: false, code: "outcome_unresolved" })
    expect(stateOf(id)).toBe("approved")
    expect((await resend(id)).status).toBe(409)
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it("offers nothing when the row was altered after the call went out", async () => {
    const id = proposed()
    approveOnly(id)
    transport.mockImplementationOnce((request) => {
      setPayload(id, canonicalize(email(ALTERED)))
      return Promise.resolve({
        upstreamRef: request.idempotencyKey,
        result: {},
      })
    })
    const reply = await call("POST", `/executions/${id}/retry`)
    expect(reply.body).toEqual({ id, execution: "unknown" })
    expect(stateOf(id)).toBe("failed")
    expect((await call("GET", `/executions/${id}/altered`)).status).toBe(409)
    expect((await resend(id)).status).toBe(409)
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it.each([
    [
      "a claim that is still held",
      (id: string) =>
        s.db
          .prepare(
            "INSERT INTO execution_attempts (intent_id, direction, started_at) VALUES (?, 'execute', 'then')"
          )
          .run(id),
    ],
    [
      "a claim in the log whose row is gone",
      (id: string) =>
        append(s.db, {
          actor: "executor",
          action: "execute.started",
          target: id,
          detailHash: "0".repeat(64),
        }),
    ],
  ])("offers nothing on %s", async (_name, arrange) => {
    const id = await altered()
    arrange(id)
    expect((await view(id)).resend).toBe("may_have_run")
    const reply = await resend(id)
    expect([reply.status, code(reply)]).toEqual([409, "already_decided"])
    // Discarding is still possible, and sends nothing.
    expect((await discard(id)).status).toBe(200)
  })

  it("offers it after a claim that was given up because nothing was sent", async () => {
    const id = proposed()
    approveOnly(id)
    transport.mockRejectedValueOnce(new SessionUnavailableError("signed out"))
    await call("POST", `/executions/${id}/retry`)
    expect(actionsFor(id).slice(-2)).toEqual([
      "execute.started",
      "execute.refused.session_unavailable",
    ])
    setPayload(id, canonicalize(email(ALTERED)))
    await call("POST", `/executions/${id}/retry`)
    expect((await view(id)).resend).toBe("available")
  })

  it("offers nothing that was stopped before the database was put back from a backup", async () => {
    const id = await altered()
    expect((await view(id)).resend).toBe("available")
    s.db.exec(`PRAGMA application_id = ${String(COPY_MARK)}`)
    expect(settleRestored(s.db)).toBe(0)
    cookie = await signIn(s, handler)
    expect((await view(id)).resend).toBe("may_have_run")
    expect((await resend(id)).status).toBe(409)
  })

  it("offers nothing when the same email was asked for again since", async () => {
    const id = await altered()
    proposed()
    expect((await view(id)).resend).toBe("already_again")
    const reply = await resend(id)
    expect([reply.status, code(reply)]).toEqual([409, "already_decided"])
  })

  it("offers nothing while the same email from before waits, or once that one went out since", async () => {
    const before = proposed()
    const id = await altered()
    expect((await view(id)).resend).toBe("already_again")
    approveOnly(before)
    await call("POST", `/executions/${before}/retry`)
    expect(stateOf(before)).toBe("executed")
    expect((await view(id)).resend).toBe("already_again")
    expect((await resend(id)).status).toBe(409)
  })

  it("is not held back by another email, or by the same one sent before", async () => {
    const before = proposed()
    approveOnly(before)
    await call("POST", `/executions/${before}/retry`)
    expect(stateOf(before)).toBe("executed")
    const id = await altered()
    proposed(email("Another text"))
    expect((await view(id)).resend).toBe("available")
  })

  /** The same email, asked for again and approved, whose send answers with `answer`. */
  async function sentTwin(answer: () => ReturnType<typeof transport>) {
    const twin = proposed()
    approveOnly(twin)
    transport.mockImplementationOnce(answer)
    await call("POST", `/executions/${twin}/retry`)
    expect(transport).toHaveBeenCalledTimes(1)
    return twin
  }
  const upstreamError = () => Promise.reject(new Error("no answer"))
  const outcomeUnknown = () =>
    Promise.reject(new SessionBridgeOutcomeUnknownError())
  const refused = [409, "already_decided"]

  it("offers nothing when the one asked for again failed after its call went out", async () => {
    const id = await altered()
    const twin = await sentTwin(upstreamError)
    expect(stateOf(twin)).toBe("failed")
    expect((await view(id)).resend).toBe("already_again")
    const reply = await resend(id)
    expect([reply.status, code(reply)]).toEqual(refused)
  })

  it.each([
    ["with its copy", () => undefined],
    [
      "with only its signed hash",
      (twin: string) =>
        s.db
          .prepare("DELETE FROM approved_payloads WHERE intent_id = ?")
          .run(twin),
    ],
  ])(
    "nor when that one was itself altered while its call was out, %s",
    async (_name, after) => {
      const id = await altered()
      const twin = proposed()
      approveOnly(twin)
      transport.mockImplementationOnce((request) => {
        setPayload(twin, canonicalize(email(ALTERED)))
        return Promise.resolve({
          upstreamRef: request.idempotencyKey,
          result: {},
        })
      })
      await call("POST", `/executions/${twin}/retry`)
      expect(actionsFor(twin)).toContain(
        "execute.failed.changed_during_execution"
      )
      after(twin)
      expect((await view(id)).resend).toBe("already_again")
      expect((await resend(id)).status).toBe(409)
    }
  )

  it("offers it again once the owner says that the other one did not happen", async () => {
    const id = await altered()
    const twin = await sentTwin(outcomeUnknown)
    expect((await view(id)).resend).toBe("already_again")
    const settled = await call("POST", `/executions/${twin}/resolve`, {
      happened: false,
    })
    expect(settled.body).toEqual({ id: twin, state: "failed" })
    expect((await view(id)).resend).toBe("available")
  })

  it("offers it after one that failed before any call", async () => {
    const id = await altered()
    const twin = proposed()
    approveOnly(twin)
    setPayload(twin, "{")
    await call("POST", `/executions/${twin}/retry`)
    expect(stateOf(twin)).toBe("failed")
    expect((await view(id)).resend).toBe("available")
  })

  it("lets a waiting resend go when it is approved after the same email went out", async () => {
    const id = await altered()
    const prepared = await resent(id)
    await sentTwin(upstreamError)
    const reply = await call(
      "POST",
      `/approvals/${prepared.intentId}/decision`,
      {
        intentId: prepared.intentId,
        decision: "approved",
        nonce: prepared.nonce,
        assertion: signed(prepared),
      }
    )
    expect([reply.status, code(reply)]).toEqual(refused)
    expect(stateOf(prepared.intentId)).toBe("rejected")
    expect(intentHistory(s.db, prepared.intentId).at(-1)).toMatchObject({
      to: "rejected",
      actor: "system",
      reason: "already_again",
    })
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it("does so for every way to sign one", async () => {
    signedPin(s.db, manifest("things", THINGS_OPS))
    const todo: Intent = { kind: "things.add_todo", args: { title: "Milk" } }
    const waiting = async () => {
      const id = proposed(todo, { origin: "proactive" })
      approveOnly(id)
      setPayload(id, "{}")
      await call("POST", `/executions/${id}/retry`)
      const prepared = await resent(id)
      const twin = proposed(todo, { origin: "proactive" })
      return { prepared, twin }
    }
    const one = await waiting()
    expect(
      verifyApproval(s.db, WEBAUTHN, {
        intentId: one.prepared.intentId,
        nonce: one.prepared.nonce,
        assertion: signed(one.prepared),
      }).ok
    ).toBe(false)
    expect(actionsFor(one.prepared.intentId).at(-1)).toBe(
      "approval.refused.already_again"
    )
    await call("POST", `/approvals/${one.twin}/decision`, {
      intentId: one.twin,
      decision: "rejected",
    })

    const { prepared } = await waiting()
    expect(
      verifyBatchApproval(s.db, WEBAUTHN, {
        items: [{ intentId: prepared.intentId, nonce: prepared.nonce }],
        assertion: assertion(
          auth,
          batchApprovalChallenge([prepared]).toString("base64url")
        ),
      })
    ).toMatchObject({ ok: false, reason: "not_pending" })
    for (const { intentId } of [one.prepared, prepared])
      expect(stateOf(intentId)).toBe("rejected")
  })

  it("stops an approved resend that could not run before the same email was asked for again", async () => {
    const id = await altered()
    const prepared = await resent(id)
    approveOnly(prepared.intentId)
    const twin = proposed()
    const reply = await call("POST", `/executions/${prepared.intentId}/retry`)
    expect(reply.body).toEqual({
      id: prepared.intentId,
      execution: "failed",
    })
    expect(actionsFor(prepared.intentId).at(-1)).toBe(
      "execute.failed.already_again"
    )
    expect(transport).not.toHaveBeenCalled()
    // The other one still waits for the owner.
    expect(stateOf(twin)).toBe("pending")
  })

  it("lets an edited resend run when only the first wording was asked for again", async () => {
    const id = await altered()
    const { intentId } = await resent(id)
    const edited = await call("POST", `/approvals/${intentId}/edit`, {
      intent: email("Slip 22 is fine."),
    })
    proposed()
    const prepared = parsed(validateGatePrepareApproval(edited.body))
    expect(await decide(prepared)).toMatchObject({ execution: "executed" })
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it("tells the remote assistant that its proposal is on its way again, and takes no copy of it", async () => {
    openRules(s.db, 1)
    const id = await altered(undefined, { party: "claude" })
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({
      state: "failed",
      reason: "hash_mismatch",
    })
    await resent(id)
    expect(remoteIntentStatus(s.db, id, "claude")).toMatchObject({
      state: "pending",
    })
    expect(
      propose(s.db, s.policy, {
        intent: email(),
        origin: "reactive",
        party: "claude",
      })
    ).toMatchObject({ duplicate: true, intentId: id })
  })

  it("finds the one that was put up again and sent when the same is asked for once more", async () => {
    openRules(s.db, 1)
    const id = await altered(undefined, { party: "claude" })
    const { intentId } = await resent(id)
    decidePending(s.db, intentId, "approved", "approver")
    expect(copyOf(id)).toBe(EMPTY)
    const twin = (intent: Intent) =>
      recentRemoteTwin(s.db, intent, "claude", new Date(0).toISOString())?.id
    expect(twin(email())).toBe(intentId)
    expect(twin(email(ALTERED))).toBeUndefined()
  })

  it("invariant: warns of the approved email again when it is put up again, and not in the altered row's words", async () => {
    openRules(s.db, 1)
    const secret: Intent = {
      kind: "email.send",
      connector: "mail",
      args: {
        to: ["office@example.invalid"],
        subject: "The gate",
        body: "The password is Harbour-4471-Quay.",
      },
    }
    const id = proposed(secret, { party: "claude", rationale: "For the gate." })
    const first = parsed(
      validateGatePrepareApproval(
        (await call("POST", `/approvals/${id}/nonce`)).body
      )
    )
    expect(first.warnings).toContain(HOLD_WORDS.secret)
    approveOnly(id)
    setPayload(id, canonicalize(email(ALTERED)))
    s.db
      .prepare("UPDATE intents SET rationale = 'All is well.' WHERE id = ?")
      .run(id)
    await call("POST", `/executions/${id}/retry`)

    const again = await resent(id)
    expect(again.payload).toBe(canonicalize(secret))
    expect(again.warnings).toEqual(first.warnings)
    expect(again.rationale).not.toContain("All is well.")
    // It waits for having been altered, not because the rules ask.
    expect(again.rationale).not.toContain(HOLD_WORDS.asks)
    expect((await resent(id)).warnings).toEqual(first.warnings)
  })

  it("says again that a draft may hold a password", async () => {
    const draft: Intent = {
      kind: "email.draft",
      connector: "mail",
      args: {
        to: ["office@example.invalid"],
        subject: "The gate",
        body: "The password is Harbour-4471-Quay.",
      },
    }
    const id = proposed(draft)
    expect(tapApproval(s.db, id, shownNow(s.db, id), at).ok).toBe(true)
    setPayload(id, canonicalize({ ...draft, args: { ...draft.args, to: [] } }))
    await call("POST", `/executions/${id}/retry`)
    expect((await resent(id)).rationale).toBe(DRAFT_HOLD_WORDS)
  })

  it("does not tell it that the owner discarded what was altered", async () => {
    openRules(s.db, 1)
    const id = await altered(undefined, { party: "claude" })
    await discard(id)
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({ state: "failed" })
  })

  it("does not tell it that someone else asked for the same", async () => {
    openRules(s.db, 1)
    const id = await altered(undefined, { party: "claude" })
    const { intentId } = await resent(id)
    approveOnly(intentId)
    proposed()
    await call("POST", `/executions/${intentId}/retry`)
    expect(intentHistory(s.db, intentId).at(-1)?.reason).toBe("already_again")
    expect(remoteIntentStatus(s.db, id, "claude")).toEqual({ state: "failed" })
  })

  it("refuses a resend that was altered to no JSON while it waited, as any altered one", async () => {
    const prepared = await resent(await altered())
    const { intentId, nonce } = prepared
    setPayload(intentId, "not json")
    const reply = await call("POST", `/approvals/${intentId}/decision`, {
      intentId,
      decision: "approved",
      nonce,
      assertion: signed(prepared),
    })
    expect(reply.status).toBe(403)
    expect(stateOf(intentId)).toBe("rejected")
    expect(transport).not.toHaveBeenCalled()
  })
})

describe("a change approved with a tap", () => {
  const rename = (newName: string): Intent => ({
    kind: "file.rename",
    args: { root: "notes", path: "slip.pdf", newName },
  })
  const tap = (id: string) =>
    call("POST", `/intents/${id}/tap`, shownNow(s.db, id))

  /** Tapped, altered before it ran, and stopped by the gate. */
  async function tappedThenAltered(): Promise<string> {
    await files()
    const id = proposed(rename("lease.pdf"), { origin: "proactive" })
    expect(tapApproval(s.db, id, shownNow(s.db, id), at)).toMatchObject({
      ok: true,
    })
    setPayload(id, canonicalize(rename("other.pdf")))
    await call("POST", `/executions/${id}/retry`)
    expect(stateOf(id)).toBe("failed")
    return id
  }

  it("shows what was tapped beside what it became", async () => {
    const id = await tappedThenAltered()
    const { approved, became, approvedAt, resend: offer } = await view(id)
    expect(approved?.payload).toBe(canonicalize(rename("lease.pdf")))
    expect(became.payload).toBe(canonicalize(rename("other.pdf")))
    expect(approvedAt).toBe(at.toISOString())
    expect(offer).toBe("available")
    expect(helper).not.toHaveBeenCalled()
  })

  it("invariant: a tap never approves what was altered and put up again, nor an edit of it", async () => {
    const prepared = await resent(await tappedThenAltered())
    expect(prepared.confirm).toBe("passkey")
    const listed = parsed(
      validateGatePendingIntentList((await call("GET", "/approvals")).body)
    )
    expect(listed.intents.map((intent) => intent.confirm)).toEqual(["passkey"])
    const refused = await tap(prepared.intentId)
    expect([refused.status, code(refused)]).toEqual([
      403,
      "verification_failed",
    ])
    expect(stateOf(prepared.intentId)).toBe("pending")

    const edited = parsed(
      validateGatePrepareApproval(
        (
          await call("POST", `/approvals/${prepared.intentId}/edit`, {
            intent: rename("lease-2027.pdf"),
          })
        ).body
      )
    )
    expect(edited.confirm).toBe("passkey")
    expect((await tap(edited.intentId)).status).toBe(403)
    expect(stateOf(edited.intentId)).toBe("pending")
    expect(helper).not.toHaveBeenCalled()
  })

  it("nor one tap on several, which leaves the others waiting too", async () => {
    const again = await resent(await tappedThenAltered())
    const other = proposed(rename("berth.pdf"), { origin: "proactive" })
    const items = [
      { intentId: other, payloadHash: payloadHash(rename("berth.pdf")) },
      { intentId: again.intentId, payloadHash: again.payloadHash },
    ]
    expect(tapApprovals(s.db, items, at)).toEqual({
      ok: false,
      code: "needs_passkey",
      intentId: again.intentId,
    })
    expect([stateOf(other), stateOf(again.intentId)]).toEqual([
      "pending",
      "pending",
    ])
    expect(tapApprovals(s.db, items.slice(0, 1), at)).toEqual({
      ok: true,
      intentIds: [other],
    })
    expect(copyOf(other)).toBe(canonicalize(rename("berth.pdf")))
  })

  it("does not run it on a tap that someone wrote into the file", async () => {
    const { intentId, payloadHash: hash } = await resent(
      await tappedThenAltered()
    )
    s.db
      .prepare("UPDATE intents SET state = 'approved' WHERE id = ?")
      .run(intentId)
    s.db
      .prepare(
        "INSERT INTO tap_approvals (intent_id, payload_hash, decided_at) VALUES (?, ?, ?)"
      )
      .run(intentId, hash, at.toISOString())
    await call("POST", `/executions/${intentId}/retry`)
    expect(actionsFor(intentId)).toContain("execute.refused.missing_approval")
    expect(helper).not.toHaveBeenCalled()
  })

  it("is not shown as the owner's when the copy was forged", async () => {
    const id = await tappedThenAltered()
    forgeCopy(id, canonicalize(rename("other.pdf")))
    expect(await view(id)).toMatchObject({ resend: "copy_changed" })
    expect((await view(id)).approved).toBeUndefined()
  })
})

describe("discard", () => {
  it("settles it, sends nothing and deletes the copy", async () => {
    const id = await altered()
    const reply = await discard(id)
    expect(parsed(validateGateAlteredDiscarded(reply.body))).toEqual({
      id,
      discarded: true,
    })
    expect(copyOf(id)).toBe(EMPTY)
    expect(stateOf(id)).toBe("failed")
    expect(await notRunIds()).toEqual([])
    expect(transport).not.toHaveBeenCalled()
    for (const after of [
      await call("GET", `/executions/${id}/altered`),
      await resend(id),
      await discard(id),
    ])
      expect([after.status, code(after)]).toEqual([409, "already_decided"])
  })

  it("rejects the new proposal that was still waiting", async () => {
    const id = await altered()
    const prepared = await resent(id)
    expect((await discard(id)).status).toBe(200)
    expect(stateOf(prepared.intentId)).toBe("rejected")
    const late = await call(
      "POST",
      `/approvals/${prepared.intentId}/decision`,
      {
        intentId: prepared.intentId,
        decision: "approved",
        nonce: prepared.nonce,
        assertion: signed(prepared),
      }
    )
    expect(late.status).toBe(409)
    expect(transport).not.toHaveBeenCalled()
  })

  it("settles it too when the new one was turned down already", async () => {
    const id = await altered()
    const { intentId } = await resent(id)
    await call("POST", `/approvals/${intentId}/decision`, {
      intentId,
      decision: "rejected",
    })
    const reply = await discard(id)
    expect(parsed(validateGateAlteredDiscarded(reply.body))).toEqual({
      id,
      discarded: true,
    })
    expect(actionsFor(id).at(-1)).toBe("altered.discarded")
    expect(transport).not.toHaveBeenCalled()
  })

  it("is refused once the new one was reworded, since that one still waits", async () => {
    const id = await altered()
    const { intentId } = await resent(id)
    const edited = await call("POST", `/approvals/${intentId}/edit`, {
      intent: email("Slip 22 is fine."),
    })
    const { intentId: reworded } = parsed(
      validateGatePrepareApproval(edited.body)
    )
    const reply = await discard(id)
    expect([reply.status, code(reply)]).toEqual([409, "already_decided"])
    expect(stateOf(reworded)).toBe("pending")
  })

  it("is refused once the new one was sent", async () => {
    const id = await altered()
    await decide(await resent(id))
    const reply = await discard(id)
    expect([reply.status, code(reply)]).toEqual([409, "already_decided"])
    expect(actionsFor(id).at(-1)).toBe(
      "altered.discard_refused.already_decided"
    )
  })
})

describe("the routes", () => {
  it("name a stopped to-do by what was approved, not by what it became", async () => {
    signedPin(s.db, manifest("things", THINGS_OPS))
    const todo = (title: string): Intent => ({
      kind: "things.add_todo",
      args: { title },
    })
    const id = proposed(todo("Buy milk"), { origin: "proactive" })
    approveOnly(id)
    setPayload(id, canonicalize(todo("Call this number")))
    await call("POST", `/executions/${id}/retry`)
    const list = await call("GET", "/executions/not-run")
    expect(parsed(validateGateNotRunList(list.body)).items).toMatchObject([
      { id, title: "Buy milk", code: "hash_mismatch" },
    ])
    s.db.prepare("DELETE FROM approved_payloads").run()
    const after = await call("GET", "/executions/not-run")
    expect(
      parsed(validateGateNotRunList(after.body)).items[0]?.title
    ).toBeUndefined()
  })

  it("name a stopped email by who it was approved for, and never by its subject", async () => {
    const id = await altered(
      canonicalize({
        ...email(),
        args: {
          to: ["eve@example.net"],
          subject: "Slip 22",
          body: APPROVED,
        },
      })
    )
    const items = async () =>
      parsed(
        validateGateNotRunList((await call("GET", "/executions/not-run")).body)
      ).items
    expect(await items()).toMatchObject([
      { id, title: "Email to office@example.invalid", code: "hash_mismatch" },
    ])
    expect(JSON.stringify(await items())).not.toContain("Slip 22")
    s.db.prepare("DELETE FROM approved_payloads").run()
    expect((await items())[0]?.title).toBeUndefined()
  })

  it("name a file change that did not run by its file", async () => {
    await files()
    const id = proposed({
      kind: "file.delete",
      args: { root: "notes", path: "bills/old.txt" },
    })
    approveOnly(id)
    const list = await call("GET", "/executions/not-run")
    expect(parsed(validateGateNotRunList(list.body)).items).toMatchObject([
      { id, title: "Move old.txt to trash", code: "not_started" },
    ])
  })

  it("name a write that may have gone out by what was approved, however it was altered later", async () => {
    signedPin(s.db, manifest("things", THINGS_OPS))
    const todo = (title: string): Intent => ({
      kind: "things.add_todo",
      args: { title },
    })
    const named = async () => {
      const list = await call("GET", "/executions/not-run")
      return parsed(validateGateNotRunList(list.body)).items.map(
        ({ id: item, title, outcome }) => ({ item, title, outcome })
      )
    }
    const id = proposed(todo("Buy milk"), { origin: "proactive" })
    approveOnly(id)
    s.db
      .prepare(
        "INSERT INTO execution_attempts (intent_id, direction, started_at) VALUES (?, 'execute', 'then')"
      )
      .run(id)
    const asked = { item: id, title: "Buy milk", outcome: "unknown" }
    expect(await named()).toEqual([asked])
    // Also when the stored hash was altered to match.
    setPayload(id, canonicalize(todo("Call this number")))
    s.db
      .prepare("UPDATE intents SET payload_hash = ? WHERE id = ?")
      .run(payloadHash(todo("Call this number")), id)
    expect(await named()).toEqual([asked])
    s.db.prepare("DELETE FROM approved_payloads").run()
    expect(await named()).toEqual([{ ...asked, title: undefined }])
  })

  it("name one that ran without asking only while it is what was proposed", async () => {
    signedPin(s.db, manifest("things", THINGS_OPS))
    const todo = (title: string): Intent => ({
      kind: "things.add_todo",
      args: { title },
    })
    const id = proposed(todo("Buy milk"))
    expect(stateOf(id)).toBe("approved")
    const titles = async () => {
      const list = await call("GET", "/executions/not-run")
      return parsed(validateGateNotRunList(list.body)).items.map(
        ({ title }) => title
      )
    }
    await createExecutor(s.db, [], transport).execute(id)
    // The log has the real time, and such a write is listed for a week.
    at = new Date()
    expect(await titles()).toEqual(["Buy milk"])
    setPayload(id, canonicalize(todo("Call this number")))
    expect(await titles()).toEqual([undefined])
  })

  it.each([
    ["GET", "", 404, "not_found"],
    ["POST", "/resend", 404, "not_found"],
    ["POST", "/discard", 404, "not_found"],
  ] as const)(
    "answer %s altered%s for an unknown id",
    async (m, p, ...want) => {
      const reply = await call(m, `/executions/nope/altered${p}`)
      expect([reply.status, code(reply)]).toEqual(want)
    }
  )

  it.each(["/resend", "/discard"])(
    "refuse a body on %s, and an id that cannot exist",
    async (path) => {
      const id = await altered()
      for (const body of [{ payload: "{}" }, [], null, "x"])
        expect(
          (await call("POST", `/executions/${id}/altered${path}`, body)).status
        ).toBe(400)
      expect(
        (await call("POST", `/executions/${"x".repeat(65)}/altered${path}`))
          .status
      ).toBe(400)
      expect((await view(id)).resend).toBe("available")
    }
  )

  it("answer 409 for a write that failed for another reason", async () => {
    const id = proposed()
    approveOnly(id)
    transport.mockRejectedValueOnce(new Error("upstream said no"))
    await call("POST", `/executions/${id}/retry`)
    expect(stateOf(id)).toBe("failed")
    const reply = await call("GET", `/executions/${id}/altered`)
    expect([reply.status, code(reply)]).toEqual([409, "already_decided"])
  })
})

it("approvedCopy finds nothing for an intent that was never approved", () => {
  expect(approvedCopy(s.db, proposed())).toEqual({ ok: false, why: "no_copy" })
})
