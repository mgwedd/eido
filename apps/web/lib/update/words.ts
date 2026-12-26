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
  building: "Building the new version",
  stopping: "Stopping the old version",
  copying: "Copying your data, to be able to go back",
  trying: "Trying the new version",
  starting: "Starting the new version",
  "going-back": "Going back to the version before",
}

/** While eido still answers, it can be used, and nobody has to wait on this page. */
export const KEEPS_WORKING: ReadonlySet<UpdateRun["phase"]> = new Set([
  "getting",
  "building",
])

export const LOOK_PROBLEM: Record<
  NonNullable<StackUpdate["lookProblem"]>,
  string
> = {
  offline: "The Mac could not reach GitHub",
  github_refused: "GitHub gave no answer it could use",
  checks_waiting: "A newer version is still being tested",
  checks_failed: "The newest version did not pass its tests",
  not_on_main: "The version on this Mac is not a released one",
}

/** What that means, and what to do about it. */
export const LOOK_MEANS: typeof LOOK_PROBLEM = {
  offline: "Check the Mac's internet, then look again.",
  github_refused:
    "It limits how often anyone may ask. Look again in an hour or so.",
  checks_waiting: "Look again later. That can take an hour.",
  checks_failed: "It is not offered. The next one that passes will be.",
  not_on_main:
    "eido cannot update it here. Update it in Terminal on the Mac, the way it was installed.",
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
