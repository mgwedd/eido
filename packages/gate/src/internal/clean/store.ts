import { randomInt } from "node:crypto"
import { lettersApart, newLetters, validateGateCleanItem } from "@eido/schemas"
import type {
  GateCleanGone,
  GateCleanItem,
  GateCleanSaveRequest,
  GateCleanShare,
} from "@eido/schemas"
import {
  openSealedFile,
  seal,
  sealingKey,
  unseal,
  trySealedFile,
} from "../sealed"
import { atomically } from "../transaction"
import type { Vault, VaultKey } from "../vault/vault"

// The text cleaner's way back: which stand-in replaced which detail, for each text the owner chose
// to keep. It never holds the text. It has a file of its own, apart from the control database, so
// that no backup copies it: a detail the owner deleted, or whose time ran out, is then gone. Each
// row is sealed with a key from the gate vault, bound to its letters and dates.

export const CLEAN_DB_FILE = "eido-clean.db"
/** Three letters always fit this many texts and still differ in two of them. */
export const MAX_SAVED = 100
const DAY_MS = 86_400_000
/** How long eido can still say when a text was deleted. */
export const GONE_DAYS = 90
const PREVIEWS = 3
/** In code points: at most the schema's 80 UTF-16 units. */
const PREVIEW_LENGTH = 40

export const CLEAN_KEY: VaultKey = {
  connector: "eido-clean",
  kind: "api_key",
  client: "none",
}

export class CleanStoreError extends Error {
  readonly code: "taken" | "full"
  constructor(code: "taken" | "full") {
    super(code === "taken" ? "the letters are taken" : "too many saved texts")
    this.name = "CleanStoreError"
    this.code = code
  }
}

export type SavedText = GateCleanShare & { items: GateCleanItem[] }

export type CleanStore = {
  /** Letters for a new text, far enough from every saved and deleted one. */
  letters(text: string): string
  /** Every saved text with its details; throws while the key can't be read. */
  saved(): Promise<SavedText[]>
  /** The list for the owner's screen. Without the key it still says which texts there are. */
  shares(): Promise<GateCleanShare[]>
  gone(): GateCleanGone[]
  /** How many texts are saved now. Reads no key and changes nothing. */
  count(): number
  save(request: GateCleanSaveRequest): Promise<void>
  /** False when no saved text has these letters. */
  remove(letters: string): boolean
  /** Deletes what has run out. Every other call does it first. */
  sweep(): void
  close(): void
}

type Row = Record<string, unknown>
const text = (row: Row, column: string) => String(row[column])

/** The first details in a few words, so the owner can tell saved texts apart. */
export function cleanPreview(items: readonly GateCleanItem[]): string[] {
  return items
    .filter((item) => item.type !== "Private sentence")
    .slice(0, PREVIEWS)
    .map((item) => [...item.value].slice(0, PREVIEW_LENGTH).join(""))
}

/** The items in a sealed row, or undefined when they are not whole or not this row's. */
function itemsIn(value: unknown): GateCleanItem[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items: GateCleanItem[] = []
  for (const entry of value) {
    const checked = validateGateCleanItem(entry)
    if (!checked.ok) return undefined
    items.push(checked.value)
  }
  return items
}

const boundTo = (letters: string, savedAt: string, expiresAt: string) =>
  JSON.stringify(["eido.clean.v1", letters, savedAt, expiresAt])

const TABLES = `
    CREATE TABLE saved (
      letters TEXT PRIMARY KEY,
      saved_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      sealed BLOB NOT NULL
    ) STRICT;
    CREATE TABLE gone (
      letters TEXT PRIMARY KEY,
      saved_at TEXT NOT NULL,
      ended_at TEXT NOT NULL
    ) STRICT;`

/** An update's trial start (ADR 0029): see `trySealedFile`. */
export function tryCleanFile(path: string): void {
  trySealedFile(path, TABLES)
}

export function openCleanStore(options: {
  path: string
  vault: Vault
  now: () => Date
}): CleanStore {
  const { vault, now } = options
  const db = openSealedFile(options.path, TABLES)

  const count = () =>
    Number(db.prepare("SELECT count(*) AS n FROM saved").get()?.["n"] ?? 0)

  // When the key is gone for good, the texts run out by themselves and a new one is made then.
  const key = sealingKey(vault, CLEAN_KEY, () => count() > 0)

  const drop = (letters: string, savedAt: string, deletedAt: string) => {
    db.prepare("DELETE FROM saved WHERE letters = ?").run(letters)
    db.prepare(
      "INSERT OR REPLACE INTO gone (letters, saved_at, ended_at) VALUES (?, ?, ?)"
    ).run(letters, savedAt, deletedAt)
  }
  const sweep = () => {
    const at = now()
    atomically(db, () => {
      for (const row of db
        .prepare("SELECT * FROM saved WHERE expires_at <= ?")
        .all(at.toISOString()))
        drop(
          text(row, "letters"),
          text(row, "saved_at"),
          text(row, "expires_at")
        )
      db.prepare("DELETE FROM gone WHERE ended_at < ?").run(
        new Date(at.getTime() - GONE_DAYS * DAY_MS).toISOString()
      )
    })
  }
  const lettersIn = (table: "saved" | "gone") =>
    db
      .prepare(`SELECT letters FROM ${table}`)
      .all()
      .map((row) => text(row, "letters"))

  // Runs without a pause, so two saves at once never both see the same letters free.
  const readAll = (sealing: Buffer): SavedText[] => {
    sweep()
    const out: SavedText[] = []
    for (const row of db
      .prepare("SELECT * FROM saved ORDER BY saved_at DESC, letters")
      .all()) {
      const letters = text(row, "letters")
      const savedAt = text(row, "saved_at")
      const expiresAt = text(row, "expires_at")
      const items = itemsIn(
        unseal(sealing, boundTo(letters, savedAt, expiresAt), row["sealed"])
      )
      // A row this key did not seal is left for its day to come; reading never deletes.
      if (items !== undefined)
        out.push({
          letters,
          savedAt,
          expiresAt,
          count: items.length,
          preview: cleanPreview(items),
          items,
        })
    }
    return out
  }

  // A gate that was off on a text's last day deletes it as soon as it is back.
  sweep()

  return {
    letters(source) {
      sweep()
      for (;;) {
        const letters = newLetters(
          [...lettersIn("saved"), ...lettersIn("gone")],
          source,
          (below) => randomInt(below)
        )
        if (letters !== undefined) return letters
        // The oldest deleted text gives up its letters first.
        const freed = db
          .prepare(
            "DELETE FROM gone WHERE letters = (SELECT letters FROM gone ORDER BY ended_at LIMIT 1)"
          )
          .run()
        if (freed.changes === 0) throw new CleanStoreError("full")
      }
    },
    saved: async () => readAll(await key()),
    async shares() {
      const opened = await key()
        .then(readAll)
        .catch(() => [])
      sweep()
      const known = new Map(opened.map((one) => [one.letters, one]))
      return db
        .prepare(
          "SELECT letters, saved_at, expires_at FROM saved ORDER BY saved_at DESC, letters"
        )
        .all()
        .map((row) => {
          const letters = text(row, "letters")
          return {
            letters,
            savedAt: text(row, "saved_at"),
            expiresAt: text(row, "expires_at"),
            count: known.get(letters)?.count ?? 0,
            preview: known.get(letters)?.preview ?? [],
          }
        })
    },
    gone: () =>
      db
        .prepare("SELECT * FROM gone ORDER BY ended_at DESC")
        .all()
        .map((row) => ({
          letters: text(row, "letters"),
          savedAt: text(row, "saved_at"),
          deletedAt: text(row, "ended_at"),
        })),
    count: () =>
      Number(
        db
          .prepare("SELECT count(*) AS n FROM saved WHERE expires_at > ?")
          .get(now().toISOString())?.["n"] ?? 0
      ),
    async save(request) {
      const sealing = await key()
      const all = readAll(sealing)
      const before = all.find((one) => one.letters === request.letters)
      if (before === undefined) {
        const others = [...lettersIn("saved"), ...lettersIn("gone")]
        if (others.some((other) => lettersApart(other, request.letters) < 2))
          throw new CleanStoreError("taken")
        if (count() >= MAX_SAVED) throw new CleanStoreError("full")
      }
      const items = new Map(before?.items.map((item) => [item.n, item]))
      for (const item of request.items) {
        const held = items.get(item.n)
        // A number that already means something else would bring back the wrong detail.
        if (
          held !== undefined &&
          (held.type !== item.type || held.value !== item.value)
        )
          throw new CleanStoreError("taken")
        items.set(item.n, item)
      }
      const at = now()
      const savedAt = at.toISOString()
      const expiresAt = new Date(
        at.getTime() + request.days * DAY_MS
      ).toISOString()
      db.prepare(
        "INSERT OR REPLACE INTO saved (letters, saved_at, expires_at, sealed) VALUES (?, ?, ?, ?)"
      ).run(
        request.letters,
        savedAt,
        expiresAt,
        seal(
          sealing,
          boundTo(request.letters, savedAt, expiresAt),
          [...items.values()].sort((a, b) => a.n - b.n)
        )
      )
    },
    remove(letters) {
      sweep()
      const row = db
        .prepare("SELECT saved_at FROM saved WHERE letters = ?")
        .get(letters)
      if (row === undefined) return false
      atomically(db, () => {
        drop(letters, text(row, "saved_at"), now().toISOString())
      })
      return true
    },
    sweep,
    close: () => {
      db.close()
    },
  }
}
