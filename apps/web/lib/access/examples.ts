import type { AccessArea, GateAccessGroup } from "@eido/schemas"

// What the test bench starts with. Made up, shown as an example and never as the owner's own.

export type AccessSample = { who: string; about: string; text: string }

export const ACCESS_EXAMPLES: Readonly<Record<AccessArea, AccessSample>> = {
  email: {
    who: "Rowan Hale <rowan@example.com>",
    about: "Survey on Tuesday",
    text: "Hi, the survey is booked for Tuesday at 10 AM at 18 Pier Road. The yard needs a $1,850 deposit to hold the slip, paid to account 4471 2290. Can you confirm by Friday? Call 555-0142 with questions.",
  },
  texts: {
    who: "Kai Mercer <+1 555 555 0142>",
    about: "",
    text: "Dinner Sunday at 7? Bring the blue cooler. The knee surgery went well, home and resting. Also I still owe you $60.",
  },
  money: {
    who: "Example Marina",
    about: "Card charge",
    text: "Example Marina charged $412.80 on December 19 to the card ending 4471. The balance after it is $6,204.15.",
  },
  docs: {
    who: "Example Marina",
    about: "Slip lease",
    text: "Slip 22 is leased from March 1 to October 31 for $4,950. Either side can end the lease with 30 days of notice. The marina is not liable for storm damage.",
  },
  calendar: {
    who: "Dr. Lena Ortiz",
    about: "Follow-up visit",
    text: "Follow-up on Thursday at 2:30 PM, 40 Grove Street. Bring the new prescription and the test results.",
  },
  todos: {
    who: "",
    about: "Order the winter cover",
    text: "Order the winter cover by Friday. Ask Rowan Hale which size fits.",
  },
}

/** The example for an area, from the person or company selected, so their line is the one tested. */
export function exampleFor(
  area: AccessArea,
  group: GateAccessGroup | undefined
): AccessSample {
  const example = ACCESS_EXAMPLES[area]
  const [match] = group?.match ?? []
  if (group === undefined || match === undefined) return example
  const address =
    match.includes("@") && !match.startsWith("@")
      ? match
      : /^[+\d\s().-]+$/.test(match)
        ? match
        : `mail@${match.replace(/^@/, "")}`
  return { ...example, who: `${group.name} <${address}>` }
}
