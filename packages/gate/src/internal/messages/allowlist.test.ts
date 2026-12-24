import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { GateMessagesAllowlist } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { verifyChain } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import {
  ControlStateError,
  MemoryControlStore,
  attachControlCheckpoint,
} from "../control-checkpoint"
import type { ControlCheckpoint } from "../control-checkpoint"
import { openControlDb } from "../control-db"
import { beginRegistration, registerCredential } from "../credentials"
import { preparePolicyChange, setPolicyOverrides } from "../policy"
import {
  WEBAUTHN,
  assertion,
  auditRows,
  controlAuthorization,
  registration,
  testAuthenticator,
} from "../test-fixtures"
import type { TestAuthenticator } from "../test-fixtures"
import {
  MESSAGES_CONVERSATIONS_TARGET,
  MessagesAllowlistInvalid,
  MessagesAllowlistUnverified,
  approvedMessagesAllowlist,
  checkedMessagesAllowlist,
  prepareMessagesAllowlist,
  setMessagesAllowlist,
} from "./allowlist"
import { CHAT_A, CHAT_B, CHAT_C } from "./fake-messages-reader.test-support"

const KNOWN = new Set([CHAT_A, CHAT_B, CHAT_C])
const FIRST: GateMessagesAllowlist = { conversations: [CHAT_A] }
const SECOND: GateMessagesAllowlist = { conversations: [CHAT_B, CHAT_C] }

function signedSet(db: DatabaseSync, list: GateMessagesAllowlist): void {
  const prepared = prepareMessagesAllowlist(db, list, KNOWN)
  setMessagesAllowlist(db, list, controlAuthorization(db, prepared))
}

describe("checkedMessagesAllowlist", () => {
  it.each([
    ["an extra field", { conversations: [], extra: 1 }],
    ["a missing list", {}],
    ["a guid with a space", { conversations: ["a b"] }],
    ["an empty guid", { conversations: [""] }],
    [
      "a rule that is switched off instead of left out",
      { conversations: [], everyoneWrittenTo: false },
    ],
    ["an exception without the rule", { conversations: [], except: [CHAT_A] }],
    [
      "an empty list of exceptions",
      { conversations: [], everyoneWrittenTo: true, except: [] },
    ],
    [
      "a conversation both picked and excepted",
      { conversations: [CHAT_A], everyoneWrittenTo: true, except: [CHAT_A] },
    ],
    [
      "an exception listed twice",
      {
        conversations: [],
        everyoneWrittenTo: true,
        except: [CHAT_A, CHAT_A],
      },
    ],
  ])("refuses %s", (_name, value) => {
    expect(() => checkedMessagesAllowlist(value)).toThrow(
      MessagesAllowlistInvalid
    )
  })

  it("refuses a conversation listed twice", () => {
    expect(() =>
      checkedMessagesAllowlist({ conversations: [CHAT_A, CHAT_A] })
    ).toThrow("a conversation is listed twice")
  })

  it("accepts an empty list, which reads nothing", () => {
    expect(checkedMessagesAllowlist({ conversations: [] })).toEqual({
      conversations: [],
    })
  })
})

describe("signed Messages allowlist", () => {
  it("serves an empty list when none is stored", () => {
    const db = openControlDb(":memory:")
    expect(approvedMessagesAllowlist(db)).toEqual({ conversations: [] })
    db.close()
  })

  it("replaces the whole list, audits a policy.set row and serves it back", () => {
    const db = openControlDb(":memory:")
    signedSet(db, FIRST)
    expect(approvedMessagesAllowlist(db)).toEqual(FIRST)
    signedSet(db, SECOND)
    expect(approvedMessagesAllowlist(db)).toEqual(SECOND)
    expect(auditRows(db).map((r) => [r.actor, r.action, r.target])).toEqual([
      [
        "approver",
        "messages.conversations.changed",
        MESSAGES_CONVERSATIONS_TARGET,
      ],
      [
        "approver",
        "messages.conversations.changed",
        MESSAGES_CONVERSATIONS_TARGET,
      ],
    ])
    expect(verifyChain(db).ok).toBe(true)
    db.close()
  })

  it("serves the rule and its exceptions back as signed, and the older list shape unchanged", () => {
    const db = openControlDb(":memory:")
    const rule: GateMessagesAllowlist = {
      conversations: [CHAT_C],
      everyoneWrittenTo: true,
      except: [CHAT_B],
    }
    signedSet(db, rule)
    expect(approvedMessagesAllowlist(db)).toEqual(rule)
    signedSet(db, FIRST)
    // The bytes and the hash a gate from before the rule stored and signed.
    const stored = '{"conversations":["iMessage;-;ada@example.invalid"]}'
    expect(
      db
        .prepare(
          "SELECT payload_json, payload_hash FROM approved_messages_conversations"
        )
        .get()
    ).toEqual({
      payload_json: stored,
      payload_hash: createHash("sha256").update(stored).digest("hex"),
    })
    expect(approvedMessagesAllowlist(db)).toEqual(FIRST)
    db.close()
  })

  it("is unverified when the rule is added to a signed list without a ceremony", () => {
    const db = openControlDb(":memory:")
    signedSet(db, FIRST)
    const wider = { ...FIRST, everyoneWrittenTo: true }
    db.prepare(
      "UPDATE approved_messages_conversations SET payload_json = ?, payload_hash = ?"
    ).run(canonicalize(wider), payloadHash(wider))
    expect(() => approvedMessagesAllowlist(db)).toThrow(
      MessagesAllowlistUnverified
    )
    db.close()
  })

  it("lets the rest of the list change while Messages no longer reports a stored conversation", () => {
    const db = openControlDb(":memory:")
    signedSet(db, {
      conversations: [CHAT_A],
      everyoneWrittenTo: true,
      except: [CHAT_B],
    })
    const now = new Set([CHAT_C])
    const next: GateMessagesAllowlist = {
      conversations: [CHAT_A, CHAT_C],
      everyoneWrittenTo: true,
      except: [CHAT_B],
    }
    expect(prepareMessagesAllowlist(db, next, now).allowlist).toEqual(next)
    // Neither reported nor stored, picked or excepted.
    const eve = "iMessage;-;eve@example.invalid"
    for (const list of [
      { ...next, conversations: [CHAT_A, eve] },
      { ...next, except: [CHAT_B, eve] },
    ])
      expect(() => prepareMessagesAllowlist(db, list, now)).toThrow(
        "a conversation is not one Messages reports"
      )
    db.close()
  })

  it("lets a stored list that does not verify vouch for no conversation", () => {
    const db = openControlDb(":memory:")
    signedSet(db, FIRST)
    db.prepare(
      "UPDATE approved_messages_conversations SET payload_json = ?"
    ).run(canonicalize(SECOND))
    expect(() =>
      prepareMessagesAllowlist(db, SECOND, new Set([CHAT_C]))
    ).toThrow("a conversation is not one Messages reports")
    db.close()
  })

  it("keeps conversation guids and handles out of the audit rows", () => {
    const db = openControlDb(":memory:")
    signedSet(db, SECOND)
    const rows = JSON.stringify(auditRows(db))
    expect(rows).not.toContain(CHAT_B)
    expect(rows).not.toContain("+15555550123")
    db.close()
  })

  it("refuses to prepare a conversation the reader does not report", () => {
    const db = openControlDb(":memory:")
    expect(() =>
      prepareMessagesAllowlist(
        db,
        { conversations: [CHAT_A, "iMessage;-;eve@example.invalid"] },
        KNOWN
      )
    ).toThrow("a conversation is not one Messages reports")
    db.close()
  })

  it("refuses an unsigned change and leaves the stored list as it was", () => {
    const db = openControlDb(":memory:")
    signedSet(db, FIRST)
    const before = auditRows(db)
    expect(() => setMessagesAllowlist(db, SECOND)).toThrow(
      "control approval refused"
    )
    expect(approvedMessagesAllowlist(db)).toEqual(FIRST)
    expect(auditRows(db)).toEqual(before)
    db.close()
  })

  it("refuses a list that differs from the signed one", () => {
    const db = openControlDb(":memory:")
    const prepared = prepareMessagesAllowlist(db, FIRST, KNOWN)
    const authorization = controlAuthorization(db, prepared)
    expect(() => setMessagesAllowlist(db, SECOND, authorization)).toThrow(
      "control approval refused"
    )
    expect(approvedMessagesAllowlist(db)).toEqual({ conversations: [] })
    db.close()
  })

  it("refuses a replayed approval and an approval signed for another target", () => {
    const db = openControlDb(":memory:")
    const prepared = prepareMessagesAllowlist(db, FIRST, KNOWN)
    const authorization = controlAuthorization(db, prepared)
    setMessagesAllowlist(db, FIRST, authorization)
    expect(() => setMessagesAllowlist(db, FIRST, authorization)).toThrow(
      "control approval refused"
    )
    const policy = preparePolicyChange(db, { version: 1, tiers: {} })
    expect(() =>
      setMessagesAllowlist(db, SECOND, controlAuthorization(db, policy))
    ).toThrow("control approval refused")
    expect(approvedMessagesAllowlist(db)).toEqual(FIRST)
    db.close()
  })

  it("is unverified when the stored row is edited without a ceremony", () => {
    const db = openControlDb(":memory:")
    signedSet(db, FIRST)
    db.prepare(
      "UPDATE approved_messages_conversations SET payload_json = ?, payload_hash = ?"
    ).run(canonicalize(SECOND), payloadHash(SECOND))
    expect(() => approvedMessagesAllowlist(db)).toThrow(
      MessagesAllowlistUnverified
    )
    db.close()
  })

  it("is unverified when the stored row is not canonical JSON", () => {
    const db = openControlDb(":memory:")
    signedSet(db, FIRST)
    db.prepare(
      "UPDATE approved_messages_conversations SET payload_json = ?"
    ).run(JSON.stringify(FIRST, null, 2))
    expect(() => approvedMessagesAllowlist(db)).toThrow(
      MessagesAllowlistUnverified
    )
    db.close()
  })

  it("is unverified when an older signed list is restored over a newer one", () => {
    const db = openControlDb(":memory:")
    signedSet(db, FIRST)
    const old = db
      .prepare("SELECT approval_id FROM approved_messages_conversations")
      .get()
    signedSet(db, SECOND)
    db.prepare(
      "UPDATE approved_messages_conversations SET payload_json = ?, payload_hash = ?, approval_id = ?"
    ).run(canonicalize(FIRST), payloadHash(FIRST), String(old?.["approval_id"]))
    expect(() => approvedMessagesAllowlist(db)).toThrow(
      MessagesAllowlistUnverified
    )
    db.close()
  })

  it("is unverified when the row borrows a used approval for another target", () => {
    const db = openControlDb(":memory:")
    const change = { version: 1, tiers: {} }
    const policy = preparePolicyChange(db, change)
    setPolicyOverrides(db, change, "owner", controlAuthorization(db, policy))
    db.prepare(
      "INSERT INTO approved_messages_conversations (singleton, payload_json, payload_hash, approval_id) VALUES (1, ?, ?, ?)"
    ).run(canonicalize(SECOND), payloadHash(SECOND), policy.id)
    expect(() => approvedMessagesAllowlist(db)).toThrow(
      MessagesAllowlistUnverified
    )
    db.close()
  })
})

describe("the control checkpoint", () => {
  let dir: string
  let store: MemoryControlStore
  let handles: DatabaseSync[]
  let guards: ControlCheckpoint[]
  let signCount: number

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "eido-messages-"))
    store = new MemoryControlStore()
    handles = []
    guards = []
    signCount = 0
  })

  afterEach(() => {
    for (const guard of guards) guard.close()
    for (const handle of handles) if (handle.isOpen) handle.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function start(): DatabaseSync {
    const db = openControlDb(join(dir, "eido-control.db"))
    handles.push(db)
    guards.push(attachControlCheckpoint(db, { store }))
    return db
  }

  function enrol(db: DatabaseSync, owner: TestAuthenticator): void {
    const begun = beginRegistration(db, "admin")
    if (!begun.ok) throw new Error("enrolment challenge refused")
    const result = registerCredential(
      db,
      WEBAUTHN,
      "admin",
      registration(owner, begun.challenge)
    )
    if (!result.ok) throw new Error(`enrolment refused: ${result.code}`)
  }

  function signedWith(
    db: DatabaseSync,
    owner: TestAuthenticator,
    list: GateMessagesAllowlist
  ): void {
    const prepared = prepareMessagesAllowlist(db, list, KNOWN)
    const challenge = createHash("sha256")
      .update(
        JSON.stringify([
          "eido.control.v1",
          prepared.purpose,
          prepared.target,
          prepared.id,
          prepared.payloadHash,
          prepared.nonce,
        ])
      )
      .digest("base64url")
    expect(prepared.challenge).toBe(challenge)
    signCount += 1
    setMessagesAllowlist(db, list, {
      config: WEBAUTHN,
      request: {
        id: prepared.id,
        nonce: prepared.nonce,
        assertion: assertion(owner, challenge, { signCount }),
      },
    })
  }

  function reason(work: () => unknown): string | undefined {
    try {
      work()
    } catch (error) {
      return error instanceof ControlStateError ? error.reason : "other-error"
    }
    return undefined
  }

  it("serves a signed list and refuses the database after a row edit without a ceremony", () => {
    const owner = testAuthenticator()
    const db = start()
    enrol(db, owner)
    signedWith(db, owner, FIRST)
    expect(approvedMessagesAllowlist(db)).toEqual(FIRST)
    db.prepare(
      "UPDATE approved_messages_conversations SET payload_json = ?, payload_hash = ?"
    ).run(canonicalize(SECOND), payloadHash(SECOND))
    expect(reason(() => approvedMessagesAllowlist(db))).toBe(
      "control_state_mismatch"
    )
  })

  it("refuses when the stored row is deleted", () => {
    const owner = testAuthenticator()
    const db = start()
    enrol(db, owner)
    signedWith(db, owner, FIRST)
    db.prepare("DELETE FROM approved_messages_conversations").run()
    expect(reason(() => approvedMessagesAllowlist(db))).toBe(
      "control_state_mismatch"
    )
  })
})
