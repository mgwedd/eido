import { CHECK_SOURCE, FEATURES } from "@eido/schemas"
import type { Fact } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import type { GateRequest } from "../http"
import {
  CORE_FACTS_TTL_MS,
  coreFactsRoute,
  createCoreFacts,
} from "./core-facts"

const SYNCED: Fact = { check: "gmail.sync", code: "synced" }

function request(value: unknown, method = "POST"): GateRequest {
  return {
    method,
    path: "/health/facts",
    query: new URLSearchParams(),
    headers: { contentType: "application/json" },
    body: () => Promise.resolve({ ok: true, text: JSON.stringify(value) }),
  }
}

describe("createCoreFacts", () => {
  it("waits after a start, keeps the last facts, and says core is silent after 15 minutes", () => {
    let at = 1_000
    const core = createCoreFacts(() => at)
    expect(core.read()).toBe("waiting")
    core.take([SYNCED])
    at += CORE_FACTS_TTL_MS
    expect(core.read()).toEqual([SYNCED])
    at += 1
    expect(core.read()).toBe("silent")
    core.take([])
    expect(core.read()).toEqual([])
  })

  it("says silent too when core never came up", () => {
    let at = 0
    const core = createCoreFacts(() => at)
    at = CORE_FACTS_TTL_MS + 1
    expect(core.read()).toBe("silent")
  })
})

describe("POST /health/facts", () => {
  const send = async (facts: unknown) => {
    const core = createCoreFacts()
    const reply = await coreFactsRoute(request({ facts }), core)
    return {
      status: reply?.status,
      kept: core.read(),
      text: JSON.stringify(reply),
    }
  }

  it("keeps core's own facts", async () => {
    const facts = [SYNCED, { check: "search.index", code: "ok" }]
    expect(await send(facts)).toMatchObject({ status: 200, kept: facts })
  })

  it("takes every answer that is declared for a check of core's, and no other check", async () => {
    for (const check of FEATURES.flatMap(({ checks }) => [...checks])) {
      const facts = Object.keys(check.codes).map((code) => ({
        check: check.id,
        code,
      }))
      const core = CHECK_SOURCE[check.id] === "core"
      for (const one of facts)
        expect([check.id, (await send([one])).status]).toEqual([
          check.id,
          core ? 200 : 403,
        ])
    }
  })

  it.each([
    ["the gate's check", { check: "vault.checkpoint", code: "verified" }, 403],
    ["a check nobody declared", { check: "made.up", code: "ok" }, 403],
    [
      "an answer nobody declared",
      { check: "gmail.sync", code: "made-up" },
      400,
    ],
    ["an inherited name", { check: "gmail.sync", code: "constructor" }, 400],
    [
      "words as a detail",
      { check: "gmail.sync", code: "synced", detail: "Dinner with Ada" },
      400,
    ],
    ["a field more", { ...SYNCED, extra: 1 }, 400],
  ])("refuses %s and keeps nothing of that report", async (_, bad, status) => {
    const answer = await send([SYNCED, bad])
    expect(answer).toMatchObject({ status, kept: "waiting" })
    expect(answer.text).not.toContain("Ada")
  })

  it("takes a count as a detail", async () => {
    const fact = { check: "gmail.sync", code: "synced", detail: "12" }
    expect(await send([fact])).toMatchObject({ status: 200, kept: [fact] })
  })

  it("answers nothing for another method, and 503 with nowhere to keep them", async () => {
    const core = createCoreFacts()
    expect(
      await coreFactsRoute(request(undefined, "GET"), core)
    ).toBeUndefined()
    expect(
      (await coreFactsRoute(request({ facts: [] }), undefined))?.status
    ).toBe(503)
  })
})
