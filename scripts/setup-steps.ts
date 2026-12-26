// Keeps whats-new/ and the guided setup's declarations true (ADR 0025).
// `--write` writes whats-new/steps.json: every setup step with its version, so an update can say
// what it will ask of the person before any of the new version's code runs. Without it, this fails when
//   - that file is not what packages/schemas/src/setup declares now;
//   - another file in whats-new/ is not a dated and numbered note that fits the WhatsNew schema;
//   - a step or a fix names a command, a guide or a setting that is not there, or a setting that
//     chooses who may reach eido or where its secrets live: those stay in Terminal.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { API_REFUSED_KEYS, settingProblem } from "../infra/stack/settings.ts"
import {
  FEATURES,
  stepNotes,
  type SetupAction,
  type SetupFeature,
} from "../packages/schemas/src/setup/index.ts"
import { validateWhatsNew } from "../packages/schemas/src/generated/validators.ts"

const DIR = "whats-new"
export const STEPS_FILE = "steps.json"
const NOTE_NAME = /^\d{4}-\d{2}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*\.json$/
const GUIDES = "https://github.com/mgwedd/eido/blob/main/"

/** Settings that decide who reaches eido, what it trusts and where it keeps its secrets. */
const GUARDED =
  /WEBAUTHN|ALLOWED_HOSTS|_HOST$|HOST_|VAULT|KEYCHAIN|SHA256|CERT|PLANE|SOCKET|_DIR$|_KEY$|REDIRECT|REMOTE|SURFACES/

const stepsText = (features: readonly SetupFeature[]): string =>
  `${JSON.stringify(stepNotes(features), null, 2)}\n`

/** What is wrong with one note, or undefined. */
export function noteProblem(name: string, text: string): string | undefined {
  if (!NOTE_NAME.test(name))
    return `${name}: name it <year>-<month>-<day>-<two digits>-<words>.json`
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return `${name}: not JSON`
  }
  const checked = validateWhatsNew(value)
  if (!checked.ok) return `${name}: ${checked.errors.join("; ")}`
  return /[—–]/.test(`${checked.value.title} ${checked.value.text}`)
    ? `${name}: write it without dashes`
    : undefined
}

export type Repo = {
  /** Scripts of the root package.json. */
  scripts: ReadonlySet<string>
  /** Scripts of infra/package.json, run with `pnpm --filter @eido/infra`. */
  infraScripts: ReadonlySet<string>
  /** The text of a file in the repo, or undefined when it is not there. */
  read: (path: string) => string | undefined
}

/** The anchor GitHub gives a heading. */
const anchorOf = (heading: string): string =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .trim()
    .replaceAll(" ", "-")

function commandProblem(command: string, repo: Repo): string | undefined {
  for (const [, infra, script = ""] of command.matchAll(
    /\bpnpm(?: --silent)?( --filter @eido\/infra)? ([a-z][\w:-]*)/g
  )) {
    const known = infra === undefined ? repo.scripts : repo.infraScripts
    if (!known.has(script)) return `there is no script ${script}`
  }
  return undefined
}

function guideProblem(url: string, repo: Repo): string | undefined {
  if (!url.startsWith(GUIDES)) return undefined
  const [path = "", anchor] = url.slice(GUIDES.length).split("#")
  const text = repo.read(path)
  if (text === undefined) return `there is no ${path}`
  const anchors = [...text.matchAll(/^#+ (.+)$/gm)].map(([, heading = ""]) =>
    anchorOf(heading)
  )
  return anchor === undefined || anchors.includes(anchor)
    ? undefined
    : `${path} has no heading for #${anchor}`
}

/** What is wrong with what one step or fix does, or undefined. */
export function actionProblem(
  action: SetupAction,
  repo: Repo
): string | undefined {
  if (action.kind === "terminal") return commandProblem(action.command, repo)
  if (action.kind === "link") return guideProblem(action.url, repo)
  if (action.kind !== "setting") return undefined
  for (const { key, ask, value } of action.settings) {
    if (GUARDED.test(key) || API_REFUSED_KEYS.has(key))
      return `${key} is never set from the app`
    if ((ask === undefined) === (value === undefined))
      return `${key} needs either a question or a fixed value`
    const problem = settingProblem(key, value ?? "")
    if (problem !== undefined) return problem
  }
  return undefined
}

export const declarationProblems = (
  features: readonly SetupFeature[],
  repo: Repo
): string[] =>
  features.flatMap((feature) => {
    const actions = [
      ...feature.steps.map(
        ({ id, action }) => [`${feature.id}/${id}`, action] as const
      ),
      ...feature.checks.flatMap(({ id, codes }) =>
        Object.entries(codes).flatMap(([code, { fix }]) =>
          fix === undefined ? [] : [[`${id} ${code}`, fix] as const]
        )
      ),
    ]
    return actions.flatMap(([where, action]) => {
      const problem = actionProblem(action, repo)
      return problem === undefined ? [] : [`${where}: ${problem}`]
    })
  })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Everything wrong with the folder and the declarations, one line each. */
export function problemsIn(
  root: string,
  features: readonly SetupFeature[]
): string[] {
  const read = (path: string): string | undefined =>
    existsSync(join(root, path))
      ? readFileSync(join(root, path), "utf8")
      : undefined
  const scriptsOf = (path: string): Set<string> => {
    const parsed: unknown = JSON.parse(read(path) ?? "{}")
    const scripts = isRecord(parsed) ? parsed["scripts"] : undefined
    return new Set(isRecord(scripts) ? Object.keys(scripts) : [])
  }
  const names = existsSync(join(root, DIR)) ? readdirSync(join(root, DIR)) : []
  return [
    ...(read(`${DIR}/${STEPS_FILE}`) === stepsText(features)
      ? []
      : [
          `${STEPS_FILE} is not what the setup declares now; run: pnpm check:setup-steps --write`,
        ]),
    ...names
      .filter((name) => name !== STEPS_FILE)
      .flatMap((name) => noteProblem(name, read(`${DIR}/${name}`) ?? "") ?? []),
    ...declarationProblems(features, {
      scripts: scriptsOf("package.json"),
      infraScripts: scriptsOf("infra/package.json"),
      read,
    }),
  ]
}

function main(): void {
  const root = fileURLToPath(new URL("..", import.meta.url))
  if (process.argv.includes("--write"))
    writeFileSync(join(root, DIR, STEPS_FILE), stepsText(FEATURES))
  const problems = problemsIn(root, FEATURES)
  for (const problem of problems) console.error(`FAIL: ${problem}`)
  if (problems.length > 0) process.exit(1)
  console.log(`${DIR}: ok`)
}

if (import.meta.main) main()
