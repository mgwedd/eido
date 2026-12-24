import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { GateInferenceRoutes } from "@eido/schemas"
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
  INFERENCE_ROUTES_TARGET,
  InferenceRoutesInvalid,
  MAX_BUCKETS,
  MAX_ESCALATION_STEPS,
  InferenceRoutesUnverified,
  PROTON_MAIL_VENDORS,
  REMOTE_ELIGIBLE_KINDS,
  approvedInferenceRoutes,
  checkedInferenceRoutes,
  prepareInferenceRoutes,
  setInferenceRoutes,
} from "./assignments"

const PLAN_TO_CLAUDE: GateInferenceRoutes = {
  buckets: [
    {
      name: "planner",
      kinds: ["ask.plan"],
      maxInputTokens: 4000,
      provider: {
        vendor: "anthropic",
        model: "example-model",
        headroomProxy: false,
      },
    },
    {
      name: "private",
      kinds: ["ask.answer", "digest.summarize"],
      provider: "local",
    },
  ],
}
const OTHER: GateInferenceRoutes = {
  buckets: [
    {
      name: "gemini-plan",
      kinds: ["ask.plan"],
      provider: {
        vendor: "gemini",
        model: "example-flash",
        headroomProxy: true,
      },
    },
    {
      name: "apple",
      kinds: ["propose.sensitivity"],
      provider: "apple-on-device",
    },
  ],
}

function signedSet(db: DatabaseSync, routes: GateInferenceRoutes): void {
  const prepared = prepareInferenceRoutes(db, routes)
  setInferenceRoutes(db, routes, controlAuthorization(db, prepared))
}

describe("REMOTE_ELIGIBLE_KINDS", () => {
  it("is exactly ask.plan and cannot be changed at run time", () => {
    expect([...REMOTE_ELIGIBLE_KINDS]).toEqual(["ask.plan"])
    expect(Object.isFrozen(REMOTE_ELIGIBLE_KINDS)).toBe(true)
  })
})

describe("the Proton mail summary bucket", () => {
  const LUMO = { vendor: "lumo", model: "lumo-example" } as const
  const mail = (over: Record<string, unknown> = {}) => ({
    buckets: [
      {
        name: "proton mail",
        kinds: ["digest.summarize"],
        sources: ["proton-mail"],
        provider: LUMO,
        ...over,
      },
    ],
  })

  it("is Lumo's alone, and the list cannot be changed at run time", () => {
    expect([...PROTON_MAIL_VENDORS]).toEqual(["lumo"])
    expect(Object.isFrozen(PROTON_MAIL_VENDORS)).toBe(true)
    expect(checkedInferenceRoutes(mail())).toEqual(mail())
  })

  it.each(["anthropic", "openai", "gemini"])(
    "refuses %s for it, first or as an escalation step",
    (vendor) => {
      const other = { vendor, model: "example-model" }
      expect(() => checkedInferenceRoutes(mail({ provider: other }))).toThrow(
        `assigns ${vendor} to digest.summarize`
      )
      expect(() =>
        checkedInferenceRoutes(mail({ escalateTo: [other] }))
      ).toThrow(`assigns ${vendor} to digest.summarize`)
    }
  )

  it("refuses Lumo for summaries without the source, so no other mail can be sent", () => {
    const unsourced = {
      name: "proton mail",
      kinds: ["digest.summarize"],
      provider: LUMO,
    }
    expect(() => checkedInferenceRoutes({ buckets: [unsourced] })).toThrow(
      "assigns lumo to digest.summarize, which may not leave the Mac"
    )
  })

  it.each([
    "ask.answer",
    "ask.plan",
    "conversation.compact",
    "extraction.fields",
    "propose.intents",
  ])("refuses a source on a bucket that also takes %s", (kind) => {
    expect(() =>
      checkedInferenceRoutes(mail({ kinds: ["digest.summarize", kind] }))
    ).toThrow("names a source")
    expect(() => checkedInferenceRoutes(mail({ kinds: [kind] }))).toThrow(
      "names a source"
    )
  })

  it("refuses a source on a bucket with no vendor, where it would mean nothing", () => {
    expect(() => checkedInferenceRoutes(mail({ provider: "local" }))).toThrow(
      "names a source"
    )
  })

  it("lets Lumo take ask.plan like any vendor, and nothing else", () => {
    const plan = {
      buckets: [{ name: "plan", kinds: ["ask.plan"], provider: LUMO }],
    }
    expect(checkedInferenceRoutes(plan)).toEqual(plan)
    expect(() =>
      checkedInferenceRoutes({
        buckets: [{ name: "x", kinds: ["ask.answer"], provider: LUMO }],
      })
    ).toThrow("assigns lumo to ask.answer")
  })

  it("refuses Lumo through Headroom, which has no route for it", () => {
    expect(() =>
      checkedInferenceRoutes(
        mail({ provider: { ...LUMO, headroomProxy: true } })
      )
    ).toThrow("Headroom")
  })
})

describe("checkedInferenceRoutes", () => {
  it.each([
    "ask.answer",
    "ask.chat",
    "ask.route",
    "choice.resolve",
    "conversation.compact",
    "digest.summarize",
    "extraction.fields",
    "extraction.document_type",
    "propose.intents",
    "propose.sensitivity",
    "reply.prepare",
    "voice.turn",
    "clean.names",
  ] as const)("refuses a vendor for %s and names the kind", (kind) => {
    const value = {
      buckets: [
        {
          name: "leaky",
          kinds: ["ask.plan", kind],
          provider: { vendor: "openai", model: "example-model" },
        },
      ],
    }
    expect(() => checkedInferenceRoutes(value)).toThrow(InferenceRoutesInvalid)
    expect(() => checkedInferenceRoutes(value)).toThrow(kind)
  })

  it("lets the local and Apple on-device providers take any kind", () => {
    const all = {
      buckets: [
        {
          name: "a",
          kinds: ["ask.answer", "extraction.fields"],
          provider: "local",
        },
        {
          name: "b",
          kinds: ["propose.intents", "digest.summarize"],
          provider: "apple-on-device",
        },
      ],
    }
    expect(checkedInferenceRoutes(all)).toEqual(all)
  })

  it("accepts the anthropic, openai and gemini vendors for ask.plan", () => {
    const value = {
      buckets: (["anthropic", "openai", "gemini"] as const).map((vendor) => ({
        name: vendor,
        kinds: ["ask.plan"],
        provider: { vendor, model: "example-model" },
      })),
    }
    expect(checkedInferenceRoutes(value)).toEqual(value)
  })

  it("refuses a vendor that is not on the list", () => {
    expect(() =>
      checkedInferenceRoutes({
        buckets: [
          {
            name: "x",
            kinds: ["ask.plan"],
            provider: { vendor: "mistral", model: "example-model" },
          },
        ],
      })
    ).toThrow("invalid inference routes")
  })

  it.each([
    ["an extra field", { buckets: [], extra: 1 }],
    ["a missing list", {}],
    [
      "an empty kinds list",
      { buckets: [{ name: "x", kinds: [], provider: "local" }] },
    ],
    [
      "a model with a space",
      {
        buckets: [
          {
            name: "x",
            kinds: ["ask.plan"],
            provider: { vendor: "openai", model: "a b" },
          },
        ],
      },
    ],
  ])("refuses %s", (_, value) => {
    expect(() => checkedInferenceRoutes(value)).toThrow(InferenceRoutesInvalid)
  })

  it("refuses a repeated bucket name and a repeated kind in a bucket", () => {
    expect(() =>
      checkedInferenceRoutes({
        buckets: [
          { name: "same", kinds: ["ask.answer"], provider: "local" },
          { name: "same", kinds: ["digest.summarize"], provider: "local" },
        ],
      })
    ).toThrow('bucket name "same" is used twice')
    expect(() =>
      checkedInferenceRoutes({
        buckets: [
          {
            name: "dup",
            kinds: ["ask.answer", "ask.answer"],
            provider: "local",
          },
        ],
      })
    ).toThrow('bucket "dup" names a kind twice')
  })
})

describe("escalation steps", () => {
  const VENDOR = { vendor: "openai", model: "example-model" } as const

  it("accepts local and Apple steps for any kind and a vendor step for ask.plan", () => {
    const value = {
      buckets: [
        {
          name: "answers",
          kinds: ["ask.answer"],
          provider: "apple-on-device",
          escalateTo: ["local"],
        },
        {
          name: "planner",
          kinds: ["ask.plan"],
          provider: "local",
          escalateTo: [VENDOR, "apple-on-device"],
        },
      ],
    }
    expect(checkedInferenceRoutes(value)).toEqual(value)
  })

  it("refuses a vendor escalation step for a kind that may not leave the Mac, naming vendor and kind", () => {
    const value = {
      buckets: [
        {
          name: "mail",
          kinds: ["digest.summarize"],
          provider: "local",
          escalateTo: [VENDOR],
        },
      ],
    }
    expect(() => checkedInferenceRoutes(value)).toThrow(InferenceRoutesInvalid)
    expect(() => checkedInferenceRoutes(value)).toThrow(
      'bucket "mail" assigns openai to digest.summarize'
    )
  })

  it("refuses the second escalation step when only it is a vendor", () => {
    expect(() =>
      checkedInferenceRoutes({
        buckets: [
          {
            name: "mail",
            kinds: ["propose.intents"],
            provider: "local",
            escalateTo: ["apple-on-device", VENDOR],
          },
        ],
      })
    ).toThrow("propose.intents")
  })

  it("refuses to prepare a signed list whose escalation step is an ineligible vendor", () => {
    const db = openControlDb(":memory:")
    expect(() =>
      prepareInferenceRoutes(db, {
        buckets: [
          {
            name: "files",
            kinds: ["extraction.fields"],
            provider: "local",
            escalateTo: [VENDOR],
          },
        ],
      })
    ).toThrow("extraction.fields")
    expect(approvedInferenceRoutes(db)).toEqual({ buckets: [] })
    db.close()
  })

  it("refuses three steps and an unknown provider, and agrees with the exported limits", () => {
    const bucket = (escalateTo: unknown[]) => ({
      buckets: [
        { name: "b", kinds: ["ask.plan"], provider: "local", escalateTo },
      ],
    })
    // The exported limits are the schema's: one past each is refused, the limit itself is not.
    expect(() =>
      checkedInferenceRoutes(
        bucket(Array.from({ length: MAX_ESCALATION_STEPS + 1 }, () => "local"))
      )
    ).toThrow(InferenceRoutesInvalid)
    expect(() =>
      checkedInferenceRoutes(
        bucket(Array.from({ length: MAX_ESCALATION_STEPS }, () => "local"))
      )
    ).not.toThrow()
    expect(() => checkedInferenceRoutes(bucket(["remote"]))).toThrow(
      InferenceRoutesInvalid
    )
    const many = Array.from({ length: MAX_BUCKETS + 1 }, (_, i) => ({
      name: `b${i}`,
      kinds: ["ask.answer"],
      provider: "local",
    }))
    expect(() => checkedInferenceRoutes({ buckets: many })).toThrow(
      InferenceRoutesInvalid
    )
    expect(() =>
      checkedInferenceRoutes({ buckets: many.slice(0, MAX_BUCKETS) })
    ).not.toThrow()
  })
})

describe("signed inference routes", () => {
  it("replaces the whole list, audits a policy.set row and serves it back", () => {
    const db = openControlDb(":memory:")
    signedSet(db, PLAN_TO_CLAUDE)
    expect(approvedInferenceRoutes(db)).toEqual(PLAN_TO_CLAUDE)
    signedSet(db, OTHER)
    expect(approvedInferenceRoutes(db)).toEqual(OTHER)
    expect(auditRows(db).map((r) => [r.actor, r.action, r.target])).toEqual([
      ["approver", "inference.routes.changed", INFERENCE_ROUTES_TARGET],
      ["approver", "inference.routes.changed", INFERENCE_ROUTES_TARGET],
    ])
    expect(verifyChain(db).ok).toBe(true)
    db.close()
  })

  it("serves an empty list when none is stored", () => {
    const db = openControlDb(":memory:")
    expect(approvedInferenceRoutes(db)).toEqual({ buckets: [] })
    db.close()
  })

  it("keeps vendor names and models out of the audit rows", () => {
    const db = openControlDb(":memory:")
    signedSet(db, PLAN_TO_CLAUDE)
    expect(JSON.stringify(auditRows(db))).not.toContain("example-model")
    db.close()
  })

  it("refuses an unsigned change and leaves the stored list as it was", () => {
    const db = openControlDb(":memory:")
    signedSet(db, PLAN_TO_CLAUDE)
    const before = auditRows(db)
    expect(() => setInferenceRoutes(db, OTHER)).toThrow(
      "control approval refused"
    )
    expect(approvedInferenceRoutes(db)).toEqual(PLAN_TO_CLAUDE)
    expect(auditRows(db)).toEqual(before)
    db.close()
  })

  it("refuses a list that differs from the signed one", () => {
    const db = openControlDb(":memory:")
    const prepared = prepareInferenceRoutes(db, PLAN_TO_CLAUDE)
    const authorization = controlAuthorization(db, prepared)
    expect(() => setInferenceRoutes(db, OTHER, authorization)).toThrow(
      "control approval refused"
    )
    expect(approvedInferenceRoutes(db)).toEqual({ buckets: [] })
    db.close()
  })

  it("refuses a replayed approval and an approval signed for another target", () => {
    const db = openControlDb(":memory:")
    const prepared = prepareInferenceRoutes(db, PLAN_TO_CLAUDE)
    const authorization = controlAuthorization(db, prepared)
    setInferenceRoutes(db, PLAN_TO_CLAUDE, authorization)
    expect(() => setInferenceRoutes(db, PLAN_TO_CLAUDE, authorization)).toThrow(
      "control approval refused"
    )
    const policy = preparePolicyChange(db, { version: 1, tiers: {} })
    expect(() =>
      setInferenceRoutes(db, OTHER, controlAuthorization(db, policy))
    ).toThrow("control approval refused")
    expect(approvedInferenceRoutes(db)).toEqual(PLAN_TO_CLAUDE)
    db.close()
  })

  it("refuses to prepare a vendor for a kind that may not leave the Mac", () => {
    const db = openControlDb(":memory:")
    expect(() =>
      prepareInferenceRoutes(db, {
        buckets: [
          {
            name: "bad",
            kinds: ["propose.intents"],
            provider: {
              vendor: "anthropic",
              model: "example-model",
              headroomProxy: false,
            },
          },
        ],
      })
    ).toThrow("propose.intents")
    db.close()
  })
})

describe("a stored list edited outside a ceremony", () => {
  it("is refused when the payload is replaced with a matching hash", () => {
    const db = openControlDb(":memory:")
    signedSet(db, PLAN_TO_CLAUDE)
    db.prepare(
      "UPDATE approved_inference_routes SET payload_json = ?, payload_hash = ?"
    ).run(canonicalize(OTHER), payloadHash(OTHER))
    expect(() => approvedInferenceRoutes(db)).toThrow(InferenceRoutesUnverified)
    db.close()
  })

  it("is refused when an older signed row is put back over a newer one", () => {
    const db = openControlDb(":memory:")
    signedSet(db, PLAN_TO_CLAUDE)
    const older = db.prepare("SELECT * FROM approved_inference_routes").get()
    signedSet(db, OTHER)
    db.prepare(
      "UPDATE approved_inference_routes SET payload_json = ?, payload_hash = ?, approval_id = ?"
    ).run(
      String(older?.["payload_json"]),
      String(older?.["payload_hash"]),
      String(older?.["approval_id"])
    )
    expect(() => approvedInferenceRoutes(db)).toThrow(InferenceRoutesUnverified)
    db.close()
  })

  it("is refused when the row borrows a used approval for another target", () => {
    const db = openControlDb(":memory:")
    const change = { version: 1, tiers: {} }
    const policy = preparePolicyChange(db, change)
    setPolicyOverrides(db, change, "owner", controlAuthorization(db, policy))
    db.prepare(
      "INSERT INTO approved_inference_routes (singleton, payload_json, payload_hash, approval_id) VALUES (1, ?, ?, ?)"
    ).run(canonicalize(OTHER), payloadHash(OTHER), policy.id)
    expect(() => approvedInferenceRoutes(db)).toThrow(InferenceRoutesUnverified)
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
    dir = mkdtempSync(join(tmpdir(), "eido-routes-"))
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
    routes: GateInferenceRoutes
  ): void {
    const prepared = prepareInferenceRoutes(db, routes)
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
    signCount += 1
    setInferenceRoutes(db, routes, {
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

  it("serves a signed list and refuses the same database after a row edit without a ceremony", () => {
    const owner = testAuthenticator()
    const db = start()
    enrol(db, owner)
    signedWith(db, owner, PLAN_TO_CLAUDE)
    expect(approvedInferenceRoutes(db)).toEqual(PLAN_TO_CLAUDE)
    db.prepare(
      "UPDATE approved_inference_routes SET payload_json = ?, payload_hash = ?"
    ).run(canonicalize(OTHER), payloadHash(OTHER))
    expect(reason(() => approvedInferenceRoutes(db))).toBe(
      "control_state_mismatch"
    )
  })

  it("refuses when the stored row is deleted", () => {
    const owner = testAuthenticator()
    const db = start()
    enrol(db, owner)
    signedWith(db, owner, PLAN_TO_CLAUDE)
    db.prepare("DELETE FROM approved_inference_routes").run()
    expect(reason(() => approvedInferenceRoutes(db))).toBe(
      "control_state_mismatch"
    )
  })

  it("refuses a database whose inference.routes.changed audit row was rolled back", () => {
    const owner = testAuthenticator()
    const db = start()
    enrol(db, owner)
    signedWith(db, owner, PLAN_TO_CLAUDE)
    signedWith(db, owner, OTHER)
    db.prepare(
      "UPDATE approved_inference_routes SET payload_json = ?, payload_hash = ?"
    ).run(canonicalize(PLAN_TO_CLAUDE), payloadHash(PLAN_TO_CLAUDE))
    expect(reason(() => approvedInferenceRoutes(db))).toBe(
      "control_state_mismatch"
    )
  })
})
