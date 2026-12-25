import type { GateSetup, StackUpdate } from "@eido/schemas"
import type { Mark } from "@/components/things/marks"
import { broken, forPerson, waitingWords } from "@/lib/setup/setup"
import type { ThingKind } from "@/lib/things"

/** One calm line for the start of the chat, and the card that has the rest. */
export type Notice = {
  text: string
  thing: "setup" | "update" | "health"
  mark: Mark
}

/** The day says itself that new defaults wait, and lets the owner put that off (`AccessReviewLine`). */
export const ON_THE_DAY = "access/defaults"

/** The cards that ask for one thing themselves, and say what else needs a look. */
const ASKING: readonly (ThingKind | undefined)[] = ["setup", "update", "health"]

/**
 * Whether the line stands over the card that is open: never what that card says already, and what
 * waits for the owner only while nothing there asks them for something. What stops eido is always
 * said. `defaultsPutOff`: the owner put the day's own question off on this device.
 */
export function fitsOver(
  notice: Notice,
  active: ThingKind | undefined,
  setup: GateSetup | undefined,
  defaultsPutOff: boolean
): boolean {
  if (notice.thing === active) return false
  if (notice.mark !== "waits") return true
  const dayAsks =
    active === "day" &&
    !defaultsPutOff &&
    setup?.problems.some(
      ({ check, code }) => check === "access.defaults" && code === "waiting"
    ) === true
  return !dayAsks && !ASKING.includes(active)
}

/**
 * At most one line, the one that matters most: what stops eido, how an update ended, what it
 * changed for this person, what is broken, what is new, what is left to set up. Null when all is
 * well. Leave out what could not be read; a card says that better.
 */
export function notices(
  setup: GateSetup | undefined,
  update: StackUpdate | undefined
): Notice | null {
  if (update?.run !== undefined)
    return { text: "eido is updating", thing: "update", mark: "busy" }
  const wrong = setup === undefined ? [] : broken(setup)
  const [worst] = wrong
  const more = wrong.length > 1 ? ` (${String(wrong.length - 1)} more)` : ""
  const problem: Notice | null =
    worst === undefined
      ? null
      : {
          text: `${worst.says}${more}`,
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
  const steps: Notice | null =
    setup === undefined || mine.every(({ key }) => key === ON_THE_DAY)
      ? null
      : {
          text: `${waitingWords(setup, mine.length)}${setup.settled ? "" : " to set up"}`,
          thing: "setup",
          mark: "waits",
        }
  if (steps !== null && mine.some(({ step }) => step.changed !== undefined))
    return steps
  if (last?.result === "installed" && !last.seen)
    return {
      text: "eido is updated. See what's new",
      thing: "update",
      mark: "so",
    }
  if (problem !== null) return problem
  if (update?.offer !== undefined)
    return { text: "A newer eido is ready", thing: "update", mark: "waits" }
  return steps
}
