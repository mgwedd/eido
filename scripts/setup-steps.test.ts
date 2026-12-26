import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, test } from "vitest"
import {
  FEATURES,
  type SetupAction,
  type SetupFeature,
} from "../packages/schemas/src/setup/index.ts"
import {
  actionProblem,
  declarationProblems,
  noteProblem,
  problemsIn,
  type Repo,
} from "./setup-steps.ts"

const repo: Repo = {
  scripts: new Set(["stack:setup"]),
  infraScripts: new Set(["llama"]),
  read: (path) =>
    path === "docs/guide.md" ? "# Guide\n\n## Native app (APNs)\n" : undefined,
}

const terminal = (command: string): SetupAction => ({
  kind: "terminal",
  label: "Run",
  command,
})
const guide = (path: string): SetupAction => ({
  kind: "link",
  label: "Read",
  url: `https://github.com/mgwedd/eido/blob/main/${path}`,
})
const setting = (
  key: string,
  field: { ask?: string; value?: string }
): SetupAction => ({
  kind: "setting",
  label: "Save",
  settings: [{ key, ...field }],
})

describe("actionProblem", () => {
  test.each([
    terminal("pnpm stack:setup"),
    terminal("pnpm --filter @eido/infra llama install"),
    terminal("open -a Tailscale"),
    guide("docs/guide.md"),
    guide("docs/guide.md#native-app-apns"),
    { kind: "link", label: "Get it", url: "https://example.com/x" } as const,
    setting("EIDO_UPDATE_CHECK", { value: "1" }),
    setting("EIDO_PROTON_USERNAME", { ask: "Your address" }),
  ])("lets a real next step through: %o", (action) => {
    expect(actionProblem(action, repo)).toBeUndefined()
  })

  test.each([
    [terminal("pnpm stack:setpu"), "there is no script stack:setpu"],
    [
      terminal("X=1 pnpm --silent --filter @eido/infra stack:setup > $p"),
      "there is no script stack:setup",
    ],
    [terminal("pnpm stack:setup && pnpm llama"), "there is no script llama"],
    [guide("docs/gone.md"), "there is no docs/gone.md"],
    [guide("docs/guide.md#moved"), "docs/guide.md has no heading for #moved"],
  ])("names what is not there: %o", (action, problem) => {
    expect(actionProblem(action, repo)).toBe(problem)
  })

  test.each([
    "EIDO_BRIDGE_HOST",
    "EIDO_BRIDGE_CERT_SHA256",
    "EIDO_WEBAUTHN_ORIGIN",
    "EIDO_GATE_KEYCHAIN_PATH",
    "EIDO_STACK_PLANE",
    "EIDO_CORE_ROLE_PUBLIC_KEY",
    "EIDO_TAILNET_HOST",
    "EIDO_DEV_VAULT",
    "EIDO_PASS_CLI_PATH",
  ])("keeps %s out of the app", (key) => {
    expect(actionProblem(setting(key, { ask: "Value" }), repo)).toBe(
      `${key} is never set from the app`
    )
  })

  test("refuses a value the stack would refuse, and a field that asks nothing", () => {
    expect(
      actionProblem(setting("EIDO_UPDATE_CHECK", { value: "yes" }), repo)
    ).toBe("EIDO_UPDATE_CHECK must be 0 or 1")
    expect(actionProblem(setting("EIDO_TYPO", { ask: "Value" }), repo)).toBe(
      "EIDO_TYPO is not a stack setting"
    )
    expect(actionProblem(setting("EIDO_FILES_SYNC", {}), repo)).toBe(
      "EIDO_FILES_SYNC needs either a question or a fixed value"
    )
  })
})

test("declarationProblems says which step or answer is wrong", () => {
  const feature: SetupFeature = {
    id: "mail",
    title: "Mail",
    group: "mail",
    tip: "Mail.",
    steps: [
      { id: "app", version: 1, title: "Do it", action: terminal("pnpm gone") },
    ],
    checks: [
      {
        id: "mail.app",
        codes: {
          there: { level: "ok", says: "There." },
          broken: {
            level: "warn",
            says: "Broken.",
            fix: guide("docs/gone.md"),
          },
        },
      },
    ],
  }
  expect(declarationProblems([feature], repo)).toEqual([
    "mail/app: there is no script gone",
    "mail.app broken: there is no docs/gone.md",
  ])
})

describe("noteProblem", () => {
  const note = { title: "Faster", text: "It is faster.", kind: "better" }
  const problem = (name: string, value: unknown) =>
    noteProblem(name, JSON.stringify(value))

  test("takes a dated and numbered note that fits the schema", () => {
    expect(problem("2026-12-24-10-faster-mail.json", note)).toBeUndefined()
  })

  test("refuses another name, another shape, broken JSON and dashes", () => {
    const name = "2026-12-24-10-faster.json"
    expect(problem("faster.json", note)).toMatch(/^faster\.json: name it/)
    expect(problem("2026-12-24-faster.json", note)).toMatch(/: name it/)
    expect(problem(name, { ...note, kind: "big" })).toMatch(
      /^2026-12-24-10-faster\.json: .*kind/
    )
    expect(noteProblem(name, "{")).toBe(`${name}: not JSON`)
    expect(problem(name, { ...note, text: "Fast — very." })).toBe(
      `${name}: write it without dashes`
    )
  })
})

describe("the repo", () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true })
  })
  const repoWith = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), "setup-steps-"))
    dirs.push(root)
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    return root
  }

  test("is up to date, and every step and fix names something real", () => {
    const root = fileURLToPath(new URL("..", import.meta.url))
    expect(problemsIn(root, FEATURES)).toEqual([])
  })

  test("fails on a steps file that lags behind and on a stray file", () => {
    const root = repoWith({
      "whats-new/steps.json": '[{"step":"old/step"}]\n',
      "whats-new/notes.txt": "hello",
    })
    expect(problemsIn(root, [])).toEqual([
      "steps.json is not what the setup declares now; run: pnpm check:setup-steps --write",
      "notes.txt: name it <year>-<month>-<day>-<two digits>-<words>.json",
    ])
    expect(
      problemsIn(repoWith({ "whats-new/steps.json": "[]\n" }), [])
    ).toEqual([])
  })
})
