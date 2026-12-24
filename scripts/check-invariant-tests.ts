import { readdirSync, readFileSync } from "node:fs"
import { join, relative, sep } from "node:path"

export const REQUIRED_TESTS: [path: string, name: string][] = [
  [
    "packages/gate/src/internal/approvals.test.ts",
    "invariant: approval replay and a second assertion are refused",
  ],
  [
    "packages/gate/src/internal/approvals.test.ts",
    "invariant: a nonce from another intent is refused",
  ],
  [
    "packages/gate/src/internal/approvals.test.ts",
    "invariant: a nonce the gate never issued is refused",
  ],
  [
    "packages/gate/src/internal/approvals.test.ts",
    "invariant: a nonce after it was used is refused",
  ],
  [
    "packages/gate/src/internal/approvals.test.ts",
    "invariant: a superseded nonce is refused",
  ],
  [
    "packages/gate/src/internal/approvals.test.ts",
    "invariant: approval is rejected with an alert when %s",
  ],
  [
    "packages/gate/src/internal/approvals.test.ts",
    "invariant: wrong origin or RP id is refused (%s)",
  ],
  [
    "packages/gate/src/internal/executor.test.ts",
    "invariant: executor refuses tampered approved payloads before transport",
  ],
  [
    "packages/gate/src/internal/egress.test.ts",
    "invariant: proxy refuses hosts, methods, and paths outside the pinned manifest",
  ],
  [
    "packages/gate/src/internal/intents.test.ts",
    "invariant: an edit that changes the tier is refused instead of replacing the approval card",
  ],
  [
    "packages/gate/src/internal/intents.test.ts",
    "invariant: a forbidden edit is refused and leaves the original pending",
  ],
  [
    "packages/gate/src/internal/connectors.test.ts",
    "invariant: manifest tool drift disables the connector until re-reviewed",
  ],
  [
    "packages/gate/src/internal/audit.test.ts",
    "invariant: tampering with an audit row breaks the chain",
  ],
  [
    "packages/gate/src/internal/audit.test.ts",
    "invariant: audit chain is append-only and verifies from sequence one",
  ],
  [
    "packages/gate/src/internal/vault/authorized-call.test.ts",
    "invariant: revoked grant disables and audits the connector without retry",
  ],
  // The promises no access setting can break (ADR 0023).
  [
    "packages/gate/src/internal/assistant/promises.test.ts",
    "invariant: a password or a sign-in code never appears in any tool answer",
  ],
  [
    "packages/gate/src/internal/assistant/promises.test.ts",
    "invariant: nothing a topic guess says lets a step run unasked",
  ],
  [
    "packages/gate/src/internal/decisions/places.test.ts",
    "invariant: no topic, however drawn, lets a step do more than the same rules without it",
  ],
  [
    "packages/gate/src/internal/decisions/run.test.ts",
    "invariant: a tap on record never lets a flagged step run, or one of a kind that takes the passkey",
  ],
  [
    "packages/gate/src/internal/decisions/run.test.ts",
    "invariant: closing a line takes effect on something already waiting",
  ],
  [
    "packages/gate/src/internal/phone-routes.test.ts",
    "invariant: a tap never approves a kind that tells others or cannot be undone, at any dial and under any line",
  ],
  [
    "packages/gate/src/internal/phone-routes.test.ts",
    "invariant: a tap never approves flagged material, whatever its kind",
  ],
  // What was altered after it was approved takes a new signature (ADR 0024).
  [
    "packages/gate/src/internal/altered-approval.test.ts",
    "invariant: a tap never approves what was altered and put up again, nor an edit of it",
  ],
]

// The portable Wave 1 isolation tests (#56): the data plane's environment and config, the
// data-plane listener's 404s, and the parse child's network and environment fences. The fourth
// group, the dependency boundary, is the //#check:deps and //#check:deps-fixture tasks.
export const ISOLATION_TESTS: [path: string, name: string][] = [
  [
    "packages/core/src/planes/planes.test.ts",
    "isolation: the data plane gets only its allowlisted variables and no control DB path",
  ],
  [
    "packages/core/src/planes/planes.test.ts",
    "isolation: the long-lived data plane runs without the variables its parent held",
  ],
  [
    "packages/core/src/planes/planes.test.ts",
    "isolation: the data-plane source has no handle to, or path for, the gate's control DB",
  ],
  [
    "packages/gate/src/internal/api.test.ts",
    "isolation: every write-ish or control route answers 404 and leaves the control database unchanged",
  ],
  [
    "packages/core/src/parsers/parse-document.test.ts",
    "isolation: the parse child cannot open a network connection or resolve a name",
  ],
  [
    "packages/core/src/parsers/parse-document.test.ts",
    "isolation: the parse child starts with no credential, proxy or token variable, even when the parent has them",
  ],
  [
    "packages/core/src/parsers/no-network.test.ts",
    "isolation: the preload blocks %s",
  ],
]

/** Returns "path: name" for every required test whose name is not quoted in its source file. */
export function findMissingTests(
  required: [path: string, name: string][],
  read: (path: string) => string
): string[] {
  const missing: string[] = []
  for (const [path, requiredName] of required) {
    if (!read(path).includes(`"${requiredName}"`)) {
      missing.push(`${path}: ${requiredName}`)
    }
  }
  return missing
}

const GATE = "packages/gate/src/internal"

/** The signed settings that decided access before the access rules did (ADR 0023). */
const OLD_TABLES = /\bapproved_(?:policy|assistant_access)\b/

/** What makes the old tables and seals them, and reads nothing from them. */
const KEEPS_OLD_TABLES: readonly string[] = [
  `${GATE}/control-db.ts`,
  `${GATE}/control-checkpoint.ts`,
]

/**
 * Whether anything could let a step or an answer go without asking the access rules: gate code
 * outside `access/` that reads the settings from before them. `files` is each source file's path,
 * with `/`, and its text.
 */
export function findWaysAround(
  files: readonly (readonly [path: string, text: string])[]
): string[] {
  return files.flatMap(([path, text]) =>
    path.startsWith(`${GATE}/access/`) ||
    /\.test(?:-support)?\.ts$|\/test-fixtures\.ts$/.test(path) ||
    KEEPS_OLD_TABLES.includes(path) ||
    !OLD_TABLES.test(text)
      ? []
      : [`${path} reads a table the access rules replaced`]
  )
}

/** Each tool in the catalogue that does not say which part of the owner's life it is about. */
export function findToolsWithoutArea(source: string): string[] {
  const start = source.indexOf("export const ASSISTANT_TOOLS")
  if (start < 0) return ["there is no ASSISTANT_TOOLS"]
  const tools = source
    .slice(start)
    .split(/^ {2}\{$/m)
    .slice(1)
  if (tools.length === 0) return ["ASSISTANT_TOOLS lists no tool"]
  return tools.flatMap((tool) =>
    /^ {4}areas: (?:"status"|LOOK_AREAS|ACCESS_AREAS|\[")/m.test(tool)
      ? []
      : [`${/^ {4}name: "([^"]+)"/m.exec(tool)?.[1] ?? "a tool"} has no area`]
  )
}

function sources(dir: string): [string, string][] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => {
      const path = join(dir, name)
      return [
        relative(".", path).split(sep).join("/"),
        readFileSync(path, "utf8"),
      ]
    })
}

function main(): void {
  const around = [
    ...findWaysAround(sources("packages/gate/src")),
    ...findToolsWithoutArea(readFileSync(`${GATE}/assistant/tools.ts`, "utf8")),
  ]
  if (around.length > 0) {
    console.error(
      "FAIL: something goes around the access rules (ADR 0023):\n" +
        around.map((problem) => `  - ${problem}`).join("\n")
    )
    process.exit(1)
  }
  const required = [...REQUIRED_TESTS, ...ISOLATION_TESTS]
  const missing = findMissingTests(required, (path) =>
    readFileSync(path, "utf8")
  )
  if (missing.length > 0) {
    console.error(
      "FAIL: required named invariant or isolation tests are missing or renamed:\n" +
        missing.map((name) => `  - ${name}`).join("\n")
    )
    process.exit(1)
  }
  console.log(
    `ok: found all ${String(REQUIRED_TESTS.length)} named invariant tests and ${String(ISOLATION_TESTS.length)} isolation tests`
  )
}

if (import.meta.main) main()
