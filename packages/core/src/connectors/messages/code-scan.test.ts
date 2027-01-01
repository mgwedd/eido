import type { DatabaseSync } from "node:sqlite"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, test, vi } from "vitest"
import {
  createConversationStore,
  openConversationIndex,
} from "../../conversation/index"
import type { ConversationStore } from "../../conversation/index"
import { rawTurn } from "../../conversation/conversation.test-support"
import { ledgerFixture } from "../../ledger/ledger.test-support"
import { openIndex } from "../../index/schema"
import { search } from "../../index/search"
import { removeStoredCodes } from "./code-scan"
import { FakeMessages, MIRA_CHAT, own, text } from "./messages.test-support"
import * as rule from "./one-time-code"
import { createMessagesSyncRuntime } from "./runtime"
import { syncMessages } from "./sync"

const AT = "2030-03-01T10:00:00Z"
const CODE = "Your code is 482913"
let entityId: string | null
const entities = { getDefaultEntityId: () => Promise.resolve(entityId) }

let db: DatabaseSync
let mac: FakeMessages
beforeEach(() => {
  db = openIndex(":memory:")
  entityId = null
  mac = new FakeMessages()
  mac.open = [MIRA_CHAT]
})
const sync = () => syncMessages({ db, client: mac.client, entities })
const found = (words: string): number => search(db, { text: words }).length
const answers = (): unknown[] =>
  db
    .prepare("SELECT guid FROM message_answers")
    .all()
    .map((row) => row["guid"])

/** Stores messages the way core did before it looked for codes. */
async function storeUnchecked(
  ...messages: Parameters<FakeMessages["write"]>
): Promise<void> {
  const blind = vi.spyOn(rule, "holdsOneTimeCode").mockReturnValue(false)
  mac.write(...messages)
  await sync()
  blind.mockRestore()
}

/** Runs `work` on a conversation store over a ledger, whose index is a file. */
async function withStore(
  work: (store: ConversationStore, indexPath: string) => Promise<void>
): Promise<void> {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  const dir = mkdtempSync(join(tmpdir(), "eido-turns-"))
  const path = join(dir, "conversation-index.db")
  const index = openConversationIndex(path)
  try {
    await work(createConversationStore({ db, index }), path)
  } finally {
    index.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
/** Stores a digest of every turn of c1 so far. */
const digest = (store: ConversationStore, words: string) =>
  store.putDigest("c1", words, store.fingerprint("c1") ?? "", AT, {
    summary: words,
    coveredTurns: store.getTurns("c1").length,
  })

describe("a code an older reader lets through", () => {
  test("is not stored, and the owner's own still counts as an answer", async () => {
    mac.write(text("in", AT, CODE), own("out", AT, CODE))
    const { ingested } = await sync()
    expect(ingested).toBe(0)
    expect(found("482913")).toBe(0)
    expect(answers()).toEqual(["out"])
  })

  test("an edit that adds one removes the earlier text", async () => {
    mac.write(text("m", AT, "Lunch at the harbour"))
    await sync()
    mac.write(text("m", AT, CODE, { editedAt: AT }))
    await sync()
    expect(found("harbour")).toBe(0)
  })
})

describe("removeStoredCodes", () => {
  test("removes the codes that are stored already, and nothing else", async () => {
    await storeUnchecked(
      text("a", AT, CODE),
      own("b", AT, CODE),
      text("c", AT, "Lunch at the harbour")
    )
    expect(found("482913")).toBe(2)
    expect(await removeStoredCodes(db)).toBe(2)
    expect(found("482913")).toBe(0)
    expect(found("harbour")).toBe(1)
    expect(answers()).toEqual(["b"])
  })

  test("takes the Ask answers that cite one with it, and leaves every other turn", async () => {
    await withStore(async (store, path) => {
      await storeUnchecked(
        text("a", AT, CODE),
        text("c", AT, "Lunch at the harbour")
      )
      await store.appendTurn("c1", rawTurn(1, "What did they send me?"))
      const code = await store.allocateSourceTag("c1", "a")
      const lunch = await store.allocateSourceTag("c1", "c")
      const turns = [
        rawTurn(2, `The code 482913 [${code}].`, { sources: [code] }),
        rawTurn(3, "And where is lunch?"),
        rawTurn(4, `At the harbour [${lunch}].`, { sources: [lunch] }),
      ]
      for (const turn of turns) await store.appendTurn("c1", turn)
      await digest(store, "They got code 482913.")
      // The same tag in another conversation is another source.
      await store.appendTurn("c2", rawTurn(5, "Lunch?"))
      const tag = await store.allocateSourceTag("c2", "c")
      expect(tag).toBe(code)
      await store.appendTurn("c2", rawTurn(6, "Lunch.", { sources: [tag] }))

      expect(await removeStoredCodes(db)).toBe(1)
      store.refreshIndex()
      expect(store.getTurns("c1").map(({ id }) => id)).toEqual([
        "t1",
        "t3",
        "t4",
      ])
      expect(store.getTurns("c2")).toHaveLength(2)
      expect(store.getConversationDigest("c1")).toBeUndefined()
      expect(store.searchConversations("482913")).toEqual([])
      expect(store.searchConversations("lunch")).toHaveLength(3)
      expect(readFileSync(path, "latin1")).not.toContain("482913")
      expect(() =>
        db.exec("DELETE FROM conversation_turns WHERE id = 't4'")
      ).toThrow("immutable")
    })
  })

  test("goes on where it was stopped, and does not look twice", async () => {
    await storeUnchecked(
      ...Array.from({ length: 1200 }, (_, i) =>
        text(`g${i}`, AT, `${CODE} ${i}`)
      )
    )
    db.exec(
      `CREATE TEMP TRIGGER stop BEFORE DELETE ON message_facts
       WHEN (SELECT count(*) FROM message_facts) <= 700
       BEGIN SELECT RAISE(ABORT, 'stopped'); END`
    )
    // The run fails, and what it removed before that is still signalled.
    const signalled = vi.fn()
    await createMessagesSyncRuntime({
      db,
      gate: { getConnectorHealth: () => Promise.resolve([]) },
      client: mac.client,
      entities,
      onBatchCommitted: signalled,
      log: () => undefined,
    })()
    expect(signalled).toHaveBeenCalledOnce()
    db.exec("DROP TRIGGER stop")
    expect(db.prepare("SELECT count(*) AS n FROM message_facts").get()).toEqual(
      { n: 700 }
    )
    const looks = vi.spyOn(rule, "holdsOneTimeCode")
    expect(await removeStoredCodes(db)).toBe(700)
    expect(await removeStoredCodes(db)).toBe(0)
    expect(looks).toHaveBeenCalledTimes(700)
    looks.mockRestore()
  })
})

describe("an Ask answer that cites a text", () => {
  const LUNCH = text("m", AT, "Lunch at the harbour at noon")
  const edited = text("m", AT, "Lunch at the mill", {
    editedAt: "2030-03-01T11:00:00Z",
  })
  const version = (): string =>
    String(
      db
        .prepare("SELECT sha256 FROM document_heads WHERE source_ref = 'm'")
        .get()?.["sha256"]
    )

  test("goes when the text is edited, and one that read the edited text stays", async () => {
    await withStore(async (store) => {
      mac.write(LUNCH)
      await sync()
      await store.appendTurn("c1", rawTurn(1, "Where is lunch?"))
      const tag = await store.allocateSourceTag("c1", "m")
      const cites = { sources: [tag] }
      await store.appendTurn("c1", rawTurn(2, "At the harbour.", cites))
      await digest(store, "Lunch is at the harbour.")

      mac.write(edited)
      await sync()
      store.refreshIndex()
      expect(store.getTurns("c1").map(({ id }) => id)).toEqual(["t1"])
      expect(store.getConversationDigest("c1")).toBeUndefined()
      expect(store.searchConversations("harbour")).toEqual([])

      await store.appendTurn("c1", rawTurn(3, "At the mill.", cites))
      // The same version once more is no edit.
      mac.write(edited)
      await sync()
      expect(store.getTurns("c1").map(({ id }) => id)).toEqual(["t1", "t3"])
    })
  })

  test("is not kept when the text went or changed while it was written", async () => {
    await withStore(async (store) => {
      mac.write(LUNCH)
      await sync()
      await store.appendTurn("c1", rawTurn(1, "Where is lunch?"))
      const tag = await store.allocateSourceTag("c1", "m")
      const cites = { sources: [tag] }
      const read = version()

      mac.write(edited)
      await sync()
      await expect(
        store.appendTurn("c1", rawTurn(2, "At the harbour.", cites), [read])
      ).rejects.toThrow("a cited text was removed")
      await store.appendTurn("c1", rawTurn(3, "At the mill.", cites), [
        version(),
      ])

      mac.open = []
      await sync()
      await expect(
        store.appendTurn("c1", rawTurn(4, "At the mill.", cites))
      ).rejects.toThrow("a cited text was removed")
      expect(store.getTurns("c1").map(({ id }) => id)).toEqual(["t1"])
      expect(store.searchConversations("harbour")).toEqual([])
    })
  })

  test("a digest written from it meanwhile is not kept either", async () => {
    await withStore(async (store) => {
      mac.write(LUNCH)
      await sync()
      await store.appendTurn("c1", rawTurn(1, "Where is lunch?"))
      const sources = [await store.allocateSourceTag("c1", "m")]
      await store.appendTurn("c1", rawTurn(2, "At the harbour.", { sources }))
      const covered = store.fingerprint("c1") ?? ""
      mac.open = []
      await sync()
      store.refreshIndex()
      const words = "Lunch is at the harbour."
      expect(
        await store.putDigest("c1", words, covered, AT, {
          summary: words,
          coveredTurns: 2,
        })
      ).toBeUndefined()
      expect(store.getConversationDigest("c1")).toBeUndefined()
      expect(store.searchConversations("harbour")).toEqual([])
    })
  })
})
