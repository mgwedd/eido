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

// What the test bench starts with. Made up, shown as an example and never as the owner's own. An
// example is one the rule on screen decides, so it never seems to test another rule.

export type AccessSample = { who: string; about: string; text: string }

/** Two for each area, about different things: the second is for an owner with a topic like the first. */
export const ACCESS_EXAMPLES: Readonly<
  Record<AccessArea, readonly [AccessSample, AccessSample]>
> = {
  email: [
    {
      who: "Example Window Cleaners <office@cleaners.example>",
      about: "Tuesday at 10",
      text: "Hi, the window cleaners will be at your house, 18 Orchard Road, on Tuesday at 10 AM. Rowan Hale will let them in. The total is $185, paid to account 4471 2290. Can you confirm by Friday? Call 555-0142 with questions.",
    },
    {
      who: "Example Nursery <office@greenhouse.example>",
      about: "Visit on Tuesday",
      text: "Hi, the visit is booked for Tuesday at 10 AM at 18 Orchard Road. Rowan Hale will meet you by the shed. The nursery needs a $1,850 deposit to order the greenhouse, paid to account 4471 2290. Can you confirm by Friday? Call 555-0142 with questions.",
    },
  ],
  texts: [
    {
      who: "A friend <+1 555 555 0142>",
      about: "",
      text: "Dinner Sunday at 7? Bring the blue cooler. Rowan Hale is coming too. Also I still owe you $60.",
    },
    {
      who: "A friend <+1 555 555 0142>",
      about: "",
      text: "I left your umbrella with Rowan Hale, who is in until 6 on Friday. The taxi was $24.",
    },
  ],
  money: [
    {
      who: "Example Grocer",
      about: "Card charge",
      text: "Example Grocer charged $84.20 on December 19 to the card ending 4471. The balance after it is $6,204.15.",
    },
    {
      who: "Example Books",
      about: "Card charge",
      text: "Example Books charged $31.50 on December 19 to the card ending 4471. The balance after it is $6,204.15.",
    },
  ],
  docs: [
    {
      who: "Example Appliances",
      about: "Dishwasher warranty",
      text: "The dishwasher in your kitchen, serial number 4471 2290, is covered until October 31. Repairs under $150 are not. Call 555-0142 to book a visit.",
    },
    {
      who: "Community Garden",
      about: "Plot agreement",
      text: "Plot 22 is yours from March 1 to October 31 for $495. Either side can end the agreement with 30 days of notice. The garden is not liable for storm damage.",
    },
  ],
  calendar: [
    {
      who: "Rowan Hale",
      about: "Coffee",
      text: "Coffee on Thursday at 2:30 PM, 40 Grove Street. Bring the photos.",
    },
    {
      who: "Example Window Cleaners",
      about: "Window cleaners",
      text: "Window cleaners on Thursday at 2:30 PM, 40 Grove Street. Leave the gate open.",
    },
  ],
  todos: [
    {
      who: "",
      about: "Order batteries",
      text: "Order batteries by Friday. Ask Rowan Hale which size fits.",
    },
    {
      who: "",
      about: "Return the library book",
      text: "Return the library book by Friday. Ask Rowan Hale to drive.",
    },
  ],
  memories: [
    {
      who: "",
      about: "",
      text: "I like short emails and no calls before 10 AM.",
    },
    {
      who: "",
      about: "",
      text: "Rowan Hale looks after the garden, so ask them first about the hedge.",
    },
  ],
}

/** Who a made-up item is from, for each kind of sender. */
const KIND_SENDERS: Readonly<Record<string, string>> = {
  written: "Someone you’ve written to <hello@friend.example>",
  "written-business": "A business you’ve written to <office@shop.example>",
  new: "A stranger <hello@stranger.example>",
  bulk: "A newsletter <news@letters.example>",
}

const wordsOf = (text: string): string[] =>
  text.toLowerCase().match(/\p{L}{4,}/gu) ?? []

/** Whether a text may look to be about a topic: they share a word, one in the plural or not. */
function mayBeAbout(
  { about, text }: AccessSample,
  topic: Pick<GateAccessGroup, "name" | "about">
): boolean {
  const said = wordsOf(`${about} ${text}`)
  return wordsOf(`${topic.name} ${topic.about}`).some((word) =>
    said.some((one) => one.startsWith(word) || word.startsWith(one))
  )
}

/** A text about the topic itself, with something of each kind that a rule can hide. */
const aboutTopic = (
  { name, about }: Pick<GateAccessGroup, "name" | "about">,
  who: string
): AccessSample => ({
  who,
  about: name,
  text: `This is about ${about === "" ? name : about}. Rowan Hale will explain it on Tuesday at 10 AM at 18 Orchard Road. The total is $185, paid to account 4471 2290. Call 555-0142 with questions.`,
})

/**
 * An example that the rule selected decides: about its topic when it has one and about none of the
 * owner's others, and from its sender. `senderKinds` says which kind of sender a made-up one stands
 * for, none when the rule names none, since its address is in no mail of the owner's. Of the address
 * of a person or company in the rule, the Mac knows better, so nothing is said.
 */
export function exampleFor(
  area: AccessArea,
  { topic, who }: Pick<AccessParts, "topic" | "who">,
  groups: readonly GateAccessGroup[]
): AccessSample & { senderKinds?: string[] } {
  const samples = ACCESS_EXAMPLES[area]
  const others = groups.filter(
    (group) => group.kind === "topic" && group.areas.includes(area)
  )
  const sample =
    topic === undefined
      ? (samples.find(
          (one) => !others.some((group) => mayBeAbout(one, group))
        ) ?? samples[0])
      : aboutTopic(topic, samples[0].who)
  const [match] = who?.match ?? []
  if (who === undefined || match === undefined)
    return { ...sample, senderKinds: [] }
  if (who.kind === "sender")
    return {
      ...sample,
      who: KIND_SENDERS[match] ?? sample.who,
      senderKinds: [match],
    }
  const address =
    match.includes("@") || /^[+\d\s().-]+$/.test(match)
      ? match
      : `mail@${match}`
  return { ...sample, who: `${who.name} <${address}>` }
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
    who: "Example Clinic <desk@clinic.example>",
    about: "Your test results",
    text: "Your blood test results are ready. The doctor would like to see you on Thursday at 2:30 PM about the new prescription.",
  },
]
