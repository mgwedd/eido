import type { DatabaseSync } from "node:sqlite"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { openIndex } from "../../index/schema"
import { search } from "../../index/search"
import { removeStoredCodes } from "./code-scan"
import { FakeMessages, MIRA_CHAT, own, text } from "./messages.test-support"
import * as rule from "./one-time-code"
import { syncMessages } from "./sync"

const AT = "2030-03-01T10:00:00Z"
const CODE = "Your code is 482913"
const entities = { getDefaultEntityId: () => Promise.resolve(null) }

let db: DatabaseSync
let mac: FakeMessages
beforeEach(() => {
  db = openIndex(":memory:")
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
    await expect(removeStoredCodes(db)).rejects.toThrow("stopped")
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
