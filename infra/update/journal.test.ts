import { resolve } from "node:path"

import { describe, expect, it } from "vitest"

import {
  formatJournal,
  MAX_RETRY_MS,
  parseJournal,
  parseLast,
  retryAfter,
  runView,
  START_MS,
  turnOf,
  type Journal,
  type Turn,
} from "./journal.ts"
import { ID, NEW, OLD } from "./test-support.ts"

const states = {
  gate: { path: resolve("/g/gate.db"), there: true, schema: "3", head: "9:x" },
  core: {
    path: resolve("/c/core.db"),
    there: true,
    schema: "2.1",
    hidden: "1:x",
    did: "2:x",
  },
  third: { path: resolve("/g/third.db"), there: false, schema: "0" },
}
const journal = (change: Partial<Journal> = {}): Journal => ({
  format: 1,
  id: ID,
  kind: "app",
  from: OLD,
  commit: NEW,
  startedAt: 1_000,
  phase: "getting",
  news: [{ title: "A", text: "B.", kind: "new" }],
  ...change,
})
const live = journal({
  phase: "starting",
  checkout: "/dev/eido",
  copied: states,
  tried: states,
  committed: true,
})
const back = journal({
  phase: "going-back",
  copied: states,
  back: {
    why: "did_not_start",
    restore: true,
    lost: true,
    restored: true,
    ready: true,
    retryAt: 5,
    tries: 2,
  },
})

describe("the journal", () => {
  it.each([journal(), live, back])("reads back what was written", (written) => {
    expect(parseJournal(formatJournal(written))).toEqual(written)
  })

  it("drops news it could not have written, and keeps the rest", () => {
    const text = JSON.stringify({
      ...journal(),
      news: [{ title: "" }, { title: "A", text: "B.", kind: "new" }],
    })
    expect(parseJournal(text).news).toEqual([
      { title: "A", text: "B.", kind: "new" },
    ])
  })

  it.each<[string, unknown]>([
    ["half a file", '{"format":1,"id":'],
    ["a list", []],
    ["another format", { ...journal(), format: 2 }],
    ["no id", { ...journal(), id: "../x" }],
    ["a commit that is none", { ...journal(), commit: "main" }],
    ["a from that is none", { ...journal(), from: "main" }],
    ["a checkout that is no path", { ...journal(), checkout: 1 }],
    ["an unknown phase", { ...journal(), phase: "resting" }],
    ["an unknown kind", { ...journal(), kind: "page" }],
    ["no time", { ...journal(), startedAt: "now" }],
    ["a trial without a copy", { ...journal(), phase: "trying" }],
    [
      "a start without what the trial left",
      { ...journal(), phase: "starting", copied: states },
    ],
    ["going back without a plan", { ...journal(), phase: "going-back" }],
    [
      "a restore without a copy",
      {
        ...journal(),
        phase: "going-back",
        back: { why: "unknown", restore: true },
      },
    ],
    [
      "a plan that does not say whether to restore",
      { ...journal(), phase: "going-back", back: { why: "unknown" } },
    ],
    ["no state of the gate", { ...journal(), copied: { core: states.core } }],
    ["states that are none", { ...journal(), copied: [] }],
    [
      "a state that is none",
      { ...journal(), copied: { gate: 1, core: states.core } },
    ],
    ...["eido.db", `${resolve("/g")}/../x.db`, 7].map(
      (path): [string, unknown] => [
        `a database at ${String(path)}`,
        {
          ...journal(),
          copied: { ...states, third: { ...states.third, path } },
        },
      ]
    ),
    [
      "a name that leads out of the directory of the copies",
      { ...journal(), copied: { ...states, "../x": states.core } },
    ],
    [
      "a mark of what was hidden that is no text",
      {
        ...journal(),
        copied: { ...states, core: { ...states.core, hidden: 1 } },
      },
    ],
    [
      "a head that is no text",
      {
        ...journal(),
        copied: { ...states, gate: { ...states.gate, head: 9 } },
      },
    ],
  ])("refuses %s, and says where the databases are", (_, value) => {
    const text = typeof value === "string" ? value : JSON.stringify(value)
    expect(() => parseJournal(text)).toThrow("app/backup")
  })

  it("shows people the phase and nothing of the databases", () => {
    expect(runView(live)).toEqual({
      commit: NEW,
      phase: "starting",
      startedAt: "1970-01-01T00:00:01.000Z",
    })
  })
})

describe("whether eido may start", () => {
  const LATER = 1_000 + START_MS
  it.each<
    [string, Journal | undefined, Partial<Parameters<typeof turnOf>[0]>, Turn]
  >([
    ["no update", undefined, {}, "go"],
    ["an update that ended", live, { ended: ID }, "go"],
    ["it only builds", journal({ phase: "building" }), { running: true }, "go"],
    [
      "it stops things",
      journal({ phase: "stopping" }),
      { running: true },
      "wait",
    ],
    [
      "the trial runs",
      journal({ phase: "trying", copied: states }),
      { running: true },
      "wait",
    ],
    ["the new one is current", live, { running: true, current: NEW }, "go"],
    [
      "the new one is not current yet",
      live,
      { running: true, current: OLD },
      "wait",
    ],
    ["the old one is back", back, { running: true, current: OLD }, "go"],
    [
      "the old one is not ready",
      journal({
        ...back,
        back: { why: "unknown", restore: true, restored: true },
      }),
      { running: true, current: OLD },
      "wait",
    ],
    ["its runner has yet to start", journal(), { now: 2_000 }, "go"],
    ["its runner never started", journal(), {}, "recover"],
    ["the clock was set back", journal(), { now: 0 }, "recover"],
    [
      "its runner died while building",
      journal({ phase: "building" }),
      { now: 2_000 },
      "recover",
    ],
    ["its runner died live", live, { current: NEW }, "recover"],
    ["the next try is due", back, {}, "recover"],
    [
      "the next try is not due",
      journal({
        ...back,
        back: { why: "unknown", restore: false, retryAt: LATER + 60_000 },
      }),
      {},
      "wait",
    ],
    [
      "the next try is absurdly far off",
      journal({
        ...back,
        back: {
          why: "unknown",
          restore: false,
          retryAt: LATER + MAX_RETRY_MS + 1,
        },
      }),
      {},
      "recover",
    ],
  ])("%s", (_, value, change, turn) => {
    expect(
      turnOf({
        journal: value,
        ended: undefined,
        current: undefined,
        running: false,
        now: LATER,
        ...change,
      })
    ).toBe(turn)
  })

  it("waits longer after each try, up to half an hour", () => {
    expect([0, 1, 2, 3, 99].map(retryAfter)).toEqual([
      60_000, 60_000, 300_000, 1_800_000, 1_800_000,
    ])
  })
})

it("reads the end of an update only when the schema knows it", () => {
  const last = {
    from: OLD,
    commit: NEW,
    result: "installed",
    at: "2026-01-02T03:04:05.000Z",
    news: [],
    seen: false,
  }
  expect(parseLast(last)).toEqual(last)
  expect(parseLast({ ...last, result: "fine" })).toBeUndefined()
  expect(parseLast(undefined)).toBeUndefined()
})
