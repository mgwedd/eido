import { afterEach, describe, expect, it } from "vitest"
import { compactConversation } from "./compact"
import {
  contentOf,
  rawTurn,
  storeFixture,
  stubModel,
  summarizingModel,
  words,
} from "./conversation.test-support"
import type { StoreFixture, StubModel } from "./conversation.test-support"
import { runDigestSweep, storedSummary } from "./digest"
import { fingerprintTurns } from "./fingerprint"
import { leaveOutTurns } from "./left-out"
import type { CompactResult, RawTurn } from "./types"

// A long conversation's summary is kept between questions (`storedSummary`): the next question
// uses it with no model call while everything still fits, and folds in only what no longer does.

let fixture: StoreFixture
afterEach(() => {
  fixture.cleanup()
})

// Ten estimated tokens a turn, and room for 100: a summary is due at eleven turns.
const OPTIONS = { thresholdTokens: 100, keepRecentTokens: 40 }
const NOW = new Date("2025-10-20T12:00:00.000Z")

async function say(from: number, to: number): Promise<void> {
  for (let n = from; n <= to; n++)
    await fixture.store.appendTurn(
      "c1",
      rawTurn(n, `${String(n)}:`.padEnd(30, "x"))
    )
}

function ask(
  model: StubModel,
  turns: RawTurn[] = fixture.store.getTurns("c1")
): Promise<CompactResult> {
  return compactConversation(turns, OPTIONS, {
    timezone: "Etc/UTC",
    queue: model.queue,
    stored: storedSummary(fixture.store, "c1", () => NOW),
  })
}

const ids = (result: CompactResult): string[] => result.turns.map((t) => t.id)

const leaveOut = (...turns: string[]): void => {
  leaveOutTurns(fixture.db, turns)
}
const holds = (model: StubModel, text: string): boolean[] =>
  model.requests.map((request) => contentOf(request).includes(text))

describe("a turn left out while the conversation is summed up", () => {
  it("is in no request sent after that, and in no summary", async () => {
    fixture = storeFixture()
    await say(1, 11)
    // Two turns a request, so the summary takes several.
    const model: StubModel = stubModel((request) => {
      if (model.requests.length === 1) leaveOut("t2")
      return JSON.stringify({
        summary: contentOf(request).includes("2:x")
          ? "Said 2"
          : "Said the rest",
      })
    })
    const result = await compactConversation(
      fixture.store.getTurns("c1"),
      { thresholdTokens: 60, keepRecentTokens: 40, summaryChunkTokens: 20 },
      {
        queue: model.queue,
        timezone: "Etc/UTC",
        stored: storedSummary(fixture.store, "c1", () => NOW),
      }
    )
    expect(holds(model, "2:x")).toEqual([true, false, false, false])
    expect(holds(model, "Said 2")).not.toContain(true)
    expect(result.turns.map(({ text }) => text).join("\n")).not.toContain(
      "Said 2"
    )
    expect(result.compacted).toBe(true)
  })

  it("is not in one that waited its turn meanwhile", async () => {
    fixture = storeFixture()
    await say(1, 11)
    const model = summarizingModel("S")
    let release: () => void = () => undefined
    const released = new Promise<void>((resolve) => (release = resolve))
    const busy = model.queue.run("foreground", () => released)
    const asking = ask(model)
    leaveOut("t2")
    release()
    await busy
    await asking
    expect(holds(model, "2:x")).not.toContain(true)
  })

  it("ends an idle digest, which is no failure", async () => {
    fixture = storeFixture()
    for (const n of [1, 2])
      await fixture.store.appendTurn(
        "c1",
        rawTurn(n, `${String(n)} ${words(900)}`)
      )
    const model: StubModel = stubModel(() => {
      leaveOut("t1")
      return JSON.stringify({ summary: "S" })
    })
    const sweep = () =>
      runDigestSweep(fixture.store, {
        queue: model.queue,
        timezone: "Etc/UTC",
        now: () => NOW,
        failures: new Map(),
      })
    expect(await sweep()).toEqual({ built: [], failed: [] })
    expect(model.requests).toHaveLength(1)
    expect(await sweep()).toEqual({ built: ["c1"], failed: [] })
    expect(holds(model, "1 x")).toEqual([true, false])
  })
})

describe("a long conversation's stored summary", () => {
  it("serves the next questions with no model call until the turns no longer fit", async () => {
    fixture = storeFixture()
    await say(1, 11)
    const first = summarizingModel("S1")
    expect(ids(await ask(first))).toEqual([
      "summary:t7",
      "t8",
      "t9",
      "t10",
      "t11",
    ])
    expect(first.requests).toHaveLength(1)

    // The same thread asked again, and with the next question and answer in it.
    const quiet = summarizingModel("never")
    expect((await ask(quiet)).turns[0]?.text).toBe("S1")
    await say(12, 13)
    const later = await ask(quiet)
    expect(ids(later)).toEqual([
      "summary:t7",
      "t8",
      "t9",
      "t10",
      "t11",
      "t12",
      "t13",
    ])
    expect(later).toMatchObject({ compacted: true, replacedTurns: 7 })
    expect(quiet.requests).toEqual([])

    // Past the room: only the turns after the stored summary go to the model, with the summary.
    await say(14, 17)
    const fold = summarizingModel("S2")
    expect(ids(await ask(fold))).toEqual([
      "summary:t13",
      "t14",
      "t15",
      "t16",
      "t17",
    ])
    expect(fold.requests).toHaveLength(1)
    const sent = contentOf(fold.requests[0])
    expect(sent).toContain("S1")
    expect(sent).toContain("13:")
    expect(sent).not.toContain("7:")
    expect(fixture.store.digestStart("c1")).toEqual({
      summary: "S2",
      coveredTurns: 13,
    })
  })

  it("keeps the dates and tags of every covered turn, though the model dropped them", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn(
      "c1",
      rawTurn(1, "Signed on 2030-04-02, see [M4]".padEnd(30), {
        sources: ["M4"],
      })
    )
    await say(2, 11)
    await ask(summarizingModel("S1"))
    const reused = await ask(summarizingModel("never"))
    expect(reused.turns[0]?.text).toContain("2030-04-02")
    expect(reused.turns[0]?.sources).toEqual(["M4"])
    expect(reused.preserved).toEqual({ dates: ["2030-04-02"], tags: ["M4"] })
  })

  it.each([
    [
      "changed",
      (turns: RawTurn[]) =>
        turns.map((t) => (t.id === "t2" ? { ...t, text: words(10) } : t)),
    ],
    ["is gone", (turns: RawTurn[]) => turns.filter((t) => t.id !== "t2")],
  ])("starts over when a covered turn %s", async (_, edit) => {
    fixture = storeFixture()
    await say(1, 12)
    await ask(summarizingModel("S1"))
    const model = summarizingModel("S2")
    const result = await ask(model, edit(fixture.store.getTurns("c1")))
    expect(result.turns[0]?.text).toBe("S2")
    expect(contentOf(model.requests[0])).toContain("1:")
    expect(contentOf(model.requests[0])).not.toContain("S1")
  })

  it("stores nothing when the model fails, and the next question tries again", async () => {
    fixture = storeFixture()
    await say(1, 11)
    const failed = await ask(stubModel(() => "garbage"))
    expect(failed.error?.kind).toBe("model_failed")
    expect(fixture.store.getConversationDigest("c1")).toBeUndefined()
    expect((await ask(summarizingModel("S1"))).turns[0]?.text).toBe("S1")
  })

  it("is finished by the idle job, which folds in the rest", async () => {
    fixture = storeFixture()
    await say(1, 11)
    await ask(summarizingModel("S1"))
    const idle = summarizingModel("all of it")
    const swept = await runDigestSweep(fixture.store, {
      timezone: "Etc/UTC",
      queue: idle.queue,
      failures: new Map(),
      now: () => new Date(fixture.clock.now.getTime() + 61 * 60_000),
    })
    expect(swept.built).toEqual(["c1"])
    expect(contentOf(idle.requests[0])).toContain("8:")
    expect(contentOf(idle.requests[0])).not.toContain("7:")
    expect(fixture.store.digestStart("c1")?.coveredTurns).toBe(11)
  })

  it("uses the idle job's digest of every turn and still keeps the newest word for word", async () => {
    fixture = storeFixture()
    await say(1, 12)
    const turns = fixture.store.getTurns("c1")
    await fixture.store.putDigest(
      "c1",
      "All",
      fingerprintTurns(turns),
      NOW.toISOString(),
      { summary: "All", coveredTurns: 12 }
    )
    const model = summarizingModel("never")
    const result = await ask(model)
    expect(ids(result)).toEqual(["summary:t12", "t9", "t10", "t11", "t12"])
    expect(result.replacedTurns).toBe(8)
    expect(model.requests).toEqual([])
  })

  it("makes a shorter one when that digest leaves no room for the newest turns", async () => {
    fixture = storeFixture()
    await say(1, 12)
    const long = words(70)
    await fixture.store.putDigest(
      "c1",
      long,
      fingerprintTurns(fixture.store.getTurns("c1")),
      NOW.toISOString(),
      { summary: long, coveredTurns: 12 }
    )
    const model = summarizingModel("S")
    const result = await ask(model)
    expect(ids(result)).toEqual(["summary:t8", "t9", "t10", "t11", "t12"])
    expect(contentOf(model.requests[0])).toContain("1:")
    expect(fixture.store.digestStart("c1")?.coveredTurns).toBe(8)
  })
})
