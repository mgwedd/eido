// A fake SimpleFIN Bridge for tests (#1096): the claim host, the access URL, `/accounts` with the
// documented limits (24 requests a day per access URL, a 90-day range) and the error shapes. It is
// a `fetch` stand-in, so it plugs into `claimSimpleFin`, the egress proxy's `fetch` option or a
// larger "fake internet" that routes by host. Synthetic data only: no real names, ids or amounts.
//
// What it cannot know: the status code Bridge answers when its own daily limit or range check
// trips, and the exact error text. Those are options here (`limitStatus`, `rangeStatus`) so a test
// can run every plausible answer; only a live account shows the real one (#547).

export const FAKE_SIMPLEFIN_HOST = "beta-bridge.simplefin.org"
const SECONDS_PER_DAY = 86_400

export type FakeSimpleFinTransaction = {
  id: string
  /** Unix seconds. */
  posted: number
  amount: string
  description: string
  pending?: boolean
}

export type FakeSimpleFinAccount = {
  id: string
  name: string
  currency: string
  balance: string
  /** Unix seconds. */
  balanceDate: number
  transactions: FakeSimpleFinTransaction[]
}

export type FakeSimpleFinOptions = {
  /** Epoch milliseconds; the daily window and the range check read it. Default: the real clock. */
  now?: () => number
  /** Requests an access URL may make in one UTC day. Default 24, the documented limit. */
  dailyLimit?: number
  /** The widest `start-date` to `end-date` span, in days. Default 90, the documented limit. */
  maxRangeDays?: number
  /** The status Bridge answers once the daily limit is spent. Default 429. */
  limitStatus?: number
  /** The status Bridge answers for a range wider than `maxRangeDays`. Default 400. */
  rangeStatus?: number
  accounts?: FakeSimpleFinAccount[]
  /** Per-bank problems Bridge reports in `errors` while still answering 200. */
  bankErrors?: string[]
}

export type FakeSimpleFinCall = {
  method: string
  url: string
  /** Whether the request carried the access URL's Basic credential. */
  authorized: boolean
  status: number
}

export type FakeSimpleFin = {
  /** The base64 setup token a user pastes: the claim URL, encoded. */
  setupToken: string
  claimUrl: string
  /** The access URL the claim answers, `https://user:pass@beta-bridge.simplefin.org/simplefin`. */
  accessUrl: string
  /** The Authorization header value for the access URL. */
  basic: string
  fetch: typeof fetch
  calls: FakeSimpleFinCall[]
  /** True once the claim URL has been used. */
  readonly claimed: boolean
  /** Revokes the access URL: every later read answers 403, as after the user revokes it in Bridge. */
  revoke(): void
}

/** A two-account Account Set: a checking account with posted and pending activity, and savings. */
export function sampleAccounts(now: number): FakeSimpleFinAccount[] {
  const day = Math.floor(now / 1000)
  return [
    {
      id: "ACT-checking-1",
      name: "Example Checking",
      currency: "USD",
      balance: "1204.50",
      balanceDate: day,
      transactions: [
        {
          id: "TXN-1",
          posted: day - 2 * SECONDS_PER_DAY,
          amount: "-42.10",
          description: "Example Grocer",
        },
        {
          id: "TXN-2",
          posted: day - 20 * SECONDS_PER_DAY,
          amount: "2500.00",
          description: "Example Payroll",
        },
        {
          id: "TXN-3",
          posted: 0,
          amount: "-9.99",
          description: "Example Streaming",
          pending: true,
        },
      ],
    },
    {
      id: "ACT-savings-1",
      name: "Example Savings",
      currency: "USD",
      balance: "8800.00",
      balanceDate: day,
      transactions: [],
    },
  ]
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

export function createFakeSimpleFin(
  options: FakeSimpleFinOptions = {}
): FakeSimpleFin {
  const now = options.now ?? Date.now
  const dailyLimit = options.dailyLimit ?? 24
  const maxRangeDays = options.maxRangeDays ?? 90
  const limitStatus = options.limitStatus ?? 429
  const rangeStatus = options.rangeStatus ?? 400
  const accounts = options.accounts ?? sampleAccounts(now())
  // Built from parts so no source line holds a credential-shaped URL.
  const user = "synthetic-sfin-user"
  const password = ["synthetic", "sfin", "pass"].join("-")
  const claimToken = "synthetic-claim-7c2e"
  const claimUrl = `https://${FAKE_SIMPLEFIN_HOST}/simplefin/claim/${claimToken}`
  const accessUrl = `https://${user}:${password}@${FAKE_SIMPLEFIN_HOST}/simplefin`
  const basic = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`

  const calls: FakeSimpleFinCall[] = []
  let claimed = false
  let revoked = false
  let window = { day: "", used: 0 }

  function accountsResponse(url: URL): Response {
    const startDate = url.searchParams.get("start-date")
    const endDate = url.searchParams.get("end-date")
    const start = startDate === null ? undefined : Number(startDate)
    const end = endDate === null ? Math.floor(now() / 1000) : Number(endDate)
    if (
      (start !== undefined && !Number.isFinite(start)) ||
      !Number.isFinite(end)
    )
      return jsonResponse(400, {
        errors: ["start-date and end-date must be Unix seconds"],
        accounts: [],
      })
    if (start !== undefined && end - start > maxRangeDays * SECONDS_PER_DAY)
      return jsonResponse(rangeStatus, {
        errors: [
          `The requested date range is longer than ${String(maxRangeDays)} days.`,
        ],
        accounts: [],
      })
    const wanted = url.searchParams.getAll("account")
    const balancesOnly = url.searchParams.get("balances-only") === "1"
    const withPending = url.searchParams.get("pending") === "1"
    const org = {
      domain: "bank.example.com",
      "sfin-url": `https://${FAKE_SIMPLEFIN_HOST}/simplefin`,
      name: "Example Bank",
      url: "https://bank.example.com",
      id: "bank.example.com",
    }
    return jsonResponse(200, {
      errors: options.bankErrors ?? [],
      accounts: accounts
        .filter((account) => wanted.length === 0 || wanted.includes(account.id))
        .map((account) => ({
          org,
          id: account.id,
          name: account.name,
          currency: account.currency,
          balance: account.balance,
          "available-balance": account.balance,
          "balance-date": account.balanceDate,
          transactions: balancesOnly
            ? []
            : account.transactions
                .filter((entry) =>
                  entry.pending === true
                    ? withPending
                    : (start === undefined || entry.posted >= start) &&
                      entry.posted < end
                )
                .map((entry) => ({
                  id: entry.id,
                  posted: entry.posted,
                  amount: entry.amount,
                  description: entry.description,
                  ...(entry.pending === true ? { pending: true } : {}),
                })),
        })),
    })
  }

  function answer(method: string, url: URL, authorization: string | null) {
    if (url.hostname !== FAKE_SIMPLEFIN_HOST)
      throw new Error(`fake SimpleFIN got a request for ${url.hostname}`)
    if (url.pathname.startsWith("/simplefin/claim/")) {
      if (method !== "POST") return { status: 405, response: null }
      if (url.href !== claimUrl) return { status: 404, response: null }
      // A claim URL works once; a second use is refused.
      if (claimed) return { status: 403, response: null }
      claimed = true
      return { status: 200, response: accessUrl }
    }
    if (url.pathname === "/simplefin/accounts" && method === "GET") {
      if (revoked || authorization !== basic)
        return { status: 403, response: null }
      const day = utcDay(now())
      window = window.day === day ? window : { day, used: 0 }
      window.used += 1
      if (window.used > dailyLimit)
        return {
          status: limitStatus,
          response: jsonResponse(limitStatus, {
            errors: [
              `Daily request limit of ${String(dailyLimit)} reached for this access token.`,
            ],
            accounts: [],
          }),
        }
      const response = accountsResponse(url)
      return { status: response.status, response }
    }
    return { status: 404, response: null }
  }

  const send: typeof fetch = (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const authorization = request.headers.get("authorization")
    const { status, response } = answer(request.method, url, authorization)
    calls.push({
      method: request.method,
      url: request.url,
      authorized: authorization === basic,
      status,
    })
    if (response instanceof Response) return Promise.resolve(response)
    return Promise.resolve(
      new Response(typeof response === "string" ? response : null, {
        status,
        ...(typeof response === "string"
          ? { headers: { "content-type": "text/plain" } }
          : {}),
      })
    )
  }

  return {
    setupToken: Buffer.from(claimUrl).toString("base64"),
    claimUrl,
    accessUrl,
    basic,
    fetch: send,
    calls,
    get claimed() {
      return claimed
    },
    revoke() {
      revoked = true
    },
  }
}
