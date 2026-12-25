import type { DatabaseSync } from "node:sqlite"
import { beforeEach, describe, expect, test } from "vitest"
import { sha } from "../context/context.test-support"
import { plainContent } from "../inference/fence"
import { createInferenceQueue } from "../inference/queue"
import type {
  InferenceRequest,
  InferenceResult,
  ModelClient,
} from "../inference/types"
import { openIndex } from "../index/schema"
import { ask } from "./ask"
import { FULL_PROMPT, ingestMatching } from "./ask.test-support"
import type { AskDeps, AskRoutingDeps } from "./types"

// A conversation bound to a collection (#1303): search, counts and citations cover its members only.

let db: DatabaseSync

beforeEach(() => {
  db = openIndex(":memory:")
})

/** A model client that answers each request from `script` in order and records every request. */
function fakeClient(script: string[]): {
  client: ModelClient
  requests: InferenceRequest[]
} {
  const requests: InferenceRequest[] = []
  const queue = [...script]
  return {
    requests,
    client: {
      complete: (req) => {
        requests.push(req)
        const next = queue.shift()
        if (next === undefined)
          return Promise.reject(new Error("no reply scripted"))
        return Promise.resolve({
          text: next,
          estimatedPromptTokens: 10,
          reportedPromptTokens: FULL_PROMPT,
          truncationSuspected: false,
          finishReason: "stop",
        } satisfies InferenceResult)
      },
    },
  }
}

function deps(client: ModelClient, extra: Partial<AskDeps> = {}): AskDeps {
  return {
    timezone: "Etc/UTC",
    db,
    queue: createInferenceQueue(client),
    budgetTokens: 3000,
    now: () => new Date("2030-06-01T00:00:00Z"),
    routing: {},
    collectionId: "col-1",
    ...extra,
  }
}

/** Collection `col-1` holding the documents ingested with the given source refs. */
function collect(...sourceRefs: string[]): void {
  db.prepare(
    "INSERT INTO collections (id, name, created_at) VALUES ('col-1', 'Taxes', '2030-01-01T00:00:00Z')"
  ).run()
  for (const ref of sourceRefs) {
    db.prepare(
      "INSERT INTO collection_members (collection_id, sha256, added_at) VALUES ('col-1', ?, '2030-01-01T00:00:00Z')"
    ).run(sha(ref))
  }
}

const route = (terms: string[]): string =>
  JSON.stringify({ route: "search", terms, wants: "find" })

describe("an Ask in a conversation bound to a collection", () => {
  test("searches, counts and cites the members only", async () => {
    ingestMatching(db, 3, "invoice")
    collect("m-1")
    const { client, requests } = fakeClient([
      route(["invoice"]),
      "Paid [M1], and also [M2].",
    ])
    const result = await ask("Was the invoice paid?", deps(client))
    expect(requests.map((r) => r.kind)).toEqual(["ask.route", "ask.answer"])
    expect(result.status).toBe("answered")
    expect(result.citations.map((c) => c.sourceRef)).toEqual(["m-1"])
    expect(result.coverage).toMatchObject({
      searched: 1,
      matched: 1,
      readInFull: 1,
    })
    const content = requests[1]?.messages[0]?.content
    const prompt = content === undefined ? "" : plainContent(content, "B")
    expect(prompt).toContain("Note 1")
    expect(prompt).not.toContain("Note 0")
    expect(prompt).not.toContain("Note 2")
  })

  test("says so when nothing in the collection matches, though other documents do", async () => {
    ingestMatching(db, 2, "invoice")
    ingestMatching(db, 2, "receipt", "r")
    collect("m-0", "m-1")
    const { client, requests } = fakeClient([route(["receipt"])])
    const result = await ask("Where is the receipt?", deps(client))
    expect(requests.map((r) => r.kind)).toEqual(["ask.route"])
    expect(result.status).toBe("no_match")
    expect(result.answer).toBe(
      'No match found for "receipt" in this collection\'s 2 documents.'
    )
    expect(result.citations).toEqual([])
  })

  test("an empty collection has nothing to search", async () => {
    ingestMatching(db, 2, "invoice")
    collect()
    const { client } = fakeClient([route(["invoice"])])
    const result = await ask("Was the invoice paid?", deps(client))
    expect(result.status).toBe("no_match")
    expect(result.answer).toBe(
      "This collection has no indexed documents, so there is nothing to search."
    )
  })

  test("a notes question is searched in the collection, not answered by the notes lookup", async () => {
    ingestMatching(db, 1, "pools")
    collect("m-0")
    const { client, requests } = fakeClient([
      route(["pools"]),
      "You noted it [M1].",
    ])
    const result = await ask(
      "What did I note about swimming pools?",
      deps(client)
    )
    expect(requests.map((r) => r.kind)).toEqual(["ask.route", "ask.answer"])
    expect(result.citations.map((c) => c.sourceRef)).toEqual(["m-0"])
  })
})

describe("a routed search turn when ask.plan is assigned", () => {
  const routing = (planAssigned: AskRoutingDeps["planAssigned"]) => ({
    routing: { planAssigned },
    collectionId: undefined,
  })

  test("calls ask.plan, and searches the plan's terms rather than the router's", async () => {
    ingestMatching(db, 2, "invoice")
    const { client, requests } = fakeClient([
      route(["zebra"]),
      JSON.stringify({ terms: ["invoice"], wants: "find" }),
      "Paid [M1].",
    ])
    const result = await ask(
      "Was the invoice paid?",
      deps(
        client,
        routing(() => Promise.resolve(true))
      )
    )
    expect(requests.map((r) => r.kind)).toEqual([
      "ask.route",
      "ask.plan",
      "ask.answer",
    ])
    expect(result.coverage.matched).toBe(2)
  })

  test.each([
    ["not assigned", () => Promise.resolve(false)],
    [
      "unknown, because the routes cannot be read",
      () => Promise.reject(new Error("gate unreachable")),
    ],
  ])("uses the router's plan when ask.plan is %s", async (_name, assigned) => {
    ingestMatching(db, 2, "invoice")
    const { client, requests } = fakeClient([route(["invoice"]), "Paid [M1]."])
    const result = await ask(
      "Was the invoice paid?",
      deps(client, routing(assigned))
    )
    expect(requests.map((r) => r.kind)).toEqual(["ask.route", "ask.answer"])
    expect(result.coverage.matched).toBe(2)
  })
})
