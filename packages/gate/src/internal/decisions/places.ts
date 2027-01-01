import {
  ACCESS_PARTIES,
  areaThing,
  confirmFor,
  datesShown,
  decide,
  groupsOf,
  joinReading,
  KIND_ACCESS,
  KIND_LIFETIME,
  widest,
} from "@eido/schemas"
import type {
  AccessAct,
  AccessArea,
  AccessConfirm,
  AccessDecision,
  AccessFacts,
  AccessHide,
  AccessTopicMatches,
  GateAccessLine,
  GateAccessRules,
  Intent,
} from "@eido/schemas"
import { payloadHash } from "../canonical"

// What the owner's access rules say of one item or one step (ADR 0023). `decide` from
// @eido/schemas decides; this only tells it where the item or step is.

/** The party eido's own proposals are made by. */
export const EIDO = "eido"
/** The party the remote assistant connector's one connection is. */
export const REMOTE_ASSISTANT = "claude"

/** What the owner calls a party. */
export const partyName = (party: string): string =>
  ACCESS_PARTIES.find(({ id }) => id === party)?.name ?? "an assistant"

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
  /**
   * Who the messages that clear an inbox are from. The step names them by the hash of a list the
   * gate holds. Without it, a line for a person or company does not reach them.
   */
  listedSenders?: (listSha256: string) => readonly string[]
}

/** Nobody sent it: it is the owner's own, so no rule about a sender speaks of it. */
export const NOBODY: AccessFacts = { senderKinds: [] }

/** What a party gets from one item. Nobody sends the owner a to-do; anything else says who did. */
export function decideItem(
  layers: Layers,
  party: string,
  item: {
    area: AccessArea
    id?: string
    /** The item it is a part of, as an attachment is of its mail. */
    partOf?: string
    facts?: AccessFacts
    matches?: AccessTopicMatches
  }
): AccessDecision {
  const { area, id, partOf } = item
  const facts = item.facts ?? (area === "todos" ? NOBODY : {})
  return decide(
    layers,
    {
      area,
      groups: groupsOf(layers, facts, item.matches),
      ...(id === undefined ? {} : { item: id }),
      ...(partOf === undefined ? {} : { partOf }),
    },
    party
  )
}

/** Every topic judged as not matching: what the rules say with the topics left out. */
export const noTopic = (layers: Layers): AccessTopicMatches => ({
  topics: layers.flatMap((layer) =>
    layer.groups
      .filter((group) => group.kind === "topic")
      .map((group) => ({ group: group.id, sure: 0 }))
  ),
  unjudged: [],
})

type StepPlace = { id?: string; facts: AccessFacts }

const NOBODY_HIDDEN: ReadonlySet<string> = new Set()
/** The arguments that name what a step puts something in, by id. */
const HOLDERS = ["project", "area", "listId", "calendarId"] as const

/** The project, the area, the list or the calendar a step puts something in. */
const holdersOf = ({ args }: Intent): StepPlace[] =>
  Object.entries(args).flatMap(([name, id]): StepPlace[] =>
    HOLDERS.some((holder) => holder === name) && typeof id === "string"
      ? [{ id, facts: NOBODY }]
      : []
  )

/** Each recipient, and each item, a step touches. The rules have to allow all of them. */
function placesOf(
  intent: Intent,
  senderKinds: StepRules["senderKinds"]
): StepPlace[] {
  const { kind, args } = intent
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
  return [
    ...(people.length === 0 ? [unknown] : people).flatMap((facts) =>
      ids.length === 0 ? [{ facts }] : ids.map((id) => ({ id, facts }))
    ),
    ...holdersOf(intent),
  ]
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
  // One that waits all the same waits for its own reason.
  return plain.act === 2 && guessed.act < 2
    ? { act: 1, actFrom: guessed.actFrom }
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

/**
 * The least that any of these places is allowed; nothing when there is none. A recipient in `unseen`
 * is one the party named only by a stand-in (`onlyByStandIn`). Somebody it may not write to waits for
 * the owner there, unless it may write to nobody at all: a refusal would tell it something about them
 * (ADR 0025).
 */
function decideAll(
  layers: Layers,
  party: string,
  area: AccessArea,
  places: Iterable<StepPlace>,
  unseen: ReadonlySet<string> = NOBODY_HIDDEN
): StepDecision {
  const waits = (place: StepPlace) =>
    place.facts.addresses?.some((one) => unseen.has(one.toLowerCase())) ===
      true && widest(layers, area, party).act > 0
  let least: StepDecision | undefined
  for (const place of places) {
    const decided = decidePlace(layers, party, area, place)
    const found: StepDecision =
      decided.act === 0 && waits(place) ? { ...decided, act: 1 } : decided
    if (least === undefined || found.act < least.act) least = found
  }
  return least ?? { act: 0, actFrom: "dial" }
}

const KEPT_DECISIONS = 64
const listDecisions = new Map<string, StepDecision>()

/**
 * What the rules let a party do with a list of mail. A list can name 20,000 senders and the rules
 * thousands of addresses, and this is asked before every chunk, so the answer is kept in memory
 * under a hash of all it follows from: the rules themselves, the party, the area, and the list by
 * its own hash. The rules are read and verified again each time, so any change to them is another
 * hash and is decided afresh. No line of the rules depends on the time.
 */
function decideList(
  layers: Layers,
  party: string,
  area: AccessArea,
  listSha256: string,
  senders: readonly string[]
): StepDecision {
  const key = payloadHash({ layers, party, area, listSha256 })
  const known = listDecisions.get(key)
  if (known !== undefined) return known
  // The gate knows who each of these is from, and not what kind of sender they are: a line for a
  // kind counts as one that only might speak of them.
  const found = decideAll(
    layers,
    party,
    area,
    senders.map((address) => ({ facts: { addresses: [address] } }))
  )
  const [oldest] = listDecisions.keys()
  if (listDecisions.size >= KEPT_DECISIONS && oldest !== undefined)
    listDecisions.delete(oldest)
  listDecisions.set(key, found)
  return found
}

/** What the rules let a party do with this step: the least that any part of it is allowed. */
export function decideStep(
  rules: StepRules,
  party: string,
  intent: Intent,
  unseen: ReadonlySet<string> = NOBODY_HIDDEN
): StepDecision {
  const { kind, args } = intent
  const { area } = KIND_ACCESS[kind]
  const layers = layersFor(rules, party, kind)
  if ("listSha256" in args) {
    const senders = rules.listedSenders?.(args.listSha256) ?? []
    if (senders.length > 0)
      return decideList(layers, party, area, args.listSha256, senders)
  }
  return decideAll(
    layers,
    party,
    area,
    placesOf(intent, rules.senderKinds),
    unseen
  )
}

/**
 * Whether a party reads when what a step is about happens. The next text of a conversation can be a
 * sensitive one, so of a step that ends with it nobody is told who does not get those.
 */
export const stepDated = (
  reading: { see: number; hide: readonly AccessHide[] },
  kind: Intent["kind"]
): boolean =>
  datesShown(reading) &&
  !(
    KIND_LIFETIME[kind].conversation === true &&
    reading.hide.includes("sensitive")
  )

/**
 * How much a party gets of everything a step names: the least of any part. What the step is about
 * was not judged, so a line about a topic only closes.
 */
export const readStep = (
  { layers, senderKinds }: StepRules,
  party: string,
  intent: Intent
): Pick<AccessDecision, "see" | "hide"> =>
  placesOf(intent, senderKinds)
    .map((place) => {
      const { area } = KIND_ACCESS[intent.kind]
      const { see, hide } = decideItem(layers, party, { area, ...place })
      return { see, hide }
    })
    .reduce(joinReading)

/** Whether a kind of change may run without asking for a party where its rule has `act` 2. */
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

/** How a waiting step is confirmed, from its stored row. */
export const confirmStored = (row: StoredConfirm): AccessConfirm =>
  confirmFor(
    String(row.kind),
    row.injection_reasons_json !== null,
    row.edited_from !== null
  )

/**
 * Whether a tap approves this step only by itself: the owner has to have read this very one, since
 * its material tried to give eido orders or their answer is taken as a fact.
 */
export const tappedAlone = (row: StoredConfirm): boolean =>
  row.injection_reasons_json !== null || row.kind === "confirm.field"

/**
 * The kinds the owner can undo with a tap: those confirmed with one, and a file's trash. Not a mail
 * draft: taking one out of the mailbox moves it to the trash, which needs the passkey, and neither
 * provider can be asked to do that only if nobody changed it since.
 */
export const UNDOABLE_KINDS: readonly string[] = [
  ...Object.entries(KIND_ACCESS)
    .filter(
      ([kind, access]) => access.confirm === "tap" && kind !== "email.draft"
    )
    .map(([kind]) => kind),
  "file.delete",
]
