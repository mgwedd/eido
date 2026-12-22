import { chmodSync, existsSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { fakePass } from "./fake-pass-cli.test-support"
import type { FakePass } from "./fake-pass-cli.test-support"
import { installPassCli, passCliConfig } from "./install"

let fake: FakePass
beforeEach(() => {
  fake = fakePass()
})
afterEach(() => {
  fake.cleanup()
})

describe("passCliConfig", () => {
  const sha256 = "a".repeat(64)

  it("is off unless both values are set", () => {
    expect(passCliConfig({})).toBeUndefined()
    expect(
      passCliConfig({ EIDO_PASS_CLI_PATH: "", EIDO_PASS_CLI_SHA256: "" })
    ).toBeUndefined()
    expect(
      passCliConfig({
        EIDO_PASS_CLI_PATH: "/opt/pass-cli",
        EIDO_PASS_CLI_SHA256: sha256,
      })
    ).toEqual({ path: "/opt/pass-cli", sha256 })
  })

  it.each([
    [{ EIDO_PASS_CLI_PATH: "/opt/pass-cli" }, "must be set together"],
    [{ EIDO_PASS_CLI_SHA256: sha256 }, "must be set together"],
    [
      { EIDO_PASS_CLI_PATH: "pass-cli", EIDO_PASS_CLI_SHA256: sha256 },
      "absolute path",
    ],
    [
      { EIDO_PASS_CLI_PATH: "/opt/pass-cli", EIDO_PASS_CLI_SHA256: "A" },
      "lowercase SHA-256",
    ],
  ])("refuses %j", (env, message) => {
    expect(() => passCliConfig(env)).toThrow(message)
  })
})

describe("installPassCli", () => {
  it("runs a private copy of the pinned bytes", async () => {
    const copy = await installPassCli(fake, join(fake.dir, "data"))
    expect(copy?.path).not.toBe(fake.path)
    expect(await copy?.verified()).toBe(copy?.path)
    await copy?.remove()
    expect(readdirSync(join(fake.dir, "data", "bin"))).toEqual([])
  })

  // Windows has no permission bits for "others can write it".
  it.skipIf(process.platform === "win32")(
    "leaves Pass off when the file changed, is missing or others can write it",
    async () => {
      const directory = join(fake.dir, "data")
      expect(
        await installPassCli(
          { ...fake, path: join(fake.dir, "none") },
          directory
        )
      ).toBeUndefined()
      chmodSync(fake.path, 0o777)
      expect(await installPassCli(fake, directory)).toBeUndefined()
      expect(existsSync(directory)).toBe(false)
      chmodSync(fake.path, 0o700)
      writeFileSync(fake.path, "an update")
      expect(await installPassCli(fake, directory)).toBeUndefined()
    }
  )
})
