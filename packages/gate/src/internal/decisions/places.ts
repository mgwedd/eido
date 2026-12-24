import {
  confirmFor,
  decide,
  joinReading,
  KIND_ACCESS,
} from "@eido/schemas"
import type {
  AccessAct,
  AccessArea,
  AccessConfirm,
  AccessDecision,
  AccessTopicMatches,
  GateAccessRules,
  Intent,
} from "@eido/schemas"
import { groupsOf, NO_MATCHES } from "./groups"
import type { PlaceFacts } from "./groups"

// What the owner's access rules say of one item or one step (ADR 0023). `decide` from
// @eido/schemas decides; this only tells it where the item or step is.

/** The party eido's own proposals are made by. */
export const EIDO = "eido"
/** The party the remote assistant connector's one connection is. */
export const REMOTE_ASSISTANT = "claude"

type Layers = readonly GateAccessRules[]

const lower = (a: AccessAct, b: AccessAct): AccessAct => (a < b ? a : b)

/** `name+tag@` reaches the same mailbox as `name@`. */
const withoutTag = (address: string): string => address.replace(/\+[^@]*@/, "@")

/** What a party gets from one item. */
export function decideItem(
  layers: Layers,
  party: string,
  item: {
    area: AccessArea
    id?: string
    facts?: PlaceFacts
    matches?: AccessTopicMatches
  }
): AccessDecision {
  const { area, id, facts = { addresses: [], handles: [] } } = item
  const at = (place: PlaceFacts) =>
    decide(
      layers,
      {
        area,
        groups: groupsOf(layers, place, item.matches ?? NO_MATCHES),
        ...(id === undefined ? {} : { item: id }),
      },
      party
    )
  const exact = at(facts)
  const untagged = facts.addresses.map(withoutTag)
  if (untagged.every((address, index) => address === facts.addresses[index]))
    return exact
  // A line for the plain address holds for the tagged one, but only to take access away.
  const plain = at({ ...facts, addresses: [...facts.addresses, ...untagged] })
  return {
    ...joinReading(exact, plain),
    act: lower(exact.act, plain.act),
    readFrom: plain.see < exact.see ? plain.readFrom : exact.readFrom,
    actFrom: plain.act < exact.act ? plain.actFrom : exact.actFrom,
  }
}

/** Every topic judged as not matching: what the rules say with the topics left out. */
const noTopic = (layers: Layers): AccessTopicMatches => ({
  topics: layers.flatMap((layer) =>
    layer.groups
      .filter((group) => group.kind === "topic")
      .map((group) => ({ group: group.id, sure: 0 }))
  ),
  unjudged: [],
})

type StepPlace = { id?: string; facts: PlaceFacts }

/** Each recipient, and each item, a step touches. The rules have to allow all of them. */
function placesOf(intent: Intent): StepPlace[] {
  const mail = (addresses: readonly string[]): PlaceFacts[] =>
    addresses.map((address) => ({ addresses: [address], handles: [] }))
  const none: PlaceFacts = { addresses: [], handles: [] }
  const { args } = intent
  const people: PlaceFacts[] =
    intent.kind === "messages.send"
      ? [{ addresses: [], handles: [intent.args.to] }]
      : [
          ...mail("to" in args && Array.isArray(args.to) ? args.to : []),
          ...mail("cc" in args ? (args.cc ?? []) : []),
          ...mail("bcc" in args ? (args.bcc ?? []) : []),
          ...mail("guests" in args ? (args.guests ?? []) : []),
        ]
  const ids =
    "messageIds" in args
      ? args.messageIds
      : "messageId" in args
        ? [args.messageId]
        : "eventUid" in args
          ? [args.eventUid]
          : "id" in args && args.id !== undefined
            ? [args.id]
            : []
  return (people.length === 0 ? [none] : people).flatMap((facts) =>
    ids.length === 0 ? [{ facts }] : ids.map((id) => ({ id, facts }))
  )
}

export type StepDecision = Pick<AccessDecision, "act" | "actFrom">

function decidePlace(
  layers: Layers,
  party: string,
  area: AccessArea,
  place: StepPlace
): StepDecision {
  const item = { area, ...place }
  const plain = decideItem(layers, party, { ...item, matches: noTopic(layers) })
  const guessed = decideItem(layers, party, item)
  // Nothing judges what a proposal is about, so a topic's line cannot refuse it: it makes it wait,
  // and the owner, who reads it, decides.
  return guessed.act < plain.act
    ? { act: lower(plain.act, 1), actFrom: guessed.actFrom }
    : plain
}

/** What the rules let a party do with one recipient of a step in an area. */
export function decideRecipient(
  layers: Layers,
  party: string,
  area: AccessArea,
  address: string
): StepDecision {
  return decidePlace(layers, party, area, {
    facts: { addresses: [address], handles: [] },
  })
}

/** What the rules let a party do with this step: the least that any part of it is allowed. */
export function decideStep(
  layers: Layers,
  party: string,
  intent: Intent
): StepDecision {
  const { area } = KIND_ACCESS[intent.kind]
  let least: StepDecision | undefined
  for (const place of placesOf(intent)) {
    const found = decidePlace(layers, party, area, place)
    if (least === undefined || found.act < least.act) least = found
  }
  return least ?? { act: 0, actFrom: "dial" }
}

/** Whether a kind of change may run without asking for a party at "asks when it matters". */
export function unaskedKind(
  kind: Intent["kind"],
  party: string
): "runs" | "rules" | undefined {
  const { unasked } = KIND_ACCESS[kind]
  return Object.hasOwn(unasked, party) ? unasked[party] : undefined
}

/** How a waiting step is confirmed, from its stored row. */
export function confirmStored(
  kind: unknown,
  injectionJson: unknown
): AccessConfirm {
  return confirmFor(String(kind), injectionJson !== null)
}

/** The kinds the owner can undo with a tap: those confirmed with one, and a file's trash. */
export const UNDOABLE_KINDS: readonly string[] = [
  ...Object.entries(KIND_ACCESS)
    .filter(([, access]) => access.confirm === "tap")
    .map(([kind]) => kind),
  "file.delete",
]
