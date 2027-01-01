import { describe, expect, it } from "vitest"

import { buildBackupConfig } from "../backup/config.ts"
import { renderPlist } from "../backup/plist.ts"
import { buildPlist } from "../llama/launchd.ts"
import { pinnedBuild, repoint, withBuild } from "./agents.ts"
import { OLD } from "./test-support.ts"

const CURRENT = "/h/Application Support/eido-dev/app/current"
const llama = (root: string, build = "b1") =>
  buildPlist({
    home: "/h",
    node: "/node",
    launcher: `${root}/infra/llama/bin.ts`,
    env: {
      EIDO_MODEL_LOCK: `${root}/infra/model.lock`,
      EIDO_MODEL_DIR: "/h/models",
      EIDO_LLAMA_SERVER_BIN: `/h/e/llama.cpp/${build}/llama-server`,
    },
  })

describe("the other agents", () => {
  it.each(["/h/dev/eido's & co", `/h/e/app/versions/${OLD}`])(
    "moves the model's agent from %s to current, and nothing else in it",
    (root) => {
      expect(repoint(llama(root), "infra/llama/bin.ts", CURRENT)).toBe(
        llama(CURRENT)
      )
    }
  )

  it("moves the backup's agent", () => {
    const env = { EIDO_BACKUP_REPO: "/Volumes/B/r" }
    const backup = (root: string) =>
      renderPlist({
        config: buildBackupConfig({ env, home: "/h", repoRoot: root }),
        env,
        home: "/h",
        nodePath: "/node",
        binPath: `${root}/infra/backup/bin.ts`,
      })
    expect(repoint(backup("/dev/eido"), "infra/backup/bin.ts", CURRENT)).toBe(
      backup(CURRENT)
    )
  })

  it("leaves a plist alone that is right already or is not ours", () => {
    expect(
      repoint(llama(CURRENT), "infra/llama/bin.ts", CURRENT)
    ).toBeUndefined()
    expect(
      repoint("<string>/x/other</string>", "infra/llama/bin.ts", CURRENT)
    ).toBeUndefined()
  })

  it("moves the model's server to the build the new lock pins", () => {
    expect(withBuild(llama(CURRENT), "b1", "b2")).toBe(llama(CURRENT, "b2"))
    expect(pinnedBuild("# x\nllama_cpp_build: b11149\nz: 1\n")).toBe("b11149")
    expect(pinnedBuild("llama_cpp_build: ../x")).toBeUndefined()
    expect(pinnedBuild(undefined)).toBeUndefined()
  })
})
