import { createHmac, hkdfSync, randomInt } from "node:crypto"
import {
  COMMON_LETTERS,
  foldPlace,
  foldText,
  newLetters,
  personNumber,
  personStandIn,
  readsAsAddress,
} from "@eido/schemas"
import type { GateStandIns } from "@eido/schemas"
import { canonicalize } from "../canonical"
import {
  openSealedFile,
  seal,
  sealingKey,
  trySealedFile,
  unseal,
} from "../sealed"
import { atomically } from "../transaction"
import type { Vault, VaultKey } from "../vault/vault"
import { MOST_NAME } from "./types"
import type { NamedPerson, ReaderPeople } from "./types"

// Who the stand-ins of hidden people stand for (ADR 0025), for each reader outside the Mac. It has a
// file of its own, apart from the control database, so that no backup copies it: after the owner
// starts over, nothing says any more who an earlier stand-in was. Each row is sealed with a key from
// the gate vault, bound to its reader, letters and number. A person is found by a keyed hash of
// their address, so the file by itself does not even say whether somebody is in it.

export const STAND_INS_DB_FILE = "eido-stand-ins.db"
/** The most the owner's screen lists at once, and the longest address it takes: its schema's. */
const MOST_LISTED = 200
const MOST_ADDRESS = 254
/** The proposals whose texts are kept as a reader wrote them; an older one reads [hidden]. */
export const MOST_WROTE = 2_000

export const STAND_INS_KEY: VaultKey = {
  connector: "eido-stand-ins",
  kind: "api_key",
  client: "none",
}

export type StandIns = {
  /** One reader's part of the table; throws while the key can't be read. */
  reader(party: string): Promise<ReaderPeople>
  /** The hidden people for the owner's screen, newest first, or those that `find` matches. */
  list(find?: string): Promise<GateStandIns>
  /**
   * Starts over: new letters for every reader and nobody behind them, also while the key can't be
   * read. The texts a reader wrote by stand-in stay as it wrote them: it still has its old ones, and
   * would see the names beside them. `record` writes down that it happens, and nothing does when
   * that fails. With no reader yet there is nothing to do.
   */
  reset(record: () => void): void
  /** Whether anybody is behind a stand-in, so that the old key is needed. Says nothing else. */
  holds(): boolean
  close(): void
}

type Row = Record<string, unknown>
type Keys = { sealing: Buffer; lookup: Buffer; wording: Buffer }

/** The tables of a new file, whose readers' numbers go on from `first`. */
const tables = (first: number) => `
    CREATE TABLE numbers (first INTEGER NOT NULL) STRICT;
    INSERT INTO numbers VALUES (${String(first)});
    CREATE TABLE readers (
      party TEXT PRIMARY KEY,
      letters TEXT NOT NULL UNIQUE,
      last INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE people (
      party TEXT NOT NULL,
      n INTEGER NOT NULL,
      who BLOB NOT NULL,
      sealed BLOB NOT NULL,
      PRIMARY KEY (party, n),
      UNIQUE (party, who)
    ) STRICT;
    CREATE TABLE wrote (
      party TEXT NOT NULL,
      wording TEXT NOT NULL,
      sealed BLOB NOT NULL,
      PRIMARY KEY (party, wording)
    ) STRICT;`

const plainAddress = (address: string) =>
  foldText(address)
    .replace(/[\p{C}\s]/gu, "")
    .toLowerCase()
const keyed = (key: Buffer, ...parts: readonly string[]) =>
  createHmac("sha256", key).update(JSON.stringify(parts))
const oneLine = (text: string) =>
  foldText(text)
    .replace(/\p{Cf}/gu, "")
    .replace(/[\p{C}\s]+/gu, " ")
    .trim()

const LINK = /:\/\/|\bwww\.|\b(?:mailto|tel|sms|data|javascript):/iu

/**
 * A display name as it is kept, or undefined for one that is no name. Senders choose their own, and
 * a proposal of the reader can put it into a text of the owner's.
 */
function plainName(name = ""): string | undefined {
  const line = oneLine(name)
  return /\p{L}/u.test(line) &&
    !/[[\]<>]/u.test(line) &&
    !LINK.test(line) &&
    !readsAsAddress(line)
    ? [...line].slice(0, MOST_NAME).join("").trim()
    : undefined
}

/** Whether a name takes the place of the one that is kept: only what the person calls themselves. */
const isBetter = (now: NamedPerson, kept: NamedPerson): boolean =>
  now.name !== undefined &&
  (kept.name === undefined || (now.own === true && kept.own !== true))

const nameKey = (name = "") => oneLine(name).toLowerCase()

function personFrom(value: unknown): NamedPerson | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const text = (key: string): string | undefined => {
    const held: unknown = Reflect.get(value, key)
    return typeof held === "string" ? held : undefined
  }
  return {
    address: text("address"),
    name: text("name"),
    ...("own" in value && value.own === true ? { own: true } : {}),
  }
}

const hexOf = (who: unknown) =>
  who instanceof Uint8Array ? Buffer.from(who).toString("hex") : ""

/** What a search of the owner's asks for: a stand-in, however it is written, or a part of a text. */
function wantedIn(find: string) {
  const [, letters, n] =
    /^(?:person)?([a-z]{3})(\d{1,9})$/iu.exec(
      foldText(find).replace(/[^\p{L}\p{N}]/gu, "")
    ) ?? []
  const name = oneLine(find).toLowerCase()
  const address = plainAddress(find)
  return (standIn: string, person: NamedPerson): boolean =>
    (letters !== undefined &&
      n !== undefined &&
      standIn === personStandIn(letters.toUpperCase(), Number(n))) ||
    (person.name?.toLowerCase().includes(name) ?? false) ||
    (person.address?.includes(address) ?? false)
}

/** An update's trial start (ADR 0029): see `trySealedFile`. */
export function tryStandInsFile(path: string): void {
  trySealedFile(path, tables(0))
}

export function openStandIns(options: {
  path: string
  vault: Vault
}): StandIns {
  // Nobody knows how far the numbers in a damaged file had come. Those in the new one start at a
  // random high place, so that no stand-in from before it is somebody else's.
  const db = openSealedFile(
    options.path,
    tables(0),
    tables(randomInt(10_000, 1_000_000))
  )

  // The key may be gone for good. Then only starting over helps: it leaves nobody to lose, and the
  // next read makes a new one.
  const holds = () =>
    db.prepare("SELECT 1 FROM people LIMIT 1").get() !== undefined
  const key = sealingKey(options.vault, STAND_INS_KEY, holds)
  const keys = async (): Promise<Keys> => {
    const secret = await key()
    const from = (use: string) =>
      Buffer.from(
        hkdfSync("sha256", secret, "", `eido.stand-ins.v1.${use}`, 32)
      )
    return {
      sealing: from("seal"),
      lookup: from("lookup"),
      wording: from("wording"),
    }
  }

  const freshLetters = (taken: readonly string[]): string => {
    const letters = newLetters(taken, COMMON_LETTERS, (below) =>
      randomInt(below)
    )
    if (letters === undefined) throw new Error("no letters are left")
    return letters
  }
  const readers = () =>
    db
      .prepare("SELECT party, letters FROM readers")
      .all()
      .map((row) => ({
        party: String(row["party"]),
        letters: String(row["letters"]),
      }))

  /** What a row holds, or undefined when it is not as eido wrote it. */
  const personOf = ({ sealing }: Keys, row: Row): NamedPerson | undefined =>
    personFrom(
      unseal(sealing, boundTo(row, String(row["letters"])), row["sealed"])
    )
  const boundTo = (row: Row, letters: string) =>
    JSON.stringify([
      "eido.stand-ins.v1.person",
      row["party"],
      letters,
      row["n"],
      hexOf(row["who"]),
    ])
  const PEOPLE =
    "SELECT people.*, readers.letters FROM people JOIN readers USING (party)"

  const readerOf = (party: string, held: Keys): ReaderPeople => {
    const wroteBound = (wording: string) =>
      JSON.stringify(["eido.stand-ins.v1.wrote", party, wording])
    const own = () => {
      const row = db
        .prepare("SELECT letters, last FROM readers WHERE party = ?")
        .get(party)
      return { letters: String(row?.["letters"]), last: Number(row?.["last"]) }
    }
    const rowAt = (n: number): Row | undefined => {
      const place = Math.floor(n / 10)
      return personNumber(place) === n
        ? db
            .prepare(`${PEOPLE} WHERE people.party = ? AND people.n = ?`)
            .get(party, place)
        : undefined
    }
    const sealFor = (letters: string, n: number, who: Buffer, person: object) =>
      seal(held.sealing, boundTo({ party, n, who }, letters), person)

    return {
      letters: () => own().letters,
      give: (person) =>
        atomically(db, () => {
          const { letters, last } = own()
          const address = plainAddress(person.address ?? "")
          const name = plainName(person.name)
          // Two addresses are two people, whatever they call themselves.
          const who = (
            address === ""
              ? keyed(held.lookup, party, "name", nameKey(person.name))
              : keyed(held.lookup, party, "address", foldPlace(address))
          ).digest()
          const known: NamedPerson = {
            ...(address === "" || address.length > MOST_ADDRESS
              ? {}
              : { address }),
            ...(name === undefined ? {} : { name }),
            ...(name !== undefined && person.own === true ? { own: true } : {}),
          }
          const row = db
            .prepare(`${PEOPLE} WHERE people.party = ? AND people.who = ?`)
            .get(party, who)
          const before = row === undefined ? undefined : personOf(held, row)
          if (row !== undefined && before !== undefined) {
            const n = Number(row["n"])
            if (isBetter(known, before))
              db.prepare(
                "UPDATE people SET sealed = ? WHERE party = ? AND n = ?"
              ).run(sealFor(letters, n, who, known), party, n)
            return personStandIn(letters, personNumber(n))
          }
          // A row that does not open is let go, and with it what stood for them.
          if (row !== undefined)
            db.prepare("DELETE FROM people WHERE party = ? AND who = ?").run(
              party,
              who
            )
          const n = last + 1
          db.prepare("UPDATE readers SET last = ? WHERE party = ?").run(
            n,
            party
          )
          db.prepare(
            "INSERT INTO people (party, n, who, sealed) VALUES (?, ?, ?, ?)"
          ).run(party, n, who, sealFor(letters, n, who, known))
          return personStandIn(letters, personNumber(n))
        }),
      find: (n) => {
        const row = rowAt(n)
        return row === undefined ? undefined : personOf(held, row)
      },
      wording: (args) =>
        keyed(held.wording, party, canonicalize(args)).digest("hex"),
      wrote: (wording, texts) => {
        atomically(db, () => {
          db.prepare(
            "INSERT OR REPLACE INTO wrote (party, wording, sealed) VALUES (?, ?, ?)"
          ).run(party, wording, seal(held.sealing, wroteBound(wording), texts))
          db.prepare(
            `DELETE FROM wrote WHERE party = ?1 AND rowid <= (
               SELECT rowid FROM wrote WHERE party = ?1 ORDER BY rowid DESC LIMIT 1 OFFSET ?2)`
          ).run(party, MOST_WROTE)
        })
      },
      written: (wording) => {
        const row = db
          .prepare("SELECT sealed FROM wrote WHERE party = ? AND wording = ?")
          .get(party, wording)
        const texts =
          row === undefined
            ? undefined
            : unseal(held.sealing, wroteBound(wording), row["sealed"])
        return Array.isArray(texts) &&
          texts.every((text): text is string => typeof text === "string")
          ? texts
          : undefined
      },
    }
  }

  return {
    async reader(party) {
      const held = await keys()
      atomically(db, () => {
        const all = readers()
        if (all.some((one) => one.party === party)) return
        db.prepare(
          "INSERT INTO readers (party, letters, last) SELECT ?, ?, first FROM numbers"
        ).run(party, freshLetters(all.map((one) => one.letters)))
      })
      return readerOf(party, held)
    },
    async list(find) {
      let held: Keys
      try {
        held = await keys()
      } catch {
        return { readable: false, people: [], more: false }
      }
      const wanted = find === undefined ? () => true : wantedIn(find)
      const people: GateStandIns["people"] = []
      for (const row of db
        .prepare(`${PEOPLE} ORDER BY people.rowid DESC`)
        .iterate()) {
        const person = personOf(held, row)
        const standIn = personStandIn(
          String(row["letters"]),
          personNumber(Number(row["n"]))
        )
        if (person === undefined || !wanted(standIn, person)) continue
        if (people.length === MOST_LISTED)
          return { readable: true, people, more: true }
        people.push({
          party: String(row["party"]),
          standIn,
          ...(person.name === undefined ? {} : { name: person.name }),
          ...(person.address === undefined ? {} : { address: person.address }),
        })
      }
      return { readable: true, people, more: false }
    },
    reset: (record) => {
      atomically(db, () => {
        const all = readers()
        if (all.length === 0) return
        db.prepare("DELETE FROM people").run()
        const taken = all.map((one) => one.letters)
        for (const { party } of all) {
          const letters = freshLetters(taken)
          taken.push(letters)
          // `last` goes on, so no number is ever given twice, whatever the letters come to.
          db.prepare("UPDATE readers SET letters = ? WHERE party = ?").run(
            letters,
            party
          )
        }
        record()
      })
    },
    holds,
    close: () => {
      db.close()
    },
  }
}
