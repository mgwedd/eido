import type { GateIntentRoutine } from "@eido/schemas"

/** "From your routine Note to the landlord": the gate's own record of who made it, never a model's. */
export const fromRoutine = ({ name }: GateIntentRoutine): string =>
  `From your routine ${name}`

/** "The last one went on December 1.", in the viewer's time zone. The year only when it is another. */
export function lastWent(last: string, now: Date): string {
  const date = new Date(last)
  const day = new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  }).format(date)
  return `The last one went on ${day}.`
}
