import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  validateGateCredentialStatus,
  validateGateLoginOptions,
  validateGatePasskeyList,
  validateGatePasskeyRevokePrepared,
} from "@eido/schemas"
import type { GatePasskeyRevokePrepared } from "@eido/schemas"
import { payloadHash } from "../canonical"
import {
  MemoryControlStore,
  attachControlCheckpoint,
  controlTransaction,
} from "../control-checkpoint"
import { openControlDb } from "../control-db"
import { consumeEnrolmentCode, issueEnrolmentCode } from "../enrolment"
import type { Body, GateRequest, Handler, Reply } from "../http"
import { phoneHandler } from "../phone-routes"
import { clearGateSessionCookie, clearWebSessionCookie } from "../sessions"
import type { PhoneState } from "../phone-routes"
import {
  assertion,
  auditRows,
  setup,
  testAuthenticator,
  WEBAUTHN,
} from "../test-fixtures"
import type { Setup, TestAuthenticator } from "../test-fixtures"

const HOST = "gate.example.invalid"
const START = new Date("2026-10-19T08:00:00.000Z")

let s: Setup
let state: PhoneState
let handler: Handler
let owner: TestAuthenticator
let spare: TestAuthenticator

async function call(
  method: string,
  path: string,
  options: { cookie?: string; body?: unknown } = {}
): Promise<Reply> {
  const body: Body = {
    ok: true,
    text: options.body === undefined ? "" : JSON.stringify(options.body),
  }
  const request: GateRequest = {
    method,
    path,
    query: new URLSearchParams(),
    headers: {
      host: HOST,
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      ...(method === "POST" ? { contentType: "application/json" } : {}),
    },
    body: () => Promise.resolve(body),
  }
  return handler(request)
}

function enrol(
  who: TestAuthenticator,
  kind: "passkey" | "device" = "passkey"
): void {
  enrolIn(s.db, who, kind)
}

function enrolIn(
  db: DatabaseSync,
  who: TestAuthenticator,
  kind: "passkey" | "device" = "passkey"
): void {
  // A roster change, as enrolment makes it: the checkpoint records it when one is attached.
  controlTransaction(db, "roster", () =>
    db
      .prepare(
        "INSERT INTO credentials (credential_id, public_key, sign_count, created_at, kind) VALUES (?, ?, 0, ?, ?)"
      )
      .run(who.credentialId, who.publicKey, START.toISOString(), kind)
  )
}

function fingerprint(who: TestAuthenticator): string {
  return createHash("sha256").update(who.credentialId).digest("hex")
}

function code(reply: Reply): unknown {
  return typeof reply.body === "object" &&
    reply.body !== null &&
    "code" in reply.body
    ? reply.body.code
    : undefined
}

async function signIn(who: TestAuthenticator): Promise<string> {
  const options = await call("POST", "/auth/login/options")
  const parsed = validateGateLoginOptions(options.body)
  if (!parsed.ok) throw new Error("login options do not match the schema")
  const reply = await call("POST", "/auth/login", {
    body: { assertion: assertion(who, parsed.value.challenge) },
  })
  const raw = reply.headers?.["set-cookie"]
  const cookie = typeof raw === "string" ? raw : raw?.[0]
  if (typeof cookie !== "string") throw new Error("login refused")
  return cookie.split(";")[0] ?? ""
}

async function prepare(
  cookie: string,
  target: TestAuthenticator
): Promise<GatePasskeyRevokePrepared> {
  const reply = await call("POST", "/passkeys/revoke/prepare", {
    cookie,
    body: { fingerprint: fingerprint(target) },
  })
  const parsed = validateGatePasskeyRevokePrepared(reply.body)
  if (!parsed.ok) throw new Error(`prepare refused: ${String(code(reply))}`)
  return parsed.value
}

function signed(
  prepared: GatePasskeyRevokePrepared,
  signer: TestAuthenticator,
  fingerprintOf: TestAuthenticator,
  challenge = prepared.challenge
): unknown {
  return {
    fingerprint: fingerprint(fingerprintOf),
    approval: {
      id: prepared.id,
      nonce: prepared.nonce,
      assertion: assertion(signer, challenge),
    },
  }
}

function revokedAt(who: TestAuthenticator): unknown {
  return s.db
    .prepare("SELECT revoked_at FROM credentials WHERE credential_id = ?")
    .get(who.credentialId)?.["revoked_at"]
}

/** The detail hash of a revoke audit row for this outcome and credential id. */
function detail(outcome: string, subject: string): string {
  return payloadHash({
    outcome,
    credential_sha256: createHash("sha256").update(subject).digest("hex"),
  })
}

function revokeAudit(): { action: string; detail_hash: string }[] {
  return auditRows(s.db)
    .filter((row) => row.action.startsWith("credential.revoke"))
    .map(({ action, detail_hash }) => ({ action, detail_hash }))
}

beforeEach(() => {
  s = setup()
  state = { db: s.db, policy: s.policy, webAuthn: WEBAUTHN }
  handler = phoneHandler({
    gate: () => state,
    allowedHosts: [HOST],
    basePath: "",
    now: () => START,
  })
  owner = testAuthenticator()
  spare = testAuthenticator()
})

afterEach(() => {
  s.cleanup()
})

describe("POST /passkeys/revoke/prepare", () => {
  it("needs a session", async () => {
    enrol(owner)
    enrol(spare)
    const reply = await call("POST", "/passkeys/revoke/prepare", {
      body: { fingerprint: fingerprint(spare) },
    })
    expect([reply.status, code(reply)]).toEqual([401, "unauthenticated"])
  })

  it("answers a ceremony whose payload names the fingerprint", async () => {
    enrol(owner)
    enrol(spare)
    const prepared = await prepare(await signIn(owner), spare)
    expect([prepared.purpose, prepared.target, prepared.payload]).toEqual([
      "policy.set",
      "credential",
      `{"action":"passkey.revoke","fingerprint":"${fingerprint(spare)}"}`,
    ])
  })

  it("refuses an unknown fingerprint with 404 and audits it", async () => {
    enrol(owner)
    enrol(spare)
    const cookie = await signIn(owner)
    const stranger = testAuthenticator()
    const reply = await call("POST", "/passkeys/revoke/prepare", {
      cookie,
      body: { fingerprint: fingerprint(stranger) },
    })
    expect([reply.status, code(reply)]).toEqual([404, "not_found"])
    expect(revokeAudit()).toEqual([
      {
        action: "credential.revoke_refused",
        detail_hash: detail("unknown_credential", fingerprint(stranger)),
      },
    ])
  })

  it("refuses an already revoked passkey with 409", async () => {
    enrol(owner)
    enrol(spare)
    s.db
      .prepare("UPDATE credentials SET revoked_at = ? WHERE credential_id = ?")
      .run(START.toISOString(), spare.credentialId)
    const reply = await call("POST", "/passkeys/revoke/prepare", {
      cookie: await signIn(owner),
      body: { fingerprint: fingerprint(spare) },
    })
    expect([reply.status, code(reply)]).toEqual([409, "already_decided"])
  })

  it("refuses the last passkey with a clear error, even when a device key remains", async () => {
    enrol(owner)
    enrol(spare, "device")
    const reply = await call("POST", "/passkeys/revoke/prepare", {
      cookie: await signIn(owner),
      body: { fingerprint: fingerprint(owner) },
    })
    expect([reply.status, reply.body]).toEqual([
      409,
      {
        code: "forbidden",
        message: "the last passkey can only be revoked on the Mac",
      },
    ])
    expect(revokedAt(owner)).toBeNull()
    expect(revokeAudit()).toEqual([
      {
        action: "credential.revoke_refused",
        detail_hash: detail("last_passkey", fingerprint(owner)),
      },
    ])
  })
})

describe("POST /passkeys/revoke", () => {
  it("revokes another passkey under the owner's signature and keeps the session", async () => {
    enrol(owner)
    enrol(spare)
    const cookie = await signIn(owner)
    const prepared = await prepare(cookie, spare)
    const reply = await call("POST", "/passkeys/revoke", {
      cookie,
      body: signed(prepared, owner, spare),
    })
    expect(reply.status).toBe(200)
    const list = validateGatePasskeyList(reply.body)
    if (!list.ok) throw new Error(list.errors.join("; "))
    const byFingerprint = new Map(
      list.value.passkeys.map((key) => [
        key.fingerprint,
        [key.current, key.revokedAt !== null],
      ])
    )
    expect(byFingerprint).toEqual(
      new Map([
        [fingerprint(owner), [true, false]],
        [fingerprint(spare), [false, true]],
      ])
    )
    expect(reply.headers?.["set-cookie"]).toBeUndefined()
    expect((await call("GET", "/passkeys", { cookie })).status).toBe(200)
    expect(revokeAudit()).toEqual([
      {
        action: "credential.revoked",
        detail_hash: detail("revoked", spare.credentialId),
      },
    ])
  })

  it("ends the unused enrolment codes with the passkey", async () => {
    enrol(owner)
    enrol(spare)
    const cookie = await signIn(owner)
    const issued = issueEnrolmentCode(s.db, "admin", () => new Date())
    if (!issued.ok) throw new Error(issued.code)
    const prepared = await prepare(cookie, spare)
    const reply = await call("POST", "/passkeys/revoke", {
      cookie,
      body: signed(prepared, owner, spare),
    })
    expect(reply.status).toBe(200)
    expect(
      consumeEnrolmentCode(s.db, "phone", issued.code, () => new Date())
    ).toEqual({ ok: false, code: "superseded" })
  })

  it("revokes the current passkey while another remains, and ends the session", async () => {
    enrol(owner)
    enrol(spare)
    const cookie = await signIn(owner)
    const prepared = await prepare(cookie, owner)
    const reply = await call("POST", "/passkeys/revoke", {
      cookie,
      body: signed(prepared, owner, owner),
    })
    expect(reply.status).toBe(200)
    expect(reply.headers?.["set-cookie"]).toEqual([
      clearGateSessionCookie(),
      clearWebSessionCookie(),
    ])
    expect(typeof revokedAt(owner)).toBe("string")
    const after = await call("GET", "/passkeys", { cookie })
    expect([after.status, code(after)]).toEqual([401, "unauthenticated"])
    expect(auditRows(s.db).map((row) => row.action)).toContain(
      "session.logged_out"
    )
  })

  it("refuses a request with no signed approval", async () => {
    enrol(owner)
    enrol(spare)
    const reply = await call("POST", "/passkeys/revoke", {
      cookie: await signIn(owner),
      body: { fingerprint: fingerprint(spare) },
    })
    expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
    expect(revokedAt(spare)).toBeNull()
  })

  it("refuses a signature over another challenge, and audits it", async () => {
    enrol(owner)
    enrol(spare)
    const cookie = await signIn(owner)
    const prepared = await prepare(cookie, spare)
    const reply = await call("POST", "/passkeys/revoke", {
      cookie,
      body: signed(prepared, owner, spare, "A".repeat(43)),
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect(revokedAt(spare)).toBeNull()
    expect(revokeAudit()).toEqual([
      {
        action: "credential.revoke_refused",
        detail_hash: detail("verification_failed", fingerprint(spare)),
      },
    ])
  })

  it("refuses a ceremony prepared for one key used to revoke another", async () => {
    const third = testAuthenticator()
    enrol(owner)
    enrol(spare)
    enrol(third)
    const cookie = await signIn(owner)
    const prepared = await prepare(cookie, spare)
    const reply = await call("POST", "/passkeys/revoke", {
      cookie,
      body: signed(prepared, owner, third),
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect([revokedAt(spare), revokedAt(third)]).toEqual([null, null])
  })

  it("refuses a stale ceremony: one superseded by a newer prepare, or one already used", async () => {
    const third = testAuthenticator()
    enrol(owner)
    enrol(spare)
    enrol(third)
    const cookie = await signIn(owner)
    const stale = await prepare(cookie, spare)
    const fresh = await prepare(cookie, spare)
    const superseded = await call("POST", "/passkeys/revoke", {
      cookie,
      body: signed(stale, owner, spare),
    })
    expect([superseded.status, code(superseded)]).toEqual([409, "stale"])
    const used = await call("POST", "/passkeys/revoke", {
      cookie,
      body: signed(fresh, owner, spare),
    })
    expect(used.status).toBe(200)
    const replay = await call("POST", "/passkeys/revoke", {
      cookie,
      body: signed(fresh, owner, spare),
    })
    expect(replay.status).not.toBe(200)
  })

  it("refuses a signature by a key that is not enrolled", async () => {
    enrol(owner)
    enrol(spare)
    const cookie = await signIn(owner)
    const prepared = await prepare(cookie, spare)
    const reply = await call("POST", "/passkeys/revoke", {
      cookie,
      body: signed(prepared, testAuthenticator(), spare),
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect(revokedAt(spare)).toBeNull()
  })

  it("refuses the last passkey at the mutation when the other was revoked after the prepare", async () => {
    enrol(owner)
    enrol(spare)
    const cookie = await signIn(owner)
    const prepared = await prepare(cookie, owner)
    s.db
      .prepare("UPDATE credentials SET revoked_at = ? WHERE credential_id = ?")
      .run(START.toISOString(), spare.credentialId)
    const reply = await call("POST", "/passkeys/revoke", {
      cookie,
      body: signed(prepared, owner, owner),
    })
    expect([reply.status, code(reply)]).toEqual([409, "forbidden"])
    expect(revokedAt(owner)).toBeNull()
    // The refusal rolled the approval back: the ceremony was never consumed.
    expect(
      s.db
        .prepare("SELECT used_at FROM control_approvals WHERE id = ?")
        .get(prepared.id)?.["used_at"]
    ).toBeNull()
    expect(revokeAudit().at(-1)).toEqual({
      action: "credential.revoke_refused",
      detail_hash: detail("last_passkey", fingerprint(owner)),
    })
  })

  it("revokes a device key while a passkey remains", async () => {
    const device = testAuthenticator()
    enrol(owner)
    enrol(device, "device")
    const cookie = await signIn(owner)
    const prepared = await prepare(cookie, device)
    const reply = await call("POST", "/passkeys/revoke", {
      cookie,
      body: signed(prepared, owner, device),
    })
    expect(reply.status).toBe(200)
    expect(typeof revokedAt(device)).toBe("string")
  })

  it("revokes under the control checkpoint", async () => {
    // A fresh control database, checkpointed from its first write, as the gate runs it.
    const dir = mkdtempSync(join(tmpdir(), "eido-passkey-revoke-"))
    const db = openControlDb(join(dir, "eido-control.db"))
    const guard = attachControlCheckpoint(db, {
      store: new MemoryControlStore(),
      schedule: () => () => undefined,
    })
    state = { ...state, db }
    try {
      enrolIn(db, owner)
      enrolIn(db, spare)
      const cookie = await signIn(owner)
      const prepared = await prepare(cookie, spare)
      const reply = await call("POST", "/passkeys/revoke", {
        cookie,
        body: signed(prepared, owner, spare),
      })
      expect(reply.status).toBe(200)
      expect(
        db
          .prepare("SELECT revoked_at FROM credentials WHERE credential_id = ?")
          .get(spare.credentialId)?.["revoked_at"]
      ).toEqual(expect.any(String))
    } finally {
      guard.close()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("no longer offers the revoked passkey at login, and status still shows one enrolled", async () => {
    enrol(owner)
    enrol(spare)
    const cookie = await signIn(owner)
    const prepared = await prepare(cookie, spare)
    expect(
      (
        await call("POST", "/passkeys/revoke", {
          cookie,
          body: signed(prepared, owner, spare),
        })
      ).status
    ).toBe(200)
    const options = validateGateLoginOptions(
      (await call("POST", "/auth/login/options")).body
    )
    if (!options.ok) throw new Error(options.errors.join("; "))
    expect(options.value.allowCredentials).toEqual([owner.credentialId])
    const status = validateGateCredentialStatus(
      (await call("GET", "/passkey/status")).body
    )
    expect(status.ok && [status.value.enrolled, status.value.revoked]).toEqual([
      true,
      false,
    ])
  })
})
