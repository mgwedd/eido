import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, test } from "vitest"

const web = fileURLToPath(new URL("..", import.meta.url))
const MAX_CHARACTERS = 200

type Tip = { label: string | null; text: string }

/** The tips a file writes out: what stands in `<InfoTip>`, and every `tip` prop that ends in one. */
function tipsIn(source: string): Tip[] {
  const file = ts.createSourceFile(
    "file.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  )
  const constants = new Map<string, string>()
  const tips: Tip[] = []

  /** The words of an expression; `…` stands for a part only known while it runs. */
  const words = (node: ts.Node | undefined): string | null => {
    if (node === undefined) return null
    if (ts.isJsxExpression(node)) return words(node.expression)
    if (ts.isStringLiteralLike(node)) return node.text
    if (ts.isIdentifier(node)) return constants.get(node.text) ?? null
    if (ts.isTemplateExpression(node))
      return (
        node.head.text +
        node.templateSpans.map((span) => `…${span.literal.text}`).join("")
      )
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.PlusToken
    )
      return `${words(node.left) ?? "…"}${words(node.right) ?? "…"}`
    return null
  }
  /** Both sides of a choice, so neither hides behind the other. */
  const each = (node: ts.Node | undefined): string[] => {
    if (node !== undefined && ts.isJsxExpression(node))
      return each(node.expression)
    if (node !== undefined && ts.isConditionalExpression(node))
      return [...each(node.whenTrue), ...each(node.whenFalse)]
    if (node !== undefined && ts.isObjectLiteralExpression(node))
      return node.properties.flatMap((property) =>
        ts.isPropertyAssignment(property) && property.name.getText() === "text"
          ? each(property.initializer)
          : []
      )
    const text = words(node)
    return text === null ? [] : [text]
  }

  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const text = words(node.initializer)
      if (text !== null) constants.set(node.name.text, text)
    }
    if (
      ts.isJsxElement(node) &&
      node.openingElement.tagName.getText() === "InfoTip"
    ) {
      const attribute = node.openingElement.attributes.properties.find(
        (item) => ts.isJsxAttribute(item) && item.name.getText() === "label"
      )
      const label =
        attribute !== undefined && ts.isJsxAttribute(attribute)
          ? words(attribute.initializer)
          : null
      for (const child of node.children) {
        const texts = ts.isJsxText(child)
          ? [child.text.replace(/\s+/g, " ").trim()]
          : each(child)
        for (const text of texts) if (text !== "") tips.push({ label, text })
      }
    }
    if (ts.isJsxAttribute(node) && node.name.getText() === "tip")
      for (const text of each(node.initializer))
        tips.push({ label: null, text })
    ts.forEachChild(node, visit)
  }
  visit(file)
  return tips
}

/** Why a tip breaks the rule, or null. */
function problem({ label, text }: Tip): string | null {
  if (text.length > MAX_CHARACTERS) return `${text.length} characters`
  if ((text.match(/[.!?](?=\s|$)/g) ?? []).length > 2)
    return "over two sentences"
  if (label !== null && /^(info|help|more|details|about)\b\W*$/i.test(label))
    return `the label "${label}" does not say what it explains`
  return null
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return name.endsWith(".tsx") ? [path] : []
  })
}

test("every tip in the app is short, and its label says what it explains", () => {
  const tips = ["app", "components"]
    .flatMap((dir) => sources(join(web, dir)))
    .flatMap((path) =>
      tipsIn(readFileSync(path, "utf8")).map((tip) => ({ path, tip }))
    )
  // Nothing found would mean the reader no longer knows how a tip is written.
  expect(tips.map(({ tip }) => tip.label)).toContain("About Sign-off")
  expect(
    tips.flatMap(({ path, tip }) => {
      const why = problem(tip)
      return why === null ? [] : [`${relative(web, path)}: ${why}: ${tip.text}`]
    })
  ).toEqual([])
  // It reads every source file of the app.
}, 30_000)

describe("the reader finds a tip however it is written", () => {
  const long = "x".repeat(MAX_CHARACTERS + 1)
  test.each([
    [
      "text over lines",
      `<InfoTip label="a b">\n  One\n  two.\n</InfoTip>`,
      "One two.",
    ],
    ["a string", `<InfoTip label="a b">{"One."}</InfoTip>`, "One."],
    [
      "a constant",
      `const T = "One."; <InfoTip label="a b">{T}</InfoTip>`,
      "One.",
    ],
    [
      "a template",
      "<InfoTip label='a b'>{`One ${n} two.`}</InfoTip>",
      "One … two.",
    ],
    ["a sum", `<InfoTip label="a b">{"One " + "two."}</InfoTip>`, "One two."],
    ["a tip prop", `<Group title="T" tip="One." />`, "One."],
    ["a tip object", `<F tip={{ label: "a b", text: "One." }} />`, "One."],
  ])("%s", (_, source, text) => {
    expect(tipsIn(source).map((tip) => tip.text)).toEqual([text])
  })

  test("both sides of a choice", () => {
    expect(
      tipsIn(`<InfoTip label="a b">{x ? "One." : "Two."}</InfoTip>`).map(
        (tip) => tip.text
      )
    ).toEqual(["One.", "Two."])
  })

  test.each([
    ["200 characters", "a b", "x".repeat(MAX_CHARACTERS), null],
    ["201 characters", "a b", long, "201 characters"],
    ["two sentences", "a b", "One 1.5. Two.", null],
    ["three sentences", "a b", "One. Two. Three.", "over two sentences"],
    [
      "a label that says nothing",
      "Info",
      "One.",
      'the label "Info" does not say what it explains',
    ],
  ])("%s", (_, label, text, why) => {
    expect(problem({ label, text })).toBe(why)
  })
})
