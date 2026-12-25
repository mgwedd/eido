import type { DatabaseSync } from "node:sqlite"
import {
  conversationThing,
  decide,
  groupsOf,
  joinReading,
  noWider,
} from "@eido/schemas"
import type {
  AccessDecision,
  AccessFacts,
  AccessTopicMatches,
  GateAccessLine,
  GateAccessRules,
  Intent,
  EmailRepliesChoice,
} from "@eido/schemas"
import { accessState } from "../access/layers"
import { controlTransaction } from "../control-checkpoint"
import { decideItem, EIDO, NOBODY, noTopic } from "../decisions/places"
import type { StepRules } from "../decisions/places"
import { ownerSigned } from "../decisions/run"
import { latestOf, partyOf } from "../intents"
import { kindsOf, peopleOf } from "./replies-choice"
import {
  NarrowingUnverified,
  storedNarrowing,
  storeNarrowing,
} from "../narrowing"
import { intactIntent, intentIn } from "../stored-intent"

// Hearing the replies to one email (ADR 0026). A remote assistant may ask for it with an email it
// proposes. How much it gets is a part of that email, so the passkey that approves the email signs
// both, and the gate reads it back as one more line of the owner's access rules, for that
// conversation alone. `decide` decides on it like on any other line: it is closer than the line for
// all email, a line about a person or a topic still closes what it closes, and it is drawn in no
// layer once the time on the card is over or the owner stopped it.

type EmailSend = Extract<Intent, { kind: "email.send" }>
type Reading = Pick<AccessDecision, "see" | "hide">
type Layers = readonly GateAccessRules[]

const DAY_MS = 86_400_000

export type Listening = {
  /** The email that opened the conversation, as it was sent. */
  id: string
  party: string
  connector: string
  from: string | undefined
  /** Whom the email went to: only they can answer it. */
  people: readonly string[]
  to: readonly string[]
  subject: string
  choice: EmailRepliesChoice
  /**
   * The owner signed the choice, so it opens the conversation. Otherwise the email went without
   * asking, since the rules gave that much already, and they alone say what is given.
   */
  signed: boolean
  since: string
  until: string
}

/** What the owner stopped: some conversations, and every one approved up to a place in the log. */
type Stops = { stopped: string[]; upTo: number }

const STOPS_TARGET = "email-replies"

const isStops = (value: unknown): value is Stops =>
  typeof value === "object" &&
  value !== null &&
  "stopped" in value &&
  Array.isArray(value.stopped) &&
  value.stopped.every((id) => typeof id === "string") &&
  "upTo" in value &&
  typeof value.upTo === "number"

/** Throws when what was stopped cannot be verified: a stop that went missing would open again. */
function stops(db: DatabaseSync): Stops {
  const stored = storedNarrowing(db, STOPS_TARGET)
  if (stored === undefined) return { stopped: [], upTo: 0 }
  if (!isStops(stored)) throw new NarrowingUnverified(STOPS_TARGET)
  return stored
}

/** Whether a row asks for more than nothing. One that is not JSON says nothing, and stops no other. */
const HEARS = `CASE WHEN json_valid(i.payload_json) THEN json_extract(i.payload_json, '$.replies.see') > 0 ELSE 0 END`

const SENT_EMAILS = `SELECT i.id, i.payload_json, i.payload_hash, i.tier, i.injection_reasons_json,
    done.ts AS sent_at,
    (SELECT MAX(v.audit_seq) FROM intent_events v WHERE v.intent_id = i.id AND v.to_state = 'approved') AS allowed_at
  FROM intents i JOIN executions e ON e.intent_id = i.id JOIN audit_log done ON done.seq = e.audit_seq
  WHERE i.kind = 'email.send' AND i.state = 'executed' AND e.upstream_ref IS NOT NULL
    AND ${HEARS}`

function listeningOf(
  db: DatabaseSync,
  row: Record<string, unknown>,
  now: number,
  { stopped, upTo }: Stops
): Listening | undefined {
  const id = String(row["id"])
  if (stopped.includes(id) || Number(row["allowed_at"]) <= upTo)
    return undefined
  const email = intactIntent(row)
  if (email?.kind !== "email.send") return undefined
  const { replies: choice, connector, args } = email
  if (choice === undefined || connector === undefined) return undefined
  const since = String(row["sent_at"])
  const until = Date.parse(since) + choice.days * DAY_MS
  if (!(until > now)) return undefined
  const party = partyOf(db, id)
  if (party === EIDO) return undefined
  const signed = ownerSigned(db, { id, hash: String(row["payload_hash"]) })
  // An email the owner had to approve opens nothing without a signature that is still theirs.
  if (!signed && row["tier"] !== "auto") return undefined
  return {
    id,
    party,
    connector,
    from: email.from,
    people: peopleOf(args),
    to: args.to,
    subject: args.subject,
    choice,
    signed,
    since,
    until: new Date(until).toISOString(),
  }
}

/** What the owner stopped, or undefined while that or their rules cannot be verified. */
function verifiedStops(db: DatabaseSync): Stops | undefined {
  if (!accessState(db).verified) return undefined
  try {
    return stops(db)
  } catch (error) {
    if (error instanceof NarrowingUnverified) return undefined
    throw error
  }
}

/** Whether what is heard can be told at all. While it cannot, nothing is. */
export const listeningVerified = (db: DatabaseSync): boolean =>
  verifiedStops(db) !== undefined

/** Every conversation whose replies someone hears now, newest first. */
export function listenings(db: DatabaseSync, now: number): Listening[] {
  const ended = verifiedStops(db)
  if (ended === undefined) return []
  return db
    .prepare(`${SENT_EMAILS} ORDER BY done.seq DESC`)
    .all()
    .flatMap((row) => listeningOf(db, row, now, ended) ?? [])
}

/**
 * Each email that went out in a conversation, newest first: what the mail service called it, and its
 * text. One that was altered since belongs to none.
 */
export function sentIn(
  db: DatabaseSync,
  { id, party }: Listening
): { ref: string; text: string }[] {
  return db
    .prepare(
      `SELECT i.id, i.payload_json, i.payload_hash, e.upstream_ref
       FROM intents i JOIN executions e ON e.intent_id = i.id
       WHERE i.kind = 'email.send' AND i.state = 'executed' AND e.upstream_ref IS NOT NULL
         AND (i.id = ?1 OR instr(i.payload_json, ?1) > 0)
       ORDER BY e.audit_seq DESC`
    )
    .all(id)
    .flatMap((row) => {
      const email = intactIntent(row)
      return email?.kind === "email.send" &&
        (row["id"] === id || email.answers?.conversation === id) &&
        partyOf(db, String(row["id"])) === party
        ? [
            {
              ref: String(row["upstream_ref"]),
              text: `${email.args.subject}\n${email.args.body}`,
            },
          ]
        : []
    })
    .slice(0, 50)
}

/** The email that stands for a proposal now, and the conversation it belongs to. */
function conversationOf(
  db: DatabaseSync,
  proposalId: string,
  party: string
):
  | { id: string; state: string; asked: boolean; choice?: EmailRepliesChoice }
  | undefined {
  if (partyOf(db, proposalId) !== party) return undefined
  const { id } = latestOf(db, proposalId)
  const row = db
    .prepare("SELECT state, payload_json FROM intents WHERE id = ?")
    .get(id)
  const email = intentIn(row?.["payload_json"])
  if (email?.kind !== "email.send") return undefined
  const { answers, replies } = email
  return {
    id: answers?.conversation ?? id,
    state: String(row?.["state"]),
    asked: answers !== undefined || replies !== undefined,
    ...(replies === undefined ? {} : { choice: replies }),
  }
}

/** Where hearing the replies to a proposed email stands, in words the assistant can act on. */
export type RepliesState =
  | "waiting"
  | "not_sent"
  | "listening"
  /** It was heard for a while: the time is over, or the owner stopped it. */
  | "ended"
  /** Nobody asked for it, or the owner said no on the card. */
  | "not_listening"

/** Undefined for an id this party did not propose, or that is no email. */
export function repliesState(
  db: DatabaseSync,
  proposalId: string,
  party: string,
  now: number
): { state: RepliesState; asked: boolean; listening?: Listening } | undefined {
  const found = conversationOf(db, proposalId, party)
  if (found === undefined) return undefined
  const { id, asked } = found
  const listening = listenings(db, now).find(
    (one) => one.id === id && one.party === party
  )
  if (listening !== undefined) return { state: "listening", asked, listening }
  if (found.state === "pending" || found.state === "approved")
    return { state: "waiting", asked }
  if (found.state !== "executed") return { state: "not_sent", asked }
  const none = !asked || found.choice?.see === 0
  return { state: none ? "not_listening" : "ended", asked }
}

const lineOf = ({ id, party, choice }: Listening): GateAccessLine => ({
  party,
  thing: conversationThing(id),
  see: choice.see,
  hide: [...choice.hide],
})

/** What a reply is known by, as core reports it. */
export type ReplyPlace = {
  id?: string
  partOf?: string
  facts: AccessFacts
  matches?: AccessTopicMatches
}

/**
 * How much of one reply the party gets under the rules in force: the line the owner signed with the
 * email stands in every layer, so whatever they closed beside it still closes. Where the party may
 * do nothing in email from whoever is on the reply, that line opens nothing, and the rules alone
 * say what is given.
 */
export function decideReply(
  layers: Layers,
  listening: Listening,
  { id, partOf, facts, matches }: ReplyPlace
): Reading {
  const place = {
    area: "email" as const,
    groups: groupsOf(layers, facts, matches),
    ...(id === undefined ? {} : { item: id }),
    ...(partOf === undefined ? {} : { partOf }),
  }
  const mayAct = decideItem(layers, listening.party, {
    area: "email",
    // A kind of sender that nobody could tell says nothing here, as for a step (`decidePlace`).
    facts: { senderKinds: [], ...facts },
    matches: noTopic(layers),
  }).act
  if (!listening.signed || mayAct === 0)
    return joinReading(decide(layers, place, listening.party), listening.choice)
  const line = lineOf(listening)
  return decide(
    layers.map((layer) => ({ ...layer, lines: [...layer.lines, line] })),
    { ...place, conversation: listening.id },
    listening.party
  )
}

/** Both, the more of the two in every respect. One that gives nothing says nothing of what it hides. */
function joinOpen(a: Reading, b: Reading): Reading {
  if (a.see === 0 || b.see === 0) return a.see === 0 ? b : a
  return {
    see: Math.max(a.see, b.see),
    hide: a.hide.filter((kind) => b.hide.includes(kind)),
  }
}

/**
 * The most there is of a reply from one of these people. Nobody can tell yet what a reply will be
 * about: a topic the owner closed can still take away from it.
 */
const givenFrom = (
  { layers, senderKinds }: StepRules,
  listening: Listening,
  address: string
): Reading =>
  decideReply(layers, listening, {
    facts: { addresses: [address], ...kindsOf(address, senderKinds) },
    matches: noTopic(layers),
  })

/**
 * The most there is of a reply from any of these people, so that what the owner reads of it never
 * says too little. Some of them may be closed.
 */
export const givenOf = (rules: StepRules, listening: Listening): Reading =>
  listening.people
    .map((address) => givenFrom(rules, listening, address))
    .reduce(joinOpen)

/** Whom the party hears in this conversation, and whom the owner's rules close. */
export function heardPeople(
  rules: StepRules,
  listening: Listening
): { people: string[]; closed: string[] } {
  const open = listening.people.filter(
    (address) => givenFrom(rules, listening, address).see > 0
  )
  return {
    people: open,
    closed: listening.people.filter((address) => !open.includes(address)),
  }
}

/** A choice as it would stand if the owner signed this email now, to work out what it gives. */
export const asIfSigned = (
  party: string,
  email: EmailSend,
  choice: EmailRepliesChoice
): Listening => ({
  id: "unsent",
  party,
  connector: email.connector ?? "",
  from: email.from,
  people: peopleOf(email.args),
  to: email.args.to,
  subject: email.args.subject,
  choice,
  signed: true,
  since: "",
  until: "",
})

/** The rules as they will stand once this email went: whoever is in its To has been written to. */
export const onceSent = (rules: StepRules, email: EmailSend): StepRules => {
  const { senderKinds } = rules
  if (senderKinds === undefined) return rules
  const to = new Set(email.args.to.map((address) => address.toLowerCase()))
  return {
    ...rules,
    senderKinds: (address) => {
      if (!to.has(address)) return senderKinds(address)
      const domain = address.slice(address.lastIndexOf("@") + 1)
      const kind = email.recipientDomains?.find((one) => one.domain === domain)
      return kind?.kind === "business"
        ? ["written", "written-business"]
        : ["written"]
    },
  }
}

/** Whether the rules alone give the party anything of mail from one of these people. */
export function givenAnyway(
  { layers, senderKinds }: StepRules,
  { party, people }: Listening
): boolean {
  return people.some(
    (address) =>
      decideItem(layers, party, {
        area: "email",
        facts: { addresses: [address], ...kindsOf(address, senderKinds) },
        matches: noTopic(layers),
      }).see > 0
  )
}

const newestRow = (db: DatabaseSync): number =>
  Number(db.prepare("SELECT MAX(seq) AS seq FROM audit_log").get()?.["seq"])

/** Ends one conversation for good. It takes no passkey, and only a new approval opens another. */
export function stopListening(
  db: DatabaseSync,
  id: string,
  now: number
): boolean {
  if (!listenings(db, now).some((one) => one.id === id)) return false
  controlTransaction(db, "narrowing", () => {
    const { stopped, upTo } = stops(db)
    storeNarrowing(db, STOPS_TARGET, {
      stopped: [...new Set([...stopped, id])].sort(),
      upTo,
    })
  })
  return true
}

/** Ends every conversation of a mail account, one whose email is on its way included. */
export function stopListeningOn(
  db: DatabaseSync,
  connector: string,
  now: number
): void {
  controlTransaction(db, "narrowing", () => {
    const ended = verifiedStops(db)
    if (ended === undefined) return
    const leaving = db
      .prepare(
        `SELECT i.id FROM intents i WHERE i.kind = 'email.send' AND i.state = 'approved' AND ${HEARS}
           AND json_extract(i.payload_json, '$.connector') = ?`
      )
      .all(connector)
      .map(({ id }) => String(id))
    const ids = [
      ...listenings(db, now).flatMap((one) =>
        one.connector === connector ? one.id : []
      ),
      ...leaving,
    ]
    if (ids.length === 0) return
    storeNarrowing(db, STOPS_TARGET, {
      stopped: [...new Set([...ended.stopped, ...ids])].sort(),
      upTo: ended.upTo,
    })
  })
}

/** Ends every conversation there is, one whose email is on its way included. */
export function stopAllListening(db: DatabaseSync): void {
  controlTransaction(db, "narrowing", () => {
    storeNarrowing(db, STOPS_TARGET, { stopped: [], upTo: newestRow(db) })
  })
}

/** Whether a party gets or may do less in email than before, where no line about anybody speaks. */
function lessEmail(party: string, before: Layers, after: Layers): boolean {
  const plain = (layers: Layers) =>
    decideItem(layers, party, {
      area: "email",
      facts: NOBODY,
      matches: noTopic(layers),
    })
  const [was, is] = [plain(before), plain(after)]
  return !noWider(was, is) || is.act < was.act
}

/**
 * Whether every conversation ends when these rules take the place of those: once the owner turns
 * email down for somebody who hears one. A line signed for one conversation would otherwise outlast
 * their "no more mail".
 */
export const endsListening = (
  before: Layers,
  after: Layers,
  parties: readonly string[]
): boolean => parties.some((party) => lessEmail(party, before, after))

/** Whether anything is heard now, or would be once an approved email has gone. */
export const anyListening = (db: DatabaseSync, now: number): boolean =>
  listenings(db, now).length > 0 ||
  db
    .prepare(
      `SELECT 1 FROM intents i WHERE i.kind = 'email.send' AND i.state = 'approved' AND ${HEARS} LIMIT 1`
    )
    .get() !== undefined
