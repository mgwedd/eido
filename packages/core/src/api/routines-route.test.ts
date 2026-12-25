import {
  validateCoreApiError,
  validateCoreApiRoutineDraft,
  validateCoreApiRoutineTry,
  validateCoreApiRoutines,
} from "@eido/schemas"
import { describe, expect, test, vi } from "vitest"
import { openIndex } from "../index/schema"
import { createProfileStore } from "../profile/index"
import { RoutineInvalid } from "../routines/index"
import type { RoutineRoutes } from "../routines/index"
import { routine } from "../routines/routines.test-support"
import { createApiHandler } from "./handler"

type Over = Partial<Omit<RoutineRoutes, "draft">> & {
  draft?: RoutineRoutes["draft"] | undefined
}

function served(over: Over = {}, absent = false) {
  const routes = {
    state: vi.fn<RoutineRoutes["state"]>(() =>
      Promise.resolve({ timezone: "America/New_York", routines: [] })
    ),
    try: vi.fn<RoutineRoutes["try"]>(() =>
      Promise.resolve({ steps: [{ do: "email", outcome: "waits" }] })
    ),
    draft: vi.fn<NonNullable<RoutineRoutes["draft"]>>(() =>
      Promise.resolve({ routine: routine() })
    ),
    ...over,
  }
  const handle = createApiHandler({
    profile: createProfileStore(openIndex(":memory:"), {
      audit: () => Promise.resolve(),
    }),
    allowedHosts: ["core.test"],
    ...(absent ? {} : { routines: routes }),
  })
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await handle(
      new Request(`http://core.test${path}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
      })
    )
    const answer: unknown = await response.json()
    return { status: response.status, headers: response.headers, body: answer }
  }
  return { routes, call }
}

describe("/routines", () => {
  test("answers with what core knows of them", async () => {
    const { call } = served()
    const { status, body } = await call("GET", "/routines")
    expect(status).toBe(200)
    expect(body).toEqual({ timezone: "America/New_York", routines: [] })
    expect(validateCoreApiRoutines(body).ok).toBe(true)
  })

  test("saves nothing: the gate does, with the owner's passkey", async () => {
    const { call } = served()
    const { status, headers } = await call("POST", "/routines", routine())
    expect(status).toBe(405)
    expect(headers.get("allow")).toBe("GET")
    expect((await call("GET", "/routines/try")).status).toBe(405)
    expect((await call("GET", "/routines/draft")).status).toBe(405)
  })

  test("is not there without routines", async () => {
    const { call } = served({}, true)
    expect((await call("GET", "/routines")).status).toBe(404)
  })
})

describe("/routines/try", () => {
  test("answers with what each step would do", async () => {
    const { routes, call } = served()
    const { status, body } = await call("POST", "/routines/try", {
      routine: routine(),
    })
    expect(status).toBe(200)
    expect(validateCoreApiRoutineTry(body).ok).toBe(true)
    expect(routes.try).toHaveBeenCalledWith(routine(), expect.any(AbortSignal))
  })

  test("says what is wrong with a routine", async () => {
    const { call } = served({
      try: () => Promise.reject(new RoutineInvalid("nobody is no address")),
    })
    const wrong = await call("POST", "/routines/try", { routine: routine() })
    expect(wrong.status).toBe(422)
    expect(validateCoreApiError(wrong.body).ok).toBe(true)
    expect(JSON.stringify(wrong.body)).toContain("nobody is no address")
    const shapeless = await call("POST", "/routines/try", { routine: 7 })
    expect(shapeless.status).toBe(422)
  })

  test("a fault of its own is told as one", async () => {
    const { call } = served({ try: () => Promise.reject(new Error("disk")) })
    const failed = await call("POST", "/routines/try", { routine: routine() })
    expect(failed.status).toBe(500)
    expect(JSON.stringify(failed.body)).not.toContain("disk")
  })
})

describe("/routines/draft", () => {
  const text = "Every month on the 1st email Rowan"

  test("answers with the routine a sentence comes to", async () => {
    const { routes, call } = served()
    const { status, body } = await call("POST", "/routines/draft", { text })
    expect(status).toBe(200)
    expect(validateCoreApiRoutineDraft(body).ok).toBe(true)
    expect(routes.draft).toHaveBeenCalledWith(text, expect.any(AbortSignal))
    expect((await call("POST", "/routines/draft", {})).status).toBe(422)
  })

  test("is busy while no model answers", async () => {
    const none = served({ draft: undefined })
    const failing = served({ draft: () => Promise.reject(new Error("model")) })
    for (const { call } of [none, failing])
      expect((await call("POST", "/routines/draft", { text })).body).toEqual({
        error: { code: "busy", message: "the model is not ready" },
      })
  })
})
