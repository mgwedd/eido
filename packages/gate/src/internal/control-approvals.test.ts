import type { DatabaseSync } from "node:sqlite"
import type { GateAccessValue } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { accessHash, accessLayers, accessTable } from "./access/layers"
import { verifyChain } from "./audit"
import { payloadHash } from "./canonical"
import {
  getPinnedManifest,
  pinManifest,
  prepareManifestPin,
} from "./connectors"
import { openControlDb } from "./control-db"
import { kindTier } from "./policy"
import {
  MAIL_OPS,
  WEBAUTHN,
  auditRows,
  controlAuthorization,
  manifest,
  setup,
  preparePolicyChange,
} from "./test-fixtures"

/** Rules under which eido asks before it does anything with one thing. */
const asks = (db: DatabaseSync, thing: string): GateAccessValue => ({
  rules: {
    edition: 1,
    dial: 0,
    groups: [],
    lines: [{ party: "eido", thing, act: 1 }],
  },
  replaces: accessHash(accessLayers(db)),
})

describe("signed control changes", () => {
  it("refuses an unsigned pin without enabling, storing, or auditing the manifest", () => {
    const db = openControlDb(":memory:")
    const mail = manifest("mail", MAIL_OPS)
    expect(() => pinManifest(db, mail, "owner")).toThrow(
      "control approval refused"
    )
    expect(getPinnedManifest(db, "mail")).toBeUndefined()
    expect(auditRows(db)).toEqual([])
    db.close()
  })

  it("binds the signature to the exact manifest and consumes it once", () => {
    const db = openControlDb(":memory:")
    const mail = manifest("mail", MAIL_OPS)
    const prepared = prepareManifestPin(db, mail)
    const authorization = controlAuthorization(db, prepared)
    const changed = { ...mail, description: "Different reviewed content" }
    expect(() => pinManifest(db, changed, "owner", authorization)).toThrow(
      "control approval refused"
    )
    expect(getPinnedManifest(db, "mail")).toBeUndefined()
    expect(auditRows(db)).toEqual([])
    pinManifest(db, mail, "owner", authorization)
    const before = auditRows(db)
    expect(() => pinManifest(db, mail, "owner", authorization)).toThrow(
      "control approval refused"
    )
    expect(auditRows(db)).toEqual(before)
    const ref = db
      .prepare(
        "SELECT pin_approval_ref_hash FROM connectors WHERE name = 'mail'"
      )
      .get()?.["pin_approval_ref_hash"]
    expect(typeof ref).toBe("string")
    expect(before[0]?.detail_hash).toBe(
      payloadHash({ manifestHash: prepared.payloadHash, approvalRefHash: ref })
    )
    expect(JSON.stringify(before)).not.toContain(mail.description)
    expect(verifyChain(db).ok).toBe(true)
    db.close()
  })

  it("refuses a policy assertion for a manifest pin and preserves the pin state", () => {
    const db = openControlDb(":memory:")
    const mail = manifest("mail", MAIL_OPS)
    const prepared = preparePolicyChange(db, { version: 1, tiers: {} })
    const authorization = controlAuthorization(db, prepared)
    expect(() => pinManifest(db, mail, "owner", authorization)).toThrow(
      "control approval refused"
    )
    expect(getPinnedManifest(db, "mail")).toBeUndefined()
    expect(auditRows(db)).toEqual([])
    db.close()
  })

  it("changes nothing for access rules nobody signed", () => {
    const s = setup()
    expect(() => accessTable.set(s.db, asks(s.db, "area:email"))).toThrow(
      "control approval refused"
    )
    expect(s.db.prepare("SELECT * FROM approved_access_rules").all()).toEqual(
      []
    )
    expect(kindTier(s.db, s.policy, "email.archive")).toEqual({ tier: "auto" })
    s.cleanup()
  })

  it("applies only the signed access rules and refuses replay or changed content", () => {
    const s = setup()
    const rules = asks(s.db, "area:email")
    const authorization = controlAuthorization(s.db, {
      ...accessTable.prepare(s.db, rules),
      purpose: "policy.set",
      target: "access-rules",
      payload: JSON.stringify(rules),
    })
    expect(() =>
      accessTable.set(s.db, asks(s.db, "area:docs"), authorization)
    ).toThrow("control approval refused")
    expect(s.db.prepare("SELECT * FROM approved_access_rules").all()).toEqual(
      []
    )
    accessTable.set(s.db, rules, authorization)
    expect(kindTier(s.db, s.policy, "email.archive")).toEqual({
      tier: "approval",
    })
    const before = auditRows(s.db)
    expect(() => accessTable.set(s.db, rules, authorization)).toThrow(
      "control approval refused"
    )
    expect(auditRows(s.db)).toEqual(before)
    expect(verifyChain(s.db).ok).toBe(true)
    s.cleanup()
  })

  it("refuses assertions signed for another relying party or origin", () => {
    const db = openControlDb(":memory:")
    const mail = manifest("mail", MAIL_OPS)
    const prepared = prepareManifestPin(db, mail)
    const authorization = controlAuthorization(db, prepared)
    expect(() =>
      pinManifest(db, mail, "owner", {
        ...authorization,
        config: { ...WEBAUTHN, rpId: "elsewhere.invalid" },
      })
    ).toThrow("control approval refused")
    expect(auditRows(db)).toEqual([])
    db.close()
  })
})
