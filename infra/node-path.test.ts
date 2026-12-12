import { describe, expect, test } from "vitest"
import { stableNodePath } from "./node-path"

const CELLAR = "/opt/homebrew/Cellar/node/26.5.0/bin/node"

function links(table: Record<string, string>) {
  return (path: string): string => {
    const target = table[path]
    if (target === undefined) throw new Error(`ENOENT ${path}`)
    return target
  }
}

describe("stableNodePath", () => {
  test("replaces a Cellar path with the symlink that points at it", () => {
    const realpath = links({
      "/opt/homebrew/bin/node": CELLAR,
      [CELLAR]: CELLAR,
    })
    expect(stableNodePath(CELLAR, realpath)).toBe("/opt/homebrew/bin/node")
  })

  test("keeps a Cellar path when the symlink points at another version", () => {
    const realpath = links({
      "/opt/homebrew/bin/node": "/opt/homebrew/Cellar/node/27.0.0/bin/node",
      [CELLAR]: CELLAR,
    })
    expect(stableNodePath(CELLAR, realpath)).toBe(CELLAR)
  })

  test("keeps a Cellar path when no symlink exists", () => {
    expect(stableNodePath(CELLAR, links({ [CELLAR]: CELLAR }))).toBe(CELLAR)
  })

  test("falls back to the Intel prefix symlink", () => {
    const cellar = "/usr/local/Cellar/node/26.5.0/bin/node"
    const realpath = links({ "/usr/local/bin/node": cellar, [cellar]: cellar })
    expect(stableNodePath(cellar, realpath)).toBe("/usr/local/bin/node")
  })

  test("leaves a node outside the Cellar alone", () => {
    const nvm = "/Users/me/.nvm/versions/node/v24.16.0/bin/node"
    expect(stableNodePath(nvm, links({}))).toBe(nvm)
  })
})
