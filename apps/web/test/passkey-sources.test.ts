import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "vitest"

const WEB = fileURLToPath(new URL("..", import.meta.url))
const UI = fileURLToPath(new URL("../../../packages/ui/src", import.meta.url))

function sources(root: string, folders: readonly string[]): string[] {
  return folders.flatMap((folder) =>
    readdirSync(path.join(root, folder), { recursive: true, encoding: "utf8" })
      .filter((file) => /\.(?:tsx?|js|mjs)$/.test(file))
      .filter((file) => !file.includes("node_modules"))
      .map((file) => path.join(root, folder, file))
  )
}

const withoutComments = (code: string) =>
  code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")

/** The browser's credential store, however it is reached: by name, by index or taken apart. */
const REACHES =
  /navigator\s*(?:as\s+[^)]*\))?\s*!?\??\.?\s*(?:credentials\b|\[\s*["'`]credentials["'`])|\bcredentials\b[^}]*\}\s*=\s*(?:window\.|globalThis\.)?navigator/

test("invariant: only one module opens the passkey prompt", () => {
  const found = [
    ...sources(WEB, ["app", "components", "hooks", "lib", "public"]),
    path.join(WEB, "proxy.ts"),
    path.join(WEB, "instrumentation.ts"),
    ...sources(UI, ["."]),
  ]
    .filter((file) => REACHES.test(withoutComments(readFileSync(file, "utf8"))))
    .map((file) => path.relative(WEB, file))
  expect(found).toEqual([path.join("lib", "auth", "passkey.ts")])
})

test.each([
  "navigator.credentials.get({})",
  "window.navigator.credentials?.create",
  'navigator["credentials"].get()',
  "const { credentials } = navigator",
])("the check would catch %s", (code) => {
  expect(REACHES.test(code)).toBe(true)
})
