import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, request } from "node:http"
import type { Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { putBack } from "@eido/schemas"
import type { GateOutsideRequest } from "@eido/schemas"
import { payloadHash } from "./canonical"
import { append } from "./audit"
import {
  GateRequestError,
  GateUnavailableError,
  createAuditClient,
  createEnrolmentClient,
  createHealthClient,
  createPasskeyAdminClient,
  createIntentClient,
} from "./client"
import type { AuditClient, IntentClient } from "./client"
import { close, createGateServer, listen, MAX_BODY_BYTES } from "./http"
import type { Handler } from "./http"
import { getConnectorHealth } from "./connector-health"
import { createCoreFacts } from "./health/core-facts"
import type { CoreFacts } from "./health/core-facts"
import { createInferenceClient } from "./inference/client"
import { createOutsideInference } from "./inference/outside"
import { intentHistory, pendingIntents } from "./intents"
import { controlHandler, dataPlaneHandler } from "./routes"
import { runningGate, startGate, stopGate } from "./runtime"
import {
  BODY_MARKER,
  WEBAUTHN,
  auditRows,
  sample,
  setup,
  signedAccess,
  socketAddress,
} from "./test-fixtures"
import type { Setup } from "./test-fixtures"
import { initializeProfileAudit } from "./profile-audit"
import type { ProfileAudit } from "./profile-audit"
import { InMemoryVault } from "./vault/vault"

// The gate's listeners over real local sockets, in this process: routes, refusals, audit rows
// and field exclusions. The two-process tests are in packages/core/src/planes.

type Raw = { status: number; text: string }

function raw(
  socketPath: string,
  method: string,
  path: string,
  body?: string | Buffer
): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const headers =
      body === undefined ? {} : { "content-length": Buffer.byteLength(body) }
    const req = request({ socketPath, method, path, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on("data", (chunk: Buffer) => chunks.push(chunk))
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          text: Buffer.concat(chunks).toString("utf8"),
        })
      )
    })
    req.on("error", reject)
    req.end(body)
  })
}

/** Every row of every table, so a test can show that nothing changed. */
function dump(db: DatabaseSync): string {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
    )
    .all()
    .map((row) => String(row["name"]))
  return JSON.stringify(
    tables.map((table) => [table, db.prepare(`SELECT * FROM "${table}"`).all()])
  )
}

const silent = () => undefined

let dir: string
let s: Setup
let dataSocket: string
let controlSocket: string
let servers: Server[]
let client: IntentClient
let audit: AuditClient
let profileAudit: ProfileAudit | undefined
let profileVault: InMemoryVault
let coreFacts: CoreFacts

async function serve(handler: Handler, path: string): Promise<Server> {
  const server = createGateServer("test", handler, silent)
  servers.push(server)
  await listen(server, path, 0o600)
  return server
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "eido-api-"))
  dataSocket = socketAddress(dir, "gate.sock")
  controlSocket = socketAddress(dir, "control.sock")
  servers = []
  s = setup()
  startGate(s.db, s.options, WEBAUTHN)
  profileVault = new InMemoryVault()
  coreFacts = createCoreFacts()
  profileAudit = await initializeProfileAudit(s.db, profileVault, "1")
  baseline = auditRows(s.db).length
  await serve(
    dataPlaneHandler(() => ({ ...runningGate(), profileAudit, coreFacts })),
    dataSocket
  )
  await serve(
    controlHandler(runningGate, () => new Date()),
    controlSocket
  )
  client = createIntentClient({ socketPath: dataSocket })
  audit = createAuditClient({ socketPath: dataSocket })
})

afterEach(async () => {
  await Promise.all(servers.filter((x) => x.listening).map(close))
  stopGate()
  s.cleanup()
  rmSync(dir, { recursive: true, force: true })
})

const send = sample("email.send")
const proposal = {
  intent: send,
  origin: "proactive" as const,
  taskId: "task-1",
  sources: { contextPackId: "pack-1", documentIds: ["doc-1", "doc-2"] },
}

let baseline = 0

/** Audit actions appended since the gate started, oldest first. */
function actions(): string[] {
  return auditRows(s.db)
    .slice(baseline)
    .map((row) => row.action)
}

describe("POST /intents", () => {
  it("exposes restore-trash as a typed proposal call and refuses unknown receipts", async () => {
    await expect(client.restoreTrash("missing-trash-id")).rejects.toMatchObject(
      {
        name: "GateRequestError",
        status: 409,
        code: "unavailable",
      }
    )
  })

  it("stores an approval-tier intent as pending and audits one proposal row with its sources", async () => {
    const result = await client.propose(proposal)
    expect(result).toEqual({
      id: expect.any(String) as unknown,
      tier: "approval",
      state: "pending",
    })
    const proposed = auditRows(s.db).filter(
      (row) => row.action === "intent.proposed" && row.target === result.id
    )
    expect(proposed.map((row) => row.detail_hash)).toEqual([
      payloadHash({
        from: null,
        to: "proposed",
        reason: null,
        payload_hash: payloadHash({ ...send, connector: "mail" }),
        origin: "proactive",
        context_pack_id: "pack-1",
        document_ids: ["doc-1", "doc-2"],
      }),
    ])
    expect(
      s.db.prepare("SELECT task_id FROM intents WHERE id = ?").get(result.id)
    ).toEqual({ task_id: "task-1" })
  })

  it("answers a request key that came back with the proposal it made, as it is now", async () => {
    const keyed = { ...proposal, requestKey: "triage:0001" }
    const first = await client.propose(keyed)
    const stored = auditRows(s.db).length
    expect(await client.propose(keyed)).toEqual(first)
    expect(auditRows(s.db)).toHaveLength(stored)
    const again = await raw(
      dataSocket,
      "POST",
      "/intents",
      JSON.stringify(keyed)
    )
    expect(again.status).toBe(200)
    s.db
      .prepare("UPDATE intents SET created_at = ? WHERE id = ?")
      .run("2026-01-01T00:00:00.000Z", first.id)
    expect(await client.propose(keyed)).toEqual({
      ...first,
      state: "rejected",
      reason: "lapsed_waited",
    })
  })

  it("refuses a request key that names something else, and one that is no key", async () => {
    await client.propose({ ...proposal, requestKey: "triage:0001" })
    await expect(
      client.propose({
        intent: sample("email.archive"),
        origin: "reactive",
        requestKey: "triage:0001",
      })
    ).rejects.toMatchObject({ status: 409, code: "key_reused" })
    for (const requestKey of ["short", "has a space", 7])
      expect(
        (
          await raw(
            dataSocket,
            "POST",
            "/intents",
            JSON.stringify({ ...proposal, requestKey })
          )
        ).status
      ).toBe(400)
  })

  it("does not list what has lapsed as waiting", async () => {
    const { id } = await client.propose(proposal)
    s.db
      .prepare("UPDATE intents SET created_at = ? WHERE id = ?")
      .run("2026-01-01T00:00:00.000Z", id)
    const reply = await raw(dataSocket, "GET", "/intents?state=pending")
    expect(JSON.parse(reply.text)).toMatchObject({ intents: [], total: 0 })
  })

  it("lands an auto-tier intent in approved", async () => {
    const result = await client.propose({
      intent: sample("email.archive"),
      origin: "reactive",
    })
    expect(result).toMatchObject({ tier: "auto", state: "approved" })
    expect(await client.status(result.id)).toMatchObject({ state: "approved" })
  })

  it("keeps the same intent waiting when it was said aloud, and takes no other word for it", async () => {
    const archive = {
      intent: sample("email.archive"),
      origin: "reactive" as const,
    }
    const result = await client.propose({ ...archive, spoken: true })
    expect(result).toMatchObject({ tier: "approval", state: "pending" })
    const reply = await raw(
      dataSocket,
      "POST",
      "/intents",
      JSON.stringify({ ...archive, spoken: false })
    )
    expect(reply.status).toBe(400)
  })

  it("resolves a forbidden proposal as rejected, with its reason, and audits it", async () => {
    const result = await client.propose({
      intent: sample("file.delete", { root: "secrets" }),
      origin: "reactive",
    })
    expect(result).toEqual({
      id: expect.any(String) as unknown,
      tier: "forbidden",
      state: "rejected",
      reason: "root_not_allowed",
    })
    expect(
      intentHistory(s.db, result.id).map((entry) => [entry.to, entry.reason])
    ).toEqual([
      ["proposed", undefined],
      ["rejected", "root_not_allowed"],
    ])
  })

  it("refuses a schema-invalid intent with 422 and its field paths, and audits it", async () => {
    const before = actions().length
    const refused = client.propose({
      intent: {
        kind: "email.send",
        args: { to: ["a@example.com"], subject: "x" },
      },
      origin: "reactive",
    })
    await expect(refused).rejects.toMatchObject({
      name: "GateRequestError",
      status: 422,
      code: "invalid_payload",
      errors: ["$.args.body: required"],
    })
    expect(actions().slice(before)).toEqual(["intent.invalid"])
  })

  it("stores the injection flag next to the intent and lists it for the owner", async () => {
    const result = await client.propose({
      ...proposal,
      injection: { reasons: ["boundary-confusion"] },
    })
    const listed = pendingIntents(s.db).find((i) => i.id === result.id)
    expect(listed?.injection).toEqual({ reasons: ["boundary-confusion"] })
  })

  it("refuses an injection flag with an unknown or empty reason list with 400", async () => {
    for (const injection of [{ reasons: ["lorem"] }, { reasons: [] }]) {
      const reply = await raw(
        dataSocket,
        "POST",
        "/intents",
        JSON.stringify({ ...proposal, injection })
      )
      expect(reply.status).toBe(400)
    }
  })

  it("refuses a body that is not a proposal, such as one carrying its own hash, with 400", async () => {
    const reply = await raw(
      dataSocket,
      "POST",
      "/intents",
      JSON.stringify({ ...proposal, payloadHash: "0".repeat(64) })
    )
    expect(reply.status).toBe(400)
    expect(JSON.parse(reply.text)).toEqual({
      code: "invalid_request",
      message: "the body is not an intent proposal: $.payloadHash: unknown key",
    })
    expect(actions()).toEqual(["intent.request_refused.invalid_request"])
  })

  it("refuses malformed JSON with 400 without echoing the body, audits it and keeps serving", async () => {
    const reply = await raw(dataSocket, "POST", "/intents", `{"${BODY_MARKER}"`)
    expect(reply.status).toBe(400)
    expect(reply.text).not.toContain(BODY_MARKER)
    expect(actions()).toEqual(["intent.request_refused.malformed_json"])
    expect(await client.listPending()).toEqual([])
  })

  it("refuses a body over 1 MiB with 413, audits it and keeps serving", async () => {
    const big = Buffer.alloc(MAX_BODY_BYTES + 1, "a")
    const reply = await raw(dataSocket, "POST", "/intents", big)
    expect(reply.status).toBe(413)
    expect(actions()).toEqual(["intent.request_refused.too_large"])
    expect(await client.propose(proposal)).toMatchObject({ state: "pending" })
  })

  it("accepts a body of exactly 1 MiB as far as the size check goes", async () => {
    const padded = JSON.stringify(proposal).padEnd(MAX_BODY_BYTES, " ")
    const reply = await raw(dataSocket, "POST", "/intents", padded)
    expect(reply.status).toBe(201)
  })
})

const SUBJECT = "ab".repeat(32)
const BEFORE = "cd".repeat(32)
const AFTER = "ef".repeat(32)
const created = {
  action: "entity.create" as const,
  subjectHash: SUBJECT,
  beforeHash: null,
  afterHash: AFTER,
}

describe("POST /audit", () => {
  it("preserves legacy unkeyed rows and distinguishes new tagged targets", async () => {
    append(s.db, {
      actor: "data-plane",
      action: "audit.profile.entity.create",
      target: SUBJECT,
      detailHash: payloadHash(created),
    })
    const legacy = auditRows(s.db).at(-1)
    await audit.record(created)
    const rows = auditRows(s.db)
    expect(rows.at(-2)).toEqual(legacy)
    expect(rows.at(-1)?.target).toMatch(/^hmac:v1:1:/)
    expect(
      JSON.parse((await raw(controlSocket, "GET", "/audit/chain")).text)
    ).toMatchObject({ ok: true })
  })
  it("refuses profile writes when no key is configured, without an unkeyed fallback", async () => {
    profileAudit = undefined
    const before = auditRows(s.db)
    await expect(audit.record(created)).rejects.toMatchObject({
      status: 503,
      code: "unavailable",
    })
    expect(auditRows(s.db)).toEqual(before)
  })

  it("refuses a lost key without echoing digests or appending a profile row", async () => {
    await profileVault.delete({
      connector: "eido-profile-audit:1",
      kind: "api_key",
      client: "none",
    })
    const before = auditRows(s.db)
    const response = await raw(
      dataSocket,
      "POST",
      "/audit",
      JSON.stringify(created)
    )
    expect(response).toEqual({
      status: 503,
      text: JSON.stringify({
        code: "unavailable",
        message: "profile audit key is unavailable",
      }),
    })
    expect(auditRows(s.db)).toEqual(before)
  })
  it("appends one keyed audit.profile row and the chain still verifies", async () => {
    const result = await audit.record(created)
    const rows = auditRows(s.db)
    const last = rows.at(-1)
    expect(result).toEqual({ seq: last?.seq })
    expect(last).toMatchObject({
      seq: result.seq,
      actor: "data-plane",
      action: "audit.profile.entity.create",
    })
    expect(last?.target).toMatch(/^hmac:v1:1:[a-f0-9]{64}:[a-f0-9]{64}$/)
    if (profileAudit === undefined) throw new Error("missing profile audit")
    const tags = await profileAudit.tag(created)
    expect(last?.detail_hash).toBe(
      payloadHash({ action: created.action, ...tags })
    )
    const stored = JSON.stringify(rows)
    for (const digest of [SUBJECT, AFTER]) expect(stored).not.toContain(digest)
    const chain = await raw(controlSocket, "GET", "/audit/chain")
    expect(JSON.parse(chain.text)).toEqual({ ok: true, rows: rows.length })
  })

  it("records each profile action under its own name, without storing an intent", async () => {
    await audit.record(created)
    await audit.record({
      action: "entity.update",
      subjectHash: SUBJECT,
      beforeHash: BEFORE,
      afterHash: AFTER,
    })
    await audit.record({
      action: "entity.delete",
      subjectHash: SUBJECT,
      beforeHash: BEFORE,
      afterHash: null,
    })
    await audit.record({
      action: "account.assign",
      subjectHash: SUBJECT,
      beforeHash: BEFORE,
      afterHash: AFTER,
    })
    await audit.record({
      action: "account.unassign",
      subjectHash: SUBJECT,
      beforeHash: BEFORE,
      afterHash: null,
    })
    await audit.record({
      action: "defaultEntity",
      subjectHash: SUBJECT,
      beforeHash: null,
      afterHash: AFTER,
    })
    expect(actions()).toEqual([
      "audit.profile.entity.create",
      "audit.profile.entity.update",
      "audit.profile.entity.delete",
      "audit.profile.account.assign",
      "audit.profile.account.unassign",
      "audit.profile.defaultEntity",
    ])
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM intents").get()).toEqual({
      n: 0,
    })
    const chain = await raw(controlSocket, "GET", "/audit/chain")
    expect(JSON.parse(chain.text)).toMatchObject({ ok: true })
  })

  it("records obligation state changes as audit.ledger rows (#104)", async () => {
    for (const action of [
      "obligation.done",
      "obligation.resolve",
      "obligation.reopen",
    ] as const) {
      await audit.record({
        action,
        subjectHash: SUBJECT,
        beforeHash: BEFORE,
        afterHash: AFTER,
      })
    }
    expect(actions()).toEqual([
      "audit.ledger.obligation.done",
      "audit.ledger.obligation.resolve",
      "audit.ledger.obligation.reopen",
    ])
    expect(auditRows(s.db).at(-1)).toMatchObject({
      actor: "data-plane",
      target: SUBJECT,
      detail_hash: payloadHash({
        action: "obligation.reopen",
        subjectHash: SUBJECT,
        beforeHash: BEFORE,
        afterHash: AFTER,
      }),
    })
    const chain = await raw(controlSocket, "GET", "/audit/chain")
    expect(JSON.parse(chain.text)).toMatchObject({ ok: true })
  })

  it("records sensitive reads and local AI uses as keyed audit.access rows (#322)", async () => {
    for (const action of [
      "access.document_open",
      "access.inference_use",
      "access.content_copy",
      "access.instruction_change",
    ] as const) {
      await audit.record({
        action,
        subjectHash: SUBJECT,
        beforeHash: null,
        afterHash: null,
      })
    }
    expect(actions()).toEqual([
      "audit.access.document_open",
      "audit.access.inference_use",
      "audit.access.content_copy",
      "audit.access.instruction_change",
    ])
    const rows = auditRows(s.db)
    const last = rows.at(-1)
    expect(last?.actor).toBe("data-plane")
    expect(last?.action).toBe("audit.access.instruction_change")
    expect(last?.target).toMatch(/^hmac:v1:1:[a-f0-9]{64}:[a-f0-9]{64}$/)
    if (profileAudit === undefined) throw new Error("missing profile audit")
    const tags = await profileAudit.tag({
      action: "access.instruction_change",
      subjectHash: SUBJECT,
      beforeHash: null,
      afterHash: null,
    })
    expect(last?.detail_hash).toBe(
      payloadHash({ action: "access.instruction_change", ...tags })
    )
    const stored = JSON.stringify(rows)
    expect(stored).not.toContain(SUBJECT)
    const chain = await raw(controlSocket, "GET", "/audit/chain")
    expect(JSON.parse(chain.text)).toMatchObject({ ok: true })
  })

  it("refuses a clear-text field with 400 naming only the path, and audits the refusal", async () => {
    const refused = audit.record({
      ...created,
      // A record smuggled in beside the hashes.
      ...{ name: BODY_MARKER },
    })
    await expect(refused).rejects.toMatchObject({
      name: "GateRequestError",
      status: 400,
      code: "invalid_request",
      message: "the body is not an audit entry: $.name: unknown key",
    })
    expect(actions()).toEqual(["audit.request_refused.invalid_request"])
    expect(JSON.stringify(auditRows(s.db))).not.toContain(BODY_MARKER)
  })

  it.each([
    [
      "an uppercase hash",
      { ...created, subjectHash: SUBJECT.toUpperCase() },
      "$.subjectHash: does not match pattern ^[0-9a-f]{64}$",
    ],
    [
      "a non-hex side",
      { ...created, afterHash: "z".repeat(64) },
      "$.afterHash: does not match pattern ^[0-9a-f]{64}$",
    ],
    [
      "a create with a before side",
      { ...created, beforeHash: BEFORE },
      "$.beforeHash: must be null",
    ],
    [
      "a delete with no before side",
      { ...created, action: "entity.delete", afterHash: null },
      "$.beforeHash: must be a hash",
    ],
    [
      "an unassign with an after side",
      { ...created, action: "account.unassign", beforeHash: BEFORE },
      "$.afterHash: must be null",
    ],
    [
      "an assign with no after side",
      { ...created, action: "account.assign", afterHash: null },
      "$.afterHash: must be a hash",
    ],
    [
      "an obligation change with no before side",
      { ...created, action: "obligation.done" },
      "$.beforeHash: must be a hash",
    ],
    [
      "an obligation change with no after side",
      {
        ...created,
        action: "obligation.reopen",
        beforeHash: BEFORE,
        afterHash: null,
      },
      "$.afterHash: must be a hash",
    ],
    [
      "an access event with a before side",
      {
        ...created,
        action: "access.document_open",
        beforeHash: BEFORE,
        afterHash: null,
      },
      "$.beforeHash: must be null",
    ],
    [
      "an access event with an after side",
      {
        ...created,
        action: "access.inference_use",
        beforeHash: null,
        afterHash: AFTER,
      },
      "$.afterHash: must be null",
    ],
    [
      "an intent kind as the action",
      { ...created, action: "email.send" },
      '$.action: must be one of "entity.create", "entity.update", "entity.delete", "account.assign", "account.unassign", "obligation.done", "obligation.resolve", "obligation.reopen", "defaultEntity", "access.document_open", "access.inference_use", "access.content_copy", "access.instruction_change"',
    ],
  ])(
    "refuses %s with 400 and writes no profile row",
    async (_name, body, error) => {
      const reply = await raw(
        dataSocket,
        "POST",
        "/audit",
        JSON.stringify(body)
      )
      expect(reply.status).toBe(400)
      expect(JSON.parse(reply.text)).toEqual({
        code: "invalid_request",
        message: `the body is not an audit entry: ${error}`,
      })
      expect(actions()).toEqual(["audit.request_refused.invalid_request"])
    }
  )

  it("accepts an assign that replaces an earlier assignment or adds a first one", async () => {
    await audit.record({ ...created, action: "account.assign" })
    await audit.record({
      ...created,
      action: "account.assign",
      beforeHash: BEFORE,
    })
    expect(actions()).toEqual([
      "audit.profile.account.assign",
      "audit.profile.account.assign",
    ])
  })

  it("refuses malformed JSON with 400 without echoing the body, and audits it", async () => {
    const reply = await raw(dataSocket, "POST", "/audit", `{"${BODY_MARKER}"`)
    expect(reply.status).toBe(400)
    expect(reply.text).not.toContain(BODY_MARKER)
    expect(actions()).toEqual(["audit.request_refused.malformed_json"])
  })

  it("refuses a body over 1 MiB with 413, audits it and keeps serving", async () => {
    const big = Buffer.alloc(MAX_BODY_BYTES + 1, "a")
    const reply = await raw(dataSocket, "POST", "/audit", big)
    expect(reply.status).toBe(413)
    expect(actions()).toEqual(["audit.request_refused.too_large"])
    expect(await audit.record(created)).toMatchObject({
      seq: expect.any(Number) as unknown,
    })
  })

  it("is served for POST only", async () => {
    const before = dump(s.db)
    for (const method of ["GET", "PUT", "DELETE"]) {
      const reply = await raw(
        dataSocket,
        method,
        "/audit",
        method === "GET" ? undefined : JSON.stringify(created)
      )
      expect([method, reply.status]).toEqual([method, 404])
    }
    expect((await raw(dataSocket, "POST", "/audit/chain", "{}")).status).toBe(
      404
    )
    expect(dump(s.db)).toBe(before)
  })
})

describe("the read routes", () => {
  it("returns the safe connector health projection", async () => {
    s.db
      .prepare(
        `UPDATE connectors SET health = 'degraded', consecutive_failures = 2,
         next_attempt_at = ?, last_error = 'timeout' WHERE name = 'mail'`
      )
      .run("2026-10-25T12:00:00.000Z")
    expect(await client.getConnectorHealth()).toContainEqual({
      name: "mail",
      health: "degraded",
      consecutiveFailures: 2,
      nextAttemptAt: "2026-10-25T12:00:00.000Z",
      lastError: "timeout",
    })
  })

  it("return the same data as the gate's own functions", async () => {
    const pending = await client.propose(proposal)
    await client.propose({
      intent: sample("email.archive"),
      origin: "reactive",
    })
    expect(await client.listPending()).toEqual(pendingIntents(s.db))
    expect((await client.listPending()).map((p) => p.id)).toEqual([pending.id])
    expect(await client.history(pending.id)).toEqual(
      intentHistory(s.db, pending.id)
    )
    expect((await client.history(pending.id)).map((e) => e.to)).toEqual([
      "proposed",
      "pending",
    ])
    expect(await client.status(pending.id)).toEqual({
      id: pending.id,
      kind: "email.send",
      tier: "approval",
      state: "pending",
      edited_from: null,
      discarded: false,
    })
  })

  it("show edited_from for an edited intent", async () => {
    const original = await client.propose(proposal)
    const edited = await client.propose(proposal)
    s.db
      .prepare("UPDATE intents SET edited_from = ? WHERE id = ?")
      .run(original.id, edited.id)
    expect((await client.status(edited.id)).edited_from).toBe(original.id)
  })

  it("answer 404 for an unknown intent", async () => {
    await expect(client.status("nope")).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    })
    await expect(client.history("nope")).rejects.toBeInstanceOf(
      GateRequestError
    )
  })

  it("carry no payload body, signature or nonce", async () => {
    const { id } = await client.propose(proposal)
    const texts = await Promise.all(
      [
        `/intents/${id}`,
        `/intents/${id}/history`,
        "/intents?state=pending",
      ].map(async (path) => (await raw(dataSocket, "GET", path)).text)
    )
    for (const text of texts) {
      for (const field of ["payload_json", "signature", "nonce", BODY_MARKER]) {
        expect(text).not.toContain(field)
      }
    }
  })
})

describe("everything else on the data-plane listener", () => {
  it("isolation: every write-ish or control route answers 404 and leaves the control database unchanged", async () => {
    const { id } = await client.propose(proposal)
    const before = dump(s.db)
    const requests: [string, string][] = [
      ["POST", "/approvals"],
      ["GET", "/audit"],
      ["GET", "/audit/chain"],
      ["POST", "/enrolment-codes"],
      ["GET", "/passkeys"],
      ["POST", "/passkeys/revoke"],
      ["POST", "/connector-health"],
      ["PUT", "/connector-health"],
      ["DELETE", "/connector-health"],
      ["PUT", `/intents/${id}`],
      ["DELETE", `/intents/${id}`],
      ["POST", `/intents/${id}`],
      ["GET", "/intents"],
      ["GET", "/intents?state=approved"],
      ["GET", "/intents?state=pending&limit=1"],
      ["GET", `/intents/${id}/payload`],
      // Control-listener writes added after #42 (connector connect, file roots): never on the data plane.
      ["POST", "/connectors/mail/connected"],
      ["POST", "/file-roots/prepare"],
      ["POST", "/file-roots/complete"],
      // The owner's choices about an altered change (ADR 0024): the phone listener's only.
      ["GET", `/executions/${id}/altered`],
      ["POST", `/executions/${id}/altered/resend`],
      ["POST", `/executions/${id}/altered/discard`],
      ["GET", `/intents/${id}/altered`],
      ["GET", "/"],
    ]
    for (const [method, path] of requests) {
      const reply = await raw(
        dataSocket,
        method,
        path,
        method === "GET" ? undefined : "{}"
      )
      expect([method, path, reply.status]).toEqual([method, path, 404])
    }
    expect(dump(s.db)).toBe(before)
  })
})

describe("asking an AI outside eido", () => {
  const question: GateOutsideRequest = {
    party: "openai",
    question: "What does the survey cost?",
    today: "2030-01-09",
    items: [
      {
        tag: "M1",
        area: "email",
        id: "message-1",
        addresses: ["dana@yard.example"],
        matches: { topics: [], unjudged: [] },
        sensitive: false,
        names: ["Dana"],
        text: "Dana says 900.",
        length: 14,
      },
    ],
  }

  it("serves core the rules, the providers and the call, and the control listener none of them", async () => {
    signedAccess(s.db, {
      lines: [
        { party: "openai", thing: "area:email", see: 100, hide: ["people"] },
      ],
    })
    s.db.exec("INSERT INTO outside_models VALUES ('openai', 'example-model')")
    const sent: string[] = []
    const outside = createOutsideInference({
      db: s.db,
      vendorKey: () => Promise.resolve("fake-vendor-key-0003"),
      sensitivity: () => s.policy.sensitivity,
      log: silent,
      fetch: (_url, init) => {
        const body = typeof init?.body === "string" ? init.body : ""
        sent.push(body)
        // The first one is the example in the instructions.
        const name = body.match(/PERSON_[A-Z]{6}/g)?.at(-1) ?? ""
        return Promise.resolve(
          Response.json({
            choices: [{ message: { content: `${name} says 900 [M1].` } }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          })
        )
      },
    })
    const socket = socketAddress(dir, "outside.sock")
    await serve(
      dataPlaneHandler(() => ({
        ...runningGate(),
        outside,
        policy: {
          ...s.policy,
          sensitivity: {
            ...s.policy.sensitivity,
            patterns: { berth: "berth [A-Z]\\d+" },
          },
        },
      })),
      socket
    )
    const inference = createInferenceClient({ socketPath: socket })
    const rules = await inference.rules()
    expect(rules.layers[0]?.lines).toHaveLength(1)
    expect(rules.terms).not.toEqual([])
    expect(rules.patterns).toEqual(["berth [A-Z]\\d+"])
    expect((await inference.capabilities()).providers).toContainEqual({
      vendor: "openai",
      key: false,
      model: "example-model",
    })
    const reply = await inference.outside(question)
    expect(sent).toHaveLength(1)
    expect(sent[0]).not.toContain("Dana")
    expect(
      putBack(reply.status === "answered" ? reply.text : "", reply.standIns)
    ).toBe("Dana says 900 [M1].")
    await expect(
      inference.outside({ ...question, party: "gemini" })
    ).rejects.toMatchObject({ code: "remote_refused", reason: "not_open" })
    for (const path of ["/access/rules", "/inference/capabilities"])
      expect((await raw(controlSocket, "GET", path)).status).toBe(404)
    expect(
      (await raw(controlSocket, "POST", "/inference/outside")).status
    ).toBe(404)
  })

  it("invariant: a question the owner stops on the way never leaves", async () => {
    signedAccess(s.db, {
      edition: 2,
      lines: [{ party: "openai", thing: "area:email", see: 100, hide: [] }],
    })
    s.db.exec("INSERT INTO outside_models VALUES ('openai', 'example-model')")
    const stop = new AbortController()
    let sent = 0
    const dropped = new Promise<void>((resolve) =>
      stop.signal.addEventListener("abort", () => setTimeout(resolve, 100))
    )
    const outside = createOutsideInference({
      db: s.db,
      vendorKey: async () => {
        stop.abort()
        // The key comes only once the connection is long closed.
        await dropped
        return "fake-vendor-key-0003"
      },
      sensitivity: () => s.policy.sensitivity,
      log: silent,
      fetch: () => {
        sent++
        return Promise.resolve(Response.json({}))
      },
    })
    const socket = socketAddress(dir, "stopped.sock")
    await serve(
      dataPlaneHandler(() => ({ ...runningGate(), outside })),
      socket
    )
    await expect(
      createInferenceClient({ socketPath: socket }).outside(question, {
        signal: stop.signal,
      })
    ).rejects.toThrow()
    await vi.waitFor(() =>
      expect(
        s.db
          .prepare("SELECT outcome FROM inference_remote_calls")
          .all()
          .map((row) => row["outcome"])
      ).toEqual(["refused:stopped"])
    )
    await dropped
    expect(sent).toBe(0)
  })

  it("answers 503 while the gate has nothing to ask with", async () => {
    await expect(
      createInferenceClient({ socketPath: dataSocket }).outside(question)
    ).rejects.toMatchObject({ status: 503 })
  })
})

describe("the control listener", () => {
  it("checks the audit chain, which the data-plane listener does not serve", async () => {
    await client.propose(proposal)
    const reply = await raw(controlSocket, "GET", "/audit/chain")
    expect(JSON.parse(reply.text)).toEqual({
      ok: true,
      rows: auditRows(s.db).length,
    })
    const pending = await raw(controlSocket, "GET", "/intents?state=pending")
    expect(pending.status).toBe(200)
    const health = await raw(controlSocket, "GET", "/connector-health")
    expect(health.status).toBe(200)
    expect(JSON.parse(health.text)).toEqual({
      connectors: getConnectorHealth(s.db),
    })
    expect((await raw(controlSocket, "POST", "/intents", "{}")).status).toBe(
      404
    )
  })

  it("issues an enrolment code, which only the control listener serves", async () => {
    const issued = await createEnrolmentClient({
      socketPath: controlSocket,
    }).issueCode()
    expect(issued.code).toMatch(
      /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/
    )
    expect(Date.parse(issued.expiresAt) - Date.now()).toBeGreaterThan(
      9 * 60 * 1000
    )
    expect(actions().slice(-1)).toEqual(["enrolment_code.issued"])
    const rows = s.db.prepare("SELECT used_at FROM enrolment_codes").all()
    expect(rows).toEqual([{ used_at: null }])
  })

  it("lists and revokes passkeys by fingerprint, which only the control listener serves", async () => {
    s.db
      .prepare(
        "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES ('Y3JlZC1vbmU', 'AA', 0, '2026-10-01T00:00:00.000Z')"
      )
      .run()
    // SHA-256 of the UTF-8 credential id "Y3JlZC1vbmU", lowercase hex.
    const fingerprint = createHash("sha256").update("Y3JlZC1vbmU").digest("hex")
    const admin = createPasskeyAdminClient({ socketPath: controlSocket })
    expect(await admin.list()).toEqual({
      passkeys: [
        {
          fingerprint,
          createdAt: "2026-10-01T00:00:00.000Z",
          revokedAt: null,
          current: false,
          kind: "passkey",
        },
      ],
    })
    const revoked = await admin.revoke(fingerprint)
    expect(revoked.passkeys[0]?.revokedAt).toEqual(expect.any(String))
    expect(actions().slice(-1)).toEqual(["credential.revoked"])
    await expect(admin.revoke(fingerprint)).rejects.toMatchObject({
      status: 409,
      code: "already_decided",
    })
    await expect(admin.revoke("0".repeat(64))).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    })
  })

  it.each([
    ["not JSON", "{", "the body is not valid JSON"],
    ["without a fingerprint", "{}", "the body must name a fingerprint"],
    [
      "a short fingerprint",
      JSON.stringify({ fingerprint: "abcd1234" }),
      "the body must name a fingerprint",
    ],
  ])("refuses a revoke body that is %s", async (_name, body, message) => {
    const reply = await raw(controlSocket, "POST", "/passkeys/revoke", body)
    expect(reply.status).toBe(400)
    expect(JSON.parse(reply.text)).toEqual({ code: "invalid_request", message })
  })

  it("refuses a revoke body over 1 MiB", async () => {
    const big = "a".repeat(MAX_BODY_BYTES + 1)
    const reply = await raw(controlSocket, "POST", "/passkeys/revoke", big)
    expect(reply.status).toBe(413)
    expect(JSON.parse(reply.text)).toEqual({
      code: "invalid_request",
      message: "the body is over 1 MiB",
    })
  })

  it("does not take audit entries: POST /audit is a data-plane route only", async () => {
    const before = dump(s.db)
    const reply = await raw(
      controlSocket,
      "POST",
      "/audit",
      JSON.stringify(created)
    )
    expect(reply.status).toBe(404)
    expect(dump(s.db)).toBe(before)
  })
})

describe("the server wrapper", () => {
  it("answers 500 when a handler throws and keeps serving", async () => {
    const path = socketAddress(dir, "broken.sock")
    let calls = 0
    await serve(() => {
      calls++
      if (calls === 1) throw new Error(BODY_MARKER)
      return { status: 200, body: { ok: true } }
    }, path)
    const first = await raw(path, "GET", "/")
    expect(first.status).toBe(500)
    expect(first.text).not.toContain(BODY_MARKER)
    expect((await raw(path, "GET", "/")).status).toBe(200)
  })

  it("replaces a stale socket file and applies the socket mode", async () => {
    const path = socketAddress(dir, "again.sock")
    const first = await serve(() => ({ status: 200, body: {} }), path)
    first.close()
    first.unref()
    await serve(() => ({ status: 204, body: {} }), path)
    expect((await raw(path, "GET", "/")).status).toBe(204)
  })

  it("listens on and answers at the platform's socket address, a named pipe on Windows", async () => {
    const address = socketAddress(dir, "addr.sock")
    const server = await serve(
      () => ({ status: 200, body: { ok: true } }),
      address
    )
    expect(server.address()).toBe(address)
    expect(await raw(address, "GET", "/")).toMatchObject({ status: 200 })
  })

  it("leaves a path that is not a socket alone", async () => {
    const path = join(dir, "file.sock")
    writeFileSync(path, "")
    const server = createGateServer("test", () => NOT_A_REPLY, silent)
    await expect(listen(server, path, 0o600)).rejects.toThrow()
  })

  it("does not unlink on Windows, where sockets are named pipes", async () => {
    const path = socketAddress(dir, "pipe.sock")
    const first = await serve(() => ({ status: 200, body: {} }), path)
    expect(first.listening).toBe(true)
    const second = createGateServer("test", () => NOT_A_REPLY, silent)
    await expect(listen(second, path, 0o600, "win32")).rejects.toThrow(
      "EADDRINUSE"
    )
  })

  it("passes through an error other than a missing file", async () => {
    // A NUL byte fails lstat on every platform with an error that is not ENOENT.
    const server = createGateServer("test", () => NOT_A_REPLY, silent)
    await expect(
      listen(server, join(dir, "bad\0.sock"), 0o600, "linux")
    ).rejects.toThrow("null bytes")
  })
})

const NOT_A_REPLY = { status: 200, body: {} }

describe("core's health report", () => {
  it("reaches the gate, and says so when the gate refuses it", async () => {
    const health = createHealthClient({ socketPath: dataSocket })
    const facts = [{ check: "gmail.sync", code: "failing" }]
    await health.report(facts)
    expect(coreFacts.read()).toEqual(facts)
    await expect(
      health.report([{ check: "vault.checkpoint", code: "verified" }])
    ).rejects.toMatchObject({ status: 403 })
    expect(coreFacts.read()).toEqual(facts)
  })
})

describe("the client", () => {
  it("rejects every call with GateUnavailableError when no gate listens, within 2 s", async () => {
    const offline = createIntentClient({
      socketPath: socketAddress(dir, "none.sock"),
    })
    const started = Date.now()
    const calls = [
      offline.propose(proposal),
      offline.status("i-1"),
      offline.history("i-1"),
      offline.listPending(),
      createAuditClient({ socketPath: socketAddress(dir, "none.sock") }).record(
        {
          action: "entity.delete",
          subjectHash: "ab".repeat(32),
          beforeHash: "cd".repeat(32),
          afterHash: null,
        }
      ),
    ]
    for (const call of calls) {
      await expect(call).rejects.toBeInstanceOf(GateUnavailableError)
    }
    expect(Date.now() - started).toBeLessThan(2000)
    expect(actions()).toEqual([])
  })

  it("gives up on a gate that does not answer", async () => {
    const path = socketAddress(dir, "hung.sock")
    const hung = createServer(() => undefined)
    servers.push(hung)
    await listen(hung, path, 0o600)
    const slow = createIntentClient({ socketPath: path, timeoutMs: 100 })
    await expect(slow.listPending()).rejects.toThrow(
      "the gate is not reachable"
    )
    hung.closeAllConnections()
  })

  async function answering(
    status: number,
    body: string
  ): Promise<IntentClient> {
    const path = socketAddress(dir, `answer-${status}.sock`)
    const server = createServer((_req, res) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(body)
    })
    servers.push(server)
    await listen(server, path, 0o600)
    return createIntentClient({ socketPath: path })
  }

  it("refuses a success body outside the contract", async () => {
    const odd = await answering(200, JSON.stringify({ intents: [{ id: 1 }] }))
    await expect(odd.listPending()).rejects.toMatchObject({
      code: "bad_response",
      message: "the gate's response is not a GatePendingIntentList",
    })
  })

  it("refuses an error body outside the contract and a body that is not JSON", async () => {
    const odd = await answering(500, "oops")
    await expect(odd.status("i-1")).rejects.toMatchObject({
      status: 500,
      code: "bad_response",
    })
  })

  it("refuses an audit answer outside the contract", async () => {
    await answering(201, JSON.stringify({ seq: 0 }))
    const odd = createAuditClient({
      socketPath: socketAddress(dir, "answer-201.sock"),
    })
    await expect(odd.record(created)).rejects.toMatchObject({
      code: "bad_response",
      message: "the gate's response is not a GateAuditRecordResult",
    })
  })

  it("refuses a 422 that is not a proposal refusal", async () => {
    const odd = await answering(422, JSON.stringify({ code: "x" }))
    await expect(odd.propose(proposal)).rejects.toMatchObject({
      code: "bad_response",
      message: "the gate's response is not a GateProposeRefusal",
    })
  })
})

// The arguments only a gate-made Things restore carries (ADR 0019 decision 4).
describe("POST /intents with a restore-only argument", () => {
  const id = "Ab3dEf6HjKm9PqRs2TuVwX"
  it.each([
    [
      "expected state on an update",
      { kind: "things.update_todo", args: { id, expected: "x" } },
    ],
    [
      "status on a completion",
      { kind: "things.complete_todo", args: { id, status: "open" } },
    ],
    [
      "placement on a schedule",
      {
        kind: "things.schedule_todo",
        args: { id, when: "today", placement: "inbox" },
      },
    ],
    [
      "a whole restore",
      {
        op: "things.restore",
        for: "things.complete_todo",
        id,
        expected: "x",
        status: "open",
      },
    ],
  ])("refuses %s as an invalid payload", async (_name, intent) => {
    const reply = await raw(
      dataSocket,
      "POST",
      "/intents",
      JSON.stringify({ intent, origin: "reactive" })
    )
    expect(reply.status).toBe(422)
    expect(JSON.parse(reply.text)).toMatchObject({ code: "invalid_payload" })
  })
})
