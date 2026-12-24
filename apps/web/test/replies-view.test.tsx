// @vitest-environment happy-dom
import { describe, expect, test } from "vitest"
import { ReachabilityProvider } from "../components/reachability"
import { RepliesView } from "../components/replies-view"
import RepliesThing from "../components/things/replies"
import { gmail } from "./fixtures/connectors"
import type { Obligation } from "./fixtures/ledger"
import { businesses, DOC, NOW, PROPERTY, reply } from "./fixtures/ledger"
import { describeStates } from "./render-states"
import {
  answerFetch,
  cardPage,
  NETWORK_DOWN,
  refusal,
  type Asked,
} from "./thing-harness"

const page = cardPage()

const kai = reply(1)
const marina = reply(2, {
  party: "Harbor Marina",
  dueAt: "2026-10-22",
  source: {
    documentId: "b".repeat(64),
    span: { start: 0, end: 5 },
    title: "Winter storage form",
    occurredAt: "2026-10-21T15:00:00.000Z",
  },
})
const boatyard = reply(3, {
  action: "Waiting on Boatyard: Quote for the keel",
  party: "Boatyard",
  direction: "waiting",
  source: {
    documentId: "c".repeat(64),
    span: { start: 0, end: 5 },
    occurredAt: "2026-10-22T08:00:00.000Z",
  },
})

const saved = {
  intentId: "intent-9",
  tier: "auto",
  state: "executed",
  activityHref: "/?open=done&intent=intent-9",
  created: true,
}

function core({
  rows = [kai, marina, boatyard],
  draft = () => saved,
  change = ({ path }) => ({
    id: Number(path.split("/")[4]),
    status: path.endsWith("/reopen") ? "open" : "done",
  }),
  connectors = [gmail],
}: {
  rows?: readonly Obligation[]
  draft?: (asked: Asked) => unknown
  change?: (asked: Asked) => unknown
  connectors?: readonly (typeof gmail)[]
} = {}) {
  return answerFetch((asked) => {
    if (asked.path === "/healthz") return new Response(null, { status: 204 })
    if (asked.path === "/api/core/entities") return businesses
    if (asked.path === "/api/gate/connector-settings")
      return { connectors, asOf: "2026-10-22T12:00:00.000Z" }
    if (asked.path === "/api/core/replies/draft") return draft(asked)
    if (asked.method === "POST") return change(asked)
    return {
      obligations: rows.filter(
        (row) => row.direction === asked.query["direction"]
      ),
      nextOffset: null,
    }
  })
}
const posts = (asked: readonly Asked[]) =>
  asked.filter(({ method }) => method === "POST")
const owed = () => page.rows("Waiting for you")

describe("replies the owner owes", () => {
  test("the card says who waits, what about and since when, newest first", async () => {
    const asked = core()
    await page.show(<RepliesView size="card" now={NOW} />)
    expect(owed()).toEqual([
      "Harbor MarinaWinter storage form, 1 dayDraftDone",
      "Kai MercerDinner on Sunday, 4 daysDraftDone",
    ])
    expect(page.href("Kai Mercer")).toBe(
      `/?open=document&id=${DOC}&start=0&end=20`
    )
    expect(
      asked
        .filter(({ path }) => path === "/api/core/obligations")
        .map(({ query }) => query)
    ).toEqual(
      ["owed", "waiting"].map((direction) => ({
        status: "open",
        direction,
        order: "newest",
        limit: "200",
      }))
    )
    await page.press("1 owed to you")
    expect(page.open).toHaveBeenCalledWith("replies", {}, { full: true })
  })

  test("the card keeps to five and counts the rest", async () => {
    core({ rows: [1, 2, 3, 4, 5, 6, 7].map((id) => reply(id)) })
    await page.show(
      <RepliesThing params={{ entity: PROPERTY.id }} size="card" />
    )
    expect(owed()).toHaveLength(5)
    await page.press("2 more")
    expect(page.open).toHaveBeenCalledWith(
      "replies",
      { entity: PROPERTY.id },
      { full: true }
    )
  })

  test("full size also has whom the owner waits for, and the business filter", async () => {
    const asked = core()
    await page.show(<RepliesThing params={{}} size="full" />)
    const waiting = page.el().querySelector("section li")
    expect(waiting?.textContent).toMatch(/^BoatyardQuote for the keel, .*Done$/)
    await page.press("Property")
    expect(asked.at(-1)?.query["entity"]).toBe(PROPERTY.id)
  })

  test("a mail with no sender or date still has its row", async () => {
    core({
      rows: [
        reply(1, {
          party: null,
          source: { documentId: DOC, span: { start: 0, end: 1 } },
        }),
      ],
    })
    await page.show(<RepliesView size="card" now={NOW} />)
    expect(owed()).toEqual(["UnknownDinner on SundayDraftDone"])
  })

  test("Done takes it off the owner's hands in place, and Undo puts it back", async () => {
    const asked = core()
    await page.show(<RepliesView size="card" now={NOW} />)
    await page.press("Done: Kai Mercer")
    expect(posts(asked).map(({ path }) => path)).toEqual([
      "/api/core/obligations/1/resolve",
    ])
    expect(owed()[1]).toBe("Kai MercerDinner on Sunday, doneUndo")
    await page.press("Undo: Kai Mercer")
    expect(posts(asked)[1]?.path).toBe("/api/core/obligations/1/reopen")
    expect(owed()[1]).toBe("Kai MercerDinner on Sunday, 4 daysDraftDone")
  })

  test.each([
    ["not_found", 404, "This thread is gone. Reload the page."],
    [
      "invalid_transition",
      409,
      "This thread is no longer open. Reload the page.",
    ],
    ["unauthenticated", 401, "Sign in again to change this thread."],
    ["forbidden", 403, "You do not have access to change threads."],
    [
      "internal",
      500,
      "Eido could not save this. Nothing was changed. Try again.",
    ],
  ])("a Done that fails with %s says why", async (code, status, message) => {
    core({ change: () => refusal(code, status) })
    await page.show(<RepliesView size="card" now={NOW} />)
    await page.press("Done: Kai Mercer")
    expect(page.alert()).toBe(message)
    expect(page.find("Done: Kai Mercer")).toHaveLength(1)
  })
})

describe("Draft", () => {
  test("one press asks once, and the row then leads to the draft", async () => {
    let finish: (answer: unknown) => void = () => undefined
    const asked = core({
      draft: () => new Promise((resolve) => (finish = resolve)),
    })
    await page.show(<RepliesView size="card" now={NOW} />)
    await page.press("Draft a reply to Kai Mercer")
    expect(page.text()).toContain("Drafting reply…")
    await page.press("Draft a reply to Kai Mercer")
    expect(posts(asked).map(({ body }) => body)).toEqual([{ obligationId: 1 }])
    finish(saved)
    await page.settle()
    expect(page.href("Draft saved")).toBe("/?open=done&intent=intent-9")
    expect(page.find("Draft a reply to Harbor Marina")).toHaveLength(1)
  })

  test("a thread that has a draft says so instead of offering another", async () => {
    core({ rows: [reply(1, { hasDraftIntent: true })] })
    await page.show(<RepliesView size="card" now={NOW} />)
    expect(page.href("Draft saved")).toBe("/?open=done")
    expect(page.find("Draft a reply to Kai Mercer")).toHaveLength(0)
  })

  test.each([
    [
      "no_draft",
      422,
      "Eido could not write a draft for this thread. Try again.",
    ],
    ["busy", 503, "Too many drafts this hour. Try again later."],
    [
      "gate_unavailable",
      503,
      "Gate unreachable. Nothing was saved. Try again.",
    ],
    [
      "invalid_transition",
      409,
      "This reply is no longer open. Reload the page.",
    ],
    ["invalid", 422, "This thread cannot be drafted from here."],
    [
      "not_found",
      404,
      "Cannot draft this reply: it may be gone, or no local model is set up.",
    ],
    ["unauthenticated", 401, "Sign in again to draft a reply."],
    ["forbidden", 403, "You do not have access to draft replies."],
    ["internal", 500, "Draft failed. Nothing was saved. Try again."],
  ])("a failure with %s says why", async (code, status, message) => {
    core({ draft: () => refusal(code, status) })
    await page.show(<RepliesView size="card" now={NOW} />)
    await page.press("Draft a reply to Kai Mercer")
    expect(page.alert()).toBe(message)
  })

  test("a paused connector leads to Connections, and the press can be tried again", async () => {
    let paused = true
    core({
      draft: () => (paused ? refusal("connector_paused", 409) : saved),
    })
    await page.show(<RepliesView size="card" now={NOW} />)
    await page.press("Draft a reply to Kai Mercer")
    expect(page.alert()).toBe(
      "Mail connector paused. Nothing was drafted. Open Connections"
    )
    expect(page.href("Open Connections")).toBe("/?open=connections")
    paused = false
    await page.press("Draft a reply to Kai Mercer")
    expect(page.alert()).toBeNull()
    expect(page.find("Draft saved")).toHaveLength(1)
  })
})

describe("keys", () => {
  const focused = () => document.activeElement?.textContent

  test("j and k go through the rows and stop at the ends; the focused link opens the thread", async () => {
    core()
    await page.show(<RepliesView size="card" now={NOW} />)
    expect((await page.key("j")).defaultPrevented).toBe(true)
    expect(focused()).toBe("Harbor Marina")
    await page.key("j")
    expect(focused()).toBe("Kai Mercer")
    expect(document.activeElement?.getAttribute("href")).toContain(DOC)
    await page.key("j")
    expect(focused()).toBe("Kai Mercer")
    await page.key("k")
    expect(focused()).toBe("Harbor Marina")
  })

  test("d drafts the focused reply once, and nothing with none focused", async () => {
    const asked = core()
    await page.show(<RepliesView size="card" now={NOW} />)
    expect((await page.key("d")).defaultPrevented).toBe(false)
    await page.key("j")
    expect((await page.key("d")).defaultPrevented).toBe(true)
    await page.key("d")
    await page.key("d", { repeat: true })
    expect(posts(asked).map(({ body }) => body)).toEqual([{ obligationId: 2 }])
  })

  test("d does nothing for one that is done", async () => {
    const asked = core()
    await page.show(<RepliesView size="card" now={NOW} />)
    await page.key("j")
    await page.press("Done: Harbor Marina")
    await page.key("d")
    expect(posts(asked)).toHaveLength(1)
  })

  test("only the card the keys are for answers: the focused one, else the last", async () => {
    core()
    await page.show(
      <>
        <RepliesView size="card" now={NOW} />
        <div data-card-keys="a r">
          <button>In another card</button>
        </div>
      </>
    )
    await page.key("j")
    expect(focused()).not.toBe("Harbor Marina")
    page.get("Done: Kai Mercer").focus()
    await page.key("k")
    expect(focused()).toBe("Harbor Marina")
    page.get("In another card").focus()
    await page.key("j")
    expect(focused()).toBe("In another card")
  })

  test("not while the owner types, holds a modifier, or a dialog is on top", async () => {
    core()
    await page.show(
      <>
        <input aria-label="box" />
        <RepliesView size="card" now={NOW} />
      </>
    )
    page.el().querySelector("input")?.focus()
    expect((await page.key("j")).defaultPrevented).toBe(false)
    page.el().querySelector("input")?.blur()
    expect((await page.key("j", { metaKey: true })).defaultPrevented).toBe(
      false
    )
    const dialog = document.createElement("div")
    dialog.setAttribute("role", "dialog")
    document.body.appendChild(dialog)
    expect((await page.key("j")).defaultPrevented).toBe(false)
    dialog.remove()
    expect((await page.key("j")).defaultPrevented).toBe(true)
  })

  test("in a dialog of its own, full size, the card still answers", async () => {
    core()
    await page.show(
      <div role="dialog">
        <RepliesView now={NOW} />
      </div>
    )
    await page.key("j")
    expect(focused()).toBe("Harbor Marina")
  })

  test("nothing to go through leaves the key alone", async () => {
    core({ rows: [] })
    await page.show(<RepliesView size="card" now={NOW} />)
    expect((await page.key("j")).defaultPrevented).toBe(false)
  })
})

describe("what is around the list", () => {
  test("with none owed the title says so", async () => {
    core({ rows: [boatyard] })
    await page.show(<RepliesView size="card" now={NOW} />)
    expect(page.title()).toBe("You owe no replies")
    expect(page.text()).toContain("Nobody is waiting to hear from you.")
    expect(page.find("1 owed to you")).toHaveLength(1)
  })

  test("a paused mailbox is named, since its threads are missing", async () => {
    core({ connectors: [{ ...gmail, enabled: false }] })
    await page.show(<RepliesView size="card" now={NOW} />)
    expect(page.text()).toContain("Gmail paused: its threads are not included.")
  })

  test("with the Mac away the buttons are off and say why", async () => {
    const asked = answerFetch(({ path }) =>
      path === "/healthz"
        ? NETWORK_DOWN
        : path === "/api/core/entities"
          ? businesses
          : { obligations: [kai], nextOffset: null }
    )
    await page.show(
      <ReachabilityProvider>
        <RepliesView size="card" now={NOW} />
      </ReachabilityProvider>
    )
    await page.settle()
    for (const name of ["Draft a reply to Kai Mercer", "Done: Kai Mercer"]) {
      expect(page.get(name)).toHaveProperty("disabled", true)
      expect(page.get(name).title).toBe("Unavailable offline")
    }
    await page.key("j")
    await page.key("d")
    expect(posts(asked)).toEqual([])
  })
})

const settle = async () => {
  await page.settle()
  await page.settle()
}
describeStates("replies states", [
  {
    state: "loading",
    render: () => <RepliesView size="card" now={NOW} />,
    role: "status",
    message: "Loading replies…",
  },
  {
    state: "empty",
    render: () => {
      core({ rows: [] })
      return <RepliesView now={NOW} />
    },
    settle,
    role: "status",
    message: "Nobody is waiting to hear from you.",
  },
  {
    state: "nobody owes the owner",
    render: () => {
      core({ rows: [kai] })
      return <RepliesView now={NOW} />
    },
    settle,
    role: "status",
    selector: "section [role=status]",
    message: "Nobody owes you a reply.",
  },
  {
    state: "only one direction can be read",
    render: () => {
      answerFetch(({ query }) =>
        query["direction"] === "owed"
          ? { obligations: [kai], nextOffset: null }
          : NETWORK_DOWN
      )
      return <RepliesView now={NOW} />
    },
    settle,
    role: "alert",
    message: "Couldn't load your replies.",
  },
])
