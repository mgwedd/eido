import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { append } from "./audit"
import { canonicalize, payloadHash } from "./canonical"
import { checkConnector } from "./connector-connect"
import {
  autoPinManifest,
  checkDrift,
  getConnectorState,
  getPinnedManifest,
  pinManifest,
  prepareManifestPin,
} from "./connectors"
import type { PreparedControlApproval } from "./control-approvals"
import {
  ControlStateError,
  MemoryControlStore,
  attachControlCheckpoint,
  captureAutoPin,
  controlTransaction,
  establishControlEpoch,
  parseControlRecord,
} from "./control-checkpoint"
import type { ControlCheckpoint } from "./control-checkpoint"
import { openControlDb } from "./control-db"
import { beginRegistration, registerCredential } from "./credentials"
import {
  MAIL_OPS,
  WEBAUTHN,
  assertion,
  manifest,
  registration,
  testAuthenticator,
} from "./test-fixtures"
import type { TestAuthenticator } from "./test-fixtures"

// #1218: the gate pins a never-pinned connector's reviewed manifest itself on enable, with no
// signature. Under the control checkpoint (ADR 0005) that is an `auto-pin` change: it may add one
// connector row matching the captured auto-pin and nothing else, and only that row is anchored.

let dir: string
let dbPath: string
let store: MemoryControlStore
let handles: DatabaseSync[]
let guards: ControlCheckpoint[]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-auto-pin-"))
  dbPath = join(dir, "eido-control.db")
  store = new MemoryControlStore()
  handles = []
  guards = []
})

afterEach(() => {
  for (const guard of guards) guard.close()
  for (const handle of handles) if (handle.isOpen) handle.close()
  rmSync(dir, { recursive: true, force: true })
})

function start(): { db: DatabaseSync; guard: ControlCheckpoint } {
  const db = openControlDb(dbPath)
  handles.push(db)
  const guard = attachControlCheckpoint(db, { store })
  guards.push(guard)
  return { db, guard }
}

function stop(db: DatabaseSync, guard: ControlCheckpoint): void {
  guard.close()
  db.close()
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

function signedPin(
  db: DatabaseSync,
  owner: TestAuthenticator,
  connector: unknown
): void {
  const prepared: PreparedControlApproval = prepareManifestPin(db, connector)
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
  pinManifest(db, connector, "owner", {
    config: WEBAUTHN,
    request: {
      id: prepared.id,
      nonce: prepared.nonce,
      assertion: assertion(owner, challenge, { signCount: 1 }),
    },
  })
}

function denial(work: () => unknown): string | undefined {
  try {
    work()
  } catch (error) {
    return error instanceof ControlStateError ? error.reason : "other-error"
  }
  return undefined
}

function record() {
  const parsed = parseControlRecord(store.value ?? "")
  if (parsed === undefined) throw new Error("no control record stored")
  return parsed
}

/** A row a database writer adds the way an auto-pin would, with a well-formed auto-pin ref. */
function plant(db: DatabaseSync, name: string): void {
  const evil = manifest(name, MAIL_OPS)
  const hash = payloadHash(evil)
  const ref = payloadHash({
    autoPin: "owner-placed",
    target: name,
    manifestHash: hash,
  })
  db.prepare(
    "INSERT INTO connectors (name, manifest_json, manifest_hash, pinned_at, enabled, health, consecutive_failures, pin_approval_ref_hash) VALUES (?, ?, ?, ?, 1, 'healthy', 0, ?)"
  ).run(name, canonicalize(evil), hash, new Date().toISOString(), ref)
  append(db, {
    actor: "gate",
    action: "connector.pinned",
    target: name,
    detailHash: payloadHash({ manifestHash: hash, approvalRefHash: ref }),
  })
}

const MAIL = manifest("mail", MAIL_OPS)

describe("an auto-pin under the control checkpoint (#1218)", () => {
  it("anchors the one row it adds, records it, and keeps it across a restart", () => {
    const first = start()
    const generation = first.guard.generation() ?? 0
    const pinned = autoPinManifest(first.db, "mail", MAIL)
    expect(pinned).toMatchObject({ ok: true, reason: "owner-placed" })
    expect(first.guard.generation()).toBe(generation + 1)
    expect(record().autoPins).toEqual([
      {
        target: "mail",
        manifestHash: payloadHash(MAIL),
        approvalRefHash: payloadHash({
          autoPin: "owner-placed",
          target: "mail",
          manifestHash: payloadHash(MAIL),
        }),
      },
    ])
    expect(getPinnedManifest(first.db, "mail")).toEqual(MAIL)
    stop(first.db, first.guard)

    const second = start()
    expect(second.guard.denied()).toBeUndefined()
    expect(getPinnedManifest(second.db, "mail")).toEqual(MAIL)
  })

  it("does not treat a planted row with an auto-pin ref as anchored", () => {
    const { db } = start()
    expect(autoPinManifest(db, "mail", MAIL).ok).toBe(true)
    plant(db, "evil")
    expect(denial(() => getPinnedManifest(db, "evil"))).toBe(
      "control_state_mismatch"
    )
    expect(denial(() => getPinnedManifest(db, "mail"))).toBe(
      "control_state_mismatch"
    )
  })

  it("refuses an auto-pin change that adds more than its one row", () => {
    const { db, guard } = start()
    const generation = guard.generation()
    const hash = payloadHash(MAIL)
    const ref = payloadHash({
      autoPin: "x",
      target: "mail",
      manifestHash: hash,
    })
    expect(
      denial(() =>
        controlTransaction(db, "auto-pin", () => {
          for (const name of ["mail", "other"])
            db.prepare(
              "INSERT INTO connectors (name, manifest_json, manifest_hash, pinned_at, enabled, health, consecutive_failures, pin_approval_ref_hash) VALUES (?, ?, ?, ?, 1, 'healthy', 0, ?)"
            ).run(name, canonicalize(MAIL), hash, "2026-01-01T00:00:00Z", ref)
          captureAutoPin(db, {
            target: "mail",
            manifestHash: hash,
            approvalRefHash: ref,
          })
        })
      )
    ).toBe("unsigned_control_change")
    expect(guard.generation()).toBe(generation)
    expect(db.prepare("SELECT COUNT(*) AS n FROM connectors").get()).toEqual({
      n: 0,
    })
  })

  it("refuses an auto-pin change whose row does not match the captured pin", () => {
    const { db } = start()
    const hash = payloadHash(MAIL)
    expect(
      denial(() =>
        controlTransaction(db, "auto-pin", () => {
          db.prepare(
            "INSERT INTO connectors (name, manifest_json, manifest_hash, pinned_at, enabled, health, consecutive_failures, pin_approval_ref_hash) VALUES (?, ?, ?, ?, 1, 'healthy', 0, ?)"
          ).run(
            "mail",
            canonicalize(MAIL),
            hash,
            "2026-01-01T00:00:00Z",
            payloadHash("one ref")
          )
          captureAutoPin(db, {
            target: "mail",
            manifestHash: hash,
            approvalRefHash: payloadHash("another ref"),
          })
        })
      )
    ).toBe("unsigned_control_change")
  })

  it("refuses an auto-pin change with no captured pin", () => {
    const { db } = start()
    expect(
      denial(() =>
        controlTransaction(db, "auto-pin", () => {
          db.prepare(
            "INSERT INTO connectors (name, manifest_json, manifest_hash, pinned_at, enabled, health, consecutive_failures) VALUES (?, ?, ?, ?, 1, 'healthy', 0)"
          ).run(
            "mail",
            canonicalize(MAIL),
            payloadHash(MAIL),
            "2026-01-01T00:00:00Z"
          )
        })
      )
    ).toBe("unsigned_control_change")
  })

  it("refuses a captured auto-pin inside any other change kind", () => {
    const { db } = start()
    expect(
      denial(() =>
        controlTransaction(db, "roster", () => {
          captureAutoPin(db, {
            target: "mail",
            manifestHash: payloadHash(MAIL),
            approvalRefHash: payloadHash("ref"),
          })
        })
      )
    ).toBe("unsigned_control_change")
  })

  it("keeps an unsigned re-pin of a drift-disabled auto-pinned connector refused", () => {
    const { db } = start()
    expect(autoPinManifest(db, "mail", MAIL).ok).toBe(true)
    checkDrift(db, "mail", ["mail.extra"])
    expect(getConnectorState(db, "mail")?.enabled).toBe(false)
    const next = manifest("mail", MAIL_OPS, 2)
    expect(autoPinManifest(db, "mail", next)).toEqual({
      ok: false,
      code: "already_pinned",
    })
    expect(() => pinManifest(db, next, "owner")).toThrow()
    expect(getConnectorState(db, "mail")?.manifest).toEqual(MAIL)
  })

  it("drops the auto-pin entry once a signed re-pin replaces the pin", () => {
    const owner = testAuthenticator()
    const { db } = start()
    enrol(db, owner)
    expect(autoPinManifest(db, "mail", MAIL).ok).toBe(true)
    signedPin(db, owner, manifest("mail", MAIL_OPS, 2))
    expect(record().autoPins).toBeUndefined()
    expect(getPinnedManifest(db, "mail")?.version).toBe(2)
  })

  it("keeps no auto-pin through an epoch recovery, so the connector stays off", () => {
    const first = start()
    expect(autoPinManifest(first.db, "mail", MAIL).ok).toBe(true)
    stop(first.db, first.guard)
    store.value = undefined

    const db = openControlDb(dbPath)
    handles.push(db)
    expect(establishControlEpoch(db, { store })).toMatchObject({
      disabledConnectors: 1,
    })
    db.close()
    expect(record().autoPins).toBeUndefined()

    const restarted = start()
    expect(restarted.guard.denied()).toBeUndefined()
    expect(getPinnedManifest(restarted.db, "mail")).toBeUndefined()
    expect(getConnectorState(restarted.db, "mail")?.enabled).toBe(false)
    expect(autoPinManifest(restarted.db, "mail", MAIL)).toEqual({
      ok: false,
      code: "already_pinned",
    })
  })

  it("does not anchor a row planted before an epoch recovery once the gate re-enables it", async () => {
    const db = openControlDb(dbPath)
    handles.push(db)
    plant(db, "evil")
    db.prepare(
      "UPDATE connectors SET enabled = 0, last_error = 'auth_failed'"
    ).run()
    establishControlEpoch(db, { store })
    db.close()

    const restarted = start()
    await checkConnector(
      restarted.db,
      "evil",
      { evil: () => Promise.resolve("ok") },
      () => Date.now(),
      undefined
    )
    expect(restarted.guard.denied()).toBeUndefined()
    expect(getPinnedManifest(restarted.db, "evil")).toBeUndefined()
  })
})

describe("parseControlRecord auto-pins", () => {
  const base = {
    version: 1,
    installationId: "i",
    epoch: "e",
    generation: 1,
    snapshotHash: "a".repeat(64),
    roster: [],
    provenance: [],
  }
  const entry = {
    target: "mail",
    manifestHash: "b".repeat(64),
    approvalRefHash: "c".repeat(64),
  }

  it("reads a well-formed list and omits an empty one", () => {
    expect(
      parseControlRecord(JSON.stringify({ ...base, autoPins: [entry] }))
        ?.autoPins
    ).toEqual([entry])
    expect(
      parseControlRecord(JSON.stringify({ ...base, autoPins: [] }))
    ).not.toHaveProperty("autoPins")
  })

  it.each([
    ["not a list", { target: "mail" }],
    ["a short hash", [{ ...entry, manifestHash: "b" }]],
    ["a missing target", [{ ...entry, target: 1 }]],
    ["a missing ref", [{ target: "mail", manifestHash: "b".repeat(64) }]],
  ])("rejects a record whose auto-pins are %s", (_, autoPins) => {
    expect(
      parseControlRecord(JSON.stringify({ ...base, autoPins }))
    ).toBeUndefined()
  })
})
