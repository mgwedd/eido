import { validateCoreApiAppleTargets } from "@eido/schemas"
import { describe, expect, test, vi } from "vitest"
import { openIndex } from "../index/schema"
import { createProfileStore } from "../profile/index"
import { createApiHandler } from "./handler"
import type { AppleTargetsDeps } from "./apple-targets-route"

// Synthetic calendars and lists only.

const cal = (id: string, title: string, writable = true) => ({
  id,
  title,
  writable,
})

function setup(apple?: AppleTargetsDeps) {
  const profile = createProfileStore(openIndex(":memory:"), {
    audit: () => Promise.resolve(),
  })
  return createApiHandler({
    profile,
    allowedHosts: ["core.test"],
    ...(apple === undefined ? {} : { appleTargets: apple }),
  })
}

const get = (
  handle: ReturnType<typeof setup>,
  method = "GET"
): Promise<Response> =>
  handle(new Request("http://core.test/apple/targets", { method }))

function helper() {
  return {
    listCalendars: vi.fn(() =>
      Promise.resolve({
        calendars: [
          cal("cal-home", "Home"),
          cal("cal-work", "Work"),
          cal("cal-holidays", "Holidays", false),
        ],
      })
    ),
    listReminderLists: vi.fn(() =>
      Promise.resolve({
        calendars: [
          cal("list-errands", "Errands"),
          cal("list-ro", "Shared", false),
        ],
      })
    ),
  }
}

describe("GET /apple/targets", () => {
  test("lists the writable calendars and reminder lists the Helper reports", async () => {
    const handle = setup({ client: helper(), selection: { kind: "all" } })
    const response = await get(handle)
    const body: unknown = await response.json()
    expect(response.status).toBe(200)
    expect(body).toEqual({
      calendars: [
        { id: "cal-home", title: "Home" },
        { id: "cal-work", title: "Work" },
      ],
      reminderLists: [{ id: "list-errands", title: "Errands" }],
    })
    expect(validateCoreApiAppleTargets(body).ok).toBe(true)
  })

  test("offers only the calendars the owner exposed in EIDO_APPLE_CALENDARS", async () => {
    const handle = setup({
      client: helper(),
      selection: { kind: "ids", ids: ["cal-work"] },
    })
    const body: unknown = await (await get(handle)).json()
    expect(body).toMatchObject({ calendars: [{ id: "cal-work" }] })
  })

  test("answers empty lists, not an error, when the Helper cannot be read", async () => {
    const client = {
      listCalendars: vi.fn(() => Promise.reject(new Error("helper down"))),
      listReminderLists: vi.fn(() => Promise.reject(new Error("helper down"))),
    }
    const response = await get(setup({ client, selection: { kind: "all" } }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ calendars: [], reminderLists: [] })
  })

  test("is not served when Apple is not configured", async () => {
    const response = await get(setup())
    expect(response.status).toBe(404)
  })

  test("only answers GET", async () => {
    const response = await get(
      setup({ client: helper(), selection: { kind: "all" } }),
      "POST"
    )
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("GET")
  })
})
