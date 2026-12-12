import { TRACE_HEADER, isTraceId } from "@eido/schemas"
import { afterEach, describe, expect, it, vi } from "vitest"

import { tracedFetch } from "@/lib/traced-fetch"

afterEach(() => {
  vi.unstubAllGlobals()
})

function stubFetch() {
  const fetchMock = vi.fn(() => Promise.resolve(new Response(null)))
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

function sent(
  fetchMock: ReturnType<typeof stubFetch>,
  call: number
): [Parameters<typeof fetch>[0], RequestInit] {
  return fetchMock.mock.calls[call] as unknown as [
    Parameters<typeof fetch>[0],
    RequestInit,
  ]
}

describe("tracedFetch", () => {
  it("sends a well-formed trace id header", async () => {
    const fetchMock = stubFetch()
    await tracedFetch("/api/core/ask")
    const trace = new Headers(sent(fetchMock, 0)[1].headers).get(TRACE_HEADER)
    expect(isTraceId(trace)).toBe(true)
  })

  it("sends a different trace id on every request", async () => {
    const fetchMock = stubFetch()
    await tracedFetch("/api/core/ask")
    await tracedFetch("/api/core/ask")
    const first = new Headers(sent(fetchMock, 0)[1].headers).get(TRACE_HEADER)
    const second = new Headers(sent(fetchMock, 1)[1].headers).get(TRACE_HEADER)
    expect(first).not.toBeNull()
    expect(second).not.toBe(first)
  })

  it("keeps the caller's url, other init fields and headers", async () => {
    const fetchMock = stubFetch()
    const signal = new AbortController().signal
    await tracedFetch("/api/gate/approvals", {
      method: "POST",
      cache: "no-store",
      body: "{}",
      signal,
      headers: { "content-type": "application/json" },
    })
    const [url, init] = sent(fetchMock, 0)
    expect(url).toBe("/api/gate/approvals")
    expect(init).toMatchObject({
      method: "POST",
      cache: "no-store",
      body: "{}",
      signal,
    })
    expect(new Headers(init.headers).get("content-type")).toBe(
      "application/json"
    )
  })

  it("replaces a trace header the caller set", async () => {
    const fetchMock = stubFetch()
    await tracedFetch("/api/core/ask", {
      headers: { [TRACE_HEADER]: "caller-chosen-id" },
    })
    expect(
      new Headers(sent(fetchMock, 0)[1].headers).get(TRACE_HEADER)
    ).not.toBe("caller-chosen-id")
  })

  it("keeps the headers of a Request input", async () => {
    const fetchMock = stubFetch()
    await tracedFetch(
      new Request("http://eido.invalid/api/core/ask", {
        headers: { accept: "application/json" },
      })
    )
    const headers = new Headers(sent(fetchMock, 0)[1].headers)
    expect(headers.get("accept")).toBe("application/json")
    expect(isTraceId(headers.get(TRACE_HEADER))).toBe(true)
  })

  it("reaches the fetch installed on the global at call time", async () => {
    const early = stubFetch()
    const late = stubFetch()
    await tracedFetch("/api/core/ask")
    expect(early).not.toHaveBeenCalled()
    expect(late).toHaveBeenCalledTimes(1)
  })
})
