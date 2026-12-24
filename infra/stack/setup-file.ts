// `setup.json` in the stack dir: what the person did about each setup step, and what eido repaired by
// itself (ADR 0024). The supervisor and the terminal doctor write it; the gate only sees it through
// the supervisor's GET /setup. It holds ids, versions and times, never a value the person typed.
// A file that cannot be read is moved aside, not fatal: steps a check can prove are noticed again,
// and the rest are asked once more.
import {
  validateStackSetup,
  type Repair,
  type StackSetup,
  type StepRecord,
} from "@eido/schemas"

import { pathsFor, stackDirOf, type Env, type Platform } from "./config.ts"
import type { FileStat } from "./settings.ts"

export const SETUP_FILE = "setup.json"

/** How many repairs are remembered; the reply's schema holds no more. */
export const MAX_REPAIRED = 20
const MAX_RECORDS = 256

export type SetupFileState = Pick<StackSetup, "records" | "repaired">

export type SetupFileDeps = {
  platform: Platform
  env: Env
  home: string
  files: {
    read: (path: string) => string | undefined
    stat: (path: string) => FileStat | undefined
    ensurePrivateDir: (path: string) => void
    rename: (from: string, to: string) => void
    /** Replaces the file atomically at mode 0600. */
    replace: (path: string, text: string) => void
  }
  now: () => number
  log: (line: string) => void
}

const setupFilePath = (deps: SetupFileDeps): string =>
  pathsFor(deps.platform).join(
    stackDirOf(deps.platform, deps.env, deps.home),
    SETUP_FILE
  )

const at = (deps: SetupFileDeps): string => new Date(deps.now()).toISOString()

/** The file's content when it is whole and every entry is one this version can read. */
function parse(text: string): SetupFileState | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== "object" || value === null) return undefined
  // The schema of the reply that carries both lists checks them here too.
  const checked = validateStackSetup({
    install: { platform: "darwin", plane: "single" },
    facts: [],
    ...value,
  })
  return checked.ok
    ? { records: checked.value.records, repaired: checked.value.repaired }
    : undefined
}

export function readSetupFile(deps: SetupFileDeps): SetupFileState {
  const path = setupFilePath(deps)
  const stat = deps.files.stat(path)
  if (stat === undefined) return { records: [], repaired: [] }
  const state = stat.isFile ? parse(deps.files.read(path) ?? "") : undefined
  if (state !== undefined) return state
  const aside = `${path}.damaged-${deps.now()}`
  deps.files.rename(path, aside)
  deps.log(`setup: ${path} could not be read; it was moved to ${aside}`)
  return { records: [], repaired: [] }
}

function write(deps: SetupFileDeps, state: SetupFileState): void {
  const path = setupFilePath(deps)
  deps.files.ensurePrivateDir(pathsFor(deps.platform).dirname(path))
  deps.files.replace(path, `${JSON.stringify(state, undefined, 2)}\n`)
}

/** Adds `records`, each in place of an earlier one for the same step. Writes nothing for none. */
export function addRecords(
  deps: SetupFileDeps,
  records: readonly StepRecord[]
): SetupFileState {
  const state = readSetupFile(deps)
  if (records.length === 0) return state
  const steps = new Set(records.map((record) => record.step))
  const next = {
    ...state,
    records: [
      ...state.records.filter((record) => !steps.has(record.step)),
      ...records,
    ].slice(-MAX_RECORDS),
  }
  write(deps, next)
  return next
}

/** Remembers a repair that worked. */
export function addRepaired(deps: SetupFileDeps, repair: Repair): void {
  const state = readSetupFile(deps)
  write(deps, {
    ...state,
    repaired: [...state.repaired, { repair, at: at(deps) }].slice(
      -MAX_REPAIRED
    ),
  })
}
