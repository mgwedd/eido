import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { decide, isListed, MODEL_PARTIES } from "@eido/schemas"
import type { AccessArea, GateAccessLine, GateAccessRules } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { append } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import {
  ControlStateError,
  controlTransaction,
  establishControlEpoch,
} from "../control-checkpoint"
import { openControlDb } from "../control-db"
import { messagesAllowlist } from "../messages/allowlist"
import { storeNarrowing } from "../narrowing"
import { OpensAccess, OwnerTableInvalid, SettingStale } from "../owner-table"
import { auditRows, controlAuthorization } from "../test-fixtures"
import { guardedGate } from "./guarded.test-support"
import type { GuardedGate } from "./guarded.test-support"
import {
  accessHash,
  accessLayers,
  accessState,
  accessTable,
  closeAccess,
  partiesIn,
} from "./layers"
import {
  signedAssistantAccess,
  signedPermissions,
} from "./old-settings.test-support"

// What decides who can read the owner's mail, money and messages, against the three attackers it is
// built for: a stolen browser session with no passkey, someone who can write the database file but
// not the Keychain, and an old database put back over a newer one.

const line = (
  thing: string,
  rest: Partial<GateAccessLine> = {},
  party = "claude"
): GateAccessLine => ({ party, thing, ...rest })

const rules = (
  lines: GateAccessLine[],
  rest: Partial<GateAccessRules> = {}
): GateAccessRules => ({ edition: 1, dial: 0, groups: [], lines, ...rest })

const OPEN = rules([
  line("area:email", { see: 80, hide: ["numbers"], act: 1 }),
  line("area:texts", { see: 45, hide: [] }),
])
const LESS = rules([
  line("area:email", { see: 25, hide: ["numbers"], act: 0 }),
  line("area:texts", { see: 45, hide: [] }),
])

let gate: GuardedGate
beforeEach(() => {
  gate = guardedGate()
})
afterEach(() => {
  gate.cleanup()
})

const sees = (area: AccessArea, party = "claude", db = gate.db) => {
  const { see, act } = decide(accessLayers(db), { area, groups: [] }, party)
  return { see, act }
}
const replacing = (next: GateAccessRules) => ({
  rules: next,
  replaces: accessHash(accessLayers(gate.db)),
})
const close = (next: GateAccessRules) => closeAccess(gate.db, replacing(next))
const row = (table: string) =>
  gate.db.prepare(`SELECT * FROM ${table}`).get() ?? {}

describe("invariant: opening access takes the owner's passkey", () => {
  it("opens with a signature over the rules and what they replace", () => {
    gate.open(OPEN)
    expect(sees("email")).toEqual({ see: 80, act: 1 })
    expect(accessState(gate.db)).toMatchObject({ verified: true, chosen: true })
  })

  it.each([
    [
      "shows more",
      rules([line("area:email", { see: 81, hide: ["numbers"], act: 1 })]),
    ],
    ["hides less", rules([line("area:email", { see: 5, hide: [], act: 1 })])],
    [
      "lets it do more",
      rules([line("area:email", { see: 0, hide: [], act: 2 })]),
    ],
    ["turns the main dial up", { ...LESS, dial: 5 }],
    [
      "opens one company while the area closes",
      rules(
        [
          line("area:email", { see: 0, hide: [], act: 0 }),
          line("group:greenhouse", { see: 100, hide: [] }),
        ],
        {
          groups: [
            {
              id: "greenhouse",
              kind: "company",
              name: "Greenhouse",
              match: ["greenhouse.example"],
              about: "",
              areas: [],
            },
          ],
        }
      ),
    ],
    [
      "opens for a party nobody has heard of",
      rules([...LESS.lines, line("area:docs", { see: 5, hide: [] }, "other")]),
    ],
  ])("refuses to close to rules where one line %s", (_, next) => {
    gate.open(OPEN)
    const before = auditRows(gate.db).length
    expect(() => {
      close(next)
    }).toThrow(OpensAccess)
    expect(accessLayers(gate.db)).toEqual([OPEN])
    // The attempt is on record, once, and nothing else is.
    expect(auditRows(gate.db).slice(before)).toMatchObject([
      {
        actor: "owner",
        action: "access.open_refused",
        target: "access-rules",
      },
    ])
  })

  it("lets a stored layer that opens more through nowhere, even one the gate wrote itself", () => {
    gate.open(LESS)
    controlTransaction(gate.db, "narrowing", () => {
      storeNarrowing(gate.db, "access-rules", { ...OPEN, dial: 5 })
    })
    expect(accessState(gate.db).verified).toBe(true)
    expect(sees("email")).toEqual({ see: 25, act: 0 })
    expect(sees("docs")).toEqual({ see: 0, act: 0 })
  })

  it("refuses a signature made over rules that have since been replaced", () => {
    gate.open(OPEN)
    const value = replacing(rules([], { dial: 5 }))
    const prepared = accessTable.prepare(gate.db, value)
    close(LESS)
    expect(() =>
      accessTable.set(gate.db, value, {
        config: {
          rpId: "eido.example.invalid",
          origin: "https://eido.example.invalid",
        },
        request: gate.sign(prepared),
      })
    ).toThrow(SettingStale)
    // Nothing of the refused change is left, what the owner closed included.
    expect(accessLayers(gate.db)).toEqual([OPEN, LESS])
    expect(gate.denied()).toBeUndefined()
  })
})

describe("invariant: whose real name shows is the owner's signature too", () => {
  const dana = {
    id: "dana",
    kind: "person" as const,
    name: "Dana Whitlock",
    match: ["dana@yard.example", "dana@whitlock.example"],
    about: "",
    areas: [],
  }
  const shown = { ...dana, showName: true as const }
  const withDana = (group: GateAccessRules["groups"][number]) =>
    rules([...OPEN.lines, line("group:dana", { act: 0 })], { groups: [group] })
  const listed = (address: string) =>
    isListed(accessLayers(gate.db), { address })

  it("refuses to add a name with a tap, also while nothing is open", () => {
    gate.open(withDana(dana))
    expect(() => {
      close(withDana(shown))
    }).toThrow(OpensAccess)
    expect(() => {
      close(rules([], { groups: [shown] }))
    }).toThrow(OpensAccess)
    expect(listed("dana@yard.example")).toBe(false)
  })

  it("takes a name off with a tap, at once, and needs a signature to put it back", () => {
    gate.open(withDana(shown))
    expect(listed("dana@yard.example")).toBe(true)
    close(withDana(dana))
    expect(listed("dana@yard.example")).toBe(false)
    expect(sees("email")).toEqual({ see: 80, act: 1 })
    expect(() => {
      close(withDana(shown))
    }).toThrow(OpensAccess)
    gate.open(withDana(shown))
    expect(listed("dana@yard.example")).toBe(true)
  })

  it("takes one address, or the whole group, off with a tap", () => {
    const alone = (...groups: GateAccessRules["groups"]) =>
      rules(OPEN.lines, { groups })
    gate.open(alone(shown))
    close(alone({ ...shown, match: ["dana@yard.example"] }))
    expect(listed("dana@yard.example")).toBe(true)
    expect(listed("dana@whitlock.example")).toBe(false)
    close(alone())
    expect(listed("dana@yard.example")).toBe(false)
  })

  it("lets a stored layer that lists more through nowhere", () => {
    gate.open(withDana(dana))
    controlTransaction(gate.db, "narrowing", () => {
      storeNarrowing(gate.db, "access-rules", withDana(shown))
    })
    expect(accessState(gate.db).verified).toBe(true)
    expect(listed("dana@yard.example")).toBe(false)
  })
})

describe("invariant: closing never takes a passkey", () => {
  it("closes what was signed, and closes further", () => {
    gate.open(OPEN)
    close(LESS)
    expect(sees("email")).toEqual({ see: 25, act: 0 })
    close(rules([]))
    expect(sees("texts")).toEqual({ see: 0, act: 0 })
    expect(
      auditRows(gate.db)
        .filter((entry) => entry.action === "access.narrowed")
        .map((entry) => [entry.actor, entry.target])
    ).toEqual([
      ["owner", "access-rules"],
      ["owner", "access-rules"],
    ])
  })

  it("closes before the owner ever signed rules, and does not count as choosing them", () => {
    expect(sees("todos")).toEqual({ see: 100, act: 1 })
    close(rules([]))
    expect(sees("todos")).toEqual({ see: 0, act: 0 })
    expect(accessState(gate.db)).toMatchObject({
      verified: true,
      chosen: false,
    })
  })

  it("holds after a restart", () => {
    gate.open(OPEN)
    close(LESS)
    gate.stop()
    gate.start()
    expect(gate.denied()).toBeUndefined()
    expect(sees("email")).toEqual({ see: 25, act: 0 })
  })

  it("cannot be opened again without a signature", () => {
    gate.open(OPEN)
    close(LESS)
    expect(() => {
      close(OPEN)
    }).toThrow(OpensAccess)
    gate.open(OPEN)
    expect(accessLayers(gate.db)).toEqual([OPEN])
    expect(
      gate.db.prepare("SELECT COUNT(*) AS n FROM control_narrowed").get()
    ).toEqual({ n: 0 })
  })

  it("stores nothing when the rules are the ones in force", () => {
    gate.open(OPEN)
    const before = auditRows(gate.db).length
    close(OPEN)
    expect(auditRows(gate.db)).toHaveLength(before)
  })

  it("refuses rules made from ones that are no longer in force", () => {
    gate.open(OPEN)
    const value = replacing(rules([]))
    close(LESS)
    expect(() => {
      closeAccess(gate.db, value)
    }).toThrow(SettingStale)
  })

  it.each([
    ["not rules", { rules: {}, replaces: "0".repeat(64) }],
    [
      "a line from a group that is not there",
      {
        rules: rules([line("group:gone", { act: 0 })]),
        replaces: "0".repeat(64),
      },
    ],
  ])("refuses %s", (_, value) => {
    expect(() => {
      closeAccess(gate.db, value)
    }).toThrow(OwnerTableInvalid)
  })

  it("refuses a group entry that could match nobody, since it would close nothing", () => {
    const group = {
      id: "ada",
      kind: "person" as const,
      name: "Ada",
      match: ["ada at example"],
      about: "",
      areas: [],
    }
    expect(() =>
      accessTable.checked(
        replacing(rules([line("group:ada", { act: 0 })], { groups: [group] }))
      )
    ).toThrow("Ada has an entry that is no address, domain or phone number")
  })
})

describe("invariant: a database changed behind the gate opens nothing", () => {
  /** Runs the change on the file while the gate is stopped, then starts it again. */
  const tampered = (change: (db: DatabaseSync) => void) => {
    gate.stop()
    const db = new DatabaseSync(gate.dbPath)
    change(db)
    db.close()
    gate.start()
  }
  const nothing = () => {
    expect(accessState(gate.db)).toMatchObject({
      verified: false,
      chosen: false,
    })
    for (const area of ["email", "texts", "todos", "calendar"] as const)
      expect(sees(area)).toEqual({ see: 0, act: 0 })
    // eido itself asks before every step, in case a line that told it to is what was lost.
    expect(sees("email", "eido").act).toBe(1)
    expect(sees("todos", "eido").act).toBe(1)
  }

  it("refuses rules rewritten with a matching hash", () => {
    gate.open(LESS)
    const forged = { rules: OPEN, replaces: "0".repeat(64) }
    tampered((db) =>
      db
        .prepare(
          "UPDATE approved_access_rules SET payload_json = ?, payload_hash = ?"
        )
        .run(canonicalize(forged), payloadHash(forged))
    )
    expect(gate.denied()).toBe("control_state_mismatch")
    nothing()
  })

  it("refuses rules whose row was deleted, so the earlier settings do not come back", () => {
    gate.open(rules([]))
    tampered((db) => db.exec("DELETE FROM approved_access_rules"))
    nothing()
  })

  it.each([
    ["deleted", "DELETE FROM control_narrowed"],
    [
      "swapped for what was signed",
      "UPDATE control_narrowed SET payload_json = (SELECT json_extract(payload_json, '$.rules') FROM approved_access_rules)",
    ],
    [
      "moved to another setting",
      "UPDATE control_narrowed SET target = 'file-roots'",
    ],
  ])("refuses a closing that was %s", (_, sql) => {
    gate.open(OPEN)
    close(LESS)
    tampered((db) => {
      db.exec(sql)
    })
    nothing()
  })

  it("refuses a closing the gate did not write", () => {
    gate.open(OPEN)
    tampered((db) => {
      const { seq } = append(db, {
        actor: "owner",
        action: "access.narrowed",
        target: "access-rules",
        detailHash: payloadHash(LESS),
      })
      db.prepare(
        "INSERT INTO control_narrowed (target, payload_json, payload_hash, base_approval_id, audit_seq) VALUES ('access-rules', ?, ?, (SELECT approval_id FROM approved_access_rules), ?)"
      ).run(canonicalize(LESS), payloadHash(LESS), seq)
    })
    expect(gate.denied()).toBe("control_state_mismatch")
    nothing()
  })

  it("refuses an old database put back over one where the owner had closed access", () => {
    gate.open(OPEN)
    gate.stop()
    copyFileSync(gate.dbPath, `${gate.dbPath}.old`)
    gate.start()
    close(LESS)
    gate.stop()
    copyFileSync(`${gate.dbPath}.old`, gate.dbPath)
    gate.start()
    expect(gate.denied()).toBe("control_state_mismatch")
    nothing()
  })

  it("refuses an old database put back over newer signed rules", () => {
    gate.open(OPEN)
    gate.stop()
    copyFileSync(gate.dbPath, `${gate.dbPath}.old`)
    gate.start()
    gate.open(rules([]))
    gate.stop()
    copyFileSync(`${gate.dbPath}.old`, gate.dbPath)
    gate.start()
    nothing()
  })

  it("refuses rules whose signature is from before a recovery", () => {
    gate.open(OPEN)
    gate.stop()
    const db = openControlDb(gate.dbPath)
    establishControlEpoch(db, { store: gate.store })
    db.close()
    gate.start()
    nothing()
  })
})

describe("the same checks where no protected record is attached", () => {
  let db: DatabaseSync
  beforeEach(() => {
    db = openControlDb(":memory:")
    closeAccess(db, {
      rules: rules([]),
      replaces: accessHash(accessLayers(db)),
    })
  })
  afterEach(() => {
    db.close()
  })

  it.each([
    ["deleted", "DELETE FROM control_narrowed"],
    [
      "rewritten",
      `UPDATE control_narrowed SET payload_json = '${canonicalize({ ...OPEN, dial: 5 })}'`,
    ],
    [
      "rewritten with its hash",
      `UPDATE control_narrowed SET payload_json = '${canonicalize(OPEN)}', payload_hash = '${payloadHash(OPEN)}'`,
    ],
    ["pointed at another row", "UPDATE control_narrowed SET audit_seq = 2"],
  ])("refuses a closing that was %s", (_, sql) => {
    // Row 2 of the audit log, after the closing's own.
    append(db, {
      actor: "owner",
      action: "access.narrowed",
      target: "file-roots",
      detailHash: payloadHash({}),
    })
    expect(accessState(db).verified).toBe(true)
    db.exec(sql)
    expect(accessState(db)).toMatchObject({ verified: false, chosen: false })
    expect(
      decide(accessLayers(db), { area: "todos", groups: [] }, "claude")
    ).toMatchObject({ see: 0, act: 0 })
  })

  it("refuses a closing tied to another signature, or whose hash was changed", () => {
    accessTable.prepare(db, {
      rules: rules([]),
      replaces: accessHash(accessLayers(db)),
    })
    db.exec(
      "UPDATE control_narrowed SET base_approval_id = (SELECT id FROM control_approvals)"
    )
    expect(accessState(db).verified).toBe(false)
    db.exec("UPDATE control_narrowed SET base_approval_id = NULL")
    expect(accessState(db).verified).toBe(true)
    db.exec("UPDATE control_narrowed SET payload_hash = 'x'")
    expect(accessState(db).verified).toBe(false)
  })

  it("refuses signed rules whose row was deleted", () => {
    const value = {
      rules: rules([]),
      replaces: accessHash(accessLayers(db)),
    }
    accessTable.set(
      db,
      value,
      controlAuthorization(db, accessTable.prepare(db, value))
    )
    expect(accessState(db)).toMatchObject({ verified: true, chosen: true })
    db.exec("DELETE FROM approved_access_rules")
    expect(accessState(db)).toMatchObject({ verified: false, chosen: false })
  })
})

describe("the control transaction for closing", () => {
  const reason = (work: () => void) => {
    try {
      controlTransaction(gate.db, "narrowing", work)
    } catch (error) {
      if (error instanceof ControlStateError) return error.reason
      throw error
    }
    return undefined
  }

  it.each([
    ["stores nothing", () => undefined],
    [
      "stores two settings",
      () => {
        storeNarrowing(gate.db, "access-rules", rules([]))
        storeNarrowing(gate.db, "file-roots", { roots: [] })
      },
    ],
    [
      "also changes a signed value",
      () => {
        storeNarrowing(gate.db, "file-roots", { roots: [] })
        gate.db.exec("UPDATE approved_access_rules SET payload_hash = 'x'")
      },
    ],
    [
      "also removes a passkey",
      () => {
        storeNarrowing(gate.db, "file-roots", { roots: [] })
        gate.db.exec("UPDATE credentials SET revoked_at = 'now'")
      },
    ],
    [
      "changes the row after storing it",
      () => {
        storeNarrowing(gate.db, "access-rules", rules([]))
        gate.db.exec("UPDATE control_narrowed SET payload_hash = 'x'")
      },
    ],
    [
      "also drops another closing",
      () => {
        storeNarrowing(gate.db, "file-roots", { roots: [] })
        gate.db.exec(
          "DELETE FROM control_narrowed WHERE target = 'access-rules'"
        )
      },
    ],
  ])("is refused, and leaves nothing, when it %s", (_, work) => {
    gate.open(OPEN)
    close(LESS)
    const before = [row("control_narrowed"), row("approved_access_rules")]
    expect(reason(work)).toBe("unsigned_control_change")
    expect([row("control_narrowed"), row("approved_access_rules")]).toEqual(
      before
    )
    expect(accessLayers(gate.db)).toEqual([OPEN, LESS])
  })

  it("is the only kind that may store one, and a signature drops only its own setting's", () => {
    gate.open(OPEN)
    close(LESS)
    expect(() => {
      controlTransaction(gate.db, "roster", () => {
        storeNarrowing(gate.db, "file-roots", { roots: [] })
      })
    }).toThrow(ControlStateError)
    gate.set(messagesAllowlist, { conversations: ["chat-1"] })
    expect(accessLayers(gate.db)).toEqual([OPEN, LESS])
  })
})

describe("accessState", () => {
  it("closes everything when an earlier settings table does not verify", () => {
    const db = openControlDb(":memory:")
    signedAssistantAccess(db, { tools: [] })
    expect(accessState(db)).toMatchObject({ verified: true, chosen: false })
    db.exec("UPDATE approved_assistant_access SET payload_hash = 'x'")
    expect(accessState(db).verified).toBe(false)
    db.close()
  })

  it.each(['{"version":1}', '{"version":1,"tiers":{"email.send":"always"}}'])(
    "closes everything over permissions it cannot read: %s",
    (payload) => {
      const db = openControlDb(":memory:")
      signedPermissions(db, { version: 1, tiers: {} })
      expect(accessState(db).verified).toBe(true)
      db.prepare("UPDATE approved_policy SET payload_json = ?").run(payload)
      expect(accessState(db).verified).toBe(false)
      db.close()
    }
  )

  it("invariant: walks the audit log once, and again when a row it stands on moved", () => {
    const db = openControlDb(":memory:")
    signedAssistantAccess(db, { tools: [] })
    signedPermissions(db, { version: 1, tiers: {} })
    closeAccess(db, {
      rules: rules([]),
      replaces: accessHash(accessLayers(db)),
    })
    const prepare = vi.spyOn(db, "prepare")
    const walks = () =>
      prepare.mock.calls.filter(([sql]) => sql.includes("ORDER BY seq ASC"))
        .length
    expect(accessState(db).verified).toBe(true)
    expect(accessState(db).verified).toBe(true)
    expect(walks()).toBe(1)
    db.exec("DROP TRIGGER audit_log_no_update")
    db.exec("UPDATE audit_log SET ts = 'moved' WHERE seq = 1")
    expect(accessState(db).verified).toBe(false)
    expect(walks()).toBe(2)
    db.close()
  })

  it("invariant: reads again what another process wrote, and what this one closed or rolled back", () => {
    const dir = mkdtempSync(join(tmpdir(), "eido-access-"))
    const path = join(dir, "control.db")
    const db = openControlDb(path)
    signedAssistantAccess(db, { tools: [] })
    const before = accessState(db)
    expect(accessState(db)).toBe(before)

    db.exec("BEGIN")
    db.exec("UPDATE approved_assistant_access SET payload_hash = 'x'")
    expect(accessState(db).verified).toBe(false)
    db.exec("ROLLBACK")
    expect(accessState(db)).toEqual(before)

    closeAccess(db, {
      rules: rules([]),
      replaces: accessHash(accessLayers(db)),
    })
    expect(accessLayers(db)).toHaveLength(2)

    const other = new DatabaseSync(path)
    other.exec("DROP TRIGGER audit_log_no_update")
    other.exec("UPDATE audit_log SET ts = 'moved' WHERE seq = 1")
    other.close()
    expect(accessState(db).verified).toBe(false)
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("does not hide a database that cannot be read", () => {
    const db = openControlDb(":memory:")
    db.exec("DROP TABLE control_narrowed")
    expect(() => accessState(db)).toThrow("no such table")
    db.close()
  })
})

describe("partiesIn", () => {
  it("names the parties eido knows and every one with a line", () => {
    expect(
      partiesIn([rules([line("area:docs", { act: 0 }, "vendor:one")])])
    ).toEqual([
      "eido",
      "claude",
      ...MODEL_PARTIES.map(({ id }) => id),
      "vendor:one",
    ])
  })
})
