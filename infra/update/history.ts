// `app/updates.json`: what eido last looked up, how the last update ended and which versions are
// kept. Unlike the journal, losing it loses nothing the databases depend on, so a file that cannot
// be read counts as empty. The supervisor writes it while no update runs, the runner while one does.
import type { StackUpdate } from "@eido/schemas"

import { isCommit } from "./layout.ts"
import { parseLast, parseNews, type UpdateLast } from "./journal.ts"

export type LookProblem = NonNullable<StackUpdate["lookProblem"]>
type Offer = NonNullable<StackUpdate["offer"]>

/** A version that passed every check when eido looked, as the owner will be shown it. */
export type Found = Omit<Offer, "id" | "expiresAt"> & {
  /** The Node version it needs, as its package.json says. */
  node?: string
}

/**
 * The version before the one that runs, kept for a while. `backup` names the copies of the databases
 * it left, and only an update that is stuck has them: once a new version is in, they would only
 * keep what the owner deletes from then on.
 */
export type Kept = { commit: string; backup?: string; at: number }

export type History = {
  format: 1
  lookedAt?: number
  lookProblem?: LookProblem
  found?: Found
  last?: UpdateLast
  /** The journal id of `last`. */
  ended?: string
  /** When the version that runs was put in, by the update that did it. */
  installed?: { commit: string; at: number }
  /** A version eido went back from. It is not offered again until the owner asks for it. */
  wentBack?: string
  /** The owner asked for `wentBack` again; the offer of it still says that it did not work. */
  again?: true
  kept: Kept[]
  /** Offers that were used, newest last: written before anything starts, so none is used twice. */
  spent: string[]
}

const MAX_SPENT = 50
const LOOK_PROBLEMS: readonly LookProblem[] = [
  "offline",
  "github_refused",
  "checks_waiting",
  "checks_failed",
  "not_on_main",
]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const strings = (value: unknown): string[] =>
  list(value).filter((entry) => typeof entry === "string")

export const EMPTY_HISTORY: History = { format: 1, kept: [], spent: [] }

function parseFound(value: unknown): Found | undefined {
  if (!isRecord(value)) return undefined
  const { from, commit, more, databaseChanges, node } = value
  if (
    typeof from !== "string" ||
    typeof commit !== "string" ||
    !isCommit(from) ||
    !isCommit(commit) ||
    typeof more !== "number" ||
    typeof databaseChanges !== "boolean"
  )
    return undefined
  return {
    from,
    commit,
    more,
    databaseChanges,
    news: parseNews(value["news"]),
    details: strings(value["details"]),
    macSteps: strings(value["macSteps"]),
    testsNotRun: strings(value["testsNotRun"]),
    ...(typeof node === "string" ? { node } : {}),
  }
}

export function parseHistory(text: string | undefined): History {
  let value: unknown
  try {
    value = JSON.parse(text ?? "")
  } catch {
    return EMPTY_HISTORY
  }
  if (!isRecord(value) || value["format"] !== 1) return EMPTY_HISTORY
  const { lookedAt, ended, installed, wentBack, again } = value
  const problem = LOOK_PROBLEMS.find((known) => known === value["lookProblem"])
  const found = parseFound(value["found"])
  const last = parseLast(value["last"])
  const since =
    isRecord(installed) &&
    typeof installed["commit"] === "string" &&
    isCommit(installed["commit"]) &&
    typeof installed["at"] === "number"
      ? { commit: installed["commit"], at: installed["at"] }
      : undefined
  return {
    format: 1,
    ...(typeof lookedAt === "number" ? { lookedAt } : {}),
    ...(problem === undefined ? {} : { lookProblem: problem }),
    ...(found === undefined ? {} : { found }),
    ...(last === undefined ? {} : { last }),
    ...(typeof ended === "string" ? { ended } : {}),
    ...(since === undefined ? {} : { installed: since }),
    ...(typeof wentBack === "string" && isCommit(wentBack) ? { wentBack } : {}),
    ...(again === true ? { again } : {}),
    kept: list(value["kept"]).flatMap((entry) =>
      isRecord(entry) &&
      typeof entry["commit"] === "string" &&
      isCommit(entry["commit"]) &&
      typeof entry["at"] === "number"
        ? [
            {
              commit: entry["commit"],
              at: entry["at"],
              ...(typeof entry["backup"] === "string" &&
              /^[0-9a-f]{32}$/.test(entry["backup"])
                ? { backup: entry["backup"] }
                : {}),
            },
          ]
        : []
    ),
    spent: strings(value["spent"]).slice(-MAX_SPENT),
  }
}

export const formatHistory = (history: History): string =>
  `${JSON.stringify({ ...history, spent: history.spent.slice(-MAX_SPENT) })}\n`

/** How long the version before stays on the disk. */
export const KEEP_MS = 7 * 24 * 60 * 60_000

/** What `app/` still needs at `now`: the newest version left behind, for a week. */
export const stillKept = (history: History, now: number): Kept[] =>
  history.kept.slice(-1).filter(({ at }) => now - at < KEEP_MS)
