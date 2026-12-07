import { NextRequest, type NextResponse } from "next/server"

import type { FakeAuth0, LoginStart } from "./fake-auth0"

// One browser for the Auth0 sign-in tests: a cookie jar, the redirects between the app's proxy
// and the fake tenant, and nothing else. It calls the app's real `proxy()` for every request on
// the app's origin and the fake tenant's Universal Login steps for every request to its host.
// Imported by tests only (`web-test-fixtures-are-test-only`).

type Stored = {
  readonly name: string
  readonly value: string
  readonly path: string
}

/** What the proxy did with one request. */
export type Outcome =
  | { readonly kind: "next" }
  | { readonly kind: "rewrite"; readonly to: string }
  | { readonly kind: "redirect"; readonly to: URL }
  | {
      readonly kind: "response"
      readonly status: number
      readonly body: string
    }

export type Hop = {
  readonly path: string
  readonly outcome: Outcome
  /** Every Set-Cookie header of the response, as sent. */
  readonly setCookies: readonly string[]
}

export type Navigation = {
  /** Every request to the app on the way, in order. */
  readonly hops: readonly Hop[]
  /** The last app outcome. */
  readonly last: Outcome
  /** Set when the browser ended on the tenant's login page. */
  readonly login: Extract<LoginStart, { kind: "email_prompt" }> | null
  /** The `/authorize` request the app sent the browser to, when it did. */
  readonly authorizeUrl: URL | null
  /** The tenant refused the request (a bad client, callback or logout URL). */
  readonly tenantError: string | null
}

function parseSetCookie(header: string): {
  stored: Stored
  expired: boolean
} {
  const [pair = "", ...attrs] = header.split(";").map((part) => part.trim())
  const eq = pair.indexOf("=")
  const name = pair.slice(0, eq)
  const value = pair.slice(eq + 1)
  let path = "/"
  let expired = value === ""
  for (const attr of attrs) {
    const [key = "", val = ""] = attr.split("=")
    if (key.toLowerCase() === "path") path = val
    if (key.toLowerCase() === "max-age" && Number(val) <= 0) expired = true
    if (key.toLowerCase() === "expires" && Date.parse(val) <= Date.now())
      expired = true
  }
  return { stored: { name, value, path }, expired }
}

export function createFakeBrowser(input: {
  readonly appOrigin: string
  readonly tenant: FakeAuth0
  readonly proxy: (request: NextRequest) => Promise<NextResponse>
}) {
  const jar = new Map<string, Stored>()
  const app = new URL(input.appOrigin)
  const tenantHost = new URL(input.tenant.issuer).host

  const cookieHeader = (pathname: string): string =>
    [...jar.values()]
      .filter(
        (c) =>
          c.path === "/" ||
          pathname === c.path ||
          pathname.startsWith(`${c.path}/`)
      )
      .map((c) => `${c.name}=${c.value}`)
      .join("; ")

  const absorb = (response: NextResponse): string[] => {
    const headers = response.headers.getSetCookie()
    for (const header of headers) {
      const { stored, expired } = parseSetCookie(header)
      const key = `${stored.path} ${stored.name}`
      if (expired) jar.delete(key)
      else jar.set(key, stored)
    }
    return headers
  }

  const classify = async (response: NextResponse): Promise<Outcome> => {
    const rewrite = response.headers.get("x-middleware-rewrite")
    if (rewrite !== null) {
      const to = new URL(rewrite)
      return { kind: "rewrite", to: `${to.pathname}${to.search}` }
    }
    const location = response.headers.get("location")
    if (location !== null && response.status >= 300 && response.status < 400)
      return { kind: "redirect", to: new URL(location, input.appOrigin) }
    if (response.headers.get("x-middleware-next") === "1")
      return { kind: "next" }
    return {
      kind: "response",
      status: response.status,
      body: await response.text(),
    }
  }

  /** One request to the app: no redirect is followed. */
  const request = async (
    pathAndQuery: string,
    method = "GET"
  ): Promise<Hop> => {
    const url = new URL(pathAndQuery, input.appOrigin)
    const cookie = cookieHeader(url.pathname)
    const response = await input.proxy(
      new NextRequest(url, {
        method,
        headers: cookie === "" ? {} : { cookie },
      })
    )
    const setCookies = absorb(response)
    return { path: pathAndQuery, outcome: await classify(response), setCookies }
  }

  /**
   * Opens a page and follows redirects the way a browser would: on the app's origin through the
   * proxy, to the tenant's `/authorize` as far as its login page (or straight back when the
   * tenant already has a session), and through the tenant's logout.
   */
  const navigate = async (
    pathAndQuery: string,
    method = "GET"
  ): Promise<Navigation> => {
    const hops: Hop[] = []
    let next = pathAndQuery
    let nextMethod = method
    for (let i = 0; i < 12; i += 1) {
      const hop = await request(next, nextMethod)
      hops.push(hop)
      nextMethod = "GET"
      if (hop.outcome.kind !== "redirect")
        return {
          hops,
          last: hop.outcome,
          login: null,
          authorizeUrl: null,
          tenantError: null,
        }
      const to = hop.outcome.to
      if (to.host === app.host) {
        next = `${to.pathname}${to.search}`
        continue
      }
      if (to.host !== tenantHost)
        throw new Error(`the proxy redirected off site: ${to.href}`)
      if (to.pathname === "/authorize") {
        const start = input.tenant.startLogin(to.href)
        if (start.kind === "error")
          return {
            hops,
            last: hop.outcome,
            login: null,
            authorizeUrl: to,
            tenantError: start.reason,
          }
        if (start.kind === "email_prompt")
          return {
            hops,
            last: hop.outcome,
            login: start,
            authorizeUrl: to,
            tenantError: null,
          }
        next = `${new URL(start.url).pathname}${new URL(start.url).search}`
        continue
      }
      const logout = input.tenant.logout(to.href)
      if (logout.kind === "error")
        return {
          hops,
          last: hop.outcome,
          login: null,
          authorizeUrl: null,
          tenantError: logout.reason,
        }
      const back = new URL(logout.url)
      next = `${back.pathname}${back.search}`
    }
    throw new Error("too many redirects")
  }

  /** Walks the whole sign-in for `email`: login page, emailed code, callback, and on to the page. */
  const signIn = async (
    email: string,
    pathAndQuery: string
  ): Promise<Navigation> => {
    const start = await navigate(pathAndQuery)
    if (start.login === null) return start
    const sent = input.tenant.submitEmail(start.login.tx, email)
    if (sent.kind !== "code_sent") return start
    const code = input.tenant.mailbox.at(-1)?.code ?? ""
    const result = input.tenant.submitCode(start.login.tx, code)
    if (result.kind !== "redirect") return start
    const back = new URL(result.url)
    const finished = await navigate(`${back.pathname}${back.search}`)
    return { ...finished, hops: [...start.hops, ...finished.hops] }
  }

  return {
    request,
    navigate,
    signIn,
    /** The names of the cookies the browser holds for the app. */
    cookieNames: (): string[] => [...jar.values()].map((c) => c.name),
    cookie: (name: string): string | undefined =>
      [...jar.values()].find((c) => c.name === name)?.value,
    /** The Cookie header the browser would send to `pathname`. */
    cookieHeader,
    /** A cookie another service set, as the browser would store it. */
    setCookie: (name: string, value: string, path = "/"): void => {
      jar.set(`${path} ${name}`, { name, value, path })
    },
  }
}
