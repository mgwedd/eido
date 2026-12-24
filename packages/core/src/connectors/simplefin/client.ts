import { SIMPLEFIN_CONNECTOR, SIMPLEFIN_HOST } from "./config"
import { SIMPLEFIN_ACCOUNTS_PATH } from "./manifest"

// The SimpleFIN read client. It talks only to the gate's egress proxy, which holds the access URL,
// injects it as a Basic header and enforces the daily request budget. Nothing here sees the
// credential, and response bodies are never logged.

export interface SimpleFinTransaction {
  id: string
  /** Unix seconds; 0 while pending. */
  posted: number
  amount: unknown
  description: string
  pending: boolean
  raw: Record<string, unknown>
}

export interface SimpleFinAccount {
  id: string
  name: string
  currency: string
  balance: unknown
  balanceDate: number | undefined
  transactions: SimpleFinTransaction[]
  /** Transaction records missing a field the ledger needs. */
  rejected: number
}

export interface SimpleFinAccounts {
  accounts: SimpleFinAccount[]
  /** SimpleFIN's error messages (`errlist`, or the older `errors`), scrubbed of URLs and control characters. */
  errors: string[]
  /**
   * True when SimpleFIN reported a problem with a connection or an account, so this read may be
   * missing transactions: a sync does not move its cursor past such a window.
   */
  incomplete: boolean
}

export interface GetAccountsParams {
  /** Unix seconds, inclusive. */
  startDate?: number
  /** Unix seconds, exclusive. */
  endDate?: number
  balancesOnly?: boolean
  /** Read only these accounts (SimpleFIN's repeatable `account` parameter). */
  accounts?: readonly string[]
}

export interface SimpleFinClientOptions {
  /** The gate's loopback egress proxy. */
  proxyUrl: string
  fetch?: typeof fetch
  timeoutMs?: number
}

/**
 * Longer than the 30 seconds the gate gives a read, so the gate's own timeout comes first and it
 * records why the read failed. It records nothing for a caller that left.
 */
export const SIMPLEFIN_TIMEOUT_MS = 35_000

export type SimpleFinErrorCode =
  | "daily_limit"
  | "payment_required"
  | "unauthorized"
  | "network_error"
  | "request_failed"
  | "invalid_payload"

const SCHEME_CHAR = /^[a-z0-9+.-]$/i
const LETTER = /^[a-z]$/i
const URL_REST = /[^\s"'<>]*/y

/**
 * Replaces every URL in `text` (a scheme of a letter then letters, digits, `+`, `.` or `-`, then
 * `://` and at least one character up to whitespace, a quote or `<>`), so an error string cannot
 * carry an access URL anywhere. It anchors on each `://` and scans outwards, so it runs in linear
 * time on any input, and a long run of letters before the scheme cannot hide a URL.
 */
export function scrubUrls(text: string): string {
  let out = ""
  let from = 0
  let at = text.indexOf("://")
  while (at !== -1) {
    let start = at
    while (start > from && SCHEME_CHAR.test(text.charAt(start - 1))) start--
    while (start < at && !LETTER.test(text.charAt(start))) start++
    URL_REST.lastIndex = at + 3
    URL_REST.exec(text)
    const end = URL_REST.lastIndex
    if (start < at && end > at + 3) {
      out += text.slice(from, start) + "[url]"
      from = end
    }
    at = text.indexOf("://", Math.max(at + 3, from))
  }
  return out + text.slice(from)
}

/**
 * Text from SimpleFIN made safe to store and show: URLs replaced, control and format characters
 * (newlines, escapes, bidirectional overrides) turned into spaces, whitespace collapsed.
 */
export function cleanText(value: string): string {
  return scrubUrls(value)
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
}

export class SimpleFinError extends Error {
  readonly code: SimpleFinErrorCode
  constructor(code: SimpleFinErrorCode, message: string) {
    super(cleanText(message))
    this.name = "SimpleFinError"
    this.code = code
  }
}

export interface SimpleFinClient {
  getAccounts(params?: GetAccountsParams): Promise<SimpleFinAccounts>
}

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const text = (value: unknown): value is string => typeof value === "string"

function transactionOf(value: unknown): SimpleFinTransaction | undefined {
  if (!isRecord(value)) return undefined
  const { id, posted, amount, description, pending } = value
  if (!text(id) || id === "" || typeof posted !== "number") return undefined
  if (!Number.isSafeInteger(posted) || posted < 0) return undefined
  if (!text(description)) return undefined
  return {
    id,
    posted,
    amount,
    description,
    pending: pending === true,
    raw: value,
  }
}

function accountOf(value: unknown): SimpleFinAccount | undefined {
  if (!isRecord(value)) return undefined
  const { id, name, currency, balance } = value
  if (!text(id) || id === "" || !text(name) || !text(currency)) return undefined
  const balanceDate = value["balance-date"]
  const transactions: SimpleFinTransaction[] = []
  let rejected = 0
  const listed = value["transactions"]
  for (const entry of Array.isArray(listed) ? listed : []) {
    const transaction = transactionOf(entry)
    if (transaction === undefined) rejected++
    else transactions.push(transaction)
  }
  return {
    id,
    name,
    currency,
    balance,
    balanceDate:
      typeof balanceDate === "number" && Number.isSafeInteger(balanceDate)
        ? balanceDate
        : undefined,
    transactions,
    rejected,
  }
}

/** Parses a SimpleFIN Account Set. A record the ledger cannot use is refused, not guessed. */
export function parseAccountSet(data: unknown): SimpleFinAccounts {
  if (!isRecord(data) || !Array.isArray(data["accounts"])) {
    throw new SimpleFinError(
      "invalid_payload",
      "SimpleFIN answered without an accounts list"
    )
  }
  const accounts: SimpleFinAccount[] = []
  for (const entry of data["accounts"]) {
    const account = accountOf(entry)
    if (account === undefined) {
      throw new SimpleFinError(
        "invalid_payload",
        "SimpleFIN answered with an account missing its id, name or currency"
      )
    }
    accounts.push(account)
  }
  return { accounts, ...errorsOf(data) }
}

/**
 * The messages of a response's errors. SimpleFIN 2 sends `errlist`, entries of `{code, msg, conn_id,
 * account_id}`; the older `errors` is a list of strings. A `gen.` code is about the request as a
 * whole; a `con.` or `act.` code, or any older string, is about one connection or account, whose
 * transactions may then be missing.
 */
function errorsOf(data: Json): { errors: string[]; incomplete: boolean } {
  const errors = new Set<string>()
  let incomplete = false
  const add = (message: string): void => {
    const clean = cleanText(message)
    if (clean !== "") errors.add(clean)
  }
  const listed = data["errlist"]
  for (const entry of Array.isArray(listed) ? listed : []) {
    if (!isRecord(entry)) continue
    const code = text(entry["code"]) ? entry["code"] : ""
    const message = text(entry["msg"]) ? entry["msg"] : code
    if (message === "") continue
    add(message)
    if (!code.startsWith("gen.")) incomplete = true
  }
  const legacy = data["errors"]
  for (const entry of Array.isArray(legacy) ? legacy : []) {
    if (!text(entry)) continue
    add(entry)
    incomplete = true
  }
  return { errors: [...errors], incomplete }
}

/** Gate refusals that only reconnecting the credential clears. */
const CREDENTIAL_REFUSALS: ReadonlySet<string> = new Set([
  "grant_revoked",
  "connector_disabled",
  "credential_missing",
  "credential_invalid",
])

/** The most of an error body worth reading: SimpleFIN's messages are a sentence or two. */
const MAX_ERROR_BODY_CHARS = 4096
const MAX_ERROR_TEXT_CHARS = 300

interface Failure {
  /** The gate's refusal reason, when the gate (not SimpleFIN) answered. */
  reason: string | undefined
  /** SimpleFIN's own explanation of a refusal, cleaned. */
  detail: string
}

async function failureOf(response: Response): Promise<Failure> {
  let body: string
  try {
    body = (await response.text()).slice(0, MAX_ERROR_BODY_CHARS)
  } catch {
    return { reason: undefined, detail: "" }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    // A plain-text message is SimpleFIN's; an HTML error page is not worth showing.
    return {
      reason: undefined,
      detail: body.trimStart().startsWith("<")
        ? ""
        : cleanText(body).slice(0, MAX_ERROR_TEXT_CHARS),
    }
  }
  if (!isRecord(parsed)) return { reason: undefined, detail: "" }
  const reason = text(parsed["reason"]) ? parsed["reason"] : undefined
  const detail = errorsOf(parsed).errors.join("; ")
  return { reason, detail: detail.slice(0, MAX_ERROR_TEXT_CHARS) }
}

export function createSimpleFinClient(
  options: SimpleFinClientOptions
): SimpleFinClient {
  const send = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? SIMPLEFIN_TIMEOUT_MS
  const endpoint = new URL("/", options.proxyUrl).href
  return {
    async getAccounts(params: GetAccountsParams = {}) {
      const target = new URL(
        `https://${SIMPLEFIN_HOST}${SIMPLEFIN_ACCOUNTS_PATH}`
      )
      // Version 2 reports problems as `errlist`, each with a code, and says which connection.
      target.searchParams.set("version", "2")
      if (params.startDate !== undefined)
        target.searchParams.set("start-date", String(params.startDate))
      if (params.endDate !== undefined)
        target.searchParams.set("end-date", String(params.endDate))
      if (params.balancesOnly === true)
        target.searchParams.set("balances-only", "1")
      for (const account of params.accounts ?? [])
        target.searchParams.append("account", account)
      let response: Response
      try {
        response = await send(endpoint, {
          method: "GET",
          headers: {
            "x-eido-connector": SIMPLEFIN_CONNECTOR,
            "x-eido-target": target.toString(),
          },
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch {
        throw new SimpleFinError(
          "network_error",
          "the gate egress proxy could not be reached"
        )
      }
      if (!response.ok) {
        const { reason, detail } = await failureOf(response)
        if (
          response.status === 429 &&
          (reason === undefined || reason === "daily_limit")
        ) {
          // The gate's own budget, or Bridge's quota: either way nothing more is read today.
          throw new SimpleFinError(
            "daily_limit",
            "the daily SimpleFIN request limit is spent"
          )
        }
        if (reason !== undefined && CREDENTIAL_REFUSALS.has(reason)) {
          throw new SimpleFinError(
            "unauthorized",
            `the SimpleFIN credential is not usable (${reason}); reconnect it`
          )
        }
        if (response.status === 402) {
          throw new SimpleFinError(
            "payment_required",
            `SimpleFIN Bridge needs a payment before it answers again${detail === "" ? "" : `: ${detail}`}`
          )
        }
        throw new SimpleFinError(
          "request_failed",
          `SimpleFIN read failed with status ${String(response.status)}${reason === undefined ? "" : ` (${reason})`}${detail === "" ? "" : `: ${detail}`}`
        )
      }
      let data: unknown
      try {
        data = await response.json()
      } catch {
        throw new SimpleFinError(
          "invalid_payload",
          "SimpleFIN answered with invalid JSON"
        )
      }
      return parseAccountSet(data)
    },
  }
}
