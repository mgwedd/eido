import { act } from "react"
import { vi } from "vitest"

/**
 * What each path answers: a body, a status, "network" for no answer, or a function of the address
 * asked. A path not named is 404.
 */
export type Answers = Record<string, unknown>

const answersByAddress = (value: unknown): value is (address: URL) => unknown =>
  typeof value === "function"

/** Stubs `fetch` with `answers`, which the test may change as it goes, and records what was asked. */
export function serveAnswers(answers: Answers) {
  const asked: { url: string; method: string }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input, init) => {
      const url = input instanceof Request ? input.url : input.toString()
      asked.push({ url, method: init?.method ?? "GET" })
      const address = new URL(url, "http://eido.invalid")
      const named = answers[address.pathname] ?? 404
      const answer: unknown = answersByAddress(named) ? named(address) : named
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
