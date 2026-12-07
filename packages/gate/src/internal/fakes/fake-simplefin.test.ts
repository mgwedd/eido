import { describe, expect, test } from "vitest"
import {
  createFakeSimpleFin,
  FAKE_SIMPLEFIN_HOST,
} from "./fake-simplefin.test-support"

// The fake is the stand-in for Bridge in every SimpleFIN test, so its own behaviour is pinned here:
// a fake that quietly accepts what the real Bridge refuses would let a broken client pass.

const DAY = 86_400
const NOON = Date.parse("2026-03-10T12:00:00.000Z")
const nowSeconds = Math.floor(NOON / 1000)
const ACCOUNTS = `https://${FAKE_SIMPLEFIN_HOST}/simplefin/accounts`

function read(
  fake: ReturnType<typeof createFakeSimpleFin>,
  query = "",
  authorization: string | null = fake.basic
) {
  return fake.fetch(`${ACCOUNTS}${query}`, {
    headers: authorization === null ? {} : { authorization },
  })
}

describe("the claim", () => {
  test("answers the access URL once, then refuses the same claim URL", async () => {
    const fake = createFakeSimpleFin({ now: () => NOON })
    const first = await fake.fetch(fake.claimUrl, { method: "POST" })
    expect(first.status).toBe(200)
    expect(await first.text()).toBe(fake.accessUrl)
    expect(fake.claimed).toBe(true)
    expect((await fake.fetch(fake.claimUrl, { method: "POST" })).status).toBe(
      403
    )
  })

  test("refuses a GET, and a claim URL it never issued", async () => {
    const fake = createFakeSimpleFin({ now: () => NOON })
    expect((await fake.fetch(fake.claimUrl)).status).toBe(405)
    expect(
      (
        await fake.fetch(
          `https://${FAKE_SIMPLEFIN_HOST}/simplefin/claim/other`,
          {
            method: "POST",
          }
        )
      ).status
    ).toBe(404)
    expect(fake.claimed).toBe(false)
  })

  test("throws for a host it does not stand in for, so a leak to another host fails the test", () => {
    const fake = createFakeSimpleFin({ now: () => NOON })
    expect(() => fake.fetch("https://other.example.invalid/x")).toThrow(
      "other.example.invalid"
    )
  })
})

describe("/accounts", () => {
  test("answers the Account Set shape to the access URL's credential", async () => {
    const fake = createFakeSimpleFin({ now: () => NOON })
    const response = await read(fake, `?start-date=${nowSeconds - 30 * DAY}`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      errors: string[]
      accounts: Array<{
        id: string
        balance: string
        "balance-date": number
        org: { domain: string }
        transactions: Array<{ id: string; pending?: boolean }>
      }>
    }
    expect(body.errors).toEqual([])
    expect(body.accounts.map((account) => account.id)).toEqual([
      "ACT-checking-1",
      "ACT-savings-1",
    ])
    expect(body.accounts[0]?.org.domain).toBe("bank.example.com")
    expect(body.accounts[0]?.balance).toBe("1204.50")
    expect(body.accounts[0]?.["balance-date"]).toBe(nowSeconds)
    // Pending activity is left out unless asked for, and posted activity is cut to the range.
    expect(body.accounts[0]?.transactions.map((entry) => entry.id)).toEqual([
      "TXN-1",
      "TXN-2",
    ])
  })

  const otherBasic = `Basic ${Buffer.from(["not", "the", "credential"].join(":")).toString("base64")}`

  test("refuses a missing or wrong credential and records the call as unauthorised", async () => {
    const fake = createFakeSimpleFin({ now: () => NOON })
    expect((await read(fake, "", null)).status).toBe(403)
    expect((await read(fake, "", otherBasic)).status).toBe(403)
    expect(fake.calls.map((call) => call.authorized)).toEqual([false, false])
  })

  test("a revoked access URL is refused with 403", async () => {
    const fake = createFakeSimpleFin({ now: () => NOON })
    expect((await read(fake)).status).toBe(200)
    fake.revoke()
    expect((await read(fake)).status).toBe(403)
  })

  test("filters by account, pending, balances-only and the end of the range", async () => {
    const fake = createFakeSimpleFin({ now: () => NOON })
    const ids = async (query: string) => {
      const body = (await (await read(fake, query)).json()) as {
        accounts: Array<{ id: string; transactions: Array<{ id: string }> }>
      }
      return body.accounts.flatMap((account) => [
        account.id,
        ...account.transactions.map((entry) => entry.id),
      ])
    }
    expect(await ids("?account=ACT-savings-1")).toEqual(["ACT-savings-1"])
    expect(await ids("?pending=1&account=ACT-checking-1")).toEqual([
      "ACT-checking-1",
      "TXN-1",
      "TXN-2",
      "TXN-3",
    ])
    expect(await ids("?balances-only=1")).toEqual([
      "ACT-checking-1",
      "ACT-savings-1",
    ])
    // end-date is exclusive: a transaction posted at exactly end-date is outside it.
    expect(
      await ids(
        `?account=ACT-checking-1&start-date=${nowSeconds - 30 * DAY}&end-date=${nowSeconds - 2 * DAY}`
      )
    ).toEqual(["ACT-checking-1", "TXN-2"])
  })

  test("reports a bank problem in errors while still answering 200", async () => {
    const fake = createFakeSimpleFin({
      now: () => NOON,
      bankErrors: ["Connection to Example Bank may need attention."],
    })
    const response = await read(fake)
    expect(response.status).toBe(200)
    expect(((await response.json()) as { errors: string[] }).errors).toEqual([
      "Connection to Example Bank may need attention.",
    ])
  })
})

describe("the documented limits", () => {
  test("request 24 of the day is answered and request 25 is refused with the limit status", async () => {
    const fake = createFakeSimpleFin({ now: () => NOON })
    for (let call = 1; call <= 24; call += 1)
      expect((await read(fake)).status).toBe(200)
    const refused = await read(fake)
    expect(refused.status).toBe(429)
    expect(((await refused.json()) as { errors: string[] }).errors[0]).toMatch(
      /limit of 24/
    )
  })

  test("the window is the UTC day: the budget is back at midnight, and refused calls do not extend it", async () => {
    let clock = Date.parse("2026-03-10T23:59:00.000Z")
    const fake = createFakeSimpleFin({
      now: () => clock,
      dailyLimit: 2,
      limitStatus: 402,
    })
    expect((await read(fake)).status).toBe(200)
    expect((await read(fake)).status).toBe(200)
    expect((await read(fake)).status).toBe(402)
    clock = Date.parse("2026-03-11T00:00:00.000Z")
    expect((await read(fake)).status).toBe(200)
  })

  test("a range of 90 days is answered and 91 days is refused with the range status", async () => {
    const fake = createFakeSimpleFin({ now: () => NOON })
    expect(
      (
        await read(
          fake,
          `?start-date=${nowSeconds - 90 * DAY}&end-date=${nowSeconds}`
        )
      ).status
    ).toBe(200)
    const refused = await read(
      fake,
      `?start-date=${nowSeconds - 91 * DAY}&end-date=${nowSeconds}`
    )
    expect(refused.status).toBe(400)
    expect(((await refused.json()) as { errors: string[] }).errors[0]).toMatch(
      /longer than 90 days/
    )
  })

  test("a range that is not Unix seconds is refused", async () => {
    const fake = createFakeSimpleFin({ now: () => NOON })
    expect((await read(fake, "?start-date=yesterday")).status).toBe(400)
  })
})
