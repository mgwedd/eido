import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { InMemoryVault } from "../vault/vault"
import { createBwsCli } from "./bws-cli"
import {
  FAKE_BWS_TOKEN,
  FAKE_OP_TOKEN,
  fakeCommand,
} from "./fake-command.test-support"
import type { FakeCommand } from "./fake-command.test-support"
import { createOpCli } from "./op-cli"
import { PassError, passTokenKey } from "./reader"
import type { PassReader } from "./reader"

// Each call starts a real process, which is slow on a loaded machine.
vi.setConfig({ testTimeout: 30_000 })

const SECRET = "key-secret-value-0123456789"
const OTHER = "another-secret-0123456789"

// The stand-ins are scripts with a shebang, which Windows cannot start. The gate runs the real
// commands on a Mac only.
const unix = process.platform === "win32" ? describe.skip : describe

let fake: FakeCommand
let vault: InMemoryVault
let sessionDir: string
let reader: PassReader

afterEach(() => {
  vi.unstubAllEnvs()
  fake.cleanup()
})

/** The error a call ends in, which must be one word and hold no secret. */
async function failure(work: Promise<unknown>): Promise<string> {
  try {
    await work
  } catch (error) {
    if (!(error instanceof PassError)) throw error
    for (const secret of [SECRET, OTHER, FAKE_OP_TOKEN, FAKE_BWS_TOKEN])
      expect(`${error.message} ${error.stack ?? ""}`).not.toContain(secret)
    expect(error.cause).toBeUndefined()
    return error.code
  }
  throw new Error("nothing failed")
}

unix("1Password", () => {
  const REFERENCE = { shareId: "vault1", itemId: "item1", field: "credential" }
  const READ = "read --no-newline op://vault1/item1/credential"
  const VAULTS = "vault list --format=json"
  const ITEMS = "item list --format=json"

  beforeEach(async () => {
    fake = fakeCommand("op", "OP_SERVICE_ACCOUNT_TOKEN", FAKE_OP_TOKEN)
    fake.setAnswers({ [READ]: SECRET, [VAULTS]: "[]" })
    vault = new InMemoryVault()
    await vault.set(passTokenKey("onepassword"), FAKE_OP_TOKEN)
    sessionDir = join(fake.dir, "session")
    reader = createOpCli({
      binary: () => Promise.resolve(fake.path),
      vault,
      sessionDir,
    })
  })

  it("reads one field by id in one call, which is one request against the daily limit", async () => {
    expect(await reader.read(REFERENCE, "why")).toBe(SECRET)
    expect(fake.calls().map((call) => call.args)).toEqual([
      ["read", "--no-newline", "op://vault1/item1/credential"],
    ])
  })

  it("is told only what it needs: the token, its own directory, no desktop app and no cache", async () => {
    vi.stubEnv("OP_CONNECT_TOKEN", "from the gate")
    await reader.read(REFERENCE, "why")
    const { __CF_USER_TEXT_ENCODING: _macOnly, ...env } =
      fake.calls()[0]?.env ?? {}
    expect(env).toEqual({
      HOME: sessionDir,
      OP_CONFIG_DIR: sessionDir,
      OP_SERVICE_ACCOUNT_TOKEN: FAKE_OP_TOKEN,
      OP_BIOMETRIC_UNLOCK_ENABLED: "false",
      OP_CACHE: "false",
    })
  })

  it("tells a bad item from a refused token", async () => {
    expect(
      await failure(reader.read({ ...REFERENCE, itemId: "gone" }, "why"))
    ).toBe("not_readable")
    fake.setAnswers({ [READ]: "", [VAULTS]: "[]" })
    expect(await failure(reader.read(REFERENCE, "why"))).toBe("not_readable")
    await vault.set(passTokenKey("onepassword"), "ops_revoked")
    expect(await failure(reader.read(REFERENCE, "why"))).toBe("sign_in_failed")
  })

  it("runs nothing with no token, or with no command that has the pinned bytes", async () => {
    await vault.delete(passTokenKey("onepassword"))
    expect(await failure(reader.read(REFERENCE, "why"))).toBe("no_token")
    await vault.set(passTokenKey("onepassword"), FAKE_OP_TOKEN)
    const refused = createOpCli({
      binary: () => Promise.resolve(undefined),
      vault,
      sessionDir,
    })
    expect(await failure(refused.items())).toBe("cli_unavailable")
    expect(fake.calls()).toEqual([])
  })

  it("lists titles with the field each kind of item keeps a key in", async () => {
    fake.setAnswers({
      [ITEMS]: JSON.stringify([
        {
          id: "item1",
          title: "OpenAI",
          category: "API_CREDENTIAL",
          vault: { id: "vault1", name: "eido" },
        },
        {
          id: "item2",
          title: " ",
          category: "LOGIN",
          vault: { id: "vault1", name: "eido" },
        },
        { id: "item3", title: "in no vault" },
      ]),
    })
    expect(await reader.items()).toEqual({
      items: [
        {
          shareId: "vault1",
          itemId: "item1",
          vault: "eido",
          title: "OpenAI",
          field: "credential",
        },
        {
          shareId: "vault1",
          itemId: "item2",
          vault: "eido",
          title: "(no name)",
          field: "password",
        },
      ],
    })
  })

  it.each(["{", "{}", '[{"id":"a b","vault":{"id":"v"}}]'])(
    "refuses the list %s",
    async (reply) => {
      fake.setAnswers({ [ITEMS]: reply })
      expect(await failure(reader.items())).toBe("not_readable")
    }
  )
})

unix("Bitwarden", () => {
  const FLAGS = "--output=json --color=no"
  const GET = `${FLAGS} secret get -- secret1`
  const PROJECTS = `${FLAGS} project list`
  const SECRETS = `${FLAGS} secret list`
  const REFERENCE = { shareId: "project1", itemId: "secret1", field: "value" }
  const make = (url?: string) =>
    createBwsCli({
      binary: () => Promise.resolve(fake.path),
      vault,
      sessionDir,
      server: url === undefined ? {} : { url },
    })

  beforeEach(async () => {
    fake = fakeCommand("bws", "BWS_ACCESS_TOKEN", FAKE_BWS_TOKEN)
    fake.setAnswers({
      [GET]: JSON.stringify({ id: "secret1", key: "Lumo", value: SECRET }),
      [PROJECTS]: JSON.stringify([{ id: "project1", name: "eido" }]),
      [SECRETS]: JSON.stringify([
        {
          id: "secret1",
          key: "Lumo",
          value: SECRET,
          projectId: "project1",
          organizationId: "org1",
        },
        {
          id: "secret2",
          key: "Loose",
          value: OTHER,
          projectId: null,
          organizationId: "org1",
        },
      ]),
    })
    vault = new InMemoryVault()
    await vault.set(passTokenKey("bitwarden"), FAKE_BWS_TOKEN)
    sessionDir = join(fake.dir, "session")
    reader = make()
  })

  it("reads one secret by id, with the token in the environment and never the arguments", async () => {
    vi.stubEnv("BWS_PROFILE", "from the gate")
    expect(await reader.read(REFERENCE, "why")).toBe(SECRET)
    expect(fake.calls().map((call) => call.args.join(" "))).toEqual([GET])
    const { __CF_USER_TEXT_ENCODING: _macOnly, ...env } =
      fake.calls()[0]?.env ?? {}
    expect(env).toEqual({ HOME: sessionDir, BWS_ACCESS_TOKEN: FAKE_BWS_TOKEN })
  })

  it("signs in to the server the owner named", async () => {
    await make("https://vault.bitwarden.eu").read(REFERENCE, "why")
    expect(fake.calls()[0]?.env["BWS_SERVER_URL"]).toBe(
      "https://vault.bitwarden.eu"
    )
  })

  it("tells a bad secret from a refused token, and runs nothing with none", async () => {
    expect(
      await failure(reader.read({ ...REFERENCE, itemId: "gone" }, "why"))
    ).toBe("not_readable")
    await vault.set(passTokenKey("bitwarden"), "0.revoked")
    expect(await failure(reader.read(REFERENCE, "why"))).toBe("sign_in_failed")
    const before = fake.calls().length
    await vault.delete(passTokenKey("bitwarden"))
    expect(await failure(reader.items())).toBe("no_token")
    expect(fake.calls()).toHaveLength(before)
  })

  it.each(["{", "[]", '{"value":""}', '{"value":7}'])(
    "takes no value from the reply %s",
    async (reply) => {
      fake.setAnswers({ [GET]: reply })
      expect(await failure(reader.read(REFERENCE, "why"))).toBe("not_readable")
    }
  )

  it("lists names by project and leaves out the values the reply came with", async () => {
    const listed = await reader.items()
    expect(listed).toEqual({
      items: [
        {
          shareId: "project1",
          itemId: "secret1",
          vault: "eido",
          title: "Lumo",
          field: "value",
        },
        {
          shareId: "org1",
          itemId: "secret2",
          vault: "No project",
          title: "Loose",
          field: "value",
        },
      ],
    })
    expect(JSON.stringify(listed)).not.toContain(SECRET)
    expect(JSON.stringify(listed)).not.toContain(OTHER)
  })

  it("forgets the session bws keeps in its home directory", async () => {
    const state = join(sessionDir, ".config", "bws", "state")
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, "token"), "encrypted")
    await reader.forget()
    expect(existsSync(sessionDir)).toBe(false)
  })
})
