import type {
  ProtonDriveHTTPClient,
  ProtonDriveHTTPClientBlobRequest,
  ProtonDriveHTTPClientJsonRequest,
} from "@protontech/drive-sdk"
import { ReaderError } from "./errors.ts"

// The only way out of this process. Whatever the SDK asks for, a request leaves only when it reads
// something through a share link: the two steps that open the link, a folder's listing, items'
// metadata, a file's revision and its encrypted blocks. Every request that would change something
// in Drive is refused here, before it is sent.

const API = "https://drive-api.proton.me"
/** How Proton asks other clients to name themselves. */
const APP_VERSION = "external-drive-eido@0.1.0-alpha"
/** What a share link's permissions are when it only lets people view. */
const VIEW_ONLY = 4

const ID = "[A-Za-z0-9_=-]+"
const READS: readonly (readonly ["GET" | "POST", RegExp])[] = [
  ["GET", new RegExp(`^/drive/urls/${ID}/info$`)],
  ["POST", new RegExp(`^/drive/urls/${ID}/auth$`)],
  [
    "GET",
    new RegExp(`^/drive/unauth/v2/volumes/${ID}/folders/${ID}/children$`),
  ],
  ["POST", new RegExp(`^/drive/unauth/v2/volumes/${ID}/links$`)],
  [
    "GET",
    new RegExp(`^/drive/unauth/v2/volumes/${ID}/files/${ID}/revisions/${ID}$`),
  ],
]

/** Whether an API request is one of the reads above. */
export function isApiRead(method: string, address: string): boolean {
  const url = URL.parse(address)
  return (
    url !== null &&
    url.origin === API &&
    url.username === "" &&
    url.password === "" &&
    READS.some(([verb, path]) => verb === method && path.test(url.pathname))
  )
}

/** Whether a request fetches an encrypted block from one of Proton's storage hosts. */
export function isBlockRead(method: string, address: string): boolean {
  const url = URL.parse(address)
  return (
    url !== null &&
    method === "GET" &&
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.hostname.endsWith(".proton.me")
  )
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

/**
 * Refuses a link that lets anyone change the folder, from Proton's own answer when it opens. The
 * SDK reads a permission it does not know as "viewer", so the number is checked here instead.
 */
async function requireViewOnly(response: Response): Promise<void> {
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => undefined)
  const share = isRecord(body) ? body["Share"] : undefined
  if (!isRecord(share)) throw new ReaderError("link_refused")
  if (share["PublicPermissions"] !== VIEW_ONLY)
    throw new ReaderError("not_view_only")
}

/**
 * How many more requests may leave. The SDK follows a listing page after page for as long as the
 * server says there is another, so each thing asked of the reader gets a number of its own.
 */
export type Allowance = { left: number }

export function createHttpClient(
  allowance: Allowance,
  send: typeof fetch = fetch
): ProtonDriveHTTPClient {
  const spend = (): void => {
    if (allowance.left <= 0) throw new ReaderError("too_many_requests")
    allowance.left -= 1
  }
  const init = (
    request: ProtonDriveHTTPClientJsonRequest | ProtonDriveHTTPClientBlobRequest
  ): RequestInit => {
    const headers = new Headers(request.headers)
    headers.set("x-pm-appversion", APP_VERSION)
    const timeout = AbortSignal.timeout(request.timeoutMs)
    return {
      method: request.method,
      headers,
      redirect: "error",
      credentials: "omit",
      signal:
        request.signal === undefined
          ? timeout
          : AbortSignal.any([request.signal, timeout]),
    }
  }
  /**
   * Ends at once when Proton asks for fewer requests. The SDK would wait and ask again for minutes;
   * eido's next sync, hours later, is a better time.
   */
  const heed = (response: Response): Response => {
    if (response.status === 429) throw new ReaderError("rate_limited")
    return response
  }
  return {
    async fetchJson(request) {
      if (!isApiRead(request.method, request.url))
        throw new ReaderError("not_a_read")
      spend()
      const response = heed(
        await send(request.url, {
          ...init(request),
          ...("json" in request && request.json !== undefined
            ? { body: JSON.stringify(request.json) }
            : {}),
        })
      )
      if (response.ok && new URL(request.url).pathname.endsWith("/auth"))
        await requireViewOnly(response)
      return response
    },
    async fetchBlob(request) {
      if (!isBlockRead(request.method, request.url))
        throw new ReaderError("not_a_read")
      spend()
      return heed(
        await send(request.url, init(request)).catch((): never => {
          throw new ReaderError("unreachable", new URL(request.url).hostname)
        })
      )
    },
  }
}
