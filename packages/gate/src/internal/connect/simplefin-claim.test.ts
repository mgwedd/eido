import { describe, expect, test, vi } from "vitest"
import { createFakeSimpleFin } from "../fakes/fake-simplefin.test-support"
import { claimSimpleFin, claimUrlOf, SIMPLEFIN_HOST } from "./simplefin-claim"

const token = (url: string) => Buffer.from(url).toString("base64")
const never = vi.fn<typeof fetch>()

describe("claimUrlOf", () => {
  test("decodes a setup token to its claim URL on beta-bridge.simplefin.org", () => {
    const fake = createFakeSimpleFin()
    expect(claimUrlOf(fake.setupToken)).toEqual(new URL(fake.claimUrl))
    // A token pasted with a trailing newline, as from a terminal, still decodes.
    expect(claimUrlOf(`${fake.setupToken}\n`)).toEqual(new URL(fake.claimUrl))
  })

  test("refuses a claim URL on any other host, including look-alikes", () => {
    for (const host of [
      "claim.example.invalid",
      `${SIMPLEFIN_HOST}.example.invalid`,
      `evil-${SIMPLEFIN_HOST}`,
      // The host SimpleFIN moved from.
      "bridge.simplefin.org",
    ])
      expect(claimUrlOf(token(`https://${host}/simplefin/claim/x`))).toBe(
        "host_refused"
      )
  })

  test("refuses http, credentials, a port and a fragment on the right host", () => {
    for (const url of [
      `http://${SIMPLEFIN_HOST}/simplefin/claim/x`,
      `https://user:pass@${SIMPLEFIN_HOST}/simplefin/claim/x`,
      `https://${SIMPLEFIN_HOST}:8443/simplefin/claim/x`,
      `https://${SIMPLEFIN_HOST}/simplefin/claim/x#frag`,
    ])
      expect(claimUrlOf(token(url))).toBe("invalid_token")
  })

  test("accepts a token pasted with line breaks, spaces and quotes", () => {
    const encoded = token(`https://${SIMPLEFIN_HOST}/simplefin/claim/abc`)
    const pasted = `  "${encoded.slice(0, 10)}\n${encoded.slice(10)}"  `
    expect(String(claimUrlOf(pasted))).toBe(
      `https://${SIMPLEFIN_HOST}/simplefin/claim/abc`
    )
  })

  test("refuses text that is not base64 or not a URL", () => {
    expect(claimUrlOf("not a token!")).toBe("invalid_token")
    expect(claimUrlOf(token("not a url"))).toBe("invalid_token")
    expect(claimUrlOf("")).toBe("invalid_token")
  })
})

describe("claimSimpleFin", () => {
  test("posts once to the claim URL without following redirects and returns the access URL", async () => {
    const fake = createFakeSimpleFin()
    const send = vi.fn(fake.fetch)
    const result = await claimSimpleFin(fake.setupToken, send)
    expect(result).toEqual({ ok: true, accessUrl: fake.accessUrl })
    expect(send).toHaveBeenCalledTimes(1)
    const [url, init] = send.mock.calls[0] ?? []
    expect(url).toEqual(new URL(fake.claimUrl))
    expect(init?.method).toBe("POST")
    expect(init?.redirect).toBe("manual")
  })

  test("a claim URL works once: the second claim is refused", async () => {
    const fake = createFakeSimpleFin()
    await claimSimpleFin(fake.setupToken, fake.fetch)
    expect(await claimSimpleFin(fake.setupToken, fake.fetch)).toEqual({
      ok: false,
      reason: "claim_forbidden",
    })
  })

  test("sends nothing for a token that points elsewhere", async () => {
    never.mockClear()
    expect(
      await claimSimpleFin(
        token("https://claim.example.invalid/simplefin/claim/x"),
        never
      )
    ).toEqual({ ok: false, reason: "host_refused" })
    expect(await claimSimpleFin("%%%", never)).toEqual({
      ok: false,
      reason: "invalid_token",
    })
    expect(never).not.toHaveBeenCalled()
  })

  test("a network failure is claim_unreachable, and the error text is not surfaced", async () => {
    const failing = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("connect ECONNREFUSED synthetic-detail"))
    const result = await claimSimpleFin(
      createFakeSimpleFin().setupToken,
      failing
    )
    expect(result).toEqual({ ok: false, reason: "claim_unreachable" })
  })

  test("a redirect, a 404 and a 5xx are claim_refused (only a 403 is claim_forbidden), and a redirect is not followed", async () => {
    const fake = createFakeSimpleFin()
    for (const status of [302, 404, 500]) {
      const answer = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(null, {
          status,
          headers: { location: "https://other.example.invalid/" },
        })
      )
      expect(await claimSimpleFin(fake.setupToken, answer)).toEqual({
        ok: false,
        reason: "claim_refused",
      })
      expect(answer).toHaveBeenCalledTimes(1)
    }
  })

  test("an answer that is not a usable access URL is refused and never returned", async () => {
    const fake = createFakeSimpleFin()
    const answers = [
      "not a url",
      `https://${["u", "p"].join(":")}@other.example.invalid/simplefin`,
      `http://${["u", "p"].join(":")}@${SIMPLEFIN_HOST}/simplefin`,
      `https://${SIMPLEFIN_HOST}/simplefin`,
      `${fake.accessUrl}?token=1`,
      `${fake.accessUrl}${"x".repeat(2100)}`,
    ]
    for (const body of answers) {
      const result = await claimSimpleFin(
        fake.setupToken,
        vi.fn<typeof fetch>().mockResolvedValue(new Response(body))
      )
      expect(result).toEqual({ ok: false, reason: "invalid_access_url" })
    }
  })

  test("trims the whitespace around the access URL", async () => {
    const fake = createFakeSimpleFin()
    const result = await claimSimpleFin(
      fake.setupToken,
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(`${fake.accessUrl}\n`))
    )
    expect(result).toEqual({ ok: true, accessUrl: fake.accessUrl })
  })
})
