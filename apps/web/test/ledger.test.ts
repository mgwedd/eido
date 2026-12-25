// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from "vitest"
import {
  loadBills,
  loadLedgerObligations,
  parseObligationParam,
  parseStatusParam,
} from "../lib/ledger"
import { bill, NOW, reply } from "./fixtures/ledger"

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("loadLedgerObligations", () => {
  test("handles 401 unauthenticated", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ status: 401, ok: false })
    )
    const res = await loadLedgerObligations(new AbortController().signal)
    expect(res).toEqual({ status: "unauthenticated" })
  })

  test("handles HTTP non-ok error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ status: 500, ok: false })
    )
    const res = await loadLedgerObligations(new AbortController().signal)
    expect(res).toEqual({ status: "error", message: "HTTP 500" })
  })

  test("handles invalid schema", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 200,
        ok: true,
        json: () => Promise.resolve({ invalid: true }),
      })
    )
    const res = await loadLedgerObligations(new AbortController().signal)
    expect(res.status).toBe("error")
  })

  test("handles fetch rejection", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("network failure"))
    )
    const res = await loadLedgerObligations(new AbortController().signal)
    expect(res).toEqual({ status: "error", message: "network failure" })
  })

  test("rethrows AbortError", async () => {
    const abortErr = new DOMException("aborted", "AbortError")
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortErr))
    await expect(
      loadLedgerObligations(new AbortController().signal)
    ).rejects.toThrow("aborted")
  })

  test("includes all query options when provided", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve({ obligations: [], nextOffset: null }),
    })
    vi.stubGlobal("fetch", fetchMock)

    await loadLedgerObligations(new AbortController().signal, {
      entity: "ent-1",
      status: "open",
      limit: 25,
      offset: 50,
    })

    const url = fetchMock.mock.calls[0]?.[0] as string
    expect(url).toContain("entity=ent-1")
    expect(url).toContain("status=open")
    expect(url).toContain("limit=25")
    expect(url).toContain("offset=50")
  })
})

describe("loadLedgerObligations id", () => {
  test("sends the id of one obligation", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve({ obligations: [], nextOffset: null }),
    })
    vi.stubGlobal("fetch", fetchMock)
    await loadLedgerObligations(new AbortController().signal, { id: 7 })
    expect(new URL(fetchMock.mock.calls[0]?.[0] as string).search).toBe("?id=7")
  })
})

describe("loadLedgerObligations by order", () => {
  test("asks for one direction, newest first", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve({ obligations: [], nextOffset: null }),
    })
    vi.stubGlobal("fetch", fetchMock)

    await loadLedgerObligations(new AbortController().signal, {
      direction: "owed",
      order: "newest",
    })
    expect(new URL(fetchMock.mock.calls[0]?.[0] as string).search).toBe(
      "?direction=owed&order=newest"
    )
  })
})

describe("parseObligationParam", () => {
  test("absent stays absent, an id is a number, anything else cannot match", () => {
    expect(parseObligationParam(undefined)).toBeUndefined()
    expect(parseObligationParam("42")).toBe(42)
    for (const bad of ["", "0", "-3", "1.5", "7abc", "99999999999999999999"]) {
      expect(parseObligationParam(bad)).toBeNull()
    }
  })
})

describe("loadBills", () => {
  test("reads every page of what is open and leaves replies out", async () => {
    const asked: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        const { searchParams } = new URL(input)
        asked.push(searchParams.toString())
        const offset = searchParams.get("offset")
        const open = searchParams.get("status") === "open"
        return Promise.resolve(
          Response.json({
            obligations: !open
              ? []
              : offset === null
                ? [bill(1)]
                : [reply(2), bill(3)],
            nextOffset: open && offset === null ? 200 : null,
          })
        )
      })
    )
    const result = await loadBills(new AbortController().signal, NOW)
    expect(result.status === "ok" && result.open.map((row) => row.id)).toEqual([
      1, 3,
    ])
    expect(asked).toEqual([
      "status=done&order=newest&limit=200",
      "status=open&limit=200",
      "status=open&limit=200&offset=200",
    ])
  })
})

test("parseStatusParam falls back to what is open", () => {
  expect(parseStatusParam("done")).toBe("done")
  expect(parseStatusParam("all")).toBe("all")
  expect(parseStatusParam("paid")).toBe("open")
  expect(parseStatusParam(undefined)).toBe("open")
})
