import type { DatabaseSync } from "node:sqlite"
import {
  HIDDEN,
  MOST_PLACE,
  SPELLED_FROM,
  foldText,
  searchWords,
  secretsOf,
  soundex,
  textKey,
  tokenize,
  withoutPlace,
  wordsHeld,
} from "@eido/schemas"
import type { AssistantWorkAccess } from "@eido/gate"
import type { AccessArea, GateAssistantPerson } from "@eido/schemas"
import { UNREAD_MIME } from "../connectors/mail/parse"
import { MESSAGES_CONNECTOR } from "../connectors/messages/sync"
import { sha256Hex } from "../digest/fingerprint"
import { counterpartyReader } from "../index/counterparty"
import { LIVE_DOCUMENT_PREDICATE, OCCURRED_AT } from "../index/heads"
import { expansions } from "../index/search"
import type { MaterialSource } from "../inference/fence"
import { looksLikeRoleSender } from "../obligations/senders"
import { isReaction } from "../obligations/texts"
import { parseAddress } from "../propose/draft-recipients"
import { peopleReader } from "../texts/people"
import type { Person } from "../texts/people"
import { areaOf, sourcesOf } from "./areas"
import { createSenderReader, directHandle } from "./senders"
import type { SenderKinds, SenderReader, UnaskedMail } from "./senders"
import {
  MAX_TEXT,
  breathe,
  cutToWords,
  partsOf,
  withNamesLeft,
  withoutSecrets,
} from "./text"
import type { SeenPeople } from "./text"

// The items the owner's access rules are about (ADR 0023), read from the index: one mail, one
// file, one transaction, one memory, or one day of a text conversation (a single text says too
// little to judge or to sum up). Everything here is a fact from the stored rows. A unit that cannot name everyone
// on it is left out, because then nobody could tell whether a line about one of them applies.

/** The most people one item may have: what the gate's answer can name (the schema's `maxItems`). */
const MAX_PEOPLE = 60
/** The most names one conversation may have (the schemas' `maxItems`): each person has a few. */
const MAX_NAMES = 120
/** The most words their names may hold together: hiding names reads the whole text for each. */
const MAX_NAME_WORDS = 400
const MAX_ADDRESS = 254
const MAX_NAME = 200
const MAX_WHO = 300
const MAX_TITLED = 1_000
/** The longest id a line about a single item can name, with some room. */
const MAX_ID = 300
const DAY = 10
/** How many texts on either side of midnight are read together, and how much of each. */
const TEXTS_AROUND = 8
const MAX_AROUND = 400
/** The items whose passwords are remembered. What a mail says never changes. */
const MOST_REMEMBERED = 10_000

/** Where a unit is stored, to read it again. */
export type UnitRef =
  | { kind: "document"; sha256: string }
  | { kind: "texts"; chat: string; day: string }
  | { kind: "transaction"; transaction: string }
  | { kind: "memory"; memory: string }

export interface AccessUnit {
  area: AccessArea
  /**
   * Names the item for good, whatever version of it is stored: the document id of its first
   * version, or the id its own app gave it for a to-do and an event.
   */
  id: string
  /** Changes with the content, so nothing made from an older version is used for this one. */
  version: string
  ref: UnitRef
  /** The documents it is made of. */
  sources: readonly string[]
  /**
   * Who it is from, or for mail the owner sent, who it is to; for a text, who it is with. Only whom
   * eido is sure of, since these may open it.
   */
  addresses: readonly string[]
  /**
   * Everyone else on it but the owner: copied in, named to answer to, in the same group chat, or a
   * sender nobody can vouch for. Anyone can put them there, so they only close.
   */
  others: readonly string[]
  /**
   * The kinds of sender whoever sent it is, by id. Empty for what has no sender, such as a file or
   * a payment; undefined when the index cannot tell.
   */
  senderKinds: SenderKinds
  who?: string
  /** Every name known on it, for hiding them. */
  names: readonly string[]
  /**
   * Whom it is from or with, as far as eido is sure of it, each with the name that goes with their
   * address. A stranger can put anyone on an item, so whoever else is there is only in `names`.
   */
  people: readonly GateAssistantPerson[]
  /** A mail from one of the owner's own addresses, or a file that came with one. */
  sent?: true
  /** What a group is called. No view gives it, and it can say what the item is about. */
  groupName?: string
  /** Its date. A to-do has none: the day it is due stands in its text. */
  when?: string
  /** When a to-do or an event was last changed, and when a mail was sent. Left out when not known. */
  changed?: string
  /** Its whole title. No more than `MAX_ABOUT` of it is given to anyone. */
  about?: string
  /**
   * Its whole title without a password in it, and for an attachment its mail's: for the gate alone,
   * which finds by it what a reader wrote by stand-in (ADR 0025). A file has none, since no reader
   * writes one.
   */
  titled?: string
  /** Its text, with passwords and sign-in codes already hidden, but for `passwords`. */
  text: string
  /**
   * The passwords that it, its thread or the days beside it give away, where one of them is also a
   * name or an address on it. That one is left in its title and its text, since who somebody is must
   * be hidden in the same way whatever a stranger calls a password. Whoever sees people gets the item
   * without it, as `readBy` gives it.
   */
  passwords?: readonly string[]
  /**
   * The title and the text for one reader, with every password hidden that they must not see. There
   * whenever `passwords` is, and then nothing may leave core that was not read by it.
   */
  readBy?: (reader: SeenPeople) => { about?: string; text: string }
  /** How long the whole text is. */
  length: number
  /** `text` is only the start of a very long one. */
  cut: boolean
  /** When a to-do is due or an event takes place, as `text` begins with it. */
  facts?: string
  /**
   * An event as its tool gives it, without its notes: its place, or nothing when that is not known.
   * Set for every event and for nothing else.
   */
  place?: string
  /** An event whose place eido cannot tell from its notes: one stored before it could, or too long. */
  placeUnknown?: true
  /**
   * The ids of what it is kept in: the calendar of an event. Undefined when that is not known, as for
   * a to-do: Things names its project and its area, and the index holds neither.
   */
  keptIn?: readonly string[]
  /** The mail an attachment came with. Nobody gets more of the attachment than of the mail. */
  within?: AccessUnit
  material: MaterialSource
}

/** The version of a memory that says this. */
export const memoryVersion = (text: string): string =>
  sha256Hex(`memory\0${text}`)

/** One day of a text conversation. */
export type TextsUnit = AccessUnit & { ref: { kind: "texts" } }

/** One item across versions and areas, as the caches key it. */
export const unitKey = (unit: Pick<AccessUnit, "area" | "id">): string =>
  `${unit.area}:${unit.id}`

export interface UnitQuery {
  area: AccessArea
  /** The first instant covered, for every area but memories: those are never too old. */
  since: Date
  /** The most places wanted; without it, all there are. */
  limit?: number
  /** What to look for: words from outside, only ever matched against the index. */
  about?: string
  /** Only the items at these places, in this order. `since` then does not count. */
  among?: readonly UnitRef[]
}

/** A document that holds what a question looks for. */
export interface Candidate {
  sha256: string
  score: number
  /** A moment, or a day where there is no time. */
  occurredAt?: string
}

/** An item by where it is stored, without its text. */
export type StoredUnit = Pick<
  AccessUnit,
  "area" | "id" | "version" | "ref" | "sources"
>

/** What the rules go by in an item, without its text: cheap to read, also of a mail made to be slow. */
export interface PlacedUnit extends StoredUnit {
  addresses: readonly string[]
  others: readonly string[]
  senderKinds: SenderKinds
  keptIn?: readonly string[]
  within?: PlacedUnit
  /** As in `AccessUnit`, but with a password that may be in it: for finding the item alone. */
  titled?: string
  changed?: string
  /**
   * Who it is from and its title, as they are stored. They are only for telling whether one of them
   * names a sensitive subject: a password in them is not hidden. An attachment has those of its mail
   * too.
   */
  named: readonly string[]
}

export interface UnitReader {
  /** The mails of the thread a mail is in, itself among them, newest first. */
  threadOf: (sha256: string) => StoredUnit[]
  /** The item a document is, or is part of. Undefined when it is gone or nobody can be given it. */
  ofDocument: (sha256: string) => AccessUnit | undefined
  /** The day of a conversation with this id. Undefined when nothing open has it. */
  ofTexts: (id: string) => TextsUnit | undefined
  /** What a text of `message_facts` says to a reader, before anything is looked for in it. */
  says: (text: Record<string, unknown>) => string
  read: (ref: UnitRef) => AccessUnit | undefined
  /** As `read`, without the text. */
  placed: (ref: UnitRef) => PlacedUnit | undefined
  /**
   * The passwords an item gives away, with those of the mail thread it is in, or of the days before
   * and after it in the same conversation. They are for hiding them in other items, and go nowhere
   * else.
   */
  passwordsOf: (unit: Pick<StoredUnit, "ref" | "sources">) => readonly string[]
  /**
   * Where the newest items are, a few more than `limit`. With `about`, only those whose own words
   * or names hold one of its words. That is said of each item by itself: what any other item holds
   * must not change it, since a reader may not be given that one.
   */
  refs: (query: UnitQuery) => UnitRef[]
  /**
   * The items at those places that `keep` lets be read, each once. It goes by who they are from and
   * before anything is counted, so one a reader can never be given takes no room from the others.
   */
  items: (
    query: UnitQuery,
    keep: (unit: PlacedUnit) => boolean,
    signal: AbortSignal
  ) => AsyncGenerator<AccessUnit>
  /**
   * The documents of these sources that hold every one of the words, best first, and the words as
   * they may be spelled there. As for `refs`, no document changes whether another is found.
   */
  candidates: (
    words: readonly string[],
    sources: readonly string[]
  ) => { found: Candidate[]; spelled: ReadonlySet<string> }
  senders: SenderReader
}

type People = Pick<
  AccessUnit,
  "addresses" | "others" | "senderKinds" | "names" | "people" | "sent" | "who"
>

/** Nobody sent it: a file, a payment, or what the owner made themselves. */
const NOBODY: People = {
  addresses: [],
  others: [],
  senderKinds: [],
  names: [],
  people: [],
}

type Row = Record<string, unknown>

/** What the rules go by, without the mail it came with. */
const factsOnly = ({
  area,
  id,
  version,
  ref,
  sources,
  addresses,
  others,
  senderKinds,
  keptIn,
  changed,
}: Omit<PlacedUnit, "named" | "within">) => ({
  area,
  id,
  version,
  ref,
  sources,
  addresses,
  others,
  senderKinds,
  ...(keptIn === undefined ? {} : { keptIn }),
  ...(changed === undefined ? {} : { changed }),
})

const string = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined

const SELECT_DOCUMENT = `SELECT d.sha256, d.source, d.source_ref, d.mime, d.ingested_at,
    t.title, t.body, t.occurred_at, t.attachment_of
  FROM documents d JOIN document_text t ON t.sha256 = d.sha256`

const DATE = "COALESCE(t.occurred_at, d.ingested_at)"

function safeText(
  raw: string,
  text = withoutSecrets(raw)
): Pick<AccessUnit, "text" | "length" | "cut"> {
  const cut = raw.length > MAX_TEXT
  return { text, length: cut ? raw.length : text.length, cut }
}

/**
 * An event's words where its place is hidden with its time. Undefined when eido cannot tell which
 * of them are the place: then none of them may be told.
 */
export function wordsWithoutPlace({
  text,
  place = "",
  placeUnknown,
}: Pick<AccessUnit, "text" | "place" | "placeUnknown">): string | undefined {
  if (placeUnknown === true) return undefined
  if (place === "") return text
  const kept = withoutPlace(text, place)
  return kept === text ? undefined : kept
}

/** How the line of an all-day event ends. */
export const ALL_DAY = ", all day"

/** When a to-do is due or an event takes place, as a line that its own words do not hold. */
function factLine(facts: Row | undefined): string {
  const due = string(facts?.["due_date"])
  if (due !== undefined) return `Due: ${due}\n`
  const start = string(facts?.["start_at"])
  const end = string(facts?.["end_at"])
  if (start === undefined || end === undefined) return ""
  return `Time: ${start} to ${end}${facts?.["all_day"] === 1 ? ALL_DAY : ""}\n`
}

/**
 * As many of these people as fit, each of them whole: half a number would no longer read as one, and
 * would not be hidden.
 */
function fitting(people: readonly string[]): string {
  let all = people[0] ?? ""
  for (const one of people.slice(1)) {
    if (all.length + 2 + one.length > MAX_WHO) break
    all = `${all}, ${one}`
  }
  return all
}

const tooManyWords = (names: Iterable<string>): boolean =>
  [...names].join(" ").split(/[^\p{L}\p{N}]+/u).length > MAX_NAME_WORDS

/**
 * An account's name with its digits said to be the end of a number ("Checking ending 4471"), as the
 * finder of private numbers knows it. A bank writes them bare, in a row, or after stars or dots.
 */
export const accountName = (name: string): string =>
  name
    .slice(0, MAX_NAME)
    .replace(
      /[\s([{*#.\u2022\u2026-]{0,20}(?:(?<!\p{L})x{1,20}[\s*.-]{0,4}){0,4}(\d{4,})[)\]}]?/giu,
      " ending $1"
    )
    .trim()

/** The names an address may give away ("dana.whitlock@…"), so hiding names hides them too. */
export function addressNames(address: string): string[] {
  if (!address.includes("@") || looksLikeRoleSender(address)) return []
  const local = address.slice(0, address.lastIndexOf("@"))
  return local.split(/[._+-]/u).filter((part) => /^\p{L}{3,}$/u.test(part))
}

/**
 * The parts of a name to hide beside it. What hides names takes one apart at its spaces, so "Mira
 * Holt" hides "Holt" too. These are the ones it would miss: "Brien" in "O'Brien", "Zoe" for "Zoë".
 */
function nameParts(name: string): string[] {
  const apart = new Set(
    name.toLowerCase().split(/[^\p{L}\p{M}\p{N}'\u2019-]+/u)
  )
  return tokenize(name).filter(
    (word) => [...word].length >= 2 && !apart.has(word)
  )
}

/** What the owner's own lines start with. */
const OWNER = "Owner"
/** What a line starts with when nobody knows who wrote it. */
const SOMEONE = "Someone"

/** A name that would read as the owner, or as nobody known, at the start of a line. */
const posesAs = (name: string): boolean =>
  [OWNER, SOMEONE].some(
    (taken) =>
      foldText(name).split(":")[0]?.trim().toLowerCase() === taken.toLowerCase()
  )

/**
 * Who wrote a line, or who a conversation is with: by name where the contacts give one. Some keep a
 * code in the name of whoever it is for, and such a name is not used.
 */
function labelOf({ handle, name }: Person): string {
  if (name === null || posesAs(name) || withoutSecrets(name) !== name)
    return handle
  // A line's name ends at its first colon, whatever character reads as one.
  const label = [...name]
    .map((char) => (foldText(char) === ":" ? " " : char))
    .join("")
    .replace(/^[^\p{L}\p{N}\p{Extended_Pictographic}]+/u, "")
    .replace(/\s+/gu, " ")
    .trim()
  return label === "" || posesAs(label) ? handle : label
}

/** Every way to end a line, whatever a reader takes for one. */
const LINE_END = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/u
/**
 * Before each further line of one text. Whoever writes a text also writes its line ends, so a line
 * of theirs could read like one of the owner's. Blank space, which the masks read across.
 */
const INSIDE = "    "

/** A text as it stands in a conversation: only its first line is at the start of one. */
const saidBy = (name: string, body: string): string =>
  `${name}: ${body
    .split(LINE_END)
    .map((line) => line.trim())
    .join(`\n${INSIDE}`)}`

export type WrittenTexts = NonNullable<AssistantWorkAccess["written"]>

/** How long before eido began to send a text, and after, it may be stored as sent. */
const SENT_FROM = 60_000
const SENT_UNTIL = 86_400_000

/** What a reaction that comes as a text of its own quotes. */
const QUOTED = /["\u201c\u201e\u00ab](.+?)["\u201c\u201d\u00bb]?\s*$/su

/** What a text says, without one that an agent wrote with a guess in it (ADR 0025). */
function bodyReader(written: () => WrittenTexts): (row: Row) => string {
  let read: WrittenTexts | undefined
  let times = new Map<string, number[]>()
  return (row) => {
    const text = String(row["body"])
    const list = written()
    if (list.length === 0) return text
    if (read !== list) {
      read = list
      times = new Map()
      for (const { key, at } of list)
        times.set(key, [...(times.get(key) ?? []), Date.parse(at)])
    }
    const sent = Date.parse(String(row["occurred_at"]))
    const isOne = (words: string, until: number): boolean =>
      times
        .get(sha256Hex(textKey(String(row["chat"]), words) ?? ""))
        ?.some((at) => sent >= at - SENT_FROM && sent <= at + until) === true
    if (isReaction(text)) {
      const [, quoted = ""] = QUOTED.exec(text) ?? []
      // Of a quote that was cut short nobody can tell.
      return /(?:\u2026|\.{3})$/u.test(quoted) || isOne(quoted, Infinity)
        ? HIDDEN
        : text
    }
    return row["from_me"] === 1 && isOne(text, SENT_UNTIL) ? HIDDEN : text
  }
}

export function createUnitReader(
  db: DatabaseSync,
  /** The owner's own addresses. They are on everything, so they say nothing about an item. */
  own: () => ReadonlySet<string>,
  /** The mails eido sent unasked, as the gate last said. */
  unasked: () => UnaskedMail | undefined,
  /** The texts an agent wrote that it may not read back, as the gate last said. */
  agentsTexts: () => WrittenTexts = () => []
): UnitReader {
  const nameOf = counterpartyReader(db)
  const senders = createSenderReader(db, own, unasked)
  const peopleOf = peopleReader(db)
  const placeholders = (list: readonly string[]): string =>
    list.map(() => "?").join(", ")

  /** The document id of the first stored version, which every later version shares. */
  const firstVersion = (source: string, ref: string): string =>
    String(
      db
        .prepare(
          `SELECT sha256 FROM documents WHERE source_ref = ? AND source = ? ORDER BY rowid LIMIT 1`
        )
        .get(ref, source)?.["sha256"]
    )

  function mailPeople(sha256: string): People | undefined {
    const mine = own()
    const rows = db
      .prepare(
        "SELECT role, address FROM mail_addresses WHERE sha256 = ? ORDER BY role, position"
      )
      .all(sha256)
      .map((row) => {
        const raw = String(row["address"])
        return {
          role: String(row["role"]),
          raw,
          address: parseAddress(raw) ?? raw.trim().toLowerCase(),
        }
      })
    const others = rows.filter(({ address }) => !mine.has(address))
    const addresses = [...new Set(others.map(({ address }) => address))].filter(
      (address) => address !== ""
    )
    if (
      addresses.length > MAX_PEOPLE ||
      addresses.some((address) => address.length > MAX_ADDRESS)
    )
      return undefined
    const names = new Set(
      db
        .prepare("SELECT DISTINCT name FROM name_keys WHERE sha256 = ?")
        .all(sha256)
        .map((row) => String(row["name"]).trim().slice(0, MAX_NAME))
        .filter((name) => name !== "")
    )
    for (const address of addresses)
      for (const name of addressNames(address)) names.add(name)
    if (names.size > MAX_PEOPLE || tooManyWords(names)) return undefined
    // Who it is from, or for mail the owner sent, who it is to.
    const from = rows.find(({ role }) => role === "from")
    const sent = from !== undefined && mine.has(from.address)
    const party = sent
      ? (others.find(({ role }) => role === "to") ??
        others.find(({ role }) => role === "cc"))
      : from
    const nameOn = (raw: string) =>
      nameOf(sha256, raw, sent ? "waiting" : "owed")
    const who =
      party === undefined ? undefined : (nameOn(party.raw) ?? party.address)
    const author = senders.authorOf(sha256)
    const opening = new Set(
      author === undefined
        ? []
        : author.own
          ? others.filter(({ role }) => role === "to").map((one) => one.address)
          : [author.address]
    )
    const parties = addresses.filter((address) => opening.has(address))
    return {
      addresses: parties,
      others: addresses.filter((address) => !opening.has(address)),
      senderKinds: senders.ofMail(sha256),
      names: [...names],
      people: parties.map((address, i) => {
        const { raw = address } =
          others.find((one) => one.address === address) ?? {}
        const name = nameOn(raw)
        return {
          address,
          ...(name === null ? {} : { name }),
          ...(i === 0 ? { who: true } : {}),
          // On a mail the owner sent, the name is what the owner's mail program calls them.
          ...(name === null || sent ? {} : { own: true }),
        }
      }),
      ...(sent ? { sent: true } : {}),
      ...(who === undefined ? {} : { who }),
    }
  }

  const todoFacts = db.prepare(
    "SELECT todo_id AS id, due_date FROM things_todo_facts WHERE sha256 = ?"
  )
  const eventFacts = db.prepare(
    `SELECT event_id AS id, calendar_id, start_at, end_at, all_day, has_attendees, details_known,
       location, modified_at
     FROM calendar_event_facts WHERE sha256 = ?`
  )
  const factsIn = (area: AccessArea, sha256: string): Row | undefined =>
    area === "todos"
      ? todoFacts.get(sha256)
      : area === "calendar"
        ? eventFacts.get(sha256)
        : undefined
  const placeOf = (sha256: string): string =>
    string(eventFacts.get(sha256)?.["location"]) ?? ""

  const remembered = new Map<string, readonly string[]>()
  const written = db.prepare(
    "SELECT title, body FROM document_text WHERE sha256 = ?"
  )

  function remember(key: string, found: readonly string[]): readonly string[] {
    remembered.set(key, found)
    for (const old of remembered.keys()) {
      if (remembered.size <= MOST_REMEMBERED) break
      remembered.delete(old)
    }
    return found
  }

  /** The passwords one document gives away by itself. */
  function passwordsIn(sha256: string): readonly string[] {
    const known = remembered.get(sha256)
    if (known !== undefined) return known
    const row = written.get(sha256)
    const text = string(row?.["body"]) ?? ""
    const title = string(row?.["title"]) ?? ""
    const found = secretsOf(partsOf({ title, text }, placeOf(sha256)))
    // An empty text can still be filled in, once a file is read.
    return text === "" ? found : remember(sha256, found)
  }

  const inThread = db.prepare(
    `WITH mails AS (
       SELECT d.sha256, d.source_ref FROM documents d
       WHERE d.source_ref = ?1 AND +d.source = ?2
       UNION
       SELECT d.sha256, d.source_ref FROM document_text t JOIN documents d ON d.sha256 = t.sha256
       WHERE t.thread_id = (SELECT m.thread_id FROM documents o
             JOIN document_text m ON m.sha256 = o.sha256
             WHERE o.source_ref = ?1 AND +o.source = ?2)
         AND t.attachment_of IS NULL AND +d.source = ?2)
     SELECT sha256 FROM mails
     UNION
     -- CROSS keeps SQLite on the index: it would read every document otherwise.
     SELECT d.sha256 FROM mails m
     CROSS JOIN document_text t ON t.attachment_of = m.source_ref
     CROSS JOIN documents d ON d.sha256 = t.sha256 WHERE d.source = ?2`
  )

  /**
   * The passwords that a mail, its attachments and the rest of their thread give away between them:
   * the word in one of them is often what opens the file in another. Any other document stands alone.
   */
  function passwordsWith(row: Row): readonly string[] {
    const sha256 = String(row["sha256"])
    const source = String(row["source"])
    if (areaOf(source) !== "email") return passwordsIn(sha256)
    const mail = string(row["attachment_of"]) ?? String(row["source_ref"])
    const all = [sha256]
    for (const one of inThread.all(mail, source))
      all.push(String(one["sha256"]))
    return [...new Set(all.flatMap(passwordsIn))]
  }

  function ownId(row: Row, facts: Row | undefined): string {
    const id = string(facts?.["id"])
    return id !== undefined && id.length <= MAX_ID
      ? id
      : firstVersion(String(row["source"]), String(row["source_ref"]))
  }

  /** The mail an attachment came with; nothing for any other document. */
  function mailOf(row: Row): string | undefined {
    const parent = string(row["attachment_of"])
    if (parent === undefined || areaOf(String(row["source"])) !== "email")
      return undefined
    const mail = db
      .prepare(
        "SELECT sha256 FROM documents WHERE source_ref = ? AND source = ?"
      )
      .get(parent, String(row["source"]))?.["sha256"]
    return mail === row["sha256"] ? undefined : string(mail)
  }

  /** A document without its text, with everyone on it. */
  function documentPlace(
    row: Row
  ): (PlacedUnit & { people: People }) | undefined {
    const area = areaOf(String(row["source"]))
    if (area === undefined) return undefined
    const sha256 = String(row["sha256"])
    const parent = string(row["attachment_of"])
    let within: (PlacedUnit & { people: People }) | undefined
    let people: People | undefined = NOBODY
    if (area === "email" && parent === undefined) people = mailPeople(sha256)
    else if (area === "email") {
      const mail = liveDocument(mailOf(row))
      within = mail === undefined ? undefined : documentPlace(mail)
      people = within?.people
    }
    if (people === undefined) return undefined
    const facts = factsIn(area, sha256)
    const line = factLine(facts)
    // An event is stored with the day it is on.
    const changed = string(
      area === "calendar" ? facts?.["modified_at"] : row["occurred_at"]
    )
    const titled =
      area === "docs" ? undefined : (within?.titled ?? string(row["title"]))
    // The text of a file is put in later when it could not be read at first.
    const stored = row["body"] === "" ? `${sha256} unread` : sha256
    const calendar = string(facts?.["calendar_id"])
    return {
      area,
      id: ownId(row, facts),
      // No line can name an id that is longer.
      ...(calendar === undefined
        ? {}
        : { keptIn: [calendar].filter((one) => one.length <= MAX_ID) }),
      version: line === "" ? stored : sha256Hex(`${stored}\0${line}`),
      ref: { kind: "document", sha256 },
      sources: [sha256],
      addresses: people.addresses,
      others: people.others,
      // Nobody is named on an event, but one with guests may be anyone's, as in the gate.
      senderKinds:
        area === "calendar" && facts?.["has_attendees"] !== 0
          ? undefined
          : people.senderKinds,
      ...(within === undefined ? {} : { within }),
      ...(titled === undefined ? {} : { titled }),
      ...(changed === undefined ? {} : { changed: changed.slice(0, 40) }),
      named: [
        people.who ?? "",
        string(row["title"]) ?? "",
        ...(within?.named ?? []),
      ],
      people,
    }
  }

  function documentUnit(row: Row): AccessUnit | undefined {
    const placed = documentPlace(row)
    if (placed === undefined) return undefined
    const { names, people, sent, who } = placed.people
    const sha256 = String(row["sha256"])
    const mail = mailOf(row)
    const within = mail === undefined ? undefined : ofDocument(mail)
    const title = string(row["title"]) ?? ""
    const body = String(row["body"])
    const place = placeOf(sha256)
    const item = partsOf({ title, text: body }, place)
    const { passwords, readBy, ...safe } = withNamesLeft(
      { title, text: body },
      item,
      passwordsWith(row),
      { names, who }
    )
    const about = safe.title.trim()
    const facts = factsIn(placed.area, sha256)
    const line = factLine(facts)
    const { text, length, cut } = safeText(body, safe.text)
    const titled =
      placed.area === "docs"
        ? ""
        : (within?.titled ?? about.slice(0, MAX_TITLED))
    return {
      ...factsOnly(placed),
      names,
      people,
      ...(sent === undefined ? {} : { sent }),
      ...(who === undefined ? {} : { who }),
      ...(within === undefined ? {} : { within }),
      ...(placed.area === "calendar"
        ? {
            // Hidden in as it is in the text, where it stands under the title.
            place: withoutSecrets(place, { under: title, item }),
            ...(facts?.["details_known"] === 1 && place.length <= MOST_PLACE
              ? {}
              : { placeUnknown: true as const }),
          }
        : {}),
      // The date stored with a to-do is when it was last changed, which it does not say of itself.
      ...(placed.area === "todos"
        ? {}
        : { when: String(row["occurred_at"] ?? row["ingested_at"]) }),
      ...(about === "" ? {} : { about }),
      ...(titled === "" ? {} : { titled }),
      ...(line === "" ? {} : { facts: line.trimEnd() }),
      text: `${line}${text}`,
      length: line.length + length,
      ...(passwords === undefined ? {} : { passwords }),
      ...(readBy === undefined
        ? {}
        : {
            readBy: (from: SeenPeople) => {
              const read = readBy(from)
              const title = read.title.trim()
              return {
                ...(title === "" ? {} : { about: title }),
                text: `${line}${read.text}`,
              }
            },
          }),
      // What it is about cannot be told without its text.
      cut: cut || row["mime"] === UNREAD_MIME,
      material:
        placed.area !== "email"
          ? "document"
          : mail === undefined
            ? "mail"
            : "attachment",
    }
  }

  // The + keeps SQLite on the date index: a chat can hold all of someone's texts.
  const textsOn = db.prepare(
    `SELECT f.sha256, f.guid, f.chat, f.sender, f.from_me, t.body, t.occurred_at
     FROM document_text t JOIN message_facts f ON f.sha256 = t.sha256
     WHERE +f.chat = ?1 AND t.occurred_at >= ?2 AND t.occurred_at < ?2 || '~'
     ORDER BY t.occurred_at, f.sha256`
  )

  const says = bodyReader(agentsTexts)
  /** The texts of a day of a conversation, as `says` gives each. */
  const onDay = (chat: string, day: string): Row[] =>
    textsOn.all(chat, day).map((row) => ({ ...row, body: says(row) }))

  /** What was said in these texts, one after the other, each with who said it in front. */
  const saidIn = (
    rows: readonly Row[],
    labelled: (sender: string | undefined) => string
  ): string =>
    rows
      .map((row) =>
        saidBy(
          row["from_me"] === 1 ? OWNER : labelled(string(row["sender"])),
          String(row["body"])
        )
      )
      .join("\n")

  /** The texts of a day, with which of them are hidden whole. */
  const sourcesOfDay = (rows: readonly Row[]): string[] =>
    rows.map(({ sha256, body }) =>
      body === HIDDEN ? `${String(sha256)} hidden` : String(sha256)
    )
  const versionOfDay = (rows: readonly Row[]): string =>
    sha256Hex(JSON.stringify(sourcesOfDay(rows)))

  const daysAround = db.prepare(
    "SELECT date(?1, '-1 day') AS before, date(?1, '+1 day') AS after"
  )

  /**
   * The passwords that a day of a conversation gives away, with the day before it and the day after.
   * The days are those of UTC, so one can end in the middle of an evening: the question in one of
   * them says that the word in the next is a password.
   */
  function passwordsAround(chat: string, day: string): readonly string[] {
    const around = daysAround.get(day)
    const days = [around?.["before"], day, around?.["after"]].map((one) =>
      typeof one === "string" ? onDay(chat, one) : []
    )
    const key = `texts ${days.map(versionOfDay).join(" ")}`
    const known = remembered.get(key)
    if (known !== undefined) return known
    // Told apart, but not by name: beside the word "code", a phone number would count as one.
    const people = new Map<string | undefined, string>()
    const labelled = (sender: string | undefined): string => {
      const label =
        people.get(sender) ?? `${SOMEONE} (${String(people.size + 1)})`
      people.set(sender, label)
      return label
    }
    const [before = [], now = [], after = []] = days
    const across = (earlier: readonly Row[], later: readonly Row[]): string =>
      saidIn(
        [
          // What stands nearest to midnight is what goes together.
          ...earlier.slice(-TEXTS_AROUND).map((row) => ({
            ...row,
            body: String(row["body"]).slice(-MAX_AROUND),
          })),
          ...later.slice(0, TEXTS_AROUND).map((row) => ({
            ...row,
            body: String(row["body"]).slice(0, MAX_AROUND),
          })),
        ],
        labelled
      )
    return remember(
      key,
      secretsOf(
        [
          ...days.map((rows) => saidIn(rows, labelled)),
          across(before, now),
          across(now, after),
        ].map((text) => ({ text: text.slice(0, MAX_TEXT) }))
      )
    )
  }

  const writers = db.prepare(
    "SELECT DISTINCT sender FROM message_facts WHERE chat = ? AND from_me = 0 AND sender IS NOT NULL"
  )

  /** Who a conversation is with, whatever day of it is read. */
  interface Conversation extends People {
    everyone: readonly Person[]
    title: string | null
    /** What the lines of one of them start with. */
    labelled: (sender: string | undefined) => string
  }

  /**
   * Everyone in a conversation, whether they write or not, and whoever wrote before they left it.
   * Undefined for a group whose people the gate has not named yet: a line about one of them could
   * apply, and their names could not be hidden.
   */
  function conversationOf(chat: string): Conversation | undefined {
    const known = peopleOf(chat)
    const direct = directHandle(chat)
    if (known === undefined && direct === undefined) return undefined
    // Messages can list nobody for a group, which says no more of who is in it.
    if (known?.group === true && known.people.length === 0) return undefined
    // One handle can be spelled in capitals or not.
    const people = new Map<string, Person>()
    const join = (person: Person): void => {
      const key = person.handle.toLowerCase()
      if (!people.has(key)) people.set(key, person)
    }
    known?.people.forEach(join)
    for (const row of writers.all(chat))
      join({ handle: String(row["sender"]), name: null })
    if (direct !== undefined) join({ handle: direct, name: null })
    const everyone = [...people.values()]
    const handles = everyone.map(({ handle }) => handle)
    const called = everyone.flatMap(({ name }) => name ?? [])
    const labels = new Map(
      everyone.map((person) => [person.handle.toLowerCase(), labelOf(person)])
    )
    const calledSo = (label: string): number =>
      [...labels.values()].filter(
        (other) =>
          foldText(other).toLowerCase() === foldText(label).toLowerCase()
      ).length
    // A group's own name often says who is in it.
    const title = known?.title ?? null
    const names = [
      ...new Set([
        ...handles,
        ...handles.flatMap(addressNames),
        ...called,
        // As the lines and the head of the conversation have it.
        ...labels.values(),
        ...called.flatMap(nameParts),
        ...(title === null ? [] : [title]),
      ]),
    ]
    if (
      handles.length > MAX_PEOPLE ||
      handles.some((handle) => handle.length > MAX_ADDRESS) ||
      names.length > MAX_NAMES ||
      names.some((name) => name.length > MAX_NAME) ||
      tooManyWords(names)
    )
      return undefined
    // Anyone can start a group with someone the owner opened in it.
    const alone = known?.group === true ? undefined : direct?.toLowerCase()
    const isThem = (handle: string): boolean => handle.toLowerCase() === alone
    const who = fitting([...labels.values()])
    return {
      addresses: handles.filter(isThem),
      others: handles.filter((handle) => !isThem(handle)),
      senderKinds: senders.ofChat(chat, handles),
      ...(who === "" ? {} : { who }),
      names,
      people: [...labels].flatMap(([key, label]) => {
        const address = people.get(key)?.handle ?? ""
        if (address === "") return []
        // Whose line it is cannot be told by a name that two of them have.
        const named = label !== address && calledSo(label) === 1
        return [{ address, ...(named ? { name: label } : {}), who: true }]
      }),
      everyone,
      title,
      labelled: (sender) => labels.get(sender?.toLowerCase() ?? "") ?? SOMEONE,
    }
  }

  /**
   * One day of one conversation, and what was written on it. A text whose copy was removed has no
   * facts, so it is not in it.
   */
  function textsDay(chat: string, day: string) {
    const rows = onDay(chat, day)
    const first = rows[0]
    const last = rows.at(-1)
    if (first === undefined || last === undefined) return undefined
    const conversation = conversationOf(chat)
    if (conversation === undefined) return undefined
    const { everyone, title, labelled, who, names, people, ...from } =
      conversation
    const sources = rows.map((row) => String(row["sha256"]))
    const placed = {
      area: "texts" as const,
      id: firstVersion(MESSAGES_CONNECTOR, String(first["guid"])),
      // Who is in it and what they are called are part of what a model reads and of what is hidden.
      version: sha256Hex(JSON.stringify([sourcesOfDay(rows), everyone, title])),
      ref: { kind: "texts" as const, chat, day },
      sources,
      ...from,
      named: [who ?? "", title ?? ""],
    }
    return {
      placed,
      who,
      names,
      people,
      title,
      when: String(last["occurred_at"]),
      text: saidIn(rows, labelled),
    }
  }

  function textsUnit(chat: string, day: string): TextsUnit | undefined {
    const found = textsDay(chat, day)
    if (found === undefined) return undefined
    const { placed, who, names, title, when, text } = found
    const { passwords, readBy, ...safe } = withNamesLeft(
      { title: "", text },
      [],
      passwordsAround(chat, day),
      { names, who }
    )
    return {
      ...factsOnly(placed),
      ref: placed.ref,
      ...(who === undefined ? {} : { who }),
      names,
      people: found.people,
      ...(title === null ? {} : { groupName: title }),
      when,
      ...safeText(text, safe.text),
      ...(passwords === undefined ? {} : { passwords }),
      ...(readBy === undefined
        ? {}
        : { readBy: (from: SeenPeople) => ({ text: readBy(from).text }) }),
      material: "message",
    }
  }

  const SELECT_TRANSACTION = `SELECT t.id, t.posted_at, t.amount_cents, t.currency, t.description,
      t.category, a.name AS account FROM transactions t JOIN accounts a ON a.id = t.account_id`

  function transactionUnit(row: Row): AccessUnit {
    const cents = Number(row["amount_cents"])
    const party = cutToWords(
      withoutSecrets(String(row["description"])),
      MAX_WHO
    )
    const about =
      string(row["category"]) ?? (cents < 0 ? "Payment" : "Money in")
    const amount = `${(Math.abs(cents) / 100).toFixed(2)} ${String(row["currency"])}`
    const text = withoutSecrets(
      `${about}: ${amount} ${cents < 0 ? "to" : "from"} ${party}. Account: ${accountName(String(row["account"]))}.`
    )
    return {
      area: "money",
      id: sha256Hex(`transaction\0${String(row["id"])}`),
      version: sha256Hex(JSON.stringify([text, row["posted_at"]])),
      ref: { kind: "transaction", transaction: String(row["id"]) },
      sources: [],
      ...NOBODY,
      ...(party === "" ? {} : { who: party }),
      when: String(row["posted_at"]),
      about,
      text,
      length: text.length,
      cut: false,
      material: "document",
    }
  }

  const SELECT_MEMORY = "SELECT id, text, saved_at, changed_at FROM memories"

  const memoryRow = (id: string): Row | undefined =>
    db.prepare(`${SELECT_MEMORY} WHERE id = ?`).get(id)

  function memoryUnit(row: Row): AccessUnit {
    const raw = String(row["text"])
    const when = string(row["changed_at"]) ?? String(row["saved_at"])
    return {
      area: "memories",
      id: String(row["id"]),
      version: memoryVersion(raw),
      ref: { kind: "memory", memory: String(row["id"]) },
      sources: [],
      ...NOBODY,
      when,
      ...safeText(raw),
      material: "document",
    }
  }

  function liveDocument(sha256: string | undefined): Row | undefined {
    if (sha256 === undefined) return undefined
    return db
      .prepare(
        `${SELECT_DOCUMENT} WHERE ${LIVE_DOCUMENT_PREDICATE} AND d.sha256 = ?`
      )
      .get(sha256)
  }

  /** Reads what a place holds: a document, a day of a conversation, a transaction or a memory. */
  function at<Read>(
    ref: UnitRef,
    by: {
      document: (row: Row) => Read
      texts: (chat: string, day: string) => Read
      transaction: (row: Row) => Read
      memory: (row: Row) => Read
    }
  ): Read | undefined {
    if (ref.kind === "texts") return by.texts(ref.chat, ref.day)
    if (ref.kind === "transaction") {
      const row = db
        .prepare(`${SELECT_TRANSACTION} WHERE t.id = ?`)
        .get(ref.transaction)
      return row === undefined ? undefined : by.transaction(row)
    }
    if (ref.kind === "memory") {
      const row = memoryRow(ref.memory)
      return row === undefined ? undefined : by.memory(row)
    }
    const row = liveDocument(ref.sha256)
    if (row === undefined) return undefined
    if (String(row["source"]) !== MESSAGES_CONNECTOR) return by.document(row)
    const chat = string(
      db
        .prepare("SELECT chat FROM message_facts WHERE sha256 = ?")
        .get(ref.sha256)?.["chat"]
    )
    const day = string(row["occurred_at"])?.slice(0, DAY)
    return chat === undefined || day === undefined
      ? undefined
      : by.texts(chat, day)
  }

  const read = (ref: UnitRef): AccessUnit | undefined =>
    at(ref, {
      document: documentUnit,
      texts: textsUnit,
      transaction: transactionUnit,
      memory: memoryUnit,
    })
  const placed = (ref: UnitRef): PlacedUnit | undefined =>
    at<PlacedUnit | undefined>(ref, {
      document: documentPlace,
      texts: (chat, day) => textsDay(chat, day)?.placed,
      transaction: (row) => {
        const unit = transactionUnit(row)
        return {
          ...factsOnly(unit),
          named: [unit.who ?? "", unit.about ?? ""],
        }
      },
      memory: (row) => ({ ...factsOnly(memoryUnit(row)), named: [] }),
    })
  const ofDocument = (sha256: string): AccessUnit | undefined =>
    read({ kind: "document", sha256 })

  function ofTexts(id: string): TextsUnit | undefined {
    // An id is that of a text's first version, which an edit leaves with no text and no facts.
    const row = db
      .prepare(
        `SELECT f.chat, substr(t.occurred_at, 1, ${String(DAY)}) AS day
         FROM documents first
         JOIN documents d ON d.source_ref = first.source_ref AND d.source = first.source
         JOIN message_facts f ON f.sha256 = d.sha256
         JOIN document_text t ON t.sha256 = d.sha256
         WHERE first.sha256 = ? AND first.source = ?`
      )
      .get(id, MESSAGES_CONNECTOR)
    const unit =
      row === undefined
        ? undefined
        : textsUnit(String(row["chat"]), String(row["day"]))
    // Any other text of that day names no item.
    return unit?.id === id ? unit : undefined
  }

  /** These words, and those of the index a letter off. Words are letters and digits only. */
  const spellings = (words: readonly string[]): string[] => [
    ...new Set(
      words.flatMap((word) => [
        word,
        ...(word.length >= SPELLED_FROM ? expansions(db, word) : []),
      ])
    ),
  ]
  const anyOf = (words: readonly string[]): string =>
    words.map((word) => `"${word}"`).join(" OR ")

  /**
   * The conversations with someone the words name, or whose own name holds one of them. The id of a
   * conversation with one person holds their handle, before the gate has named anyone.
   */
  const chatsNamed = (words: readonly string[]): string[] =>
    db
      .prepare(
        `SELECT chat, group_concat(name, char(10)) AS names FROM (
           SELECT chat, chat AS name FROM message_chats
           UNION ALL SELECT chat, handle FROM message_people
           UNION ALL SELECT chat, name FROM message_people WHERE name IS NOT NULL
           UNION ALL SELECT chat, title FROM message_chats WHERE title IS NOT NULL
         ) GROUP BY chat`
      )
      .all()
      .filter(
        (row) => wordsHeld(words, { names: String(row["names"]), text: "" }) > 0
      )
      .map((row) => String(row["chat"]))

  /**
   * The documents that hold one of the words, or name someone who sounds like one, and the texts of a
   * conversation with someone they name.
   */
  const HELD = `(SELECT t.sha256 FROM document_fts
       JOIN document_text t ON t.rowid = document_fts.rowid WHERE document_fts MATCH ?
     UNION SELECT sha256 FROM name_keys
       WHERE phonetic_key IN (SELECT value FROM json_each(?))
     UNION SELECT sha256 FROM message_facts
       WHERE chat IN (SELECT value FROM json_each(?)))`
  const heldBy = (words: readonly string[]): string[] => [
    anyOf(spellings(words)),
    JSON.stringify(
      words
        .filter((word) => !/\d/u.test(word))
        .flatMap((word) => soundex(word) ?? [])
    ),
    JSON.stringify(chatsNamed(words)),
  ]

  function refs({ area, since, limit, about }: UnitQuery): UnitRef[] {
    // SQLite takes -1 for no limit.
    const most = limit === undefined ? -1 : limit * 2
    const from = since.toISOString()
    const words = searchWords(about)
    // What the owner likes holds until they say otherwise, so an old memory counts like a new one.
    if (area === "memories")
      return db
        .prepare(
          `${SELECT_MEMORY} ORDER BY COALESCE(changed_at, saved_at) DESC, rowid DESC LIMIT ?`
        )
        .all(most)
        .filter(
          (row) =>
            words.length === 0 ||
            wordsHeld(words, { names: "", text: String(row["text"]) }) > 0
        )
        .map((row) => ({ kind: "memory", memory: String(row["id"]) }))
    const wanted = words.length === 0 ? [] : heldBy(words)
    if (area === "money")
      return db
        .prepare(
          `${SELECT_TRANSACTION} WHERE t.posted_at >= ? ORDER BY t.posted_at DESC, t.id DESC`
        )
        .all(from)
        .filter(
          (row) =>
            words.length === 0 ||
            wordsHeld(words, {
              names: String(row["description"]),
              text: `${string(row["category"]) ?? ""} ${String(row["account"])}`,
            }) > 0
        )
        .map((row) => ({ kind: "transaction", transaction: String(row["id"]) }))
    const held = wanted.length === 0 ? "" : `AND t.sha256 IN ${HELD}`
    if (area === "texts")
      return db
        .prepare(
          `SELECT f.chat, substr(t.occurred_at, 1, ${String(DAY)}) AS day
           FROM document_text t JOIN message_facts f ON f.sha256 = t.sha256
           WHERE t.occurred_at >= ? ${held}
           GROUP BY f.chat, day
           ORDER BY ${held === "" ? "max(t.occurred_at) DESC" : "day DESC"}, f.chat LIMIT ?`
        )
        .all(from, ...wanted, most)
        .map((row) => ({
          kind: "texts",
          chat: String(row["chat"]),
          day: String(row["day"]),
        }))
    const sources = sourcesOf(area)
    const date = area === "email" ? "t.occurred_at" : DATE
    // The + keeps SQLite on the date index: a source holds nearly every document.
    return db
      .prepare(
        `SELECT d.sha256 FROM document_text t JOIN documents d ON d.sha256 = t.sha256
         WHERE +d.source IN (${placeholders(sources)}) AND ${LIVE_DOCUMENT_PREDICATE}
           AND ${date} >= ? ${held === "" && area === "email" ? "AND t.attachment_of IS NULL" : held}
         ORDER BY ${date} DESC, t.sha256 LIMIT ?`
      )
      .all(...sources, from, ...wanted, most)
      .map((row) => ({ kind: "document", sha256: String(row["sha256"]) }))
  }

  const thread = db.prepare(
    `SELECT d.sha256, d.source, d.source_ref FROM documents d
     JOIN document_text t ON t.sha256 = d.sha256
     WHERE d.sha256 = ?1 OR (t.attachment_of IS NULL AND (d.source, t.thread_id) = (
       SELECT o.source, m.thread_id FROM documents o
       JOIN document_text m ON m.sha256 = o.sha256 WHERE o.sha256 = ?1))
     ORDER BY t.occurred_at DESC, d.sha256`
  )

  return {
    threadOf: (sha256) =>
      thread.all(sha256).map((row) => ({
        area: "email",
        id: firstVersion(String(row["source"]), String(row["source_ref"])),
        version: String(row["sha256"]),
        ref: { kind: "document", sha256: String(row["sha256"]) },
        sources: [String(row["sha256"])],
      })),
    senders,
    ofDocument,
    ofTexts,
    read,
    placed,
    refs,
    async *items(query, keep, signal) {
      const seen = new Set<string>()
      for (const ref of query.among ?? refs(query)) {
        await breathe()
        if (signal.aborted) return
        const found = placed(ref)
        if (found === undefined || seen.has(found.id) || !keep(found)) continue
        seen.add(found.id)
        const unit = read(ref)
        if (unit !== undefined) yield unit
      }
    },
    candidates(words, sources) {
      if (words.length === 0) return { found: [], spelled: new Set() }
      const spelled = spellings(words)
      // How well each fits, by the words themselves. One found by a name alone fits least.
      const scores = new Map(
        db
          .prepare(
            `SELECT t.sha256, -bm25(document_fts, 5.0, 1.0) AS score FROM document_fts
             JOIN document_text t ON t.rowid = document_fts.rowid WHERE document_fts MATCH ?`
          )
          .all(anyOf(spelled))
          .map((row) => [String(row["sha256"]), Number(row["score"])])
      )
      const found = db
        .prepare(
          `SELECT t.sha256, ${OCCURRED_AT} AS happened FROM documents d
           JOIN document_text t ON t.sha256 = d.sha256
           WHERE d.source IN (${placeholders(sources)}) AND ${LIVE_DOCUMENT_PREDICATE}
             ${words.map(() => `AND t.sha256 IN ${HELD}`).join(" ")}
           ORDER BY t.occurred_at DESC, t.sha256`
        )
        .all(...sources, ...words.flatMap((word) => heldBy([word])))
        .map((row): Candidate => {
          const sha256 = String(row["sha256"])
          const occurredAt = string(row["happened"])
          return {
            sha256,
            score: scores.get(sha256) ?? 0,
            ...(occurredAt === undefined ? {} : { occurredAt }),
          }
        })
        .sort((a, b) => b.score - a.score)
      return { found, spelled: new Set(spelled) }
    },
    says,
    passwordsOf(unit) {
      const { ref } = unit
      return (
        at<readonly string[]>(ref, {
          document: passwordsWith,
          // One text is read with its days too: the one before it often says that it is a password.
          texts: (chat, day) => [
            ...(ref.kind === "document" ? passwordsIn(ref.sha256) : []),
            ...passwordsAround(chat, day),
          ],
          transaction: () => [],
          memory: (row) => {
            const text = string(row["text"])
            return text === undefined ? [] : secretsOf([{ text }])
          },
        }) ?? []
      )
    },
  }
}
