import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { expect, test } from "vitest"

// The pages before the chat are gone, so no text may send the owner to one by its name. The cards'
// names are in lib/things.ts.

const repo = fileURLToPath(new URL("../../..", import.meta.url))
const OLD =
  /\b(?:in|on|to|from|the) (?:Queue|Activity|Today|Settings|Ledger|Admin)\b|^Activity shows|\bre-?pin(?:s|ned|ning)?\b/i
/** "today" and "the queue" are words the owner may type; only a capital names a page. */
const namesOldPage = (text: string): boolean => {
  const found = OLD.exec(text)?.[0]
  return found !== undefined && (/pin/i.test(found) || /[A-Z]\w+$/.test(found))
}

/** Every text a file writes out, as one line each. Addresses and codes have no space in them. */
function textsIn(path: string): string[] {
  const texts: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isJsxText(node) ||
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    )
      texts.push(node.text.replace(/\s+/g, " ").trim())
    ts.forEachChild(node, visit)
  }
  visit(
    ts.createSourceFile(
      path,
      readFileSync(path, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    )
  )
  return texts.filter((text) => text.includes(" "))
}

const sources = (path: string): string[] =>
  statSync(path).isDirectory()
    ? readdirSync(path).flatMap((name) => sources(join(path, name)))
    : /\.tsx?$/.test(path)
      ? [path]
      : []

test("no text names a page that is gone", () => {
  const files = [
    "apps/web/app",
    "apps/web/components",
    "apps/web/lib",
    "packages/schemas/src/access/words.ts",
    "packages/schemas/src/gate-audit-actions.ts",
  ].flatMap((path) => sources(join(repo, path)))
  const texts = files.flatMap((path) =>
    textsIn(path).map((text) => ({ path, text }))
  )
  expect(texts.map(({ text }) => text)).toContain("Waiting for you")
  expect(
    texts
      .filter(({ text }) => namesOldPage(text))
      .map(({ path, text }) => `${relative(repo, path)}: ${text}`)
  ).toEqual([])
  // It reads every source file of the app, which takes a busy machine more than five seconds.
}, 30_000)

test.each([
  ["Waiting in Queue", true],
  ["Re-pin in Connections", true],
  ["You changed it in Settings", true],
  ["show the queue", false],
  ["1 event today", false],
  ["Turn it on in System Settings", false],
])("%s names an old page: %s", (text, names) => {
  expect(namesOldPage(text)).toBe(names)
})
