import { afterEach, describe, expect, test, vi } from "vitest"
import {
  actorWords,
  chainBrokenMessage,
  entryConnector,
  entryTitle,
  formatAction,
  formatDayTime,
  groupByDay,
  intentHref,
  intentIdOf,
  latestDeeds,
  loadAudit,
  loadChain,
  loadHistory,
  mergePage,
  mergeRefresh,
  nextCursor,
  rowKind,
} from "../lib/activity"
import { canAccess } from "../lib/auth/access"
import {
  INTENT_ID,
  autoRow,
  chainBroken,
  chainOk,
  entry,
  history,
  intentRow,
  olderDayRow,
  rows,
} from "./fixtures/activity"

afterEach(() => vi.unstubAllGlobals())
const signal = () => new AbortController().signal
const stub = (impl: () => Promise<Response>) => {
  const fetchMock = vi.fn<typeof fetch>(impl)
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

describe("row view-model", () => {
  test("only UUID targets are intents", () => {
    expect(intentIdOf(intentRow)).toBe(INTENT_ID)
    expect(intentIdOf(autoRow)).toBeNull()
    expect(intentHref(INTENT_ID)).toBe(`/?open=done&intent=${INTENT_ID}`)
  })

  test.each([
    ["alert.hash_mismatch", "alert"],
    ["policy.rejected", "refused"],
    ["intent.request_refused.invalid", "refused"],
    ["email.markRead", "normal"],
    ["intent.transition", "normal"],
    ["audit.access.document_open", "normal"],
    ["audit.access.inference_use", "normal"],
    ["intent.email_rule.known_address", "normal"],
  ])("%s is %s", (action, kind) => expect(rowKind(action)).toBe(kind))

  test("formatAction says what a gate action means, and reads out one it does not know", () => {
    expect(formatAction("audit.access.document_open")).toBe("Viewed document")
    expect(formatAction("things.read.lists")).toBe("Read Things lists")
    expect(formatAction("undo.refused.item_changed")).toBe(
      "Not undone: the item changed in Things since eido changed it"
    )
    expect(formatAction("intent.email_rule.known_address")).toBe(
      "An email from Claude was let go without asking: you have approved email to this address before"
    )
    expect(formatAction("some_new.thing_done")).toBe("Some new thing done")
  })

  test.each([
    ["routines.changed", "You changed your routines", "normal"],
    ["routine.proposed", "A routine suggested a change", "normal"],
    [
      "routine.refused.rules",
      "A step of a routine did not run: your rules do not let it be done",
      "refused",
    ],
    ["routine.suggested", "Claude suggested a routine", "normal"],
    [
      "routine.suggestion_declined",
      "You turned down a routine Claude suggested",
      "normal",
    ],
  ])("%s reads in plain words", (action, words, kind) => {
    expect(formatAction(action)).toBe(words)
    expect(rowKind(action)).toBe(kind)
  })

  test("entryTitle prefers the gate's sentence to the action's label", () => {
    const row = entry(5, { action: "execute" })
    expect(entryTitle(row)).toBe("Did what was approved or allowed")
    expect(entryTitle({ ...row, description: "Sent an email" })).toBe(
      "Sent an email"
    )
  })

  test("entryConnector names the connector only where the words leave it out", () => {
    const of = (action: string, target: string) =>
      entryConnector(entry(5, { action, target }))
    expect(of("connector.disabled_auth_failed", "gmail")).toBe("Gmail")
    expect(of("egress_allowed.failed.503", "simplefin")).toBe("Bank")
    expect(of("things.read.lists", "things")).toBeNull()
    expect(of("execute", INTENT_ID)).toBeNull()
  })

  test("invariant: an AI outside eido asked, or refused, for the owner's question is never something eido did on its own", () => {
    for (const displayActor of ["you", "auto", "gate"] as const) {
      const asked = entry(5, {
        action: "inference.remote",
        displayActor,
        description: "Did not ask an outside AI",
      })
      expect(actorWords(asked)).toBe("for your question")
      expect(latestDeeds([asked], "auto")).toEqual([])
      expect(latestDeeds([asked], "you")).toEqual([asked])
    }
    expect(actorWords(entry(6, { displayActor: "auto" }))).toBe(
      "eido on its own"
    )
  })

  test("entryConnector names the model outside eido that was asked", () => {
    const asked = (target: string) =>
      entryConnector(entry(5, { action: "inference.remote", target }))
    expect(asked("anthropic")).toBe("Anthropic")
    expect(asked("apple")).toBe("Apple’s model")
    // Rows from before the rules hold the kind of work, which is nobody's name.
    expect(asked("ask.plan")).toBeNull()
    expect(asked("claude")).toBeNull()
  })

  test("formatDayTime says the day in words when it is near, and the year when it is another", () => {
    const now = new Date(2026, 9, 18, 12, 0)
    const at = (...parts: [number, number, number, number, number]) =>
      formatDayTime(new Date(...parts).toISOString(), now)
    expect(at(2026, 9, 18, 9, 4)).toMatch(/^Today, 0?9:04/)
    expect(at(2026, 9, 17, 23, 59)).toMatch(/^Yesterday, /)
    expect(at(2026, 9, 16, 9, 4)).toMatch(/^(?!.*2026).*16.*, 0?9:04/)
    expect(at(2025, 9, 16, 9, 4)).toContain("2025")
  })

  test("groups by local day, newest first, with Today and Yesterday labels", () => {
    const now = new Date(intentRow.ts)
    const groups = groupByDay([intentRow, autoRow, olderDayRow], now)
    expect(groups.map((g) => g.entries.map((e) => e.seq))).toEqual([
      [120, 117],
      [116],
    ])
    expect(groups[0]?.label).toBe("Today")
    expect(groups[1]?.label).not.toBe("Today")
    const next = new Date(now)
    next.setDate(now.getDate() + 1)
    expect(groupByDay([intentRow], next)[0]?.label).toBe("Yesterday")
  })
})

describe("paging", () => {
  test("mergePage appends without duplicates or gaps", () => {
    const first = rows(50, 51)
    const second = rows(50, 1)
    const merged = mergePage(first, [first[49]!, ...second])
    expect(merged.map((e) => e.seq)).toEqual(
      Array.from({ length: 100 }, (_, i) => 100 - i)
    )
  })

  test("the cursor is the lowest seq loaded, null on the last page", () => {
    expect(nextCursor(rows(50, 51), 51)).toBe(51)
    expect(nextCursor(rows(50, 51), undefined)).toBeNull()
    expect(nextCursor([], 5)).toBeNull()
  })
})

describe("refresh", () => {
  test("fresh rows replace the loaded top, older loaded rows and their cursor stay", () => {
    const loaded = rows(4, 1).map((e) =>
      e.seq === 3 ? { ...e, undo: "available" as const } : e
    )
    const fresh = [entry(5), entry(4), entry(3, { undo: "done" })]
    const merged = mergeRefresh(loaded, 1, fresh, 3)
    expect(merged.entries.map((e) => e.seq)).toEqual([5, 4, 3, 2, 1])
    expect(merged.entries[2]?.undo).toBe("done")
    expect(merged.cursor).toBe(1)
  })

  test("when the fresh page covers everything loaded, its own cursor applies", () => {
    expect(mergeRefresh(rows(2, 1), null, rows(3, 1), undefined).cursor).toBe(
      null
    )
    expect(mergeRefresh(rows(2, 2), null, rows(3, 2), 2).cursor).toBe(2)
  })

  test("an empty fresh page leaves the list as it was", () => {
    expect(mergeRefresh(rows(2, 1), 1, [], undefined)).toEqual({
      entries: rows(2, 1),
      cursor: 1,
    })
  })
})

describe("chain message", () => {
  test("names the seq, or says the check failed when there is none", () => {
    expect(chainBrokenMessage({ ...chainBroken, ok: false } as never)).toBe(
      "The record is broken at entry 1207. What comes after it can't be trusted."
    )
    expect(
      chainBrokenMessage({ ok: false, brokenAtSeq: 0, reason: "head_mismatch" })
    ).toBe("The record failed its check, so it can't be trusted.")
  })
})

describe("loaders", () => {
  test("loadAudit asks for 50 rows and the cursor, GET only, no store", async () => {
    const fetchMock = stub(() =>
      Promise.resolve(Response.json({ entries: [entry(5)], nextBefore: 5 }))
    )
    const result = await loadAudit(signal(), { before: 51 })
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/gate/audit?limit=50&before=51"
    )
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ cache: "no-store" })
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBeUndefined()
    expect(result).toMatchObject({ status: "ready", nextBefore: 5 })
  })

  test("loadAudit asks for a view, and for every row when an older gate refuses it", async () => {
    const asked: string[] = []
    const gate = (knowsViews: boolean) =>
      vi.stubGlobal("fetch", (url: string) => {
        asked.push(url)
        return Promise.resolve(
          url.includes("view=") && !knowsViews
            ? Response.json({ code: "invalid_request" }, { status: 400 })
            : Response.json({ entries: [entry(5)] })
        )
      })
    gate(true)
    await loadAudit(signal(), { view: "actions", before: 51 })
    expect(asked).toEqual(["/api/gate/audit?limit=50&before=51&view=actions"])

    asked.length = 0
    gate(false)
    expect(await loadAudit(signal(), { view: "actions" })).toMatchObject({
      status: "ready",
      entries: [{ seq: 5 }],
    })
    expect(asked).toEqual([
      "/api/gate/audit?limit=50&view=actions",
      "/api/gate/audit?limit=50",
    ])
  })

  test("loadAudit does not ask again when every row was refused", async () => {
    const fetchMock = stub(() =>
      Promise.resolve(new Response(null, { status: 400 }))
    )
    expect(await loadAudit(signal())).toEqual({ status: "error" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test("loadChain maps ok, broken, 401, 500, malformed and network failure", async () => {
    stub(() => Promise.resolve(Response.json(chainOk)))
    expect(await loadChain(signal())).toEqual({
      status: "ready",
      chain: chainOk,
    })
    stub(() => Promise.resolve(Response.json(chainBroken)))
    expect(await loadChain(signal())).toEqual({
      status: "ready",
      chain: chainBroken,
    })
    stub(() => Promise.resolve(new Response(null, { status: 401 })))
    expect(await loadChain(signal())).toEqual({ status: "unauthenticated" })
    stub(() => Promise.resolve(new Response(null, { status: 500 })))
    expect(await loadChain(signal())).toEqual({ status: "error" })
    stub(() => Promise.resolve(Response.json({ ok: true })))
    expect(await loadChain(signal())).toEqual({ status: "error" })
    stub(() => Promise.reject(new TypeError("network")))
    expect(await loadChain(signal())).toEqual({ status: "offline" })
  })

  test("loadHistory reads oldest first and treats 404 as no history", async () => {
    const fetchMock = stub(() => Promise.resolve(Response.json(history)))
    expect(await loadHistory(INTENT_ID, signal())).toEqual({
      status: "ready",
      entries: history.entries,
    })
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `/api/gate/approvals/${INTENT_ID}/history`
    )
    stub(() => Promise.resolve(new Response(null, { status: 404 })))
    expect(await loadHistory(INTENT_ID, signal())).toEqual({
      status: "ready",
      entries: [],
    })
  })
})

test("only the owner may open /activity", () => {
  expect(canAccess("owner", "/activity")).toBe(true)
  expect(canAccess("assistant", "/activity")).toBe(false)
})
