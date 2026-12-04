import { afterEach } from "vitest"

// No server runs under test. happy-dom resolves relative URLs against http://localhost:3000, so an
// unstubbed fetch would try a real connection there. Replace fetch with one that refuses, and fail
// the test that made the call.
const unstubbed: string[] = []

function describeInput(input: unknown): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  if (input instanceof Request) return input.url
  return String(input)
}

const realFetch = globalThis.fetch

// data: URLs never leave the process (next/og loads its wasm and fonts this way).
globalThis.fetch = (
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> => {
  const url = describeInput(input)
  if (url.startsWith("data:")) return realFetch(input, init)
  unstubbed.push(url)
  return Promise.reject(new Error(`unstubbed fetch in a web test: ${url}`))
}

afterEach(() => {
  const calls = unstubbed.splice(0)
  if (calls.length > 0) {
    throw new Error(
      `test made real fetch calls; stub fetch instead: ${calls.join(", ")}`
    )
  }
})
