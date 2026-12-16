import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { validateCoreApiAskLeanings } from "@eido/schemas"
import type { CoreApiAskLeanings } from "@eido/schemas"
import { openIndex } from "../index/schema"
import { createProfileStore } from "../profile/index"
import { createApiHandler } from "./handler"
import type { ApiHandler } from "./handler"
import { storeFixture } from "../conversation/conversation.test-support"
import type { StoreFixture } from "../conversation/conversation.test-support"
import type { RawTurn } from "../conversation/types"

let fixture: StoreFixture
let handle: ApiHandler
let clock = new Date("2025-10-20T12:00:00Z")

function turn(
  id: string,
  role: "user" | "assistant",
  text: string,
  at: string,
  over: Partial<RawTurn> = {}
): RawTurn {
  return { id, role, text, at, sources: [], ...over }
}

beforeEach(() => {
  fixture = storeFixture()
  clock = new Date("2025-10-20T12:00:00Z")
  handle = createApiHandler({
    profile: createProfileStore(openIndex(":memory:"), {
      audit: () => Promise.resolve(),
    }),
    allowedHosts: ["core.test"],
    conversations: fixture.store,
    now: () => clock,
  })
})

afterEach(() => {
  fixture.cleanup()
})

function call(path: string, method: "GET" | "POST"): Promise<Response> {
  return handle(
    new Request(`http://core.test${path}`, {
      method,
      headers: { host: "core.test" },
    })
  )
}

async function leanings(): Promise<CoreApiAskLeanings> {
  const response = await call("/ask/leanings", "GET")
  expect(response.status).toBe(200)
  const parsed = validateCoreApiAskLeanings(await response.json())
  if (!parsed.ok) throw new Error("response does not match the schema")
  return parsed.value
}

async function seed(): Promise<void> {
  const { store } = fixture
  await store.appendTurn(
    "c1",
    turn(
      "u1",
      "user",
      "Find the email from the landlord",
      "2025-10-10T09:00:00Z"
    )
  )
  await store.appendTurn(
    "c1",
    turn("a1", "assistant", "Found it.", "2025-10-10T09:00:05Z", {
      route: "search",
    })
  )
  await store.appendTurn(
    "c1",
    turn(
      "u2",
      "user",
      "Add a task and a calendar event",
      "2025-10-11T09:00:00Z"
    )
  )
  await store.appendTurn(
    "c1",
    turn("a2", "assistant", "Proposed both.", "2025-10-11T09:00:05Z", {
      route: "propose",
    })
  )
  await store.appendTurn(
    "c1",
    turn("u3", "user", "Thanks, that is all", "2025-10-12T09:00:00Z")
  )
  await store.appendTurn(
    "c1",
    turn("a3", "assistant", "Glad to help.", "2025-10-12T09:00:05Z", {
      route: "chat",
    })
  )
}

describe("GET /ask/leanings", () => {
  it("reports the default order and no counts with no history", async () => {
    expect(await leanings()).toEqual({
      since: null,
      questions: 0,
      routes: { search: 0, read: 0, propose: 0, chat: 0 },
      areas: { email: 0, calendar: 0, files: 0, things: 0 },
      order: ["email", "calendar", "files", "things"],
    })
  })

  it("counts questions, routes and areas since the first question", async () => {
    await seed()
    expect(await leanings()).toEqual({
      since: "2025-10-10T09:00:00Z",
      questions: 3,
      routes: { search: 1, read: 0, propose: 1, chat: 1 },
      areas: { email: 1, calendar: 1, files: 0, things: 1 },
      order: ["email", "calendar", "things", "files"],
    })
  })

  it("does not count an assistant turn stored before routing existed", async () => {
    await fixture.store.appendTurn(
      "c1",
      turn("u1", "user", "Which file holds the lease?", "2025-10-10T09:00:00Z")
    )
    await fixture.store.appendTurn(
      "c1",
      turn("a1", "assistant", "The lease folder.", "2025-10-10T09:00:05Z")
    )
    expect((await leanings()).routes).toEqual({
      search: 0,
      read: 0,
      propose: 0,
      chat: 0,
    })
  })

  it("answers 404 without a conversation store", async () => {
    const bare = createApiHandler({
      profile: createProfileStore(openIndex(":memory:"), {
        audit: () => Promise.resolve(),
      }),
      allowedHosts: ["core.test"],
    })
    const response = await bare(
      new Request("http://core.test/ask/leanings", {
        headers: { host: "core.test" },
      })
    )
    expect(response.status).toBe(404)
  })

  it("answers 405 to a POST", async () => {
    const response = await call("/ask/leanings", "POST")
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("GET")
  })
})

describe("POST /ask/leanings/reset", () => {
  it("makes the next read ignore older turns and keeps the conversation", async () => {
    await seed()
    const response = await call("/ask/leanings/reset", "POST")
    expect(response.status).toBe(200)
    const after = await leanings()
    expect(after).toEqual({
      since: "2025-10-20T12:00:00.000Z",
      questions: 0,
      routes: { search: 0, read: 0, propose: 0, chat: 0 },
      areas: { email: 0, calendar: 0, files: 0, things: 0 },
      order: ["email", "calendar", "files", "things"],
    })
    expect(fixture.store.getTurns("c1")).toHaveLength(6)
  })

  it("counts only the questions asked after the reset", async () => {
    await seed()
    await call("/ask/leanings/reset", "POST")
    clock = new Date("2025-10-21T08:00:00Z")
    await fixture.store.appendTurn(
      "c1",
      turn("u4", "user", "Open the pdf folder", "2025-10-21T08:00:00Z")
    )
    const after = await leanings()
    expect(after.questions).toBe(1)
    expect(after.areas).toEqual({ email: 0, calendar: 0, files: 1, things: 0 })
    expect(after.order[0]).toBe("files")
  })

  it("survives a reopen of the data file", async () => {
    await call("/ask/leanings/reset", "POST")
    const reopened = fixture.reopen()
    try {
      expect(reopened.store.leaningsResetAt()).toBe("2025-10-20T12:00:00.000Z")
    } finally {
      reopened.cleanup()
    }
  })

  it("answers 405 to a GET", async () => {
    const response = await call("/ask/leanings/reset", "GET")
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("POST")
  })
})
