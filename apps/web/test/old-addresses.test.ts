import { describe, expect, test } from "vitest"
import {
  chatAddress,
  hashTarget,
  oldAddressRedirects,
} from "../lib/old-addresses"
import { openedThing } from "../lib/things"

const ORIGIN = "https://eido.example.invalid"

// Every page there was before the chat, and what each address opens now.
const PAGES: [string, string][] = [
  ["/queue", "/?open=waiting"],
  ["/queue?intent=int_1", "/?open=waiting&intent=int_1"],
  ["/ask", "/"],
  ["/ask?thread=conv-1", "/?thread=conv-1"],
  ["/ask?search=roof", "/?open=chats&search=roof"],
  [
    "/ask?search=roof&conversation=c1&turn=t1",
    "/?open=chats&search=roof&conversation=c1&turn=t1",
  ],
  ["/ask?conversation=c1", "/?open=chats&conversation=c1"],
  ["/activity?intent=int_1", "/?open=done&intent=int_1"],
  ["/activity?run=run-1", "/?open=done&run=run-1"],
  ["/activity#not-run", "/?open=done#not-run"],
  ["/ledger?status=overdue", "/?open=bills&status=overdue"],
  ["/ledger/replies?entity=2", "/?open=replies&entity=2"],
  ["/ledger/transactions?account=a", "/?open=money&account=a"],
  ["/documents?source=gmail", "/?open=documents&source=gmail"],
  ["/documents/collections?collection=c", "/?open=collections&collection=c"],
  ["/documents/ab12?start=3&end=9", "/?open=document&id=ab12&start=3&end=9"],
  ["/connectors#gmail", "/?open=connections#gmail"],
  ["/profile", "/?open=you"],
  ["/settings", "/?open=look"],
  ["/settings/assistant", "/?open=access"],
  ["/settings/access", "/?open=access"],
  [
    "/settings/access?thing=area%3Atodos&party=claude",
    "/?open=access&thing=area%3Atodos&party=claude",
  ],
  ["/settings/pass", "/?open=pass"],
  ["/settings/drive", "/?open=drive"],
  ["/settings/folders/edit", "/?open=folders"],
  ["/settings/folders/review?list=edited", "/?open=folders-review&list=edited"],
  ["/settings/recovery", "/?open=recovery"],
  ["/admin", "/?open=health"],
  [
    "/admin/connectors?google=gmail&connected=healthy",
    "/?open=connections&google=gmail&connected=healthy",
  ],
  ["/admin/connectors/messages?saved=1", "/?open=messages&saved=1"],
  ["/admin/connectors/messages/review", "/?open=messages-review"],
  ["/admin/model", "/?open=model"],
  ["/admin/devices", "/?open=devices"],
  ["/admin/inference", "/?open=model"],
  ["/admin/dev", "/?open=dev"],
]

/** What Next does with the table: the first row whose path and query fit, with the query kept. */
function redirected(url: URL): string | null {
  for (const { source, destination, has } of oldAddressRedirects()) {
    if (has?.some(({ key }) => !url.searchParams.has(key))) continue
    const pattern = new RegExp(
      `^${source.replace(":id", "(?<id>[^/]+)")}$`
    ).exec(url.pathname)
    if (!pattern) continue
    const target = new URL(
      destination.replace(":id", pattern.groups?.["id"] ?? ""),
      ORIGIN
    )
    for (const [name, value] of url.searchParams)
      target.searchParams.append(name, value)
    return `${target.pathname}${target.search}${url.hash}`
  }
  return null
}

describe("every old address", () => {
  test.each(PAGES)("%s opens %s, by redirect and in the chat", (old, now) => {
    const url = new URL(old, ORIGIN)
    expect(redirected(url)).toBe(now)
    expect(chatAddress(url)).toBe(now)
    // What it carries survives being read as a thing.
    const { search } = new URL(now, ORIGIN)
    const kept = [...new URLSearchParams(search)].filter(
      ([name]) => name !== "open"
    )
    if (search.startsWith("?open="))
      expect(openedThing(search)?.params).toEqual(Object.fromEntries(kept))
  })

  test("each redirect is a 307, so a browser asks again after an update", () => {
    expect(
      new Set(oldAddressRedirects().map(({ statusCode }) => statusCode))
    ).toEqual(new Set([307]))
  })
})

test.each(["/unlock", "/enroll", "/recover", "/healthz", "/", "/queue/x/y"])(
  "%s is not an old address",
  (path) => expect(chatAddress(new URL(path, ORIGIN))).toBeNull()
)

describe("hashTarget", () => {
  test("names a connection, or what an old settings section became", () => {
    expect(hashTarget("connections", "#proton-mail")).toEqual({
      kind: "connections",
      params: { connector: "proton-mail" },
    })
    expect(hashTarget("connections", "#connector-proton-mail")).toEqual({
      kind: "connections",
      params: { connector: "proton-mail" },
    })
    expect(hashTarget("look", "#devices")).toEqual({ kind: "devices" })
    expect(hashTarget("look", "#about")).toEqual({ kind: "health" })
  })

  test.each([
    ["look", ""],
    ["look", "#constructor"],
    ["done", "#not-run"],
    ["connections", "#%E0%A4%A"],
  ] as const)("%s with %j changes nothing", (kind, hash) =>
    expect(hashTarget(kind, hash)).toBeNull()
  )
})
