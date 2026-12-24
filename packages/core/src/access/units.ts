import type { DatabaseSync } from "node:sqlite"
import { SPELLED_FROM, searchWords, soundex, wordsHeld } from "@eido/schemas"
import type { AccessArea } from "@eido/schemas"
import { MESSAGES_CONNECTOR } from "../connectors/messages/sync"
import { sha256Hex } from "../digest/fingerprint"
import { counterpartyReader } from "../index/counterparty"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"
import { expansions } from "../index/search"
import type { MaterialSource } from "../inference/fence"
import { looksLikeRoleSender } from "../obligations/senders"
import { parseAddress } from "../propose/draft-recipients"
import { areaOf, sourcesOf } from "./areas"
import { createSenderReader, directHandle } from "./senders"
import type { SenderKinds, SenderReader, UnaskedMail } from "./senders"
import { HIDDEN, MAX_TEXT, withoutSecrets } from "./text"

// The items the owner's access rules are about (ADR 0023), read from the index: one mail, one
// file, one transaction, or one day of a text conversation (a single text says too little to judge
// or to sum up). Everything here is a fact from the stored rows. A unit that cannot name everyone
// on it is left out, because then nobody could tell whether a line about one of them applies.

/** The most people one item may have: what the gate's answer can name (the schema's `maxItems`). */
const MAX_PEOPLE = 60
const MAX_ADDRESS = 254
const MAX_NAME = 200
const MAX_WHO = 300
const MAX_ABOUT = 500
const MAX_ID = 200
const DAY = 10
/** The most places read for one list, however few of them hold an item. */
const MOST_PLACES = 1_000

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
  /** Items at the start to pass over, for the next page. */
  skip?: number
}

export interface UnitReader {
  /** The item a document is, or is part of. Undefined when it is gone or nobody can be given it. */
  ofDocument: (sha256: string) => AccessUnit | undefined
  read: (ref: UnitRef) => AccessUnit | undefined
  /**
   * Where the newest items are, a few more than `limit`. With `about`, only those whose own words
   * or names hold one of its words. That is said of each item by itself: what any other item holds
   * must not change it, since a reader may not be given that one.
   */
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

  const guests = db.prepare(
    "SELECT has_attendees FROM calendar_event_facts WHERE sha256 = ?"
  )
  const mayHaveGuests = (sha256: string): boolean =>
    guests.get(sha256)?.["has_attendees"] !== 0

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
    // Nobody is named on an event, but one with guests may be anyone's, as in the gate.
    if (area === "calendar" && mayHaveGuests(sha256))
      people = { ...people, senderKinds: undefined }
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
    const addresses = [...people]
    if (
      addresses.length > MAX_PEOPLE ||
      addresses.some((address) => address.length > MAX_NAME)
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
      addresses,
      senderKinds: senders.ofChat(chat, addresses),
      ...(addresses.length === 0
        ? {}
        : { who: addresses.join(", ").slice(0, MAX_WHO) }),
      names: [
        ...new Set([...addresses, ...addresses.flatMap(addressNames)]),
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

  function read(ref: UnitRef): AccessUnit | undefined {
    if (ref.kind === "document") return ofDocument(ref.sha256)
    if (ref.kind === "texts") return textsUnit(ref.chat, ref.day)
    const row = db
      .prepare(`${SELECT_TRANSACTION} WHERE t.id = ?`)
      .get(ref.transaction)
    return row === undefined ? undefined : transactionUnit(row)
  }

  /** The FTS query for any of these words, or one a letter off. Words are letters and digits only. */
  const holdsAny = (words: readonly string[]): string =>
    [
      ...new Set(
        words.flatMap((word) => [
          word,
          ...(word.length >= SPELLED_FROM ? expansions(db, word) : []),
        ])
      ),
    ]
      .map((word) => `"${word}"`)
      .join(" OR ")

  /** The documents that hold one of the words, or name someone who sounds like one. */
  const HELD = `(SELECT t.sha256 FROM document_fts
       JOIN document_text t ON t.rowid = document_fts.rowid WHERE document_fts MATCH ?
     UNION SELECT sha256 FROM name_keys
       WHERE phonetic_key IN (SELECT value FROM json_each(?)))`
  const heldBy = (words: readonly string[]): string[] => [
    holdsAny(words),
    JSON.stringify(
      words
        .filter((word) => !/\d/u.test(word))
        .flatMap((word) => soundex(word) ?? [])
    ),
  ]

  function refs({ area, since, limit, about }: UnitQuery): UnitRef[] {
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
        .all(from, ...wanted, limit * 2)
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
      .all(...sources, from, ...wanted, limit * 2)
      .map((row) => ({ kind: "document", sha256: String(row["sha256"]) }))
  }

  return {
    senders,
    ofDocument,
    read,
    refs,
    list(query) {
      const { skip = 0 } = query
      const most = skip + query.limit
      const words = searchWords(query.about)
      const units = new Map<string, AccessUnit>()
      for (const ref of refs({ ...query, limit: MOST_PLACES })) {
        const unit = read(ref)
        if (unit === undefined) continue
        // The index holds the passwords and codes that `read` took out.
        if (
          words.length > 0 &&
          wordsHeld(words, {
            names: [unit.who ?? "", ...unit.names].join("\n"),
            text: `${unit.about ?? ""}\n${unit.text}`.replaceAll(HIDDEN, " "),
          }) === 0
        )
          continue
        units.set(unit.id, unit)
        if (units.size > most) break
      }
      const all = [...units.values()]
      return {
        units: all.slice(skip, most),
        more: all.length > most,
      }
    },
  }
}
