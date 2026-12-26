import { forPerson, loadSteps } from "@/lib/setup/setup"

// Which card a new chat starts with. For someone who is still setting eido up, that is the guided
// setup, the first time on a device. For everyone else it is the day, and one line says what waits.

const KEY = "eido.setup-shown"
/** A Mac that is slow to answer does not keep the chat empty. */
const WAIT_MS = 4_000

export function setupWasShown(): boolean {
  try {
    return localStorage.getItem(KEY) !== null
  } catch {
    // Without storage it would open at every visit.
    return true
  }
}

function remember(): void {
  try {
    localStorage.setItem(KEY, "1")
  } catch {
    // Read as shown anyway.
  }
}

export async function firstCard(): Promise<"setup" | "day"> {
  try {
    const answer = await loadSteps(AbortSignal.timeout(WAIT_MS))
    // Nobody answered: the next visit asks again.
    if (answer.kind !== "ok") return "day"
    remember()
    return !answer.value.settled && forPerson(answer.value).length > 0
      ? "setup"
      : "day"
  } catch {
    return "day"
  }
}
