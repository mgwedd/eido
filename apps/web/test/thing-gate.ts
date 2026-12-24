import { act } from "react"
import { vi } from "vitest"

/** What each path answers: a body, a status, or "network" for no answer. A path not named is 404. */
export type Answers = Record<string, unknown>

/** Stubs `fetch` with `answers`, which the test may change as it goes, and records what was asked. */
export function serveAnswers(answers: Answers) {
  const asked: { url: string; method: string }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input, init) => {
      const url = input instanceof Request ? input.url : input.toString()
      asked.push({ url, method: init?.method ?? "GET" })
      const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0] ?? ""
      const answer = answers[path] ?? 404
      if (answer === "network") return Promise.reject(new TypeError("network"))
      return Promise.resolve(
        typeof answer === "number"
          ? new Response(null, { status: answer })
          : Response.json(answer)
      )
    })
  )
  return asked
}

/** Runs `action` and lets what it started settle. */
export const settled = (action: () => void) =>
  act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
