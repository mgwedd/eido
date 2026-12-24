import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { expect, test } from "vitest"

const ROOT = path.resolve(import.meta.dirname, "..")
const IMPORT = /(?:from|import)\s*\(?\s*"([^"]+)"/g

function fileOf(from: string, wanted: string): string | undefined {
  const base = wanted.startsWith("@/")
    ? path.join(ROOT, wanted.slice(2))
    : path.resolve(path.dirname(from), wanted)
  return [`${base}.ts`, `${base}.tsx`, path.join(base, "index.tsx")].find(
    (file) => existsSync(file)
  )
}

/** Each Node module the chat would take to the browser, and the file that asks for it. */
function nodeModulesFrom(entry: string): string[] {
  const seen = new Set([entry])
  const found: string[] = []
  for (const file of seen)
    for (const [, name = ""] of readFileSync(file, "utf8").matchAll(IMPORT)) {
      if (name.startsWith("node:"))
        found.push(`${path.relative(ROOT, file)} ${name}`)
      if (!name.startsWith("@/") && !name.startsWith(".")) continue
      const next = fileOf(file, name)
      if (next === undefined) throw new Error(`${file} imports ${name}`)
      seen.add(next)
    }
  // The uploads are deep in the graph: without them the walk has not followed the imports.
  expect([...seen]).toContain(path.join(ROOT, "lib/uploads.ts"))
  return found
}

test("nothing the chat loads in the browser needs a Node module", () => {
  expect(nodeModulesFrom(path.join(ROOT, "components/chat-shell.tsx"))).toEqual(
    []
  )
})
