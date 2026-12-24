import type { DatabaseSync } from "node:sqlite"
import type { AccessArea } from "@eido/schemas"
import { MESSAGES_CONNECTOR } from "../connectors/messages/sync"
import { matchWords, stopWords } from "../context/match-words"
import { sha256Hex } from "../digest/fingerprint"
import { counterpartyReader } from "../index/counterparty"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"
import { search } from "../index/search"
import type { MaterialSource } from "../inference/fence"
import { looksLikeRoleSender } from "../obligations/senders"
import { parseAddress } from "../propose/draft-recipients"
import { areaOf, sourcesOf } from "./areas"
import { createSenderReader, directHandle } from "./senders"
import type { SenderKinds, SenderReader, UnaskedMail } from "./senders"
import { MAX_TEXT, stillFound, withoutSecrets } from "./text"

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
const MAX_ABOUT = 500
const MAX_ID = 200
/** The words of a request that are looked up. */
const MAX_WORDS = 8
const DAY = 10
const REQUEST_WORDS = stopWords(
  "find show get look see tell give list about latest recent last new newest anything something email emails mail mails message messages text texts file files document documents transaction transactions"
)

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
  when?: string
  about?: string
  /** Its text, with passwords and sign-in codes already hidden. */
  text: string
  /** How long the whole text is. */
  length: number
  /** `text` is only the start of a very long one. */
  cut: boolean
  /**
   * An event as its tool gives it, without its notes: its place, or nothing when that is not known.
   * Set for every event and for nothing else.
   */
  place?: string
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
  limit: number
  /** What to look for: words from outside, only ever matched against the index. */
  about?: string
}

/** An item by where it is stored, without its text. */
export type StoredUnit = Pick<
  AccessUnit,
  "area" | "id" | "version" | "ref" | "sources"
>

export interface UnitReader {
  /** The mails of the thread a mail is in, itself among them, newest first. */
  threadOf: (sha256: string) => StoredUnit[]
  /** The item a document is, or is part of. Undefined when it is gone or nobody can be given it. */
  ofDocument: (sha256: string) => AccessUnit | undefined
  read: (ref: UnitRef) => AccessUnit | undefined
  /** Where the best matches are, or without `about` the newest. A few more than `limit`. */
  refs: (query: UnitQuery) => UnitRef[]
  /** The items at those places, and whether there were more. */
  list: (query: UnitQuery) => { units: AccessUnit[]; more: boolean }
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

const string = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined

const SELECT_DOCUMENT = `SELECT d.sha256, d.source, d.source_ref, d.ingested_at,
    t.title, t.body, t.occurred_at, t.attachment_of
  FROM documents d JOIN document_text t ON t.sha256 = d.sha256`

const DATE = "COALESCE(t.occurred_at, d.ingested_at)"

function safeText(raw: string): Pick<AccessUnit, "text" | "length" | "cut"> {
  const text = withoutSecrets(raw)
  const cut = raw.length > MAX_TEXT
  return { text, length: cut ? raw.length : text.length, cut }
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

/** A name an address may give away ("dana.whitlock@…"), so hiding names hides it too. */
function addressNames(address: string): string[] {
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
      ...(who === undefined ? {} : { who: who.slice(0, MAX_WHO) }),
    }
  }

  const eventFacts = db.prepare(
    "SELECT has_attendees, location FROM calendar_event_facts WHERE sha256 = ?"
  )

  function ownId(area: AccessArea, row: Row): string {
    const sha256 = String(row["sha256"])
    const facts =
      area === "todos"
        ? db
            .prepare(
              "SELECT todo_id AS id FROM things_todo_facts WHERE sha256 = ?"
            )
            .get(sha256)
        : area === "calendar"
          ? db
              .prepare(
                "SELECT event_id AS id FROM calendar_event_facts WHERE sha256 = ?"
              )
              .get(sha256)
          : undefined
    const id = string(facts?.["id"])
    return id !== undefined && id.length <= MAX_ID
      ? id
      : firstVersion(String(row["source"]), String(row["source_ref"]))
  }

  function documentUnit(row: Row): AccessUnit | undefined {
    const source = String(row["source"])
    const area = areaOf(source)
    if (area === undefined) return undefined
    const sha256 = String(row["sha256"])
    const parent = string(row["attachment_of"])
    let within: AccessUnit | undefined
    let people: People | undefined = NOBODY
    if (area === "email" && parent === undefined) people = mailPeople(sha256)
    else if (area === "email") {
      const mail = string(
        db
          .prepare(
            "SELECT sha256 FROM documents WHERE source_ref = ? AND source = ?"
          )
          .get(parent ?? "", source)?.["sha256"]
      )
      within =
        mail === undefined || mail === sha256 ? undefined : ofDocument(mail)
      people = within
    }
    if (people === undefined) return undefined
    const { addresses, others, names, who } = people
    const event = area === "calendar" ? eventFacts.get(sha256) : undefined
    const about = withoutSecrets(string(row["title"]) ?? "").trim()
    return {
      area,
      id: ownId(area, row),
      version: sha256,
      ref: { kind: "document", sha256 },
      sources: [sha256],
      addresses,
      others,
      // Nobody is named on an event, but one with guests may be anyone's, as in the gate.
      senderKinds:
        area === "calendar" && event?.["has_attendees"] !== 0
          ? undefined
          : people.senderKinds,
      names,
      ...(who === undefined ? {} : { who }),
      ...(within === undefined ? {} : { within }),
      ...(area === "calendar"
        ? { place: withoutSecrets(string(event?.["location"]) ?? "") }
        : {}),
      when: String(row["occurred_at"] ?? row["ingested_at"]),
      ...(about === "" ? {} : { about: about.slice(0, MAX_ABOUT) }),
      ...safeText(String(row["body"])),
      material:
        area !== "email"
          ? "document"
          : parent === undefined
            ? "mail"
            : "attachment",
    }
  }

  /** One day of one conversation. A text whose copy was removed has no facts, so it is not in it. */
  function textsUnit(chat: string, day: string): AccessUnit | undefined {
    const rows = db
      .prepare(
        `SELECT f.sha256, f.guid, f.sender, f.from_me, t.body, t.occurred_at
         FROM message_facts f JOIN document_text t ON t.sha256 = f.sha256
         WHERE f.chat = ? AND substr(t.occurred_at, 1, ${String(DAY)}) = ?
         ORDER BY t.occurred_at, f.sha256`
      )
      .all(chat, day)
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
    const sources = rows.map((row) => String(row["sha256"]))
    const text = rows
      .map((row) => {
        const by =
          row["from_me"] === 1 ? "Owner" : (string(row["sender"]) ?? "Someone")
        return `${by}: ${String(row["body"])}`
      })
      .join("\n")
    return {
      area: "texts",
      id: firstVersion(MESSAGES_CONNECTOR, String(first["guid"])),
      version: sha256Hex(JSON.stringify(sources)),
      ref: { kind: "texts", chat, day },
      sources,
      // Anyone can start a group with someone the owner opened in it.
      addresses: direct === undefined ? [] : [direct],
      others: everyone.filter((address) => address !== direct),
      senderKinds: senders.ofChat(chat, everyone),
      ...(everyone.length === 0
        ? {}
        : { who: everyone.join(", ").slice(0, MAX_WHO) }),
      names: [
        ...new Set([...everyone, ...everyone.flatMap(addressNames)]),
      ].slice(0, MAX_PEOPLE),
      when: String(last["occurred_at"]),
      ...safeText(text),
      material: "message",
    }
  }

  const SELECT_TRANSACTION = `SELECT t.id, t.posted_at, t.amount_cents, t.currency, t.description,
      t.category, a.name AS account FROM transactions t JOIN accounts a ON a.id = t.account_id`

  function transactionUnit(row: Row): AccessUnit {
    const cents = Number(row["amount_cents"])
    const party = withoutSecrets(String(row["description"])).slice(0, MAX_WHO)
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
      about: about.slice(0, MAX_ABOUT),
      text,
      length: text.length,
      cut: false,
      material: "document",
    }
  }

  function ofDocument(sha256: string): AccessUnit | undefined {
    const row = db
      .prepare(
        `${SELECT_DOCUMENT} WHERE ${LIVE_DOCUMENT_PREDICATE} AND d.sha256 = ?`
      )
      .get(sha256)
    if (row === undefined) return undefined
    if (String(row["source"]) !== MESSAGES_CONNECTOR) return documentUnit(row)
    const chat = string(
      db
        .prepare("SELECT chat FROM message_facts WHERE sha256 = ?")
        .get(sha256)?.["chat"]
    )
    const at = string(row["occurred_at"])
    return chat === undefined || at === undefined
      ? undefined
      : textsUnit(chat, at.slice(0, DAY))
  }

  function read(ref: UnitRef): AccessUnit | undefined {
    if (ref.kind === "document") return ofDocument(ref.sha256)
    if (ref.kind === "texts") return textsUnit(ref.chat, ref.day)
    const row = db
      .prepare(`${SELECT_TRANSACTION} WHERE t.id = ?`)
      .get(ref.transaction)
    return row === undefined ? undefined : transactionUnit(row)
  }

  /** Documents of the area that hold every word first, then those that hold the most of them. */
  function found(
    sources: readonly string[],
    since: string,
    words: readonly string[],
    limit: number
  ): string[] {
    const query = { after: since, sources, limit }
    const ranked = search(db, { ...query, text: words.join(" ") }).map(
      (hit) => hit.sha256
    )
    if (ranked.length >= limit || words.length < 2) return ranked
    const seen = new Set(ranked)
    const some = new Map<string, number>()
    for (const word of words)
      for (const { sha256 } of search(db, { ...query, text: word }))
        if (!seen.has(sha256)) some.set(sha256, (some.get(sha256) ?? 0) + 1)
    return [
      ...ranked,
      ...[...some].sort(([, a], [, b]) => b - a).map(([sha256]) => sha256),
    ]
  }

  function transactions(since: string, words: readonly string[]): string[] {
    const rows = db
      .prepare(
        `${SELECT_TRANSACTION} WHERE t.posted_at >= ? ORDER BY t.posted_at DESC, t.id DESC`
      )
      .all(since)
    if (words.length === 0) return rows.map((row) => String(row["id"]))
    return rows
      .map((row) => {
        const held = matchWords(
          [row["description"], row["category"], row["account"]]
            .map((value) => string(value) ?? "")
            .join(" "),
          REQUEST_WORDS
        )
        return {
          id: String(row["id"]),
          hits: words.filter((word) => held.has(word)).length,
        }
      })
      .filter(({ hits }) => hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .map(({ id }) => id)
  }

  function candidates(
    area: AccessArea,
    since: string,
    words: readonly string[],
    limit: number
  ): UnitRef[] {
    if (area === "money")
      return transactions(since, words).map((transaction) => ({
        kind: "transaction",
        transaction,
      }))
    const sources = sourcesOf(area)
    if (words.length > 0) {
      // Many texts of one day are one item, so more of them are looked at.
      const hits = found(
        sources,
        since,
        words,
        limit * (area === "texts" ? 10 : 2)
      )
      return hits.map((sha256) => ({ kind: "document", sha256 }))
    }
    if (area === "texts")
      return db
        .prepare(
          `SELECT f.chat, substr(t.occurred_at, 1, ${String(DAY)}) AS day
           FROM document_text t JOIN message_facts f ON f.sha256 = t.sha256
           WHERE t.occurred_at >= ?
           GROUP BY f.chat, day ORDER BY max(t.occurred_at) DESC, f.chat LIMIT ?`
        )
        .all(since, limit * 2)
        .map((row) => ({
          kind: "texts",
          chat: String(row["chat"]),
          day: String(row["day"]),
        }))
    // The + keeps SQLite on the date index: a source holds nearly every document.
    return db
      .prepare(
        `SELECT d.sha256 FROM document_text t JOIN documents d ON d.sha256 = t.sha256
         WHERE +d.source IN (${placeholders(sources)}) AND ${LIVE_DOCUMENT_PREDICATE}
           AND ${area === "email" ? "t.occurred_at >= ? AND t.attachment_of IS NULL" : `${DATE} >= ?`}
         ORDER BY ${area === "email" ? "t.occurred_at" : DATE} DESC, t.sha256 LIMIT ?`
      )
      .all(...sources, since, limit * 2)
      .map((row) => ({ kind: "document", sha256: String(row["sha256"]) }))
  }

  const wordsOf = ({ about }: UnitQuery): string[] =>
    about === undefined
      ? []
      : [...matchWords(about, REQUEST_WORDS)].slice(0, MAX_WORDS)

  const refs = (query: UnitQuery): UnitRef[] =>
    candidates(
      query.area,
      query.since.toISOString(),
      wordsOf(query),
      query.limit
    )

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
    refs,
    list(query) {
      const units = new Map<string, AccessUnit>()
      const words = wordsOf(query)
      for (const ref of refs({ ...query, limit: query.limit + 1 })) {
        const unit = read(ref)
        if (unit === undefined) continue
        if (
          words.length > 0 &&
          !stillFound(
            [unit.who, unit.about, ...unit.names, unit.text].join("\n"),
            words
          )
        )
          continue
        units.set(unit.id, unit)
        if (units.size > query.limit) break
      }
      const all = [...units.values()]
      return {
        units: all.slice(0, query.limit),
        more: all.length > query.limit,
      }
    },
  }
}
