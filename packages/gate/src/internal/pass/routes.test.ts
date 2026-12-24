import {
  validateGateInferenceCapabilities,
  validateGatePassPrepared,
  validateGatePassView,
} from "@eido/schemas"
import type { GatePassSettings } from "@eido/schemas"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { canonicalize, payloadHash } from "../canonical"
import { createSeen } from "../health/seen"
import type { GateRequest, Reply } from "../http"
import { getInferenceCapabilities } from "../inference/routes"
import { vendorKeyEntry } from "../inference/vendor-key"
import {
  auditRows,
  controlAuthorization,
  setup,
  WEBAUTHN,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { InMemoryVault } from "../vault/vault"
import { fakePass, FAKE_TOKEN } from "./fake-pass-cli.test-support"
import type { FakePass } from "./fake-pass-cli.test-support"
import { createPassCli, PASS_TOKEN_KEY } from "./pass-cli"
import {
  completePassRoute,
  getPass,
  passCheckRoute,
  passItemsRoute,
  preparePassRoute,
} from "./routes"
import type { PassRouteState } from "./routes"
import { passSettings } from "./settings"
import { passVendors, vendorKey } from "./vendor-keys"

const SECRET = "key-from-pass-0123456789"
const OLD_KEY = "key-from-the-vault-0123456789"

const KEYS: GatePassSettings["keys"] = [
  {
    vendor: "lumo",
    shareId: "share-1",
    itemId: "item-1",
    field: "password",
    title: "Lumo API",
  },
]
const SET: GatePassSettings = {
  token: "set",
  tokenExpiresOn: "2027-03-01",
  keys: KEYS,
}

function request(value: unknown): GateRequest {
  return {
    method: "POST",
    path: "/pass",
    query: new URLSearchParams(),
    headers: {},
    body: () =>
      Promise.resolve({
        ok: true,
        text: typeof value === "string" ? value : JSON.stringify(value),
      }),
  }
}

// The stand-in for the CLI is a script with a shebang, which Windows cannot start. The gate runs
// the real one on a Mac only.
const unixIt = it.skipIf(process.platform === "win32")

let env: Setup
let fake: FakePass
let vault: InMemoryVault
let state: PassRouteState

beforeEach(() => {
  env = setup()
  fake = fakePass()
  fake.setFields({ "share-1/item-1/password": SECRET })
  vault = new InMemoryVault()
  state = {
    db: env.db,
    vault,
    webAuthn: WEBAUTHN,
    passConfigured: true,
    pass: createPassCli({
      binary: () => Promise.resolve(fake.path),
      vault,
      sessionDir: join(fake.dir, "session"),
    }),
  }
})
afterEach(() => {
  env.cleanup()
  fake.cleanup()
})

/** Prepares and signs `settings` as the phone does, sending `token` beside them. */
async function sign(
  settings: GatePassSettings,
  token?: string
): Promise<Reply> {
  const prepared = validateGatePassPrepared(
    (await preparePassRoute(request(settings), state)).body
  )
  if (!prepared.ok) throw new Error(prepared.errors.join("; "))
  const authorization = controlAuthorization(env.db, {
    ...prepared.value,
    payload: canonicalize(prepared.value.settings),
  }).request
  return completePassRoute(
    request({
      settings,
      ...(token === undefined ? {} : { token }),
      authorization,
    }),
    state
  )
}

async function view() {
  const parsed = validateGatePassView((await getPass(state)).body)
  if (!parsed.ok) throw new Error(parsed.errors.join("; "))
  return parsed.value
}

const status = (reply: Reply) => reply.status

describe("before the owner signs anything", () => {
  it("reads nothing from Pass: each vendor's key is the one in the vault", async () => {
    await vault.set(PASS_TOKEN_KEY, FAKE_TOKEN)
    await vault.set(vendorKeyEntry("lumo"), OLD_KEY)
    expect(await vendorKey(state, "lumo")).toBe(OLD_KEY)
    expect(await vendorKey(state, "openai")).toBeUndefined()
    expect(await vendorKey({ db: env.db }, "lumo")).toBeUndefined()
    expect(passVendors(env.db)).toEqual(new Set())
    expect(fake.calls()).toEqual([])
    expect(auditRows(env.db).some((row) => row.action === "pass.read")).toBe(
      false
    )
  })

  it("says what is set up on the Mac", async () => {
    expect(await view()).toEqual({
      cli: "ready",
      tokenSet: false,
      verified: true,
      settings: { token: "keep", keys: [] },
    })
    delete state.pass
    expect((await view()).cli).toBe("refused")
    delete state.passConfigured
    expect((await view()).cli).toBe("not_set_up")
  })
})

describe("the settings ceremony", () => {
  it("prepares exactly the settings, then stores them and the token with the signature", async () => {
    const reply = await preparePassRoute(request(SET), state)
    expect(reply.body).toMatchObject({
      purpose: "policy.set",
      target: "proton-pass",
      payloadHash: payloadHash(SET),
      settings: SET,
    })
    expect(await sign(SET, FAKE_TOKEN)).toEqual({
      status: 200,
      body: { saved: true },
    })
    expect(await vault.get(PASS_TOKEN_KEY)).toBe(FAKE_TOKEN)
    const shown = await view()
    expect(shown).toMatchObject({ tokenSet: true, settings: SET })
    expect(JSON.stringify(shown)).not.toContain(FAKE_TOKEN)
  })

  unixIt(
    "writes neither the token nor a key to the control database",
    async () => {
      await sign(SET, FAKE_TOKEN)
      expect(await vendorKey(state, "lumo")).toBe(SECRET)
      const dump = env.db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all()
        .map((row) =>
          JSON.stringify(
            env.db.prepare(`SELECT * FROM "${String(row["name"])}"`).all(),
            (_key, value: unknown) =>
              typeof value === "bigint" ? String(value) : value
          )
        )
        .join("\n")
      expect(dump).toContain("item-1")
      expect(dump).not.toContain(SECRET)
      expect(dump).not.toContain(FAKE_TOKEN)
      expect(dump).not.toContain(payloadHash(SECRET))
      expect(dump).not.toContain(payloadHash(FAKE_TOKEN))
    }
  )

  unixIt(
    "keeps how the last read of each key went, until the settings change",
    async () => {
      const seen = createSeen()
      state.seen = seen
      await sign(SET, FAKE_TOKEN)
      await vendorKey(state, "lumo")
      expect([...seen.pass]).toEqual([["lumo", "ok"]])
      fake.setFields({})
      await vendorKey(state, "lumo").catch(() => undefined)
      expect([...seen.pass]).toEqual([["lumo", "not_readable"]])
      await sign({ token: "keep", keys: KEYS })
      expect([...seen.pass]).toEqual([])
    }
  )

  it("stores no token without a signature, twice, or for settings that do not set one", async () => {
    const unsigned = {
      id: "ctl-1",
      nonce: "N".repeat(43),
      assertion: {
        credentialId: "AAAA",
        clientDataJSON: "AAAA",
        authenticatorData: "AAAA",
        signature: "AAAA",
      },
    }
    expect(
      status(
        await completePassRoute(
          request({
            settings: SET,
            token: FAKE_TOKEN,
            authorization: unsigned,
          }),
          state
        )
      )
    ).toBeGreaterThanOrEqual(400)
    expect(status(await sign({ token: "keep", keys: KEYS }, FAKE_TOKEN))).toBe(
      400
    )
    expect(status(await sign(SET))).toBe(400)
    expect(await vault.get(PASS_TOKEN_KEY)).toBeUndefined()
  })

  it("does not repeat a token it refuses", async () => {
    const reply = await sign(SET, "my-password-by-mistake")
    expect(reply.status).toBe(400)
    expect(JSON.stringify(reply)).not.toContain("my-password-by-mistake")
  })

  it.each([
    ["a vendor listed twice", { token: "keep", keys: [...KEYS, ...KEYS] }],
    ["keys with no token", { token: "remove", keys: KEYS }],
    [
      "an expiry with no token",
      { token: "remove", keys: [], tokenExpiresOn: "2027-03-01" },
    ],
    [
      "a day that does not exist",
      { token: "keep", keys: [], tokenExpiresOn: "2027-02-30" },
    ],
    ["an unknown field", { token: "keep", keys: [], secret: "x" }],
    ["text that is not JSON", "{"],
  ])("refuses to prepare %s", async (_name, settings) => {
    expect(status(await preparePassRoute(request(settings), state))).toBe(400)
  })

  it("needs a vault and a passkey setup, and a body", async () => {
    expect(status(await completePassRoute(request("{"), state))).toBe(400)
    delete state.webAuthn
    expect(status(await sign(SET, FAKE_TOKEN))).toBe(503)
    delete state.vault
    expect(status(await sign(SET, FAKE_TOKEN))).toBe(503)
  })

  it("says so when the vault does not take the token", async () => {
    vi.spyOn(vault, "set").mockRejectedValue(new Error(FAKE_TOKEN))
    const reply = await sign(SET, FAKE_TOKEN)
    expect(reply).toEqual({
      status: 503,
      body: {
        code: "unavailable",
        message: "the vault did not take the change",
      },
    })
    vi.spyOn(vault, "get").mockRejectedValue(new Error("locked"))
    expect(status(await getPass(state))).toBe(503)
  })

  it("removes the token and its session, after which nothing is read", async () => {
    await sign(SET, FAKE_TOKEN)
    await vendorKey(state, "lumo")
    expect(status(await sign({ token: "remove", keys: [] }))).toBe(200)
    expect(await vault.get(PASS_TOKEN_KEY)).toBeUndefined()
    const before = fake.calls().length
    expect(await vendorKey(state, "lumo")).toBeUndefined()
    expect(status(await passItemsRoute(state))).toBe(503)
    expect(fake.calls()).toHaveLength(before)
  })
})

describe("a vendor read from Pass", () => {
  beforeEach(async () => {
    await vault.set(vendorKeyEntry("lumo"), OLD_KEY)
    await sign(SET, FAKE_TOKEN)
  })

  unixIt(
    "gets its key from the item, with a reason in Proton's log and one audit row",
    async () => {
      expect(await vendorKey(state, "lumo")).toBe(SECRET)
      expect(fake.calls().at(-1)?.env["PROTON_PASS_AGENT_REASON"]).toBe(
        "eido gate: the lumo API key, for a model call"
      )
      const rows = auditRows(env.db).filter((row) => row.action === "pass.read")
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ actor: "gate", target: "lumo" })
    }
  )

  it("never falls back to the key in the vault", async () => {
    fake.setFields({})
    expect(await vendorKey(state, "lumo")).toBeUndefined()
    fake.setFields({ "share-1/item-1/password": "two words" })
    expect(await vendorKey(state, "lumo")).toBeUndefined()
    delete state.pass
    expect(await vendorKey(state, "lumo")).toBeUndefined()
  })

  it("has no key when the stored settings were changed outside a ceremony", async () => {
    env.db
      .prepare(
        "UPDATE approved_proton_pass SET payload_json = replace(payload_json, 'item-1', 'item-9')"
      )
      .run()
    await expect(vendorKey(state, "lumo")).rejects.toThrow("signed approval")
    expect(passVendors(env.db)).toEqual(new Set())
    expect((await view()).verified).toBe(false)
    expect(status(await passCheckRoute(state))).toBe(503)
  })

  it("is offered for a bucket, though the vault holds nothing for it", async () => {
    await vault.delete(vendorKeyEntry("lumo"))
    const reply = await getInferenceCapabilities({ db: env.db, vault })
    const parsed = validateGateInferenceCapabilities(reply.body)
    if (!parsed.ok) throw new Error(parsed.errors.join("; "))
    expect(
      parsed.value.keys.filter((entry) => entry.set).map((e) => e.vendor)
    ).toEqual(["lumo"])
  })

  unixIt(
    "can be tested, with a word for the answer and never the value",
    async () => {
      const good = await passCheckRoute(state)
      expect(good.body).toEqual({ results: [{ vendor: "lumo", status: "ok" }] })
      fake.setFields({ "share-1/item-1/password": "two words" })
      expect((await passCheckRoute(state)).body).toEqual({
        results: [{ vendor: "lumo", status: "not_a_key" }],
      })
      delete state.pass
      expect((await passCheckRoute(state)).body).toEqual({
        results: [{ vendor: "lumo", status: "cli_unavailable" }],
      })
    }
  )

  unixIt("lists titles to pick from, or says why it cannot", async () => {
    const listed = await passItemsRoute(state)
    expect(listed.status).toBe(200)
    expect(JSON.stringify(listed.body)).not.toContain(SECRET)
    await vault.set(PASS_TOKEN_KEY, "pst_other::0123456789")
    await state.pass?.forget()
    expect(await passItemsRoute(state)).toEqual({
      status: 503,
      body: {
        code: "unavailable",
        message: "Proton Pass refused the access token",
      },
    })
    delete state.pass
    expect(status(await passItemsRoute(state))).toBe(503)
  })
})

describe("the stored settings", () => {
  it("cannot be set without an authorization", () => {
    expect(() => passSettings.set(env.db, SET)).toThrow()
    expect(passSettings.approved(env.db).keys).toEqual([])
  })
})
