import { readdirSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { InMemoryVault } from "../vault/vault"
import { fakePass, FAKE_TOKEN } from "./fake-pass-cli.test-support"
import type { FakePass } from "./fake-pass-cli.test-support"
import { createPassCli } from "./pass-cli"
import { PassError, passTokenKey } from "./reader"
import type { PassReader } from "./reader"

// Each call starts a real process, which is slow on a loaded machine.
vi.setConfig({ testTimeout: 30_000 })

const SECRET = "key-secret-value-0123456789"
const REFERENCE = { shareId: "share-1", itemId: "item-1", field: "password" }

// The stand-in for the CLI is a script with a shebang, which Windows cannot start. The gate runs
// the real one on a Mac only.
const unix = process.platform === "win32" ? describe.skip : describe

let fake: FakePass
let vault: InMemoryVault
let sessionDir: string
let pass: PassReader

beforeEach(async () => {
  fake = fakePass()
  fake.setFields({ "share-1/item-1/password": SECRET })
  vault = new InMemoryVault()
  await vault.set(passTokenKey("proton_pass"), FAKE_TOKEN)
  sessionDir = join(fake.dir, "session")
  pass = createPassCli({
    binary: () => Promise.resolve(fake.path),
    vault,
    sessionDir,
  })
})
afterEach(() => {
  fake.cleanup()
})

/** The error a call ends in, which must be one word and hold no secret. */
async function failure(work: Promise<unknown>): Promise<string> {
  try {
    await work
  } catch (error) {
    if (!(error instanceof PassError)) throw error
    expect(`${error.message} ${error.stack ?? ""}`).not.toContain(SECRET)
    expect(`${error.message} ${error.stack ?? ""}`).not.toContain(FAKE_TOKEN)
    expect(error.cause).toBeUndefined()
    return error.code
  }
  throw new Error("nothing failed")
}

unix("reading a field", () => {
  it("signs in once, reads by id and keeps the session for the next read", async () => {
    expect(await pass.read(REFERENCE, "why")).toBe(SECRET)
    expect(await pass.read(REFERENCE, "why")).toBe(SECRET)
    expect(fake.calls().map((call) => call.args[0])).toEqual([
      "item",
      "login",
      "item",
      "item",
    ])
    expect(fake.calls()[3]?.args).toEqual([
      "item",
      "view",
      "--share-id=share-1",
      "--item-id=item-1",
      "--field=password",
    ])
    expect(fake.calls()[3]?.env["PROTON_PASS_AGENT_REASON"]).toBe("why")
  })

  it("puts no secret in the arguments, and the token only in the login call's environment", async () => {
    vi.stubEnv("EIDO_GATE_DATA_DIR", "from the gate")
    try {
      await pass.read(REFERENCE, "why")
    } finally {
      vi.unstubAllEnvs()
    }
    for (const call of fake.calls()) {
      expect(call.args.join(" ")).not.toContain(FAKE_TOKEN)
      expect(call.args.join(" ")).not.toContain(SECRET)
      expect(call.env["EIDO_GATE_DATA_DIR"]).toBeUndefined()
      expect(call.env["PATH"]).toBeUndefined()
      expect(call.env["PROTON_PASS_PERSONAL_ACCESS_TOKEN"]).toBe(
        call.args[0] === "login" ? FAKE_TOKEN : undefined
      )
      expect(call.env["PROTON_PASS_ENCRYPTION_KEY"]).toMatch(/^[a-f0-9]{64}$/)
      expect(call.env["HOME"]).toBe(sessionDir)
    }
  })

  it("signs in again when the session has lapsed", async () => {
    await pass.read(REFERENCE, "why")
    fake.expire()
    expect(await pass.read(REFERENCE, "why")).toBe(SECRET)
    expect(
      fake.calls().filter((call) => call.args[0] === "login")
    ).toHaveLength(2)
  })

  it("runs nothing with no token stored, even while a session is live", async () => {
    await pass.read(REFERENCE, "why")
    const before = fake.calls().length
    await vault.delete(passTokenKey("proton_pass"))
    expect(await failure(pass.read(REFERENCE, "why"))).toBe("no_token")
    expect(fake.calls()).toHaveLength(before)
  })

  it("says in one word what went wrong", async () => {
    expect(
      await failure(pass.read({ ...REFERENCE, itemId: "other" }, "why"))
    ).toBe("not_readable")
    fake.setFields({ "share-1/item-1/password": "" })
    expect(await failure(pass.read(REFERENCE, "why"))).toBe("not_readable")
    await vault.set(passTokenKey("proton_pass"), "pst_revoked::key-0123456789")
    await pass.forget()
    expect(await failure(pass.read(REFERENCE, "why"))).toBe("sign_in_failed")
  })

  it("gives up on a command that hangs", async () => {
    fake.setFields({ "share-1/item-1/password": "(hang)" })
    await pass.items()
    const slow = createPassCli({
      binary: () => Promise.resolve(fake.path),
      vault,
      sessionDir,
      timeoutMs: 1_500,
    })
    expect(await failure(slow.read(REFERENCE, "why"))).toBe("timeout")
  })

  it("runs nothing when the private copy is gone or cannot start", async () => {
    const gone = createPassCli({
      binary: () => Promise.resolve(undefined),
      vault,
      sessionDir,
    })
    expect(await failure(gone.read(REFERENCE, "why"))).toBe("cli_unavailable")
    expect(fake.calls()).toEqual([])
    const missing = createPassCli({
      binary: () => Promise.resolve(join(fake.dir, "none")),
      vault,
      sessionDir,
    })
    expect(await failure(missing.items())).toBe("cli_unavailable")
  })

  it("stops reading a reply past its size limit", async () => {
    fake.setFields({
      "share-1/item-1/password": "x".repeat(3 * 1024 * 1024),
    })
    await pass.items()
    expect(await failure(pass.read(REFERENCE, "why"))).toBe("not_readable")
  })

  it("runs one command at a time", async () => {
    const [a, b] = await Promise.all([
      pass.read(REFERENCE, "one"),
      pass.read(REFERENCE, "two"),
    ])
    expect([a, b]).toEqual([SECRET, SECRET])
    expect(
      fake.calls().filter((call) => call.args[0] === "login")
    ).toHaveLength(1)
  })
})

unix("listing items", () => {
  it("returns titles and ids, reads no field, and skips what has no id", async () => {
    expect(await pass.items()).toEqual({
      items: [
        {
          shareId: "share-1",
          itemId: "item-1",
          vault: "eido",
          title: "Lumo API",
          field: "password",
        },
        {
          shareId: "share-1",
          itemId: "item-2",
          vault: "eido",
          title: "(no name)",
          field: "password",
        },
      ],
    })
    expect(fake.calls().some((call) => call.args.includes("view"))).toBe(false)
  })

  it.each([
    ["text that is not JSON", "{"],
    ["another shape", '{"vaults":1}'],
    ["a list", "[]"],
    [
      "a share id that is not one",
      '{"vaults":[{"name":"a","share_id":"a b"}]}',
    ],
  ])("refuses %s", async (_name, vaults) => {
    fake.setFields({ vaults })
    expect(await failure(pass.items())).toBe("not_readable")
  })
})

unix("forgetting", () => {
  it("leaves no session behind", async () => {
    await pass.read(REFERENCE, "why")
    expect(readdirSync(sessionDir)).toEqual(["session"])
    await pass.forget()
    expect(readdirSync(fake.dir)).not.toContain("session")
  })
})
