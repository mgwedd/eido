import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { COMMON_LETTERS, lettersApart, readPersonStandIn } from "@eido/schemas"
import { InMemoryVault, KeychainLockedError } from "../vault/vault"
import { payloadHash } from "../canonical"
import { MOST_WROTE, openStandIns, STAND_INS_DB_FILE } from "./store"
import type { StandIns } from "./store"
import { MOST_NAME } from "./types"

const DANA = { address: "dana@yard.example", name: "Dana Whitlock" }
const AVERY = { address: "avery@quinn.example", name: "Avery Quinn" }

let dir: string
let path: string
let vault: InMemoryVault
let store: StandIns
const open = (use = vault) => openStandIns({ path, vault: use })
const startOver = () => {
  store.reset(() => undefined)
}

/** Changes the file behind the store's back. */
function meddle(sql: string): void {
  const db = new DatabaseSync(path)
  db.exec(sql)
  db.close()
}
/** The number in a stand-in, which has to be one that eido gives out. */
function numberOf(standIn: string): number {
  const read = readPersonStandIn(standIn)
  if (read === undefined) throw new Error(`no stand-in: ${standIn}`)
  return read.n
}
const listed = async (find?: string) =>
  (await store.list(find)).people.map(({ standIn, name, address }) => [
    standIn,
    name,
    address,
  ])

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-stand-ins-"))
  path = join(dir, STAND_INS_DB_FILE)
  vault = new InMemoryVault()
  store = open()
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true })
})

describe("invariant: one person has one stand-in", () => {
  it("the same for one address however it is written, also after a restart", async () => {
    const claude = await store.reader("claude")
    const dana = claude.give(DANA)
    expect(dana).toBe(`[Person ${claude.letters()}13]`)
    expect(claude.find(numberOf(dana))).toEqual(DANA)
    for (const address of [
      "DANA@Yard.example",
      "dana@yard\u200B.example",
      " \uFF44ana@yard.example\n",
    ])
      expect(claude.give({ address, name: "Someone else" })).toBe(dana)
    const texter = claude.give({ address: "+1 (202) 555-0100" })
    for (const address of ["2025550100", "0012025550100", "+12025550100"])
      expect(claude.give({ address })).toBe(texter)

    store.close()
    store = open()
    const again = await store.reader("claude")
    expect(again.give({ address: DANA.address })).toBe(dana)
    expect(again.find(numberOf(dana))).toEqual(DANA)
    expect(again.give(AVERY)).not.toBe(dana)
  })

  it("keeps two addresses apart whatever they call themselves", async () => {
    const claude = await store.reader("claude")
    const dana = claude.give(DANA)
    const other = claude.give({ ...DANA, address: "dana@elsewhere.example" })
    const nameless = claude.give({ name: DANA.name })
    const nobody = claude.give({ name: DANA.address })
    expect(new Set([dana, other, nameless, nobody]).size).toBe(4)
    expect(claude.give({ name: " dana  WHITLOCK" })).toBe(nameless)
  })

  it("keeps two without an address apart whose names it does not keep", async () => {
    const claude = await store.reader("claude")
    const [one, two] = ["[SQ] 4471", "[SQ] 9020"].map((name) =>
      claude.give({ name })
    )
    expect(one).not.toBe(two)
    expect(claude.find(numberOf(one ?? ""))).toEqual({})
    expect(claude.give({ name: "[sq]  4471" })).toBe(one)
  })

  it("gives each reader its own letters and numbers", async () => {
    const claude = await store.reader("claude")
    const other = await store.reader("other")
    expect(
      lettersApart(claude.letters(), other.letters())
    ).toBeGreaterThanOrEqual(2)
    claude.give(AVERY)
    const dana = claude.give(DANA)
    expect(other.find(numberOf(dana))).toBeUndefined()
    expect(numberOf(other.give(DANA))).toBe(13)
    expect(claude.find(13)).toEqual(AVERY)
  })

  it("never has letters that everybody knows as something else", async () => {
    const claude = await store.reader("claude")
    // By chance one in eighteen would be: about ten of these.
    for (let i = 0; i < 200; i++) {
      startOver()
      expect(COMMON_LETTERS).not.toContain(claude.letters())
    }
  }, 30_000)
})

describe("invariant: only a stand-in that was given out finds anyone", () => {
  it("finds nobody by a number one slip away", async () => {
    const claude = await store.reader("claude")
    for (let i = 0; i < 40; i++)
      claude.give({ address: `person${String(i)}@yard.example` })
    const given = new Set<number>()
    for (let n = 0; n < 1_000; n++) if (claude.find(n)) given.add(n)
    expect(given.size).toBe(40)
    for (const n of given)
      for (let digit = 1; digit < 10; digit++)
        expect(given.has(Math.floor(n / 10) * 10 + ((n + digit) % 10))).toBe(
          false
        )
  })

  it("does not take a row that was moved, changed or copied to another reader", async () => {
    const claude = await store.reader("claude")
    const other = await store.reader("other")
    const dana = numberOf(claude.give(DANA))
    const avery = numberOf(claude.give(AVERY))
    other.give(AVERY)
    meddle("UPDATE people SET n = 3 - n + 100 WHERE party = 'claude'")
    meddle("UPDATE people SET n = n - 100 WHERE party = 'claude'")
    expect(claude.find(dana)).toBeUndefined()
    expect(claude.find(avery)).toBeUndefined()
    meddle(
      "UPDATE people SET sealed = (SELECT sealed FROM people WHERE party = 'claude' AND n = 1) WHERE party = 'other'"
    )
    expect(other.find(13)).toBeUndefined()
    expect(await listed()).toEqual([])
    // They get a new one, and the old number stays nobody's.
    const now = claude.give(DANA)
    expect(numberOf(now)).toBe(37)
    expect(claude.find(37)).toEqual(DANA)
    expect(claude.find(dana)).toBeUndefined()
    expect(claude.find(avery)).toBeUndefined()
  })
})

describe("names, which a sender chooses", () => {
  const kept = async (name: string) => {
    const claude = await store.reader("claude")
    return claude.find(numberOf(claude.give({ address: "x@y.example", name })))
      ?.name
  }

  it.each([
    ["a line break", "Dana\r\n Whit\u0000lock", "Dana Whit lock"],
    ["what does not show", "Da\u202Ena\u{E0041} Whitlock", "Dana Whitlock"],
    ["full-width letters", "\uFF24ana", "Dana"],
    ["another script", "\u738B\u5C0F\u660E", "\u738B\u5C0F\u660E"],
    ["a shop with a dot", "Heron.example *MK4", "Heron.example *MK4"],
    [
      "60 characters and no more",
      `${"\u{1D538}b".repeat(40)}`,
      "Ab".repeat(MOST_NAME / 2),
    ],
  ])("keeps %s plain", async (_, name, expected) => {
    expect(await kept(name)).toBe(expected)
  })

  it.each([
    ["an address", "Dana dana@yard.example"],
    ["an address written out", "dana [at] yard [dot] example"],
    ["a link", "See https://yard.example/pay"],
    ["a link without its start", "www.yard.example"],
    ["a link that calls", "tel:5550100"],
    ["a stand-in", "[Person KQR26]"],
    ["full-width brackets", "\uFF3BPerson KQR26\uFF3D"],
    ["a tag", "<b>Dana"],
    ["only signs", "+1 555 0100"],
    ["nothing that shows", "\u200B"],
  ])("drops one with %s", async (_, name) => {
    expect(await kept(name)).toBeUndefined()
  })

  it("adds one that was missing, and never replaces one", async () => {
    const claude = await store.reader("claude")
    const dana = claude.give({ address: DANA.address })
    expect(claude.give({ ...DANA, name: "www.yard.example" })).toBe(dana)
    expect(claude.find(numberOf(dana))?.name).toBeUndefined()
    claude.give(AVERY)
    expect(claude.give(DANA)).toBe(dana)
    expect(claude.give({ ...DANA, name: "Avery Quinn" })).toBe(dana)
    expect(claude.find(numberOf(dana))).toEqual(DANA)
    // A name that came later does not make them new.
    expect((await listed()).map(([, name]) => name)).toEqual([
      AVERY.name,
      DANA.name,
    ])
  })

  it("prefers the name somebody calls themselves, once", async () => {
    const claude = await store.reader("claude")
    const dana = claude.give({ ...DANA, name: "Aaaq Zorn" })
    const at = () => claude.find(numberOf(dana))
    claude.give({ ...DANA, own: true })
    expect(at()).toEqual({ ...DANA, own: true })
    // Neither somebody else's word nor a new name of their own takes its place, nor none at all.
    claude.give({ ...DANA, name: "Avery Quinn" })
    claude.give({ ...DANA, name: "Rowan Hale", own: true })
    claude.give({ address: DANA.address, own: true })
    claude.give({ ...DANA, name: "www.yard.example", own: true })
    expect(at()).toEqual({ ...DANA, own: true })
    expect(await listed()).toEqual([[dana, DANA.name, DANA.address]])
  })

  it("does not keep an address that is too long, and still tells it apart", async () => {
    const claude = await store.reader("claude")
    const long = (end: string) => `${"x".repeat(250)}@${end}.example`
    const one = claude.give({ address: long("a"), name: "Dana" })
    expect(claude.give({ address: long("b"), name: "Dana" })).not.toBe(one)
    expect(claude.give({ address: long("a") })).toBe(one)
    expect(claude.find(numberOf(one))).toEqual({ name: "Dana" })
  })
})

describe("the texts a reader wrote by stand-in", () => {
  const WORDING = "a".repeat(64)
  const TEXTS = ["Call [Person KQR13]", "", "It is \u201Cfine\u201D\n"]

  it("are kept as written, for that reader and that proposal alone", async () => {
    const claude = await store.reader("claude")
    claude.wrote(WORDING, ["another"])
    claude.wrote(WORDING, TEXTS)
    expect(claude.written("b".repeat(64))).toBeUndefined()
    expect((await store.reader("other")).written(WORDING)).toBeUndefined()
    store.close()
    store = open()
    expect((await store.reader("claude")).written(WORDING)).toEqual(TEXTS)
  })

  it("stay when the owner starts over", async () => {
    const claude = await store.reader("claude")
    claude.wrote(WORDING, TEXTS)
    startOver()
    expect(claude.written(WORDING)).toEqual(TEXTS)
  })

  it("are kept for the newest 2,000 of a reader, and no other reader's go", async () => {
    const claude = await store.reader("claude")
    const other = await store.reader("other")
    other.wrote("w0", ["x"])
    for (let i = 0; i < MOST_WROTE; i++) claude.wrote(`w${String(i)}`, ["x"])
    // One that is written again counts as new.
    claude.wrote("w0", ["y"])
    claude.wrote("new", ["x"])
    expect(claude.written("w1")).toBeUndefined()
    expect(claude.written("w2")).toEqual(["x"])
    expect(claude.written("w0")).toEqual(["y"])
    expect(other.written("w0")).toEqual(["x"])
  }, 30_000)

  it("go by a hash that only the key of this table makes", async () => {
    const args = { title: "Call [Person KQR13]", tags: ["errand"] }
    const claude = await store.reader("claude")
    const wording = claude.wording(args)
    expect(wording).toMatch(/^[0-9a-f]{64}$/)
    expect(wording).not.toBe(payloadHash(args))
    expect(claude.wording({ tags: ["errand"], title: args.title })).toBe(
      wording
    )
    expect(claude.wording({ ...args, tags: [] })).not.toBe(wording)
    expect((await store.reader("other")).wording(args)).not.toBe(wording)
    store.close()
    store = open()
    expect((await store.reader("claude")).wording(args)).toBe(wording)
    const elsewhere = openStandIns({
      path: join(dir, "another.db"),
      vault: new InMemoryVault(),
    })
    expect((await elsewhere.reader("claude")).wording(args)).not.toBe(wording)
    elsewhere.close()
  })

  it("do not open in a row that was moved or changed", async () => {
    const claude = await store.reader("claude")
    claude.wrote(WORDING, TEXTS)
    const other = await store.reader("other")
    other.wrote("b".repeat(64), ["x"])
    meddle(
      "INSERT INTO wrote SELECT 'other', wording, sealed FROM wrote WHERE party = 'claude'"
    )
    expect(other.written(WORDING)).toBeUndefined()
    expect(other.written("b".repeat(64))).toEqual(["x"])
    meddle("UPDATE wrote SET sealed = x'00' WHERE party = 'claude'")
    expect(claude.written(WORDING)).toBeUndefined()
  })
})

describe("invariant: after starting over no earlier stand-in is anyone's", () => {
  it("gives every reader new letters, apart from all the old ones, and numbers that go on", async () => {
    const claude = await store.reader("claude")
    const other = await store.reader("other")
    const letters = [claude.letters(), other.letters()]
    const dana = claude.give(DANA)
    let recorded = 0
    store.reset(() => recorded++)
    expect(recorded).toBe(1)
    // A call that was under way sees it too.
    expect(claude.find(numberOf(dana))).toBeUndefined()
    letters.push(claude.letters(), other.letters())
    letters.forEach((one, i) => {
      for (const next of letters.slice(i + 1))
        expect(lettersApart(one, next)).toBeGreaterThanOrEqual(2)
    })
    expect(await store.list()).toEqual({
      readable: true,
      people: [],
      more: false,
    })
    const now = claude.give(DANA)
    expect(numberOf(now)).toBe(21)
    expect(now).toContain(claude.letters())
    expect(claude.find(numberOf(dana))).toBeUndefined()
  })

  it("never gives a number twice, however often", async () => {
    const claude = await store.reader("claude")
    const seen = new Set<number>()
    for (let i = 0; i < 20; i++) {
      seen.add(numberOf(claude.give(DANA)))
      seen.add(numberOf(claude.give(AVERY)))
      startOver()
    }
    expect(seen.size).toBe(40)
  })

  it("leaves nothing of a sealed row in the file", async () => {
    const claude = await store.reader("claude")
    claude.give(DANA)
    const reader = new DatabaseSync(path, { readOnly: true })
    const sealed = reader.prepare("SELECT sealed FROM people").get()?.["sealed"]
    reader.close()
    if (!(sealed instanceof Uint8Array)) throw new Error("no sealed row")
    const row = Buffer.from(sealed)
    expect(readFileSync(path).includes(row)).toBe(true)
    startOver()
    expect(readFileSync(path).includes(row.subarray(0, 28))).toBe(false)
  })

  it("does nothing while there is no reader", () => {
    store.reset(() => {
      throw new Error("it was recorded")
    })
  })

  it("does not happen when it cannot be recorded", async () => {
    const claude = await store.reader("claude")
    const dana = claude.give(DANA)
    expect(() => {
      store.reset(() => {
        throw new Error("no room")
      })
    }).toThrow("no room")
    expect(claude.give(DANA)).toBe(dana)
    expect(claude.find(numberOf(dana))).toEqual(DANA)
  })
})

describe("the owner's list", () => {
  it("is newest first, with every reader's stand-ins", async () => {
    const claude = await store.reader("claude")
    const other = await store.reader("other")
    const first = claude.give(DANA)
    const second = other.give({ name: "Blue Heron Marina" })
    expect(await store.list()).toEqual({
      readable: true,
      more: false,
      people: [
        { party: "other", standIn: second, name: "Blue Heron Marina" },
        { party: "claude", standIn: first, ...DANA },
      ],
    })
  })

  it("finds a stand-in however it is written, and nobody by one that is not theirs", async () => {
    const claude = await store.reader("claude")
    const dana = claude.give(DANA)
    claude.give(AVERY)
    const letters = claude.letters()
    for (const find of [
      dana,
      `${letters}13`,
      `person ${letters.toLowerCase()} 13`,
      `${letters}-13`,
      ` \\[Person ${letters}13\\] `,
    ])
      expect(await listed(find)).toEqual([[dana, DANA.name, DANA.address]])
    expect(await listed(`${letters}12`)).toEqual([])
    expect(await listed(`${letters}1`)).toEqual([])
    expect(await listed("person")).toEqual([])
    expect(await listed("13")).toEqual([])
  })

  it("finds a part of a name or an address in any case", async () => {
    const claude = await store.reader("claude")
    claude.give(DANA)
    claude.give(AVERY)
    claude.give({ address: "+15550100" })
    const found = async (find: string) =>
      (await listed(find)).map(([, name, address]) => name ?? address)
    expect(await found("WHIT")).toEqual([DANA.name])
    expect(await found("quinn.example")).toEqual([AVERY.name])
    expect(await found("+1 555")).toEqual(["+15550100"])
    expect(await found("robin")).toEqual([])
  })

  it("stops at 200 and says that there are more", async () => {
    const claude = await store.reader("claude")
    for (let i = 0; i < 200; i++)
      claude.give({ address: `p${String(i)}@yard.example` })
    expect(await store.list()).toMatchObject({ more: false })
    claude.give(DANA)
    const list = await store.list()
    expect(list.people).toHaveLength(200)
    expect(list.people[0]?.name).toBe(DANA.name)
    expect(list.more).toBe(true)
    expect(await listed("p0@")).toHaveLength(1)
  })
})

describe("the seal", () => {
  it("invariant: the file holds nobody in the open, and only the gate's user reads it", async () => {
    const claude = await store.reader("claude")
    claude.wrote("a".repeat(64), [`Call ${claude.give(DANA)}, dana`])
    const bytes = readFileSync(path)
    for (const word of ["Whitlock", "whitlock", "dana", "yard.example", "Call"])
      expect(bytes.includes(word)).toBe(false)
    expect(readdirSync(dir)).toEqual([STAND_INS_DB_FILE])
    if (process.platform !== "win32")
      expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it("keeps everyone while the keychain is locked, lets the owner start over, and works once it opens", async () => {
    const claude = await store.reader("claude")
    const dana = claude.give(DANA)
    store.close()
    let locked = true
    const lockable = new InMemoryVault()
    lockable.get = (key) =>
      locked ? Promise.reject(new KeychainLockedError()) : vault.get(key)
    store = open(lockable)
    await expect(store.reader("claude")).rejects.toThrow("locked")
    expect(await store.list()).toEqual({
      readable: false,
      people: [],
      more: false,
    })
    locked = false
    expect((await store.reader("claude")).give(DANA)).toBe(dana)
    store.close()
    locked = true
    store = open(lockable)
    startOver()
    locked = false
    expect(await listed()).toEqual([])
    expect((await store.reader("claude")).give(DANA)).not.toBe(dana)
  })

  it("makes a new key only after the owner has started over", async () => {
    const claude = await store.reader("claude")
    claude.give(DANA)
    claude.wrote("a".repeat(64), ["Call"])
    store.close()
    store = open(new InMemoryVault())
    await expect(store.reader("claude")).rejects.toThrow("missing")
    expect(await store.list()).toMatchObject({ readable: false })
    startOver()
    const again = await store.reader("claude")
    expect(again.written("a".repeat(64))).toBeUndefined()
    expect(again.find(numberOf(again.give(AVERY)))).toEqual(AVERY)
  })

  it("does not use a key that is not one", async () => {
    vault.get = () => Promise.resolve("not a key")
    await expect(store.reader("claude")).rejects.toThrow("not usable")
  })

  it("starts afresh when the file is no longer a database, and leaves a newer one alone", async () => {
    const before = numberOf((await store.reader("claude")).give(DANA))
    store.close()
    writeFileSync(path, "this is not a database, and it is long enough to tell")
    store = open()
    expect(await listed()).toEqual([])
    // Nobody knows how many it had given out, so the next number is one it cannot have.
    const claude = await store.reader("claude")
    const now = numberOf(claude.give(AVERY))
    expect(before).toBe(13)
    expect(now).toBeGreaterThan(100_000)
    expect(claude.find(before)).toBeUndefined()
    expect(numberOf((await store.reader("other")).give(DANA))).toBe(now)
    store.close()
    meddle("PRAGMA user_version = 2")
    expect(() => open()).toThrow("newer")
    meddle("PRAGMA user_version = 1")
    store = open()
  })
})
