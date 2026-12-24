import {
  ACCESS_HIDES,
  groupThing,
  LATEST_EDITION,
  ruleSentence,
  sentenceText,
  type AccessArea,
  type AccessParty,
  type GateAccessGroup,
  type GateAccessRules,
} from "@eido/schemas"
import type { AccessParts } from "@/lib/access/draft"

// What the test bench starts with. Made up, shown as an example and never as the owner's own. They
// are about kinds of sender and broad topics, the way a rule should be, with one name among them.

export type AccessSample = { who: string; about: string; text: string }

const ACCESS_EXAMPLES: Readonly<Record<AccessArea, AccessSample>> = {
  email: {
    who: "Example Nursery <office@greenhouse.example>",
    about: "Visit on Tuesday",
    text: "Hi, the visit is booked for Tuesday at 10 AM at 18 Orchard Road. Rowan Hale will meet you by the shed. The nursery needs a $1,850 deposit to order the greenhouse, paid to account 4471 2290. Can you confirm by Friday? Call 555-0142 with questions.",
  },
  texts: {
    who: "A friend <+1 555 555 0142>",
    about: "",
    text: "Dinner Sunday at 7? Bring the blue cooler. The knee surgery went well, home and resting. Also I still owe you $60.",
  },
  money: {
    who: "Community Garden",
    about: "Card charge",
    text: "Community Garden charged $412.80 on December 19 to the card ending 4471. The balance after it is $6,204.15.",
  },
  docs: {
    who: "Community Garden",
    about: "Plot agreement",
    text: "Plot 22 is yours from March 1 to October 31 for $495. Either side can end the agreement with 30 days of notice. The garden is not liable for storm damage.",
  },
  calendar: {
    who: "A clinic",
    about: "Follow-up visit",
    text: "Follow-up on Thursday at 2:30 PM, 40 Grove Street. Bring the new prescription and the test results.",
  },
  todos: {
    who: "",
    about: "Order the winter cover",
    text: "Order the winter cover for the plot by Friday. Ask the nursery which size fits.",
  },
}

/** Who a made-up item is from, for each kind of sender. */
const KIND_SENDERS: Readonly<Record<string, string>> = {
  written: "Someone you’ve written to <hello@friend.example>",
  "written-business":
    "A business you’ve written to <office@greenhouse.example>",
  new: "A stranger <hello@stranger.example>",
  bulk: "A newsletter <news@letters.example>",
}

/** Words a topic's name or description holds when an example about it fits. */
const ABOUT_GARDEN =
  /\b(?:gardens?|gardening|plots?|plants?|allotments?|nursery)\b/i
const ABOUT_HEALTH =
  /\b(?:health|medical|medicine|doctors?|clinics?|hospitals?)\b/i

const CLINIC: AccessSample = {
  who: "Example Clinic <desk@clinic.example>",
  about: "Your test results",
  text: "Your blood test results are ready. The doctor would like to see you on Thursday at 2:30 PM about the new prescription.",
}

/** An example that is about the topic, where there is one. */
function aboutTopic(
  area: AccessArea,
  { name, about }: Pick<GateAccessGroup, "name" | "about">
): AccessSample | undefined {
  const words = `${name} ${about}`
  if (ABOUT_GARDEN.test(words) && area !== "texts" && area !== "calendar")
    return ACCESS_EXAMPLES[area]
  if (!ABOUT_HEALTH.test(words)) return undefined
  if (area === "email") return CLINIC
  return area === "texts" || area === "calendar"
    ? ACCESS_EXAMPLES[area]
    : undefined
}

/**
 * The example for an area, from the sender selected and about the topic, so their rule is the one
 * tested. Undefined when none is about the topic: any other would test another rule.
 */
export function exampleFor(
  area: AccessArea,
  { who, topic }: Pick<AccessParts, "who" | "topic">
): AccessSample | undefined {
  const example =
    topic === undefined ? ACCESS_EXAMPLES[area] : aboutTopic(area, topic)
  const [match] = who?.match ?? []
  if (example === undefined || who === undefined || match === undefined)
    return example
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

const GARDEN = "example-garden"
const HEALTH = "example-health"

/** One outside agent that gets every word about one topic, and nothing about another. */
export const EXAMPLE_RULES: GateAccessRules = {
  edition: LATEST_EDITION,
  dial: 0,
  groups: [
    {
      id: GARDEN,
      kind: "topic",
      name: "Garden",
      match: [],
      about: "a community garden: plots, plants, beds and tools",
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
      thing: groupThing(GARDEN, { area: "email" }),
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
    id: GARDEN,
    name: "Every word about the garden",
    says: says(GARDEN),
    who: "Example Nursery <office@greenhouse.example>",
    about: "Visit on Tuesday",
    text: "The visit to the plot is booked for Tuesday at 10 AM. The gardener found some moisture under the shed roof last spring. The sign-in code for the nursery’s page is 482913.",
  },
  {
    id: HEALTH,
    name: "Nothing about health",
    says: says(HEALTH),
    ...CLINIC,
  },
]
