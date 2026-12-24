import type { GateSetup, StackUpdate } from "@eido/schemas"
import type { Mark } from "@/components/things/marks"
import { forPerson, sortProblems, type StepAt } from "@/lib/setup/setup"
import { count } from "@/lib/setup/words"

/** One calm line for the start of the chat, and the card that has the rest. */
export type Notice = {
  text: string
  thing: "setup" | "update" | "health"
  mark: Mark
}

/** The day says itself that new defaults wait, and lets the owner put that off (`AccessReviewLine`). */
const ON_THE_DAY = "access/defaults"

/** The steps worth a line: none when all there is stands on the day already. */
const worthALine = (steps: readonly StepAt[]): readonly StepAt[] =>
  steps.every(({ key }) => key === ON_THE_DAY) ? [] : steps

/**
 * At most one line, the one that matters most: what stops eido, how an update ended, what to look
 * at after it, what is broken, what is new, what is left to set up. Null when all is well. Leave
 * out what could not be read; a card says that better.
 */
export function notices(
  setup: GateSetup | undefined,
  update: StackUpdate | undefined
): Notice | null {
  if (update?.run !== undefined)
    return { text: "eido is updating", thing: "update", mark: "busy" }
  const { wrong } = setup === undefined ? { wrong: [] } : sortProblems(setup)
  const [worst] = wrong
  const more = wrong.length > 1 ? ` (${String(wrong.length - 1)} more)` : ""
  const problem: Notice | null =
    worst === undefined
      ? null
      : {
          text: `${worst.title}: ${worst.says}${more}`,
          thing: "health",
          mark: worst.level === "stop" ? "stopped" : "waits",
        }

  const last = update?.last
  if (last !== undefined && !last.seen && last.result !== "installed")
    return {
      text: "The last update did not go in",
      thing: "update",
      mark: "waits",
    }
  if (problem !== null && worst?.level === "stop") return problem
  if (setup?.mac === "not-answering")
    return {
      text: "Part of eido is not answering",
      thing: "health",
      mark: "stopped",
    }

  const mine = setup === undefined ? [] : forPerson(setup)
  const afterUpdate = worthALine(
    last?.result === "installed" && !last.seen
      ? mine
      : mine.filter(({ step }) => step.state === "changed")
  )
  if (afterUpdate.length > 0)
    return {
      text: `${count(afterUpdate.length, "thing")} to look at after the update`,
      thing: "setup",
      mark: "waits",
    }
  if (last?.result === "installed" && !last.seen)
    return {
      text: "eido is updated. See what's new",
      thing: "update",
      mark: "so",
    }
  if (problem !== null) return problem
  if (update?.offer !== undefined)
    return { text: "A newer eido is ready", thing: "update", mark: "waits" }
  const left = worthALine(mine)
  if (left.length > 0)
    return {
      text: `${count(left.length, "step")} left to set up`,
      thing: "setup",
      mark: "waits",
    }
  return null
}
