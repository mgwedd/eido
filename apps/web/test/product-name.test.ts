import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { expect, test } from "vitest"

const web = fileURLToPath(new URL("..", import.meta.url))

/** The words a file writes, without its comments. */
function wordsIn(path: string): string[] {
  const file = ts.createSourceFile(
    path,
    readFileSync(join(web, path), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
  const words: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isStringLiteralLike(node) ||
      ts.isJsxText(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddleOrTemplateTail(node)
    )
      words.push(node.text)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return words
}

test("the product is eido, also where a sentence starts with it", () => {
  const files = ["app", "components", "hooks", "lib"].flatMap((folder) =>
    readdirSync(join(web, folder), { recursive: true })
      .map((path) => join(folder, String(path)))
      .filter((path) => /\.tsx?$/.test(path))
  )
  const said = [...files, "proxy.ts"].flatMap((path) =>
    wordsIn(path)
      // Eido Helper is another program, and macOS shows it by that name.
      .filter((words) => /\bEido\b(?! Helper)/.test(words))
      .map((words) => `${path}: ${words.trim()}`)
  )
  expect(said).toEqual([])
}, 30_000)
