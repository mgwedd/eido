import type { StackUpdate } from "@eido/schemas"
import type {
  Blocked,
  UpdateLast,
  UpdateNews,
  UpdateRun,
} from "@/lib/update/update"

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

/** Why eido cannot install by itself, and what to do. `command` is run in Terminal on the Mac. */
export const BLOCKED: Record<
  Blocked,
  { says: string; next: string; command?: string }
> = {
  split_plane: {
    says: "eido runs under its own user on this Mac, so it cannot replace itself.",
    next: "Update it in Terminal.",
    command: "pnpm stack:update",
  },
  no_login_agent: {
    says: "eido does not start by itself on this Mac yet, so it could not come back after an update.",
    next: "Turn that on once in Terminal, then look again.",
    command: "pnpm stack:install",
  },
  no_running_version: {
    says: "eido cannot tell which version it is.",
    next: "Update once in Terminal. After that it works here.",
    command: "pnpm stack:update",
  },
  newer_node_needed: {
    says: "The new version needs a newer Node.js than this Mac has.",
    next: "Update Node.js on the Mac, then look again.",
  },
  disk_full: {
    says: "The Mac has less than 6 GB free, which an update needs.",
    next: "Free some space on the Mac, then look again.",
  },
  unsupported: {
    says: "eido cannot update itself on this computer.",
    next: "Update it in Terminal.",
    command: "pnpm stack:update",
  },
}

const WHY: Record<NonNullable<UpdateLast["why"]>, string> = {
  download_failed: "The new version could not be downloaded.",
  build_failed: "The new version could not be built on this Mac.",
  mac_restarted: "The Mac restarted or slept in the middle.",
  did_not_start: "The new version did not start.",
  database_failed: "The new version could not read your data.",
  did_not_answer: "The new version started but did not answer.",
  disk_full: "The Mac ran out of space.",
  unknown: "The reason is not known.",
}

/** How an update ended: what is so, why, and what to do when something is left to do. */
export function endingWords(last: UpdateLast): {
  says: string
  why?: string
  next?: string
} {
  const why = last.why === undefined ? {} : { why: WHY[last.why] }
  switch (last.result) {
    case "installed":
      return { says: "eido is updated." }
    case "went_back":
      return {
        says: "The update did not work, so eido went back. Nothing was lost.",
        ...why,
      }
    case "nothing_changed":
      return { says: "The update stopped early. Nothing changed.", ...why }
    case "stuck":
      return {
        says: "The update did not finish, and eido could not go back by itself.",
        ...why,
        next: "A copy of your data is kept on the Mac. This says what to do:",
      }
  }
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
