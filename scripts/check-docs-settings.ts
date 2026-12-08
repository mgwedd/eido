// Fails when an EIDO_* setting read by code is missing from docs/reference/settings.md, or when
// that page documents a name no code reads.
// Why: the page is the owner's reference for every setting. A setting added without an entry, or
// an entry left behind after the code stopped reading it, makes the page wrong.
// A "name read by code" is an EIDO_* name in a tracked, non-test source file under apps, packages,
// infra or scripts, on a line that is not a comment. A documented name is a `###` or `####` heading
// that holds one name in backticks. Names the code mentions without reading are listed in IGNORED.
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

export const SETTINGS_DOC = "docs/reference/settings.md"

const SCAN_ROOTS = ["apps/", "packages/", "infra/", "scripts/"]
const SOURCE_FILE = /\.(ts|tsx|mts|swift|applescript)$/
// Tests, test support, fixtures, generated code and type declarations name settings to exercise
// them, not to read them.
const NOT_READ_BY_CODE = [
  /\.test\.tsx?$/,
  /\.test-support\.ts$/,
  /\.d\.ts$/,
  /(^|\/)(test|tests|Tests|fixtures|generated)\//,
]

// A whole name only: `EIDO_BRIDGE_` (a prefix in a template string), `DEFAULT_EIDO_PORT` and
// `__EIDO_KEEP__` (a marker inside a longer identifier) are not names.
const NAME = /\bEIDO_[A-Z0-9]+(?:_[A-Z0-9]+)*\b(?!_)/g
const HEADING_NAME = /^#{3,4}\s+`(EIDO_[A-Z0-9]+(?:_[A-Z0-9]+)*)`\s*$/

/** Names that appear in code without being a setting, each with the reason. Keep this short. */
export const IGNORED: { name: string; reason: string }[] = [
  {
    name: "EIDO_EOF",
    reason:
      "the heredoc delimiter in the generated host setup scripts (infra/host/plane-base.ts)",
  },
]

export type SourceFile = { path: string; text: string }

export type Problems = {
  /** Read by code, with no entry in the settings page. */
  undocumented: string[]
  /** Documented, but no code reads it. */
  unread: string[]
  /** Documented more than once. */
  duplicated: string[]
}

/** Whether a tracked path is source whose EIDO_* names count as settings the code reads. */
export function isReadingSource(path: string): boolean {
  return (
    SCAN_ROOTS.some((root) => path.startsWith(root)) &&
    SOURCE_FILE.test(path) &&
    !NOT_READ_BY_CODE.some((pattern) => pattern.test(path))
  )
}

function isCommentLine(line: string): boolean {
  const trimmed = line.trimStart()
  return (
    trimmed.startsWith("//") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("/*")
  )
}

/** Every EIDO_* name on a non-comment line of the given sources, sorted and without repeats. */
export function findSourceNames(files: SourceFile[]): string[] {
  const names = new Set<string>()
  for (const file of files) {
    if (!isReadingSource(file.path)) continue
    for (const line of file.text.split("\n")) {
      if (isCommentLine(line)) continue
      for (const match of line.matchAll(NAME)) names.add(match[0])
    }
  }
  return [...names].sort()
}

/** The names the settings page documents, in page order, repeats included. */
export function findDocNames(markdown: string): string[] {
  const names: string[] = []
  for (const line of markdown.split("\n")) {
    const match = HEADING_NAME.exec(line)
    if (match?.[1] !== undefined) names.push(match[1])
  }
  return names
}

export function compareSettings(
  sourceNames: string[],
  docNames: string[],
  ignored: readonly { name: string }[] = IGNORED
): Problems {
  const skip = new Set(ignored.map((entry) => entry.name))
  const read = new Set(sourceNames.filter((name) => !skip.has(name)))
  const documented = new Set(docNames)
  const seen = new Set<string>()
  const duplicated = new Set<string>()
  for (const name of docNames) {
    if (seen.has(name)) duplicated.add(name)
    seen.add(name)
  }
  return {
    undocumented: [...read].filter((name) => !documented.has(name)).sort(),
    unread: [...documented].filter((name) => !read.has(name)).sort(),
    duplicated: [...duplicated].sort(),
  }
}

export function hasProblems(problems: Problems): boolean {
  return (
    problems.undocumented.length > 0 ||
    problems.unread.length > 0 ||
    problems.duplicated.length > 0
  )
}

export function describeProblems(problems: Problems): string {
  const lines: string[] = []
  for (const name of problems.undocumented)
    lines.push(
      `  - ${name} is read by code but has no "### \`${name}\`" entry in ${SETTINGS_DOC}`
    )
  for (const name of problems.unread)
    lines.push(
      `  - ${name} is documented in ${SETTINGS_DOC} but no non-test code reads it (remove the entry, or add a reason to IGNORED if code names it for another purpose)`
    )
  for (const name of problems.duplicated)
    lines.push(`  - ${name} has more than one entry in ${SETTINGS_DOC}`)
  return lines.join("\n")
}

/** Reads the tracked sources and the settings page under `root`, and compares them. */
export function checkRepo(root: string): Problems & { names: number } {
  const paths = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter(isReadingSource)
  const files = paths.map((path) => ({
    path,
    text: readFileSync(join(root, path), "utf8"),
  }))
  const sourceNames = findSourceNames(files)
  const problems = compareSettings(
    sourceNames,
    findDocNames(readFileSync(join(root, SETTINGS_DOC), "utf8"))
  )
  return { ...problems, names: sourceNames.length }
}

function main(): void {
  const result = checkRepo(process.cwd())
  if (hasProblems(result)) {
    console.error(`FAIL: ${SETTINGS_DOC} and the code disagree:`)
    console.error(describeProblems(result))
    process.exit(1)
  }
  console.log(
    `ok: ${SETTINGS_DOC} documents every EIDO_* setting the code reads`
  )
}

if (import.meta.main) main()
