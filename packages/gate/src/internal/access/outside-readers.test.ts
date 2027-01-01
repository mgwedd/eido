import { validateGateOutsideReaders } from "@eido/schemas"
import type { GateAccessRules, GateOutsideReaders } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Reply } from "../http"
import { vendorKeyEntry } from "../inference/vendor-key"
import { phoneHandler } from "../phone-routes"
import type { PhoneState } from "../phone-routes"
import { loadPolicy } from "../policy"
import { SESSION_COOKIE, startSession } from "../sessions"
import { WEBAUTHN } from "../test-fixtures"
import { InMemoryVault, KeychainLockedError } from "../vault/vault"
import { hearing } from "../assistant/replies.test-support"
import { guardedGate } from "./guarded.test-support"
import type { GuardedGate } from "./guarded.test-support"
import { accessHash, accessState, accessTable } from "./layers"
import { getOutsideReaders } from "./outside-readers"

const HOST = "gate.example.invalid"
const NOW = new Date("2026-12-20T09:00:00.000Z")

let gate: GuardedGate
let extra: Partial<PhoneState>
let vault: InMemoryVault
beforeEach(() => {
  gate = guardedGate()
  vault = new InMemoryVault()
  extra = { vault }
})
afterEach(() => {
  gate.cleanup()
})

async function call(withSession = true): Promise<Reply> {
  const { token } = startSession(gate.db, gate.credentialId, NOW)
  const { policy } = loadPolicy(gate.db, {
    dataDir: "/nonexistent",
    ownerAddresses: [],
    allowedRoots: [],
  })
  return phoneHandler({
    gate: () => ({ db: gate.db, policy, webAuthn: WEBAUTHN, ...extra }),
    allowedHosts: [HOST],
    basePath: "",
    now: () => NOW,
  })({
    method: "GET",
    path: "/access/outside",
    query: new URLSearchParams(),
    headers: {
      host: HOST,
      ...(withSession ? { cookie: `${SESSION_COOKIE}=${token}` } : {}),
    },
    body: () => Promise.resolve({ ok: true, text: "" }),
  })
}

async function readers(): Promise<GateOutsideReaders["readers"]> {
  const reply = await call()
  expect(reply.status).toBe(200)
  const checked = validateGateOutsideReaders(reply.body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value.readers
}

function signRules(rules: GateAccessRules): void {
  const value = { rules, replaces: accessHash(accessState(gate.db).layers) }
  const prepared = accessTable.prepare(gate.db, value)
  accessTable.set(gate.db, value, {
    config: WEBAUTHN,
    request: gate.sign(prepared),
  })
}

function chooseModel(vendor: string, model: string): void {
  gate.db
    .prepare("INSERT INTO outside_models (vendor, model) VALUES (?, ?)")
    .run(vendor, model)
}

/** Rules that open these to each of these, and close the rest. */
const open = (
  ...lines: { party: string; area: string; see: number }[]
): GateAccessRules => ({
  edition: 1,
  dial: 0,
  groups: [],
  lines: lines.map(({ party, area, see }) => ({
    party,
    thing: `area:${area}`,
    see,
    hide: [],
    act: 0,
  })),
})

describe("GET /access/outside", () => {
  it("needs a session", async () => {
    expect((await call(false)).status).toBe(401)
  })

  it("names nobody while everything stays on the Mac", async () => {
    await vault.set(vendorKeyEntry("anthropic"), "key")
    expect(await readers()).toEqual([])
  })

  it("names each model the rules open something to that has a key and a model", async () => {
    signRules(
      open(
        { party: "openai", area: "email", see: 45 },
        { party: "lumo", area: "todos", see: 100 },
        { party: "gemini", area: "email", see: 100 },
        { party: "anthropic", area: "email", see: 100 }
      )
    )
    await vault.set(vendorKeyEntry("openai"), "key")
    await vault.set(vendorKeyEntry("lumo"), "key")
    await vault.set(vendorKeyEntry("gemini"), "key")
    chooseModel("openai", "model-a")
    chooseModel("lumo", "model-b")
    chooseModel("anthropic", "model-c")
    // Gemini has no model chosen, and Anthropic no key.
    expect(await readers()).toEqual([
      {
        party: "lumo",
        name: "Proton Lumo",
        asked: true,
        reads: [{ area: "todos", see: 100 }],
      },
      {
        party: "openai",
        name: "OpenAI",
        asked: true,
        reads: [{ area: "email", see: 45 }],
      },
    ])
  })

  it("names a reader that every area is open to, memories too", async () => {
    const areas = [
      "email",
      "texts",
      "money",
      "docs",
      "calendar",
      "todos",
      "memories",
    ]
    signRules(
      open(...areas.map((area) => ({ party: "openai", area, see: 100 })))
    )
    await vault.set(vendorKeyEntry("openai"), "key")
    chooseModel("openai", "model-a")
    expect(await readers()).toEqual([
      {
        party: "openai",
        name: "OpenAI",
        asked: true,
        reads: areas.map((area) => ({ area, see: 100 })),
      },
    ])
  })

  it("names no model that only a count is open to, since none is asked with one", async () => {
    signRules(open({ party: "openai", area: "email", see: 10 }))
    await vault.set(vendorKeyEntry("openai"), "key")
    chooseModel("openai", "model-a")
    expect(await readers()).toEqual([])
  })

  it("names Apple's model without a key, where the rules open something to it", async () => {
    signRules(open({ party: "apple", area: "calendar", see: 65 }))
    expect(await readers()).toEqual([
      {
        party: "apple",
        name: "Apple’s model",
        asked: true,
        reads: [{ area: "calendar", see: 65 }],
      },
    ])
  })

  it("names the assistant with the most each area gives it, once its link is set up", async () => {
    signRules({
      edition: 1,
      dial: 0,
      groups: [],
      lines: [
        { party: "claude", thing: "area:email", see: 45, hide: [], act: 0 },
        { party: "claude", thing: "area:todos", see: 100, hide: [], act: 1 },
      ],
    })
    expect(await readers()).toEqual([])
    extra = { vault, assistantSurfaces: ["things"] }
    expect(await readers()).toEqual([
      {
        party: "claude",
        name: "Claude",
        asked: false,
        reads: [
          { area: "email", see: 45 },
          { area: "todos", see: 100 },
        ],
      },
    ])
  })

  it("counts the replies the owner signed with an email, where the rules open no email", async () => {
    const h = await hearing()
    try {
      const state = {
        db: h.db,
        policy: h.policy,
        webAuthn: WEBAUTHN,
        vault,
        assistantSurfaces: ["email" as const],
      }
      expect(await getOutsideReaders(state, new Date())).toMatchObject({
        body: { readers: [] },
      })
      await h.heard()
      const [listening] = h.listening()
      expect(await getOutsideReaders(state, new Date())).toMatchObject({
        body: {
          readers: [
            {
              party: "claude",
              reads: [{ area: "email", see: listening?.choice.see }],
            },
          ],
        },
      })
    } finally {
      h.cleanup()
    }
  })

  it("is 503, and not nobody, when the keys cannot be read", async () => {
    signRules(open({ party: "anthropic", area: "email", see: 100 }))
    extra = {
      vault: {
        get: () => Promise.reject(new KeychainLockedError()),
        set: () => Promise.resolve(),
        delete: () => Promise.resolve(),
      },
    }
    expect((await call()).status).toBe(503)
  })
})
