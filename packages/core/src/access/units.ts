import type { DatabaseSync } from "node:sqlite"
import {
  MOST_PLACE,
  SPELLED_FROM,
  searchWords,
  secretsOf,
  soundex,
  withoutPlace,
  wordsHeld,
} from "@eido/schemas"
import type { AccessArea } from "@eido/schemas"
import { UNREAD_MIME } from "../connectors/mail/parse"
import { MESSAGES_CONNECTOR } from "../connectors/messages/sync"
import { sha256Hex } from "../digest/fingerprint"
import { counterpartyReader } from "../index/counterparty"
import { LIVE_DOCUMENT_PREDICATE, OCCURRED_AT } from "../index/heads"
import { expansions } from "../index/search"
import type { MaterialSource } from "../inference/fence"
import { looksLikeRoleSender } from "../obligations/senders"
import { parseAddress } from "../propose/draft-recipients"
import { areaOf, sourcesOf } from "./areas"
import { createSenderReader, directHandle } from "./senders"
import type { SenderKinds, SenderReader, UnaskedMail } from "./senders"
import {
  MAX_TEXT,
  breathe,
  cutToWords,
  itemWithoutSecrets,
  partsOf,
  withoutSecrets,
} from "./text"

// The items the owner's access rules are about (ADR 0023), read from the index: one mail, one
// file, one transaction, or one day of a text conversation (a single text says too little to judge
// or to sum up). Everything here is a fact from the stored rows. A unit that cannot name everyone
// on it is left out, because then nobody could tell whether a line about one of them applies.

/** The most people one item may have: what the gate's answer can name (the schema's `maxItems`). */
const MAX_PEOPLE = 60
/** The most words their names may hold together: hiding names reads the whole text for each. */
const MAX_NAME_WORDS = 400
const MAX_ADDRESS = 254
const MAX_NAME = 200
const MAX_WHO = 300
/** The longest id a line about a single item can name, with some room. */
const MAX_ID = 300
const DAY = 10
/** What is read together of two days of a conversation, on either side of the midnight between them. */
const AROUND_MIDNIGHT = 1_000
/** The items whose passwords are remembered. What a mail says never changes. */
const MOST_REMEMBERED = 10_000

/** Where a unit is stored, to read it again. */
export type UnitRef =
  | { kind: "document"; sha256: string }
  | { kind: "texts"; chat: string; day: string }
  | { kind: "transaction"; transaction: string }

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
  /** Its date. A to-do has none: the day it is due stands in its text. */
  when?: string
  /** Its whole title. No more than `MAX_ABOUT` of it is given to anyone. */
  about?: string
  /** Its text, with passwords and sign-in codes already hidden. */
  text: string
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

/** One item across versions and areas, as the caches key it. */
export const unitKey = (unit: Pick<AccessUnit, "area" | "id">): string =>
  `${unit.area}:${unit.id}`

export interface UnitQuery {
  area: AccessArea
  /** The first instant covered. */
  since: Date
  /** The most places wanted; without it, all there are. */
  limit?: number
  /** What to look for: words from outside, only ever matched against the index. */
  about?: string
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
  read: (ref: UnitRef) => AccessUnit | undefined
  /** As `read`, without the text. */
  placed: (ref: UnitRef) => PlacedUnit | undefined
  /**
   * The passwords an item gives away, with those of the mail thread it is in, or of the days before
   * and after it in the same conversation. They are for hiding them in other items, and go nowhere
   * else.
   */
  passwordsOf: (unit: Pick<StoredUnit, "ref">) => readonly string[]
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
  "addresses" | "others" | "senderKinds" | "names" | "who"
>

/** Nobody sent it: a file, a payment, or what the owner made themselves. */
const NOBODY: People = {
  addresses: [],
  others: [],
  senderKinds: [],
  names: [],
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

/** As many of these people as fit, each of them whole. */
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

export function createUnitReader(
  db: DatabaseSync,
  /** The owner's own addresses. They are on everything, so they say nothing about an item. */
  own: () => ReadonlySet<string>,
  /** The mails eido sent unasked, as the gate last said. */
  unasked: () => UnaskedMail | undefined
): UnitReader {
  const nameOf = counterpartyReader(db)
  const senders = createSenderReader(db, own, unasked)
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
      ? others.find(({ role }) => role === "to" || role === "cc")
      : from
    const who =
      party === undefined
        ? undefined
        : (nameOf(sha256, party.raw, sent ? "waiting" : "owed") ??
          party.address)
    const author = senders.authorOf(sha256)
    const opening = new Set(
      author === undefined
        ? []
        : author.own
          ? others.filter(({ role }) => role === "to").map((one) => one.address)
          : [author.address]
    )
    return {
      addresses: addresses.filter((address) => opening.has(address)),
      others: addresses.filter((address) => !opening.has(address)),
      senderKinds: senders.ofMail(sha256),
      names: [...names],
      ...(who === undefined ? {} : { who }),
    }
  }

  const todoFacts = db.prepare(
    "SELECT todo_id AS id, due_date FROM things_todo_facts WHERE sha256 = ?"
  )
  const eventFacts = db.prepare(
    `SELECT event_id AS id, calendar_id, start_at, end_at, all_day, has_attendees, details_known,
       location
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
    const calendar = string(facts?.["calendar_id"])
    return {
      area,
      id: ownId(row, facts),
      // No line can name an id that is longer.
      ...(calendar === undefined
        ? {}
        : { keptIn: [calendar].filter((one) => one.length <= MAX_ID) }),
      version: line === "" ? sha256 : sha256Hex(`${sha256}\0${line}`),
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
    const { names, who } = placed.people
    const sha256 = String(row["sha256"])
    const mail = mailOf(row)
    const within = mail === undefined ? undefined : ofDocument(mail)
    const title = string(row["title"]) ?? ""
    const body = String(row["body"])
    const place = placeOf(sha256)
    const item = partsOf({ title, text: body }, place)
    const given = passwordsWith(row)
    const safe = itemWithoutSecrets({ title, text: body }, item, given)
    const about = safe.title.trim()
    const facts = factsIn(placed.area, sha256)
    const line = factLine(facts)
    const { text, length, cut } = safeText(body, safe.text)
    return {
      ...factsOnly(placed),
      names,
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
      ...(line === "" ? {} : { facts: line.trimEnd() }),
      text: `${line}${text}`,
      length: line.length + length,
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
  const onDay = db.prepare(
    `SELECT f.sha256, f.guid, f.sender, f.from_me, t.body, t.occurred_at
     FROM document_text t JOIN message_facts f ON f.sha256 = t.sha256
     WHERE +f.chat = ?1 AND t.occurred_at >= ?2 AND t.occurred_at < ?2 || '~'
     ORDER BY t.occurred_at, f.sha256`
  )

  const textOfDay = (rows: readonly Row[], named = true): string =>
    rows
      .map((row) => {
        const sender = named ? string(row["sender"]) : undefined
        const by = row["from_me"] === 1 ? "Owner" : (sender ?? "Someone")
        return `${by}: ${String(row["body"])}`
      })
      .join("\n")

  const versionOfDay = (rows: readonly Row[]): string =>
    sha256Hex(JSON.stringify(rows.map((row) => String(row["sha256"]))))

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
      typeof one === "string" ? onDay.all(chat, one) : []
    )
    const key = `texts ${days.map(versionOfDay).join(" ")}`
    const known = remembered.get(key)
    if (known !== undefined) return known
    // Without who wrote each: beside the word "code", a phone number would count as one.
    const [before = "", now = "", after = ""] = days.map((rows) =>
      textOfDay(rows, false)
    )
    const across = (earlier: string, later: string): string =>
      `${earlier.slice(-AROUND_MIDNIGHT)}\n${later.slice(0, AROUND_MIDNIGHT)}`
    return remember(
      key,
      secretsOf(
        [before, now, after, across(before, now), across(now, after)].map(
          (text) => ({ text: text.slice(0, MAX_TEXT) })
        )
      )
    )
  }

  /**
   * One day of one conversation, and what was written on it. A text whose copy was removed has no
   * facts, so it is not in it.
   */
  function textsDay(chat: string, day: string) {
    const rows = onDay.all(chat, day)
    const first = rows[0]
    const last = rows.at(-1)
    if (first === undefined || last === undefined) return undefined
    const direct = directHandle(chat)
    // The sync names no participants, so a group is everyone who ever wrote in it.
    const people = new Set(
      db
        .prepare(
          "SELECT DISTINCT sender FROM message_facts WHERE chat = ? AND from_me = 0 AND sender IS NOT NULL"
        )
        .all(chat)
        .map((row) => String(row["sender"]))
    )
    if (direct !== undefined) people.add(direct)
    const everyone = [...people]
    if (
      everyone.length > MAX_PEOPLE ||
      everyone.some((address) => address.length > MAX_NAME)
    )
      return undefined
    const placed: PlacedUnit = {
      area: "texts",
      id: firstVersion(MESSAGES_CONNECTOR, String(first["guid"])),
      version: versionOfDay(rows),
      ref: { kind: "texts", chat, day },
      sources: rows.map((row) => String(row["sha256"])),
      // Anyone can start a group with someone the owner opened in it.
      addresses: direct === undefined ? [] : [direct],
      others: everyone.filter((address) => address !== direct),
      senderKinds: senders.ofChat(chat, everyone),
      named: [everyone.join(", ")],
    }
    return {
      placed,
      everyone,
      when: String(last["occurred_at"]),
      text: textOfDay(rows),
    }
  }

  function textsUnit(chat: string, day: string): AccessUnit | undefined {
    const found = textsDay(chat, day)
    if (found === undefined) return undefined
    const { placed, everyone, when, text } = found
    return {
      ...factsOnly(placed),
      ...(everyone.length === 0 ? {} : { who: fitting(everyone) }),
      names: [
        ...new Set([...everyone, ...everyone.flatMap(addressNames)]),
      ].slice(0, MAX_PEOPLE),
      when,
      ...safeText(
        text,
        withoutSecrets(text, { given: passwordsAround(chat, day) })
      ),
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

  function liveDocument(sha256: string | undefined): Row | undefined {
    if (sha256 === undefined) return undefined
    return db
      .prepare(
        `${SELECT_DOCUMENT} WHERE ${LIVE_DOCUMENT_PREDICATE} AND d.sha256 = ?`
      )
      .get(sha256)
  }

  /** Reads what a place holds: a document, a day of a conversation or a transaction. */
  function at<Read>(
    ref: UnitRef,
    by: {
      document: (row: Row) => Read
      texts: (chat: string, day: string) => Read
      transaction: (row: Row) => Read
    }
  ): Read | undefined {
    if (ref.kind === "texts") return by.texts(ref.chat, ref.day)
    if (ref.kind === "transaction") {
      const row = db
        .prepare(`${SELECT_TRANSACTION} WHERE t.id = ?`)
        .get(ref.transaction)
      return row === undefined ? undefined : by.transaction(row)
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
    })
  const ofDocument = (sha256: string): AccessUnit | undefined =>
    read({ kind: "document", sha256 })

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

  /** The documents that hold one of the words, or name someone who sounds like one. */
  const HELD = `(SELECT t.sha256 FROM document_fts
       JOIN document_text t ON t.rowid = document_fts.rowid WHERE document_fts MATCH ?
     UNION SELECT sha256 FROM name_keys
       WHERE phonetic_key IN (SELECT value FROM json_each(?)))`
  const heldBy = (words: readonly string[]): string[] => [
    anyOf(spellings(words)),
    JSON.stringify(
      words
        .filter((word) => !/\d/u.test(word))
        .flatMap((word) => soundex(word) ?? [])
    ),
  ]

  function refs({ area, since, limit, about }: UnitQuery): UnitRef[] {
    // SQLite takes -1 for no limit.
    const most = limit === undefined ? -1 : limit * 2
    const from = since.toISOString()
    const words = searchWords(about)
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
    read,
    placed,
    refs,
    async *items(query, keep, signal) {
      const seen = new Set<string>()
      for (const ref of refs(query)) {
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
    passwordsOf(unit) {
      if (unit.ref.kind === "transaction") return []
      if (unit.ref.kind === "texts")
        return passwordsAround(unit.ref.chat, unit.ref.day)
      const row = liveDocument(unit.ref.sha256)
      return row === undefined ? [] : passwordsWith(row)
    },
  }
}
