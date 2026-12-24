// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from "vitest"
import { AskAbout } from "../components/ask-about"
import { askAboutDocument } from "../lib/ask-about"
import {
  LEASE_SHA,
  member,
  startedThread,
  THREAD_ID,
} from "./fixtures/collections"
import { answerFetch, cardPage, NETWORK_DOWN, refusal } from "./thing-harness"

const push = vi.fn()
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
beforeEach(() => push.mockClear())

const page = cardPage()

type Held = { id: string; name: string; archived?: true; holds: string[] }

/** Core's collections as it keeps them: names are unique, archived ones included. */
function core(held: Held[], broken?: "create" | "members" | "thread") {
  const summary = ({ id, name, holds }: Held) => ({
    id,
    name,
    documentCount: holds.length,
    createdAt: "2026-10-01T00:00:00.000Z",
  })
  return answerFetch(({ method, path, query, body }) => {
    if (path === "/api/core/documents")
      return {
        documents: (
          held.find(({ id }) => id === query["collection"])?.holds ?? []
        ).map((sha256) => member(sha256, "x", null)),
        nextOffset: null,
      }
    if (path === "/api/core/conversations")
      return broken === "thread"
        ? NETWORK_DOWN
        : Response.json(startedThread("any", "any"), { status: 201 })
    if (path.endsWith("/members")) {
      if (broken === "members") return NETWORK_DOWN
      const found = held.find(({ id }) => path.includes(id))
      found?.holds.push(LEASE_SHA)
      return found === undefined ? undefined : summary(found)
    }
    if (method === "GET")
      return {
        collections: held
          .filter(({ archived }) => archived !== true)
          .map(summary),
      }
    if (broken === "create") return NETWORK_DOWN
    const { name } = body as { name: string }
    if (held.some((one) => one.name.toLowerCase() === name.toLowerCase()))
      return refusal("duplicate_name", 409)
    const made: Held = { id: `new-${String(held.length)}`, name, holds: [] }
    held.push(made)
    return Response.json(summary(made), { status: 201 })
  })
}
const ask = (name = "Lease.pdf") =>
  askAboutDocument({ sha256: LEASE_SHA, name }, new AbortController().signal)
const bodies = (asked: ReturnType<typeof answerFetch>, path: string) =>
  asked
    .filter((one) => one.method !== "GET" && one.path.endsWith(path))
    .map(({ body }) => body)

describe("askAboutDocument", () => {
  test("puts the document in a collection of its own and starts a chat on it", async () => {
    const asked = core([])
    expect(await ask()).toBe(THREAD_ID)
    expect(asked.map(({ method, body }) => [method, body])).toEqual([
      ["POST", { name: "Lease.pdf" }],
      ["PUT", { sha256s: [LEASE_SHA] }],
      ["POST", { collectionId: "new-0", title: "Lease.pdf" }],
    ])
  })

  test("asking again uses the same collection", async () => {
    const held: Held[] = [{ id: "c1", name: "lease.PDF", holds: [LEASE_SHA] }]
    const asked = core(held)
    expect(await ask()).toBe(THREAD_ID)
    expect(held).toHaveLength(1)
    expect(bodies(asked, "/conversations")).toEqual([
      { collectionId: "c1", title: "Lease.pdf" },
    ])
  })

  test.each<[string, Held]>([
    [
      "another document's",
      { id: "c1", name: "Lease.pdf", holds: ["f".repeat(64)] },
    ],
    [
      "a larger one",
      { id: "c1", name: "Lease.pdf", holds: [LEASE_SHA, "f".repeat(64)] },
    ],
    [
      "an archived one",
      { id: "c1", name: "Lease.pdf", archived: true, holds: [LEASE_SHA] },
    ],
  ])("never uses %s of the same name", async (_, taken) => {
    const asked = core([taken])
    expect(await ask()).toBe(THREAD_ID)
    expect(bodies(asked, "/collections")).toEqual([
      { name: "Lease.pdf" },
      { name: "Lease.pdf 2" },
    ])
    expect(bodies(asked, "/conversations")).toEqual([
      { collectionId: "new-1", title: "Lease.pdf" },
    ])
  })

  test("a long name is cut to what core takes, its number included", async () => {
    const long = "n".repeat(250)
    const asked = core([
      { id: "c1", name: "n".repeat(100), archived: true, holds: [] },
    ])
    expect(await ask(long)).toBe(THREAD_ID)
    expect(bodies(asked, "/collections")).toEqual([
      { name: "n".repeat(100) },
      { name: `${"n".repeat(98)} 2` },
    ])
    expect(bodies(asked, "/conversations")).toMatchObject([
      { title: "n".repeat(200) },
    ])
  })

  test.each(["create", "members", "thread"] as const)(
    "gives nothing when %s fails",
    async (broken) => {
      core([], broken)
      expect(await ask()).toBeNull()
    }
  )

  test("gives up when every name is taken", async () => {
    core(
      [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
        id: `c${String(n)}`,
        name: n === 1 ? "Lease.pdf" : `Lease.pdf ${String(n)}`,
        archived: true,
        holds: [],
      }))
    )
    expect(await ask()).toBeNull()
  })
})

describe("the button", () => {
  test("goes to the chat once it exists, and asks for one only", async () => {
    let finish: (id: string | null) => void = () => undefined
    const start = vi.fn(
      () => new Promise<string | null>((resolve) => (finish = resolve))
    )
    await page.show(<AskAbout start={start} />)
    await page.press("Ask about this")
    await page.press("Ask about this")
    expect(start).toHaveBeenCalledTimes(1)
    finish("a b")
    await page.settle()
    expect(push).toHaveBeenCalledExactlyOnceWith("/?thread=a+b")
  })

  test("says when it could not start", async () => {
    await page.show(<AskAbout start={() => Promise.resolve(null)} />)
    await page.press("Ask about this")
    expect(page.alert()).toBe("Couldn't start a chat about this. Try again.")
    expect(push).not.toHaveBeenCalled()
  })

  test("a card that closed meanwhile takes the owner nowhere", async () => {
    let finish: (id: string | null) => void = () => undefined
    await page.show(
      <AskAbout start={() => new Promise((resolve) => (finish = resolve))} />
    )
    await page.press("Ask about this")
    await page.show(null)
    finish("t1")
    await page.settle()
    expect(push).not.toHaveBeenCalled()
  })
})
