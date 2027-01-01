import {
  validateGateInferenceCapabilities,
  validateGatePassPrepared,
  validateGatePassView,
} from "@eido/schemas"
import type { GatePassSettings, PassManager } from "@eido/schemas"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { canonicalize, payloadHash } from "../canonical"
import { createSeen } from "../health/seen"
import type { GateRequest, Reply } from "../http"
import { getInferenceCapabilities } from "../inference/models"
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
import { createBwsCli } from "./bws-cli"
import {
  FAKE_BWS_TOKEN,
  FAKE_OP_TOKEN,
  fakeCommand,
} from "./fake-command.test-support"
import { createOpCli } from "./op-cli"
import { createPassCli } from "./pass-cli"
import { passTokenKey } from "./reader"
import type { PassReaders } from "./reader"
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

const PASS_TOKEN_KEY = passTokenKey("proton_pass")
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
    passCommands: { proton_pass: "ready" },
    pass: readers(),
  }
})
afterEach(() => {
  env.cleanup()
  fake.cleanup()
})

/** Proton Pass from the stand-in; the others have no command until a test sets one up. */
function readers(
  binaries: Partial<Record<PassManager, string>> = { proton_pass: fake.path }
): PassReaders {
  const options = (manager: PassManager) => ({
    binary: () => Promise.resolve(binaries[manager]),
    vault,
    sessionDir: sessionOf(manager),
  })
  return {
    proton_pass: createPassCli(options("proton_pass")),
    onepassword: createOpCli(options("onepassword")),
    bitwarden: createBwsCli({ ...options("bitwarden"), server: {} }),
  }
}
const sessionOf = (manager: PassManager) => join(fake.dir, manager, "session")

/** A change made from the settings in force, as the phone sends it. */
const asked = (settings: unknown) => ({
  settings,
  replaces: payloadHash(passSettings.approved(env.db)),
})

/** Prepares and signs `settings` as the phone does, sending `token` beside them. */
async function sign(
  settings: GatePassSettings,
  token?: string
): Promise<Reply> {
  const prepared = validateGatePassPrepared(
    (await preparePassRoute(request(asked(settings)), state)).body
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
      commands: {
        proton_pass: "ready",
        onepassword: "not_set_up",
        bitwarden: "not_set_up",
      },
      tokenSet: false,
      verified: true,
      settings: { token: "keep", keys: [] },
    })
    state.passCommands = { proton_pass: "refused" }
    expect((await view()).commands.proton_pass).toBe("refused")
    delete state.passCommands
    expect((await view()).commands.proton_pass).toBe("not_set_up")
  })
})

describe("the settings ceremony", () => {
  it("prepares exactly the settings, then stores them and the token with the signature", async () => {
    const reply = await preparePassRoute(request(asked(SET)), state)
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
    const body = typeof settings === "string" ? settings : asked(settings)
    expect(status(await preparePassRoute(request(body), state))).toBe(400)
  })

  it("refuses a change made from settings that are no longer the ones in force", async () => {
    const stale = asked(SET)
    await sign(SET, FAKE_TOKEN)
    const reply = await preparePassRoute(request(stale), state)
    expect(reply).toMatchObject({ status: 409, body: { code: "stale" } })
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

  it("invariant: a token removed while a new one is being stored stays removed", async () => {
    const forget = vault.delete.bind(vault)
    vi.spyOn(vault, "delete").mockImplementationOnce(async (key) => {
      passSettings.narrow(env.db, { token: "remove", keys: [] })
      await forget(key)
    })
    expect(status(await sign(SET, FAKE_TOKEN))).toBe(200)
    expect(await vault.get(PASS_TOKEN_KEY)).toBeUndefined()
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
    for (const value of ["two words", "otpauth://totp/x?secret=ABCDEFGH"]) {
      fake.setFields({ "share-1/item-1/password": value })
      expect(await vendorKey(state, "lumo")).toBeUndefined()
    }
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

  it("counts as a key, though the vault holds nothing for it", async () => {
    await vault.delete(vendorKeyEntry("lumo"))
    const reply = await getInferenceCapabilities({ db: env.db, vault })
    const parsed = validateGateInferenceCapabilities(reply.body)
    if (!parsed.ok) throw new Error(parsed.errors.join("; "))
    expect(
      parsed.value.providers
        .filter(({ key }) => key)
        .map(({ vendor }) => vendor)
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
    await state.pass?.proton_pass.forget()
    expect(await passItemsRoute(state)).toEqual({
      status: 503,
      body: {
        code: "unavailable",
        message: "Proton Pass refused the access token or could not be reached",
      },
    })
    delete state.pass
    expect(status(await passItemsRoute(state))).toBe(503)
  })
})

describe("another password manager", () => {
  const KEY: GatePassSettings["keys"][number] = {
    vendor: "openai",
    shareId: "vault1",
    itemId: "item1",
    field: "credential",
    title: "OpenAI",
  }
  const OP: GatePassSettings = {
    manager: "onepassword",
    token: "set",
    keys: [KEY],
  }
  let op: ReturnType<typeof fakeCommand>

  beforeEach(() => {
    op = fakeCommand("op", "OP_SERVICE_ACCOUNT_TOKEN", FAKE_OP_TOKEN)
    op.setAnswers({
      "read --no-newline op://vault1/item1/credential": OLD_KEY,
      "vault list --format=json": "[]",
    })
    state.pass = readers({ proton_pass: fake.path, onepassword: op.path })
  })
  afterEach(() => {
    op.cleanup()
  })

  unixIt(
    "takes over whole: its key is read, and the last one's token, session and keys are gone",
    async () => {
      await sign(SET, FAKE_TOKEN)
      expect(await vendorKey(state, "lumo")).toBe(SECRET)
      expect(existsSync(sessionOf("proton_pass"))).toBe(true)
      expect(status(await sign(OP, FAKE_OP_TOKEN))).toBe(200)
      expect(await vault.get(PASS_TOKEN_KEY)).toBeUndefined()
      expect(existsSync(sessionOf("proton_pass"))).toBe(false)
      expect(await vendorKey(state, "openai")).toBe(OLD_KEY)
      const before = fake.calls().length
      expect(await vendorKey(state, "lumo")).toBeUndefined()
      expect(status(await passItemsRoute(state))).toBe(200)
      expect(fake.calls()).toHaveLength(before)
      expect(await view()).toMatchObject({ tokenSet: true, settings: OP })
    }
  )

  unixIt(
    "leaves no session of the last one behind, even when its command can no longer run",
    async () => {
      await sign(SET, FAKE_TOKEN)
      await vendorKey(state, "lumo")
      state.pass = readers({ onepassword: op.path })
      await sign(OP, FAKE_OP_TOKEN)
      expect(existsSync(sessionOf("proton_pass"))).toBe(false)
      expect(
        await vault.get({
          connector: "proton-pass",
          kind: "password",
          client: "read",
        })
      ).toBeUndefined()
    }
  )

  it("deletes the last one's token even when another step fails, and says so", async () => {
    await sign(SET, FAKE_TOKEN)
    // Bitwarden's comes first, so a loop that stopped there would keep the Proton Pass token.
    vi.spyOn(vault, "delete").mockRejectedValueOnce(new Error("locked"))
    expect(status(await sign(OP, FAKE_OP_TOKEN))).toBe(503)
    expect(await vault.get(PASS_TOKEN_KEY)).toBeUndefined()
    expect(await vault.get(passTokenKey("onepassword"))).toBe(FAKE_OP_TOKEN)
  })

  it("needs its own token: a change that keeps one is refused before it is signed", async () => {
    await sign(SET, FAKE_TOKEN)
    const reply = await preparePassRoute(
      request(asked({ ...OP, token: "keep" })),
      state
    )
    expect(reply).toEqual({
      status: 400,
      body: {
        code: "invalid_request",
        message: "another password manager needs its own access token",
      },
    })
    expect(await vault.get(PASS_TOKEN_KEY)).toBe(FAKE_TOKEN)
  })

  it("never reads with another manager's command when its own is missing", async () => {
    await sign(SET, FAKE_TOKEN)
    state.pass = readers()
    await sign(OP, FAKE_OP_TOKEN)
    expect(await vendorKey(state, "openai")).toBeUndefined()
    expect((await passCheckRoute(state)).body).toEqual({
      results: [{ vendor: "openai", status: "cli_unavailable" }],
    })
    expect((await passItemsRoute(state)).body).toEqual({
      code: "unavailable",
      message: "the 1Password command is not set up on the Mac",
    })
    expect(fake.calls()).toEqual([])
  })

  it("refuses another manager's token before it stores anything, and does not repeat it", async () => {
    const reply = await sign(OP, FAKE_BWS_TOKEN)
    expect(reply).toEqual({
      status: 400,
      body: {
        code: "invalid_request",
        message: "that is not a 1Password access token",
      },
    })
    expect(passSettings.approved(env.db).keys).toEqual([])
    expect(await vault.get(passTokenKey("onepassword"))).toBeUndefined()
  })

  it.each([
    ["a reference to a sign-in code", OP, "one-time password?attribute=otp"],
    ["a field two sections deep", OP, "a/b/c"],
    [
      "a field a Bitwarden secret does not have",
      { ...OP, manager: "bitwarden" as const },
      "password",
    ],
  ])("refuses to prepare %s", async (_name, settings, field) => {
    const reply = await preparePassRoute(
      request(asked({ ...settings, keys: [{ ...KEY, field }] })),
      state
    )
    expect(reply.status).toBe(400)
  })

  it.each([
    [OP, "section one/API key"],
    [{ ...OP, manager: "bitwarden" as const }, "value"],
  ])("prepares %j with the field %s", async (settings, field) => {
    const reply = await preparePassRoute(
      request(asked({ ...settings, keys: [{ ...KEY, field }] })),
      state
    )
    expect(reply.status).toBe(200)
  })

  unixIt("reads Bitwarden the same way", async () => {
    const bws = fakeCommand("bws", "BWS_ACCESS_TOKEN", FAKE_BWS_TOKEN)
    try {
      bws.setAnswers({
        "--output=json --color=no secret get -- item1": JSON.stringify({
          value: SECRET,
        }),
      })
      state.pass = readers({ bitwarden: bws.path })
      const settings: GatePassSettings = {
        manager: "bitwarden",
        token: "set",
        keys: [{ ...KEY, field: "value" }],
      }
      expect(status(await sign(settings, FAKE_BWS_TOKEN))).toBe(200)
      expect(await vendorKey(state, "openai")).toBe(SECRET)
    } finally {
      bws.cleanup()
    }
  })
})

describe("the stored settings", () => {
  it("cannot be set without an authorization", () => {
    expect(() => passSettings.set(env.db, SET)).toThrow()
    expect(passSettings.approved(env.db).keys).toEqual([])
  })
})
