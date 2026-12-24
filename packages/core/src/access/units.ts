import type { DatabaseSync } from "node:sqlite"
import type { AccessArea } from "@eido/schemas"
import { MESSAGES_CONNECTOR } from "../connectors/messages/sync"
import { matchWords, stopWords } from "../context/match-words"
import { sha256Hex } from "../digest/fingerprint"
import { counterpartyReader } from "../index/counterparty"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"
import { search } from "../index/search"
import { tokenize } from "../index/text"
import type { MaterialSource } from "../inference/fence"
import { looksLikeRoleSender } from "../obligations/senders"
import { parseAddress } from "../propose/draft-recipients"
import { peopleReader, shownAs } from "../texts/people"
import type { Person } from "../texts/people"
import { areaOf, sourcesOf } from "./areas"
import { createSenderReader, directHandle } from "./senders"
import type { SenderKinds, SenderReader } from "./senders"
import { MAX_TEXT, stillFound, withoutSecrets } from "./text"

// The items the owner's access rules are about (ADR 0023), read from the index: one mail, one
// file, one transaction, or one day of a text conversation (a single text says too little to judge
// or to sum up). Everything here is a fact from the stored rows. A unit that cannot name everyone
// on it is left out, because then nobody could tell whether a line about one of them applies.

/** The most people one item may have: what the gate's answer can name (the schema's `maxItems`). */
const MAX_PEOPLE = 60
/** The most names one conversation may have (the schemas' `maxItems`). */
const MAX_NAMES = 120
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
  /** Everyone else on it, as mail addresses and phone numbers. */
  addresses: readonly string[]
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
  /** How long the whole text is. `text` is only the start of a very long one. */
  length: number
  material: MaterialSource
}

/** One day of a text conversation. */
export type TextsUnit = AccessUnit & { ref: { kind: "texts" } }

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

export interface UnitReader {
  /** The item a document is, or is part of. Undefined when it is gone or nobody can be given it. */
  ofDocument: (sha256: string) => AccessUnit | undefined
  /** The day of a conversation with this id. Undefined when nothing open has it. */
  ofTexts: (id: string) => TextsUnit | undefined
  read: (ref: UnitRef) => AccessUnit | undefined
  /** Where the best matches are, or without `about` the newest. A few more than `limit`. */
  refs: (query: UnitQuery) => UnitRef[]
  /** The items at those places, and whether there were more. */
  list: (query: UnitQuery) => { units: AccessUnit[]; more: boolean }
  senders: SenderReader
}

type People = Pick<AccessUnit, "addresses" | "senderKinds" | "names" | "who">

type Row = Record<string, unknown>

const string = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined

const SELECT_DOCUMENT = `SELECT d.sha256, d.source, d.source_ref, d.ingested_at,
    t.title, t.body, t.occurred_at, t.attachment_of
  FROM documents d JOIN document_text t ON t.sha256 = d.sha256`

const DATE = "COALESCE(t.occurred_at, d.ingested_at)"

function safeText(raw: string): Pick<AccessUnit, "text" | "length"> {
  const text = withoutSecrets(raw)
  return { text, length: raw.length > MAX_TEXT ? raw.length : text.length }
}

/** A name an address may give away ("dana.whitlock@…"), so hiding names hides it too. */
function addressNames(address: string): string[] {
  if (!address.includes("@") || looksLikeRoleSender(address)) return []
  const local = address.slice(0, address.lastIndexOf("@"))
  return local.split(/[._+-]/u).filter((part) => /^\p{L}{3,}$/u.test(part))
}

/** The words of a request that are looked up, without those that every request holds. */
export const wordsOf = (about: string | undefined): string[] =>
  about === undefined
    ? []
    : [...matchWords(about, REQUEST_WORDS)].slice(0, MAX_WORDS)

/** The words of a name that a search matches. A single letter is too little to look for. */
const nameWords = (name: string): string[] =>
  tokenize(name).filter((word) => [...word].length >= 2)

/**
 * The parts of a name to hide beside it. What hides names takes one apart at its spaces, so "Mira
 * Holt" hides "Holt" too. These are the ones it would miss: "Brien" in "O'Brien", "Zoe" for "Zoë".
 */
function nameParts(name: string): string[] {
  const apart = new Set(
    name.toLowerCase().split(/[^\p{L}\p{M}\p{N}'\u2019-]+/u)
  )
  return nameWords(name).filter((word) => !apart.has(word))
}

/** What the owner's own lines start with, so nobody's name may read the same. */
const OWNER = "Owner"

/** Who wrote a line, or who a conversation is with: by name where the contacts give one. */
const labelOf = ({ handle, name }: Person): string =>
  name === null
    ? handle
    : name.toLowerCase() === OWNER.toLowerCase()
      ? shownAs(handle, name)
      : name

/** Whole entries only: half a number would no longer read as one, and would not be hidden. */
function listed(entries: readonly string[], most: number): string {
  let out = ""
  for (const entry of entries) {
    const next = out === "" ? entry : `${out}, ${entry}`
    if (next.length > most) break
    out = next
  }
  return out
}

export function createUnitReader(
  db: DatabaseSync,
  /** The owner's own addresses. They are on everything, so they say nothing about an item. */
  own: () => ReadonlySet<string>
): UnitReader {
  const nameOf = counterpartyReader(db)
  const senders = createSenderReader(db, own)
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
    if (names.size > MAX_PEOPLE) return undefined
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
    return {
      addresses,
      senderKinds: senders.ofMail(sha256),
      names: [...names],
      ...(who === undefined ? {} : { who: who.slice(0, MAX_WHO) }),
    }
  }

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
    let people: People | undefined = {
      addresses: [],
      senderKinds: [],
      names: [],
    }
    if (area === "email") {
      const mail =
        parent === undefined
          ? sha256
          : string(
              db
                .prepare(
                  "SELECT sha256 FROM documents WHERE source_ref = ? AND source = ?"
                )
                .get(parent, source)?.["sha256"]
            )
      people = mail === undefined ? undefined : mailPeople(mail)
    }
    if (people === undefined) return undefined
    const about = withoutSecrets(string(row["title"]) ?? "").trim()
    return {
      area,
      id: ownId(area, row),
      version: sha256,
      ref: { kind: "document", sha256 },
      sources: [sha256],
      ...people,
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
  function textsUnit(chat: string, day: string): TextsUnit | undefined {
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
    // Everyone in it, whether they write or not, and whoever wrote before they left it. One handle
    // can be spelled in capitals or not.
    const known = peopleOf(chat)
    const people = new Map<string, Person>()
    const join = (person: Person): void => {
      const key = person.handle.toLowerCase()
      if (!people.has(key)) people.set(key, person)
    }
    known?.people.forEach(join)
    for (const row of db
      .prepare(
        "SELECT DISTINCT sender FROM message_facts WHERE chat = ? AND from_me = 0 AND sender IS NOT NULL"
      )
      .all(chat))
      join({ handle: String(row["sender"]), name: null })
    const direct = directHandle(chat)
    if (direct !== undefined) join({ handle: direct, name: null })
    const everyone = [...people.values()]
    const addresses = everyone.map(({ handle }) => handle)
    const called = everyone.flatMap(({ name }) => name ?? [])
    // A group's own name often says who is in it.
    const title = known?.title ?? null
    const names = [
      ...new Set([
        ...addresses,
        ...addresses.flatMap(addressNames),
        ...called,
        ...called.flatMap(nameParts),
        ...(title === null ? [] : [title]),
      ]),
    ]
    if (
      addresses.length > MAX_PEOPLE ||
      addresses.some((address) => address.length > MAX_NAME) ||
      names.length > MAX_NAMES
    )
      return undefined
    const sources = rows.map((row) => String(row["sha256"]))
    const text = rows
      .map((row) => {
        const sender = string(row["sender"])
        const person = people.get(sender?.toLowerCase() ?? "")
        const by =
          row["from_me"] === 1
            ? OWNER
            : person === undefined
              ? "Someone"
              : labelOf(person)
        return `${by}: ${String(row["body"])}`
      })
      .join("\n")
    const who = listed(everyone.map(labelOf), MAX_WHO)
    return {
      area: "texts",
      id: firstVersion(MESSAGES_CONNECTOR, String(first["guid"])),
      // Who is in it and what they are called are part of what a model reads and of what is hidden.
      version: sha256Hex(JSON.stringify([sources, everyone, title])),
      ref: { kind: "texts", chat, day },
      sources,
      addresses,
      senderKinds: senders.ofChat(chat, addresses),
      ...(who === "" ? {} : { who }),
      names,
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
      `${about}: ${amount} ${cents < 0 ? "to" : "from"} ${party}. Account: ${String(row["account"])}.`
    )
    return {
      area: "money",
      id: sha256Hex(`transaction\0${String(row["id"])}`),
      version: sha256Hex(JSON.stringify([text, row["posted_at"]])),
      ref: { kind: "transaction", transaction: String(row["id"]) },
      sources: [],
      addresses: [],
      senderKinds: [],
      ...(party === "" ? {} : { who: party }),
      names: [],
      when: String(row["posted_at"]),
      about: about.slice(0, MAX_ABOUT),
      text,
      length: text.length,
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

  /** The open conversations with someone the words name, and whether all of them are names. */
  function chatsWith(words: readonly string[]): {
    chats: ReadonlySet<string>
    onlyNames: boolean
  } {
    const asked = words.flatMap(tokenize)
    const chats = new Set<string>()
    const named = new Set<string>()
    for (const row of db
      .prepare("SELECT chat, name FROM message_people WHERE name IS NOT NULL")
      .all()) {
      const held = new Set(nameWords(String(row["name"])))
      for (const word of asked)
        if (held.has(word)) {
          chats.add(String(row["chat"]))
          named.add(word)
        }
    }
    return { chats, onlyNames: asked.every((word) => named.has(word)) }
  }

  /** The newest days of the conversations, or of these alone. */
  const textDays = (
    since: string,
    limit: number,
    only?: ReadonlySet<string>
  ): UnitRef[] =>
    db
      .prepare(
        `SELECT f.chat, substr(t.occurred_at, 1, ${String(DAY)}) AS day
         FROM document_text t JOIN message_facts f ON f.sha256 = t.sha256
         WHERE t.occurred_at >= ?
           ${only === undefined ? "" : "AND f.chat IN (SELECT value FROM json_each(?))"}
         GROUP BY f.chat, day ORDER BY max(t.occurred_at) DESC, f.chat LIMIT ?`
      )
      .all(
        since,
        ...(only === undefined ? [] : [JSON.stringify([...only])]),
        limit
      )
      .map((row) => ({
        kind: "texts",
        chat: String(row["chat"]),
        day: String(row["day"]),
      }))

  /** Texts by their words and by who they are with: first where both match. */
  function textsAbout(
    hits: readonly UnitRef[],
    since: string,
    words: readonly string[],
    limit: number
  ): UnitRef[] {
    const { chats, onlyNames } = chatsWith(words)
    if (chats.size === 0) return [...hits]
    const chatOf = db.prepare("SELECT chat FROM message_facts WHERE sha256 = ?")
    const withThem = (ref: UnitRef): boolean =>
      ref.kind === "document" &&
      chats.has(String(chatOf.get(ref.sha256)?.["chat"]))
    const both = hits.filter(withThem)
    const others = hits.filter((ref) => !withThem(ref))
    const days = textDays(since, limit, chats)
    return onlyNames
      ? [...both, ...days, ...others]
      : [...both, ...others, ...days]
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
      const refs = hits.map((sha256): UnitRef => ({ kind: "document", sha256 }))
      return area === "texts" ? textsAbout(refs, since, words, limit * 2) : refs
    }
    if (area === "texts") return textDays(since, limit * 2)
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

  const refs = (query: UnitQuery): UnitRef[] =>
    candidates(
      query.area,
      query.since.toISOString(),
      wordsOf(query.about),
      query.limit
    )

  return {
    senders,
    ofDocument,
    ofTexts,
    read,
    refs,
    list(query) {
      const units = new Map<string, AccessUnit>()
      const words = wordsOf(query.about)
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
