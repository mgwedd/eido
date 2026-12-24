import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomInt,
} from "node:crypto"
import { chmodSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { lettersApart, newLetters, validateGateCleanItem } from "@eido/schemas"
import type {
  GateCleanGone,
  GateCleanItem,
  GateCleanSaveRequest,
  GateCleanShare,
} from "@eido/schemas"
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

const KEY: VaultKey = {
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
  saved(): Promise<SavedText[]>
  gone(): GateCleanGone[]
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

function seal(key: Buffer, bound: string, items: readonly GateCleanItem[]) {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  cipher.setAAD(Buffer.from(bound))
  const body = Buffer.concat([
    cipher.update(JSON.stringify(items), "utf8"),
    cipher.final(),
  ])
  return Buffer.concat([iv, cipher.getAuthTag(), body])
}

/** The items in a sealed row, or undefined when this key did not seal it for this row. */
function unseal(
  key: Buffer,
  bound: string,
  sealed: Uint8Array
): GateCleanItem[] | undefined {
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      sealed.subarray(0, 12)
    )
    decipher.setAAD(Buffer.from(bound))
    decipher.setAuthTag(sealed.subarray(12, 28))
    const body = Buffer.concat([
      decipher.update(sealed.subarray(28)),
      decipher.final(),
    ])
    const parsed: unknown = JSON.parse(body.toString("utf8"))
    if (!Array.isArray(parsed)) return undefined
    return parsed.map((entry) => {
      const checked = validateGateCleanItem(entry)
      if (!checked.ok) throw new Error("not an item")
      return checked.value
    })
  } catch {
    return undefined
  }
}

const boundTo = (letters: string, savedAt: string, expiresAt: string) =>
  JSON.stringify(["eido.clean.v1", letters, savedAt, expiresAt])

export function openCleanStore(options: {
  path: string
  vault: Vault
  now: () => Date
}): CleanStore {
  const { vault, now } = options
  const db = new DatabaseSync(options.path)
  // Deleted pages are overwritten, and no log file keeps an older copy of them.
  db.exec("PRAGMA secure_delete = ON")
  db.exec("PRAGMA journal_mode = DELETE")
  const version = Number(
    db.prepare("PRAGMA user_version").get()?.["user_version"] ?? 0
  )
  if (version > 1) throw new Error("a newer eido wrote this file")
  if (version === 0)
    db.exec(`
    BEGIN IMMEDIATE;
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
    ) STRICT;
    PRAGMA user_version = 1;
    COMMIT;`)
  chmodSync(options.path, 0o600)

  let sealingKey: Promise<Buffer> | undefined
  const readKey = async (): Promise<Buffer> => {
    let secret = await vault.get(KEY)
    if (secret === undefined) {
      secret = randomBytes(32).toString("hex")
      await vault.set(KEY, secret)
    }
    if (!/^[0-9a-f]{64}$/.test(secret))
      throw new Error("the sealing key is not usable")
    return Buffer.from(secret, "hex")
  }
  // One read at a time, and a failed one is tried again on the next call.
  const key = (): Promise<Buffer> => {
    sealingKey ??= readKey().catch((error: unknown) => {
      sealingKey = undefined
      throw error
    })
    return sealingKey
  }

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
      const sealed = row["sealed"]
      const items =
        sealed instanceof Uint8Array
          ? unseal(sealing, boundTo(letters, savedAt, expiresAt), sealed)
          : undefined
      // A row this Mac's key cannot open can never come back, so it is not kept.
      if (items === undefined) drop(letters, savedAt, now().toISOString())
      else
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
    gone: () =>
      db
        .prepare("SELECT * FROM gone ORDER BY ended_at DESC")
        .all()
        .map((row) => ({
          letters: text(row, "letters"),
          savedAt: text(row, "saved_at"),
          deletedAt: text(row, "ended_at"),
        })),
    async save(request) {
      const sealing = await key()
      const all = readAll(sealing)
      const before = all.find((one) => one.letters === request.letters)
      if (before === undefined) {
        const others = [...all.map((one) => one.letters), ...lettersIn("gone")]
        if (others.some((other) => lettersApart(other, request.letters) < 2))
          throw new CleanStoreError("taken")
        if (all.length >= MAX_SAVED) throw new CleanStoreError("full")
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
