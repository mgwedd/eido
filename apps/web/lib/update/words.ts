import type { StackUpdate } from "@eido/schemas"
import type { UpdateNews, UpdateRun } from "@/lib/update/update"

/** A version as people can compare it: the first seven characters of its commit. */
export const shortVersion = (commit: string): string => commit.slice(0, 7)

/** The phases in the order they run; going back is outside it. */
export const PHASES = [
  "getting",
  "building",
  "stopping",
  "copying",
  "trying",
  "starting",
] as const satisfies readonly UpdateRun["phase"][]

export const PHASE_WORDS: Record<UpdateRun["phase"], string> = {
  getting: "Getting the new version",
  building: "Building it. eido keeps working.",
  stopping: "Stopping the old version",
  copying: "Copying your data, to be able to go back",
  trying: "Trying the new version",
  starting: "Starting the new version",
  "going-back": "Going back to the version before",
}

export const LOOK_PROBLEM: Record<
  NonNullable<StackUpdate["lookProblem"]>,
  string
> = {
  offline: "The Mac could not reach GitHub.",
  github_refused: "GitHub did not answer. It limits how often anyone may ask.",
  checks_waiting: "A newer version is still being tested. Look again later.",
  checks_failed: "The newest version did not pass its tests, so it is held.",
  not_on_main:
    "The version on this Mac is not one eido was released with, so it cannot be updated here.",
}

const KINDS = [
  { kind: "new", title: "New" },
  { kind: "better", title: "Better" },
  { kind: "fixed", title: "Fixed" },
] as const satisfies readonly { kind: UpdateNews["kind"]; title: string }[]

/** The news in its three groups, without the empty ones. */
export const newsGroups = (
  news: readonly UpdateNews[]
): { title: string; items: UpdateNews[] }[] =>
  KINDS.map(({ kind, title }) => ({
    title,
    items: news.filter((item) => item.kind === kind),
  })).filter(({ items }) => items.length > 0)
