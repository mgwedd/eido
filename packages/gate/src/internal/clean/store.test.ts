import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { GateCleanItem } from "@eido/schemas"
import { InMemoryVault, KeychainLockedError } from "../vault/vault"
import { CLEAN_DB_FILE, GONE_DAYS, MAX_SAVED, openCleanStore } from "./store"
import type { CleanStore } from "./store"

const DAY = 86_400_000
const DANA: GateCleanItem = { n: 1, type: "Person", value: "Dana Whitlock" }
const OWED: GateCleanItem = { n: 2, type: "Amount", value: "$1,850" }

let dir: string
let path: string
let vault: InMemoryVault
let time: number
let store: CleanStore
const open = (use = vault) =>
  openCleanStore({ path, vault: use, now: () => new Date(time) })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-clean-"))
  path = join(dir, CLEAN_DB_FILE)
  vault = new InMemoryVault()
  time = Date.parse("2026-12-24T15:00:00.000Z")
  store = open()
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true })
})

describe("the saved way back", () => {
  it("comes back after a restart, newest first", async () => {
    await store.save({ letters: "WXV", days: 7, items: [DANA, OWED] })
    time += 1000
    await store.save({ letters: "KBN", days: 1, items: [OWED] })
    store.close()
    store = open()
    expect(await store.saved()).toEqual([
      {
        letters: "KBN",
        savedAt: "2026-12-24T15:00:01.000Z",
        expiresAt: "2026-12-25T15:00:01.000Z",
        count: 1,
        preview: ["$1,850"],
        items: [OWED],
      },
      {
        letters: "WXV",
        savedAt: "2026-12-24T15:00:00.000Z",
        expiresAt: "2026-12-31T15:00:00.000Z",
        count: 2,
        preview: ["Dana Whitlock", "$1,850"],
        items: [DANA, OWED],
      },
    ])
  })

  it("holds no detail in the open, and only the owner of the file reads it", async () => {
    await store.save({ letters: "WXV", days: 7, items: [DANA] })
    expect(readFileSync(path).includes("Whitlock")).toBe(false)
    if (process.platform !== "win32")
      expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it("adds to a text saved again, and refuses a number that means something else", async () => {
    await store.save({ letters: "WXV", days: 1, items: [DANA] })
    await store.save({ letters: "WXV", days: 30, items: [OWED, DANA] })
    const [saved] = await store.saved()
    expect(saved?.items).toEqual([DANA, OWED])
    expect(saved?.expiresAt).toBe("2027-01-23T15:00:00.000Z")
    await expect(
      store.save({
        letters: "WXV",
        days: 1,
        items: [{ ...DANA, value: "Robin Vale" }],
      })
    ).rejects.toMatchObject({ code: "taken" })
  })

  it("refuses letters one slip away from a saved or a deleted text", async () => {
    await store.save({ letters: "WXV", days: 1, items: [DANA] })
    const near = { letters: "WXT", days: 1, items: [DANA] } as const
    await expect(store.save({ ...near, items: [DANA] })).rejects.toMatchObject({
      code: "taken",
    })
    store.remove("WXV")
    await expect(store.save({ ...near, items: [DANA] })).rejects.toMatchObject({
      code: "taken",
    })
  })

  it("lets only one of two saves at once have the same letters", async () => {
    const results = await Promise.allSettled([
      store.save({ letters: "WXV", days: 1, items: [DANA] }),
      store.save({
        letters: "WXV",
        days: 1,
        items: [{ ...DANA, value: "Robin Vale" }],
      }),
    ])
    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
    ])
  })
})

describe("deleting", () => {
  it("removes a text at once and keeps its letters and two dates", async () => {
    await store.save({ letters: "WXV", days: 7, items: [DANA] })
    time += DAY
    expect(store.remove("WXV")).toBe(true)
    expect(store.remove("WXV")).toBe(false)
    expect(await store.saved()).toEqual([])
    expect(store.gone()).toEqual([
      {
        letters: "WXV",
        savedAt: "2026-12-24T15:00:00.000Z",
        deletedAt: "2026-12-25T15:00:00.000Z",
      },
    ])
  })

  it("leaves nothing of the sealed row in the file", async () => {
    await store.save({ letters: "WXV", days: 7, items: [DANA] })
    const reader = new DatabaseSync(path, { readOnly: true })
    const sealed = reader.prepare("SELECT sealed FROM saved").get()?.["sealed"]
    reader.close()
    if (!(sealed instanceof Uint8Array)) throw new Error("no sealed row")
    const row = Buffer.from(sealed)
    expect(readFileSync(path).includes(row)).toBe(true)
    store.remove("WXV")
    expect(readFileSync(path).includes(row.subarray(0, 28))).toBe(false)
  })

  it("happens by itself on the day, and forgets even the letters later", async () => {
    await store.save({ letters: "WXV", days: 1, items: [DANA] })
    time += DAY - 1
    store.sweep()
    expect(await store.saved()).toHaveLength(1)
    time += 1
    store.sweep()
    expect(await store.saved()).toEqual([])
    expect(store.gone()).toMatchObject([
      { letters: "WXV", deletedAt: "2026-12-25T15:00:00.000Z" },
    ])
    time += GONE_DAYS * DAY + 1
    store.sweep()
    expect(store.gone()).toEqual([])
  })
})

describe("opening the file", () => {
  it("deletes what ran out while the gate was off", async () => {
    await store.save({ letters: "WXV", days: 1, items: [DANA] })
    store.close()
    time += DAY
    store = open()
    const reader = new DatabaseSync(path, { readOnly: true })
    expect(reader.prepare("SELECT count(*) AS n FROM saved").get()).toEqual({
      n: 0,
    })
    reader.close()
  })

  it("starts over when the file is no longer a database", async () => {
    store.close()
    writeFileSync(path, "this is not a database, and it is long enough to tell")
    store = open()
    expect(await store.saved()).toEqual([])
  })

  it.each([2, 3, 4])("starts over when page %i is damaged", async (page) => {
    await store.save({ letters: "WXV", days: 1, items: [DANA] })
    store.close()
    const bytes = readFileSync(path)
    bytes.fill(0xa5, (page - 1) * 4096, page * 4096)
    writeFileSync(path, bytes)
    store = open()
    await store.save({ letters: "KBN", days: 1, items: [OWED] })
    expect(await store.saved()).toMatchObject([{ letters: "KBN" }])
  })

  it("keeps the deleted list when a text holds every free letter code", async () => {
    await store.save({ letters: "WXV", days: 1, items: [DANA] })
    store.remove("WXV")
    const all = "BCDFGHJKMNPQRSTVWXZ"
    const codes = [...all].flatMap((a) =>
      [...all].flatMap((b) => [...all].map((c) => a + b + c))
    )
    expect(store.letters(codes.join(" "))).toMatch(/^[A-Z]{3}$/)
    expect(store.gone()).toMatchObject([{ letters: "WXV" }])
  })

  it("writes nothing into a file from a newer eido", () => {
    store.close()
    const newer = new DatabaseSync(path)
    newer.exec("PRAGMA journal_mode = WAL")
    newer.exec("PRAGMA user_version = 2")
    newer.close()
    const before = readFileSync(path)
    expect(() => open()).toThrow("newer")
    expect(readFileSync(path).equals(before)).toBe(true)
    const again = new DatabaseSync(path)
    again.exec("PRAGMA user_version = 1")
    again.close()
    store = open()
  })
})

describe("the seal", () => {
  it("keeps every text while its key is missing, and still lets one be deleted", async () => {
    await store.save({ letters: "WXV", days: 7, items: [DANA] })
    await store.save({ letters: "KBN", days: 7, items: [OWED] })
    store.close()
    const empty = new InMemoryVault()
    store = open(empty)
    await expect(store.saved()).rejects.toThrow("missing")
    expect(await store.shares()).toMatchObject([
      { letters: "KBN", count: 0, preview: [] },
      { letters: "WXV", count: 0, preview: [] },
    ])
    expect(store.remove("KBN")).toBe(true)
    store.close()
    store = open()
    expect(await store.saved()).toMatchObject([
      { letters: "WXV", items: [DANA] },
    ])
  })

  it("makes a new key only once the old texts have run out", async () => {
    await store.save({ letters: "WXV", days: 1, items: [DANA] })
    store.close()
    store = open(new InMemoryVault())
    const again = { letters: "KBN", days: 1, items: [OWED] } as const
    await expect(store.save({ ...again, items: [OWED] })).rejects.toThrow()
    time += DAY
    store.sweep()
    await store.save({ ...again, items: [OWED] })
    expect(await store.saved()).toMatchObject([{ letters: "KBN" }])
  })

  it("does not open a row whose dates were changed", async () => {
    await store.save({ letters: "WXV", days: 1, items: [DANA] })
    const writer = new DatabaseSync(path)
    writer.exec("UPDATE saved SET expires_at = '2030-01-01T00:00:00.000Z'")
    writer.close()
    expect(await store.saved()).toEqual([])
  })

  it("keeps every text while the keychain is locked, and works once it opens", async () => {
    await store.save({ letters: "WXV", days: 7, items: [DANA] })
    store.close()
    let locked = true
    const lockable = new InMemoryVault()
    lockable.get = (key) =>
      locked ? Promise.reject(new KeychainLockedError()) : vault.get(key)
    store = open(lockable)
    await expect(store.saved()).rejects.toThrow("locked")
    locked = false
    expect(await store.saved()).toMatchObject([{ items: [DANA] }])
  })
})

describe("letters", () => {
  it("stay two apart up to the most texts it keeps, then it says it is full", async () => {
    for (let i = 0; i < MAX_SAVED; i++)
      await store.save({
        letters: store.letters("about a boat"),
        days: 7,
        items: [DANA],
      })
    expect(await store.saved()).toHaveLength(MAX_SAVED)
    await expect(
      store.save({ letters: store.letters(""), days: 7, items: [DANA] })
    ).rejects.toMatchObject({ code: "full" })
  }, 30_000)

  it("take the oldest deleted text's place when none are left", () => {
    const all = [..."BCDFGHJKMNPQRSTVWXZ"]
    const writer = new DatabaseSync(path)
    const insert = writer.prepare(
      "INSERT INTO gone VALUES (?, '2026-12-01T00:00:00.000Z', ?)"
    )
    writer.exec("BEGIN")
    // One text for every first two letters: nothing else is two letters away from all of them.
    all.forEach((a, i) => {
      all.forEach((b, j) => {
        insert.run(
          a + b + (all[(i + j) % all.length] ?? ""),
          `2026-12-${i + j === 0 ? "02" : "03"}T00:00:00.000Z`
        )
      })
    })
    writer.exec("COMMIT")
    writer.close()
    expect(store.letters("")).toBe("BBB")
    expect(store.gone()).toHaveLength(all.length ** 2 - 1)
  })
})
