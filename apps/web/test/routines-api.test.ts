// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest"
import type { GateRoutinesValue } from "@eido/schemas"
import {
  declineRoutine,
  draftRoutine,
  loadMailAccounts,
  loadRuns,
  saveRoutines,
  tryRoutine,
} from "../lib/routines/api"
import {
  gmailOnly,
  plants,
  rentNote,
  routinesHash,
  routinesView,
  suggestedRoutine,
} from "./fixtures/routines"
import { json, stubOwnerGate } from "./owner-gate"
import { answerFetch, NETWORK_DOWN } from "./thing-harness"

afterEach(() => vi.unstubAllGlobals())

const value: GateRoutinesValue = {
  routines: [rentNote, plants],
  replaces: routinesHash([rentNote]),
}
const signal = new AbortController().signal

test("a saved list comes back as the gate holds it", async () => {
  const view = routinesView(value.routines)
  const calls = stubOwnerGate({ "/routines/save": json(200, view) })
  expect(await saveRoutines(value)).toEqual({ status: "saved", view })
  expect(calls).toEqual([
    { method: "POST", path: "/routines/save", body: value },
  ])
})

test("a list from before another change is not saved, and the one in force comes back", async () => {
  const view = routinesView([plants])
  stubOwnerGate({
    "/routines/save": json(409, { code: "stale", message: "changed" }),
    "/routines": json(200, view),
  })
  expect(await saveRoutines(value)).toEqual({ status: "stale", view })
})

test("what the gate finds wrong is said in its words", async () => {
  stubOwnerGate({
    "/routines/save": json(400, {
      code: "invalid_request",
      message: "Note to the landlord: the subject must be one line of text",
    }),
  })
  expect(await saveRoutines(value)).toEqual({
    status: "failed",
    message:
      "Not saved: Note to the landlord: the subject must be one line of text.",
  })
  stubOwnerGate({ "/routines/save": new Response("", { status: 502 }) })
  expect(await saveRoutines(value)).toEqual({
    status: "failed",
    message: "Not saved. Nothing changed.",
  })
})

test("an ended session says so", async () => {
  stubOwnerGate({ "/routines/save": json(401, {}) })
  expect(await saveRoutines(value)).toEqual({ status: "expired" })
})

test("with no answer, the list in force says what became of it", async () => {
  // No path for the save: the request fails on the way.
  const inForce = (view: unknown) => {
    stubOwnerGate({ "/routines": json(200, view) })
    return saveRoutines(value)
  }
  expect((await inForce(routinesView(value.routines))).status).toBe("saved")
  expect(await inForce(routinesView([rentNote]))).toEqual({
    status: "failed",
    message: "No answer from your Mac. Nothing changed. Try again.",
  })
  expect((await inForce(routinesView([plants]))).status).toBe("stale")
  stubOwnerGate({ "/routines": json(401, {}) })
  expect(await saveRoutines(value)).toEqual({ status: "expired" })
})

test("while nobody answers it stays open, and looking again settles it", async () => {
  stubOwnerGate({})
  const outcome = await saveRoutines(value)
  if (outcome.status !== "unknown") throw new Error(outcome.status)
  stubOwnerGate({ "/routines": json(200, routinesView(value.routines)) })
  expect((await outcome.check()).status).toBe("saved")
})

test("turning a suggestion down names it, and a refusal is not taken for done", async () => {
  const calls = stubOwnerGate({
    "/routines/suggestions/decline": json(200, routinesView()),
  })
  expect(await declineRoutine(suggestedRoutine.id)).toEqual(routinesView())
  expect(calls[0]?.body).toEqual({ id: suggestedRoutine.id })
  stubOwnerGate({
    "/routines/suggestions/decline": json(404, {
      code: "not_found",
      message: "no such routine is suggested",
    }),
  })
  expect(await declineRoutine(suggestedRoutine.id)).toBeUndefined()
})

test.each([
  ["a busy model", new Response(null, { status: 503 }), "busy"],
  ["an ended session", new Response(null, { status: 401 }), "expired"],
  ["a refusal", new Response(null, { status: 400 }), "error"],
  ["another shape", { steps: "none" }, "error"],
  ["no network", NETWORK_DOWN, "error"],
])("a try against %s is %s", async (_, answer, status) => {
  answerFetch(() => answer)
  expect(await tryRoutine(rentNote, signal)).toEqual({ status })
})

test("a try and a draft send only what they are about", async () => {
  const asked = answerFetch(({ path }) =>
    path.endsWith("/try") ? { steps: [] } : {}
  )
  expect(await tryRoutine(rentNote, signal)).toEqual({
    status: "ready",
    value: { steps: [] },
  })
  expect(await draftRoutine("Every Monday", signal)).toEqual({
    status: "ready",
    value: {},
  })
  expect(asked.map(({ method, path, body }) => [method, path, body])).toEqual([
    ["POST", "/api/core/routines/try", { routine: rentNote }],
    ["POST", "/api/core/routines/draft", { text: "Every Monday" }],
  ])
})

test("accounts and runs nobody can read are not taken for none", async () => {
  answerFetch(({ path }) =>
    path === "/api/gate/connector-settings" ? gmailOnly : undefined
  )
  expect(await loadMailAccounts(signal)).toEqual([
    { connector: "gmail", label: "ada@home.example (Gmail)" },
  ])
  expect(await loadRuns(signal)).toBeUndefined()
  answerFetch(() => undefined)
  expect(await loadMailAccounts(signal)).toBeUndefined()
})
