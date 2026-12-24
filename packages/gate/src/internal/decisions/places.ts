import {
  areaThing,
  confirmFor,
  decide,
  groupsOf,
  joinReading,
  KIND_ACCESS,
} from "@eido/schemas"
import type {
  AccessAct,
  AccessArea,
  AccessConfirm,
  AccessDecision,
  AccessFacts,
  AccessTopicMatches,
  GateAccessLine,
  GateAccessRules,
  Intent,
} from "@eido/schemas"

// What the owner's access rules say of one item or one step (ADR 0023). `decide` from
// @eido/schemas decides; this only tells it where the item or step is.

/** The party eido's own proposals are made by. */
export const EIDO = "eido"
/** The party the remote assistant connector's one connection is. */
export const REMOTE_ASSISTANT = "claude"

type Layers = readonly GateAccessRules[]

/** To-do changes the owner signed one by one before there were rules, each with what it may do. */
export type CarriedActs = ReadonlyMap<Intent["kind"], AccessAct>

/** What a step is decided by. */
export type StepRules = {
  layers: Layers
  carried?: CarriedActs | undefined
  /**
   * The kinds of sender an address is, from what the gate itself knows. Without it, a kind of
   * sender counts as one nobody could tell, which only closes.
   */
  senderKinds?: (address: string) => readonly string[]
}

const lower = (a: AccessAct, b: AccessAct): AccessAct => (a < b ? a : b)

/** `name+tag@` reaches the same mailbox as `name@`. */
const withoutTag = (address: string): string => address.replace(/\+[^@]*@/, "@")

/** Nobody sent it: it is the owner's own, so no rule about a sender speaks of it. */
export const NOBODY: AccessFacts = { senderKinds: [] }

/** What a party gets from one item. Nobody sends the owner a to-do; anything else says who did. */
export function decideItem(
  layers: Layers,
  party: string,
  item: {
    area: AccessArea
    id?: string
    facts?: AccessFacts
    matches?: AccessTopicMatches
  }
): AccessDecision {
  const { area, id } = item
  const facts = item.facts ?? (area === "todos" ? NOBODY : {})
  const at = (place: AccessFacts) =>
    decide(
      layers,
      {
        area,
        groups: groupsOf(layers, place, item.matches),
        ...(id === undefined ? {} : { item: id }),
      },
      party
    )
  const exact = at(facts)
  const addresses = facts.addresses ?? []
  const untagged = addresses.map(withoutTag)
  if (untagged.every((address, index) => address === addresses[index]))
    return exact
  // A line for the plain address holds for the tagged one, but only to take access away.
  const plain = at({ ...facts, addresses: [...addresses, ...untagged] })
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

type StepPlace = { id?: string; facts: AccessFacts }

/** Each recipient, and each item, a step touches. The rules have to allow all of them. */
function placesOf(
  { kind, args }: Intent,
  senderKinds: StepRules["senderKinds"]
): StepPlace[] {
  const { area } = KIND_ACCESS[kind]
  const mail = (addresses: readonly string[]): AccessFacts[] =>
    addresses.map((address) => recipient(address, senderKinds))
  const people: AccessFacts[] =
    "conversation" in args
      ? [{ handles: [args.to] }]
      : [
          ...mail("to" in args && Array.isArray(args.to) ? args.to : []),
          ...mail("cc" in args ? (args.cc ?? []) : []),
          ...mail("bcc" in args ? (args.bcc ?? []) : []),
          ...mail("guests" in args ? (args.guests ?? []) : []),
        ]
  // An email or an event the step names by id may be anyone's. The rest is the owner's own.
  const unknown =
    area === "email" || area === "texts" || "eventUid" in args ? {} : NOBODY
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
  return (people.length === 0 ? [unknown] : people).flatMap((facts) =>
    ids.length === 0 ? [{ facts }] : ids.map((id) => ({ id, facts }))
  )
}

function recipient(
  address: string,
  senderKinds: StepRules["senderKinds"]
): AccessFacts {
  const kinds = senderKinds?.(address)
  return {
    addresses: [address],
    ...(kinds === undefined ? {} : { senderKinds: kinds }),
  }
}

export type StepDecision = Pick<AccessDecision, "act" | "actFrom">

function decidePlace(
  layers: Layers,
  party: string,
  area: AccessArea,
  place: StepPlace
): StepDecision {
  const item = { area, ...place }
  const plain = decideItem(layers, party, {
    ...item,
    facts: { senderKinds: [], ...place.facts },
    matches: noTopic(layers),
  })
  const guessed = decideItem(layers, party, item)
  // Nothing judges what a proposal is about, and eido may not know whose mail it touches. A line
  // that only might speak of it cannot refuse it: it makes it wait, and the owner reads it.
  return guessed.act < plain.act
    ? { act: lower(plain.act, 1), actFrom: guessed.actFrom }
    : plain
}

const TODOS = areaThing("todos")

/** The line for all of the remote assistant's to-dos, which earlier settings stand in for. */
export const todosLine = (rules: GateAccessRules): GateAccessLine | undefined =>
  rules.lines.find(
    (line) => line.party === REMOTE_ASSISTANT && line.thing === TODOS
  )

/**
 * The rules as they stand for one kind of step. One setting per tool came before one line for all
 * to-dos, so a tool the owner had set apart does exactly what it did until they sign rules or close
 * anything about to-dos (`access/layers.ts`). It counts in the to-do line alone: whatever else the
 * owner closes since holds for the tool as well.
 */
export function layersFor(
  { layers, carried }: StepRules,
  party: string,
  kind: Intent["kind"]
): Layers {
  const act = party === REMOTE_ASSISTANT ? carried?.get(kind) : undefined
  if (act === undefined) return layers
  return layers.map((layer) => {
    const own = todosLine(layer)
    return {
      ...layer,
      lines: layer.lines.map((line) => (line === own ? { ...own, act } : line)),
    }
  })
}

/** What the rules let a party do with one recipient of a step in an area. */
export function decideRecipient(
  { layers, senderKinds }: StepRules,
  party: string,
  area: AccessArea,
  address: string
): StepDecision {
  return decidePlace(layers, party, area, {
    facts: recipient(address, senderKinds),
  })
}

/** What the rules let a party do with this step: the least that any part of it is allowed. */
export function decideStep(
  rules: StepRules,
  party: string,
  intent: Intent
): StepDecision {
  const { area } = KIND_ACCESS[intent.kind]
  const layers = layersFor(rules, party, intent.kind)
  let least: StepDecision | undefined
  for (const place of placesOf(intent, rules.senderKinds)) {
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

/** A stored step, as its row in `intents` says it, for how strong a yes it needs. */
export type StoredConfirm = {
  kind: unknown
  injection_reasons_json: unknown
  edited_from: unknown
}

/** Those columns of a row read from `intents`. */
export const confirmRow = (row: Record<string, unknown>): StoredConfirm => ({
  kind: row["kind"],
  injection_reasons_json: row["injection_reasons_json"],
  edited_from: row["edited_from"],
})

/**
 * Whether a tap is still enough for a step whose words came from the owner's session and not from
 * what was proposed. Only for what nobody but the owner sees and eido can undo: their own to-dos,
 * and a draft in their own mail. Otherwise a stolen session could turn any waiting step into one of
 * its own and approve that.
 */
const tapsWhenEdited = (kind: string): boolean =>
  kind.startsWith("things.") || kind === "email.draft"

/** How a waiting step is confirmed, from its stored row. */
export function confirmStored(row: StoredConfirm): AccessConfirm {
  const kind = String(row.kind)
  return row.edited_from !== null && !tapsWhenEdited(kind)
    ? "passkey"
    : confirmFor(kind, row.injection_reasons_json !== null)
}

/**
 * Whether a tap approves this step only by itself: the owner has to have read this very one, since
 * its material tried to give eido orders or their answer is taken as a fact.
 */
export const tappedAlone = (row: StoredConfirm): boolean =>
  row.injection_reasons_json !== null || row.kind === "confirm.field"

/** The kinds the owner can undo with a tap: those confirmed with one, and a file's trash. */
export const UNDOABLE_KINDS: readonly string[] = [
  ...Object.entries(KIND_ACCESS)
    .filter(([, access]) => access.confirm === "tap")
    .map(([kind]) => kind),
  "file.delete",
]
