import {
  ACCESS_HIDES,
  groupThing,
  LATEST_EDITION,
  ruleSentence,
  sentenceText,
  type AccessArea,
  type AccessParty,
  type GateAccessRules,
} from "@eido/schemas"
import type { AccessParts } from "@/lib/access/draft"

// What the test bench starts with. Made up, shown as an example and never as the owner's own. They
// are about kinds of sender and broad topics, the way a rule should be, with one name among them.

export type AccessSample = { who: string; about: string; text: string }

export const ACCESS_EXAMPLES: Readonly<Record<AccessArea, AccessSample>> = {
  email: {
    who: "Example Yard <office@yard.example>",
    about: "Survey on Tuesday",
    text: "Hi, the survey is booked for Tuesday at 10 AM at 18 Pier Road. Rowan Hale will meet you there. The yard needs a $1,850 deposit to hold the slip, paid to account 4471 2290. Can you confirm by Friday? Call 555-0142 with questions.",
  },
  texts: {
    who: "A friend <+1 555 555 0142>",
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
    who: "A clinic",
    about: "Follow-up visit",
    text: "Follow-up on Thursday at 2:30 PM, 40 Grove Street. Bring the new prescription and the test results.",
  },
  todos: {
    who: "",
    about: "Order the winter cover",
    text: "Order the winter cover by Friday. Ask the yard which size fits.",
  },
}

/** Who a made-up item is from, for each kind of sender. */
const KIND_SENDERS: Readonly<Record<string, string>> = {
  written: "Someone you’ve written to <hello@friend.example>",
  "written-business": "A business you’ve written to <office@yard.example>",
  new: "A stranger <hello@stranger.example>",
  bulk: "A newsletter <news@letters.example>",
}

/** The example for an area, from the sender selected, so their line is the one tested. */
export function exampleFor(
  area: AccessArea,
  { who }: Pick<AccessParts, "who">
): AccessSample {
  const example = ACCESS_EXAMPLES[area]
  const [match] = who?.match ?? []
  if (who === undefined || match === undefined) return example
  if (who.kind === "sender")
    return { ...example, who: KIND_SENDERS[match] ?? example.who }
  const address =
    match.includes("@") || /^[+\d\s().-]+$/.test(match)
      ? match
      : `mail@${match}`
  return { ...example, who: `${who.name} <${address}>` }
}

/** The party in the example rules. It is nobody's: no connection has this name. */
export const EXAMPLE_PARTY: AccessParty = {
  id: "example-agent",
  name: "An outside agent",
  zone: "outside",
  reads: true,
}

const BOATS = "example-boats"
const HEALTH = "example-health"

/** One outside agent that gets every word about one topic, and nothing about another. */
export const EXAMPLE_RULES: GateAccessRules = {
  edition: LATEST_EDITION,
  dial: 0,
  groups: [
    {
      id: BOATS,
      kind: "topic",
      name: "Boats",
      match: [],
      about: "boats, sailing, moorings and yards",
      areas: ["email"],
    },
    {
      id: HEALTH,
      kind: "topic",
      name: "Health",
      match: [],
      about: "doctors, clinics, tests and medicine",
      areas: ["email"],
    },
  ],
  lines: [
    {
      party: EXAMPLE_PARTY.id,
      thing: groupThing(BOATS, { area: "email" }),
      see: 100,
      hide: [],
    },
    {
      party: EXAMPLE_PARTY.id,
      thing: groupThing(HEALTH, { area: "email" }),
      see: 0,
      hide: [...ACCESS_HIDES],
    },
  ],
}

export type TopicExample = AccessSample & {
  id: string
  name: string
  /** The example rule it shows, in words. */
  says: string
}

const says = (id: string): string => {
  const line = EXAMPLE_RULES.lines.find(({ thing }) => thing.endsWith(id))
  return line === undefined
    ? ""
    : sentenceText(
        ruleSentence(
          { ...line, see: line.see ?? 0, hide: line.hide ?? [], act: 0 },
          EXAMPLE_RULES.groups
        )
      ).replace(line.party, EXAMPLE_PARTY.name)
}

export const TOPIC_EXAMPLES: readonly TopicExample[] = [
  {
    id: BOATS,
    name: "Every word about boats",
    says: says(BOATS),
    who: "Example Yard <office@yard.example>",
    about: "Survey on Tuesday",
    text: "The survey of the sloop is booked for Tuesday at 10 AM. The surveyor found some moisture near the keel last spring. The sign-in code for the yard’s page is 482913.",
  },
  {
    id: HEALTH,
    name: "Nothing about health",
    says: says(HEALTH),
    who: "Example Clinic <desk@clinic.example>",
    about: "Your test results",
    text: "Your blood test results are ready. The doctor would like to see you on Thursday at 2:30 PM about the new prescription.",
  },
]
