// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { CoreApiMailList } from "@eido/schemas"
import { MailCountProvider } from "@/components/mail-count"
import { MailView } from "@/components/mail-view"
import { PhoneTabBar } from "@/components/phone-tab-bar"
import { takeAskSeed } from "@/lib/ask-seed"
import {
  archiveIntent,
  DOCS,
  emptyList,
  MAIL_NOW,
  mailList,
  PERSONAL,
  shopSender,
} from "./fixtures/mail"
import {
  click,
  control,
  get,
  mount,
  press,
  says,
  shows,
  type,
  unmount,
} from "./mail-harness"
import { cancels, coreError, prepared, signs, stubMail } from "./mail-server"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

vi.setConfig({ testTimeout: WAITING_TEST_TIMEOUT_MS })
const push = vi.fn()
vi.mock("next/link", () => ({ default: "a" }))
vi.mock("next/navigation", () => ({
  usePathname: () => "/mail",
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}))

let wide = true

beforeEach(() => {
  vi.useFakeTimers({ now: MAIL_NOW, toFake: ["Date"] })
  wide = true
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: wide,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList
  )
  push.mockClear()
  window.history.replaceState(null, "", "/mail")
})
afterEach(() => {
  unmount()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function openPage(routes: Parameters<typeof stubMail>[0] = {}) {
  const server = stubMail(routes)
  mount(<MailView />)
  await shows("Dana Roofer")
  return server
}

const search = () =>
  document.querySelector<HTMLInputElement>('input[type="search"]')
const rowOf = (doc: string) =>
  document.querySelector<HTMLElement>(`[data-mail-row="${doc}"]`)
const pane = () =>
  document.querySelector('[aria-label="Open message"]')?.textContent ?? ""
const url = () => window.location.pathname + window.location.search
const openRow = (doc: string) =>
  act(async () => {
    rowOf(doc)?.click()
    await Promise.resolve()
  })

describe("the list", () => {
  test("groups the mail with what each row asks for", async () => {
    await openPage()
    const text = rowOf(DOCS.roof)?.textContent ?? ""
    expect(text).toContain("2 days")
    expect(text).toContain("Answer by Friday")
    expect(text).toContain("3 drafts ready")
    expect(rowOf(DOCS.permission)?.textContent).toContain("Preparing drafts")
    const bill = rowOf(DOCS.insurance)?.textContent ?? ""
    expect(bill).toContain("Policy renews Jan 4, $1,240.00")
    expect(bill).toContain("Due Jan 4")
    expect(says("18 from 1 sender")).toBe(true)
  })

  test("shows only the chips that can work for what is indexed", async () => {
    await openPage({
      "GET /api/core/mail": {
        ...mailList,
        accounts: mailList.accounts.filter((account) => !account.unreadKnown),
        hasTexts: false,
        hasAttachments: false,
      },
    })
    expect(control("Person")).toBeDefined()
    expect(control("Date")).toBeDefined()
    for (const chip of ["All accounts", "Unread", "Texts", "Has attachment"])
      expect(control(chip)).toBeUndefined()
  })

  test("a failed refresh keeps the list on screen", async () => {
    let down = false
    await openPage({
      "GET /api/core/mail": () => (down ? "down" : mailList),
    })
    down = true
    act(() => void window.dispatchEvent(new Event("focus")))
    await shows("Can't reach Eido. Check that Tailscale is connected.")
    expect(rowOf(DOCS.roof)).not.toBeNull()
    down = false
    await click("Retry")
    await waitUntil(() => !says("Can't reach Eido"), "the error stayed")
  })
})

describe("search and filters", () => {
  test("typing searches once it rests, and the words are in the address", async () => {
    const server = await openPage()
    type(search(), "roo")
    type(search(), "roofer quote ")
    expect(url()).toBe("/mail?q=roofer+quote+")
    await waitUntil(
      () => server.to("GET /api/core/mail").length === 2,
      "no search"
    )
    expect(server.to("GET /api/core/mail")[1]?.path).toBe(
      "/api/core/mail?q=roofer+quote"
    )
  })

  test("Ask Eido and Cmd+Enter take the same words to Ask", async () => {
    await openPage()
    expect(says("Ask Eido")).toBe(false)
    await press("Enter", search(), { metaKey: true })
    expect(push).not.toHaveBeenCalled()
    type(search(), " what did the roofer quote? ")
    await press("Enter", search(), { metaKey: true })
    expect(push).toHaveBeenLastCalledWith("/ask")
    expect(takeAskSeed()?.question).toBe("what did the roofer quote?")
    await act(async () => {
      ;[...document.querySelectorAll("button")]
        .find((button) => button.textContent?.startsWith("Ask Eido"))
        ?.click()
      await Promise.resolve()
    })
    expect(push).toHaveBeenCalledTimes(2)
    expect(takeAskSeed()?.question).toBe("what did the roofer quote?")
  })

  test("each chip filters the list, and a set one can be taken off", async () => {
    const server = await openPage()
    const last = () => server.to("GET /api/core/mail").at(-1)?.path
    await click("Unread")
    await waitUntil(
      () => last() === "/api/core/mail?unread=1",
      "unread not asked for"
    )
    expect(get("Unread").getAttribute("aria-pressed")).toBe("true")
    await click("Unread")
    await click("Texts")
    await click("Has attachment")
    await waitUntil(
      () => last() === "/api/core/mail?texts=1&attachment=1",
      "texts and attachments not asked for"
    )
  })

  test("the account menu filters by the account's id", async () => {
    const server = await openPage()
    await click("All accounts")
    await waitUntil(
      () => control("studio mail") !== undefined,
      "the menu never opened"
    )
    await click("studio mail")
    await waitUntil(
      () =>
        server.to("GET /api/core/mail").at(-1)?.path ===
        "/api/core/mail?account=studio%40example.invalid",
      "the account was not asked for"
    )
  })

  test("a person and a date range are applied from their forms, and cleared", async () => {
    await openPage()
    const submit = () =>
      act(async () => {
        document
          .querySelector("form")
          ?.dispatchEvent(
            new Event("submit", { bubbles: true, cancelable: true })
          )
        await Promise.resolve()
      })
    const field = (name: string) => () =>
      document.querySelector<HTMLInputElement>(`input[name="${name}"]`)
    await click("Person")
    await waitUntil(() => field("person")() !== null, "no person form")
    type(field("person")(), "Dana")
    await submit()
    expect(url()).toBe("/mail?person=Dana")

    await click("Date")
    await waitUntil(() => field("from")() !== null, "no date form")
    // In the wrong order: the page puts them right.
    type(field("from")(), "2026-12-08")
    type(field("to")(), "2026-12-01")
    await submit()
    expect(url()).toBe("/mail?person=Dana&from=2026-12-01&to=2026-12-08")
    expect(control("Dec 1 to Dec 8")).toBeDefined()

    await waitUntil(() => control("Clear") === undefined, "a form stayed open")
    await click("Dana")
    await waitUntil(() => control("Clear") !== undefined, "no Clear")
    await click("Clear")
    expect(url()).toBe("/mail?from=2026-12-01&to=2026-12-08")
  })

  test("a search with no match can be cleared", async () => {
    window.history.replaceState(null, "", "/mail?q=zebra")
    stubMail({
      "GET /api/core/mail": (path: string) =>
        path.includes("zebra") ? emptyList : mailList,
    })
    mount(<MailView />)
    await shows("No mail matches.")
    await click("Clear the search")
    await shows("Dana Roofer")
    expect(url()).toBe("/mail")
  })
})

describe("the open item", () => {
  test("a wide page shows the first item without putting it in the address", async () => {
    await openPage()
    await waitUntil(
      () => pane().includes("replying from personal mail"),
      "the first item never opened"
    )
    expect(url()).toBe("/mail")
  })

  test("a row opens in the address, and Back in the browser closes it", async () => {
    await openPage()
    await openRow(DOCS.photos)
    expect(url()).toBe(`/mail?doc=${DOCS.photos}`)
    expect(pane()).toContain("Photos from the weekend")
    expect(rowOf(DOCS.photos)?.getAttribute("aria-current")).toBe("true")
    act(() => {
      window.history.replaceState(null, "", "/mail")
      window.dispatchEvent(new PopStateEvent("popstate"))
    })
    await waitUntil(
      () => pane().includes("Start the roof"),
      "the first item did not come back"
    )
  })

  test("an address whose thread the list does not hold still opens it", async () => {
    window.history.replaceState(null, "", `/mail?doc=${DOCS.letter}`)
    const server = await openPage()
    await waitUntil(
      () => pane().includes("Is the price still the same?"),
      "the thread never came"
    )
    expect(server.to("GET /api/core/mail/thread")[0]?.path).toBe(
      `/api/core/mail/thread?doc=${DOCS.letter}`
    )
  })

  test("an item that leaves the list stays open until the owner leaves it", async () => {
    let list: CoreApiMailList = mailList
    await openPage({ "GET /api/core/mail": () => list })
    await openRow(DOCS.roof)
    await waitUntil(() => pane().includes("Take the 19th"), "no drafts")
    list = { ...mailList, needsReply: mailList.needsReply.slice(1) }
    act(() => void window.dispatchEvent(new Event("focus")))
    await waitUntil(() => rowOf(DOCS.roof) === null, "the row stayed")
    expect(pane()).toContain("Take the 19th")
  })

  test("on a phone the item replaces the list, and Mail goes back to its row", async () => {
    wide = false
    await openPage()
    vi.spyOn(window, "scrollTo").mockImplementation(() => {})
    await openRow(DOCS.photos)
    await click("Mail")
    expect(url()).toBe("/mail")
    await waitUntil(
      () => document.activeElement === rowOf(DOCS.photos),
      "focus did not return to the row"
    )
  })
})

describe("keys", () => {
  test("j and k walk the rows and stop at the ends", async () => {
    await openPage()
    const at = () =>
      (document.activeElement as HTMLElement | null)?.dataset["mailRow"]
    // From the item that is open, the first.
    await press("j")
    expect(at()).toBe(DOCS.receipts)
    await press("k")
    await press("k")
    expect(at()).toBe(DOCS.roof)
    for (let step = 0; step < 10; step++) await press("j")
    expect(at()).toBe(DOCS.shop)
  })

  test("they stay letters while typing", async () => {
    await openPage()
    act(() => search()?.focus())
    await press("j")
    expect(document.activeElement).toBe(search())
  })

  test("Escape returns to the row, and on a phone to the list", async () => {
    await openPage()
    await openRow(DOCS.photos)
    await press("Escape", document.body)
    expect(document.activeElement).toBe(rowOf(DOCS.photos))
    expect(url()).toBe(`/mail?doc=${DOCS.photos}`)
    wide = false
    await press("Escape", document.body)
    expect(url()).toBe("/mail")
  })
})

describe("a deadline", () => {
  test("Done closes it, and Undo opens it again", async () => {
    const server = await openPage({
      "POST /api/core/obligations/21/done": { id: 21, status: "done" },
      "POST /api/core/obligations/21/reopen": { id: 21, status: "open" },
    })
    await openRow(DOCS.insurance)
    await click("Done")
    await shows("Marked as done.")
    await click("Undo")
    await waitUntil(() => control("Done") !== undefined, "it did not reopen")
    expect(server.calls.filter((call) => call.method === "POST")).toHaveLength(
      2
    )
  })

  test("a failure says so and leaves it open", async () => {
    await openPage({
      "POST /api/core/obligations/21/done": coreError(403, "forbidden"),
    })
    await openRow(DOCS.insurance)
    await click("Done")
    await shows("You do not have access to change mail.")
    expect(control("Done")).toBeDefined()
  })
})

const ARCHIVE = "POST /api/core/mail/archive"
const NONCE = "POST /api/gate/approvals/a-1/nonce"
const DECIDE = "POST /api/gate/approvals/a-1/decision"
const ALL = "Archive all, Example Shop"

const archiving = (covered = 18, rest: object = {}) =>
  Response.json(
    {
      intentId: "a-1",
      tier: "approval",
      state: "pending",
      covered,
      left: 0,
      ...rest,
    },
    { status: 201 }
  )

describe("Archive all", () => {
  test("one click proposes, signs that count and reports it archived", async () => {
    const passkey = signs()
    const server = await openPage({
      [ARCHIVE]: archiving(),
      [NONCE]: prepared("a-1", archiveIntent(18)),
      [DECIDE]: { intentId: "a-1", state: "approved", execution: "executed" },
    })
    const button = get(ALL)
    act(() => {
      button.click()
      button.click()
    })
    await shows("Archived 18 messages.")
    expect(server.to(ARCHIVE).map((call) => call.body)).toEqual([
      { address: shopSender.address },
    ])
    expect(passkey).toHaveBeenCalledTimes(1)
  })

  test("another count signs nothing until the owner approves that count", async () => {
    const passkey = signs()
    const server = await openPage({
      [ARCHIVE]: archiving(18),
      [NONCE]: prepared("a-1", archiveIntent(40)),
      [DECIDE]: { intentId: "a-1", state: "approved", execution: "executed" },
    })
    await click(ALL)
    await shows("Nothing was signed: this archives 40 messages, not 18.")
    expect(passkey).not.toHaveBeenCalled()
    expect(server.to(DECIDE)).toEqual([])
    await click("Archive 40")
    await shows("Archived 40 messages.")
  })

  test("a payload that is not an archive cannot be signed", async () => {
    const passkey = signs()
    await openPage({
      [ARCHIVE]: archiving(),
      [NONCE]: prepared("a-1", {
        kind: "email.label",
        args: { messageIds: ["m-0"], add: ["x"] },
      }),
    })
    await click(ALL)
    await shows("not what this page asked for")
    expect(passkey).not.toHaveBeenCalled()
  })

  test("one the gate refused archives nothing", async () => {
    const passkey = signs()
    await openPage({
      [ARCHIVE]: coreError(422, "gate_refused"),
    })
    await click(ALL)
    await shows("The gate did not take this. Nothing was changed.")
    expect(passkey).not.toHaveBeenCalled()
  })

  test("a cancelled passkey leaves it waiting, to approve or discard", async () => {
    cancels()
    await openPage({
      [ARCHIVE]: archiving(),
      [NONCE]: prepared("a-1", archiveIntent(18)),
      [DECIDE]: { intentId: "a-1", state: "rejected" },
    })
    await click(ALL)
    await shows("Nothing was archived.")
    expect(control("Archive 18")).toBeDefined()
    await click("Discard")
    await waitUntil(() => control(ALL) !== undefined, "it did not go back")
  })

  test("a failed run is never called archived", async () => {
    signs()
    await openPage({
      [ARCHIVE]: archiving(),
      [NONCE]: prepared("a-1", archiveIntent(18)),
      [DECIDE]: { intentId: "a-1", state: "approved", execution: "failed" },
    })
    await click(ALL)
    await shows(
      "Approved, but it failed. The messages may still be in the inbox."
    )
    expect(says("Archived 18")).toBe(false)
  })

  test.each([
    [coreError(503, "gate_unavailable"), "Can't reach the gate. Try again."],
    [
      archiving(18, { state: "failed" }),
      "The gate did not take this. Nothing was archived.",
    ],
  ])(
    "a proposal that is not taken can be tried again",
    async (answer, line) => {
      await openPage({ [ARCHIVE]: answer })
      await click(ALL)
      await shows(line)
      expect(control(ALL)).toBeDefined()
    }
  )

  test("one decided elsewhere points to Activity", async () => {
    await openPage({
      [ARCHIVE]: archiving(),
      [NONCE]: Response.json(
        { code: "already_decided", message: "x" },
        { status: 409 }
      ),
    })
    await click(ALL)
    await shows("This was already decided. Activity has the result.")
  })

  test("a policy that archives at once is reported with core's count", async () => {
    await openPage({ [ARCHIVE]: archiving(12, { state: "executed" }) })
    await click(ALL)
    await shows("Archived 12 messages.")
  })

  test("is left out where nothing can be archived", async () => {
    await openPage({
      "GET /api/core/mail": {
        ...mailList,
        others: [
          { ...shopSender, archivable: 0 },
          {
            ...shopSender,
            name: "Me",
            address: PERSONAL,
            own: true,
            newest: { ...shopSender.newest, documentId: DOCS.letter },
          },
        ],
      },
    })
    expect(says("Archive all")).toBe(false)
    expect(control("Not important, Example Shop")).toBeDefined()
    expect(control("Not important, Me")).toBeUndefined()
  })
})

test("only mail known to be unread is marked: unknown is neither read nor unread", async () => {
  const [row] = mailList.people
  if (row === undefined) throw new Error("no people row")
  await openPage({
    "GET /api/core/mail": {
      ...mailList,
      people: [
        { ...row, documentId: DOCS.letter, unread: true },
        { ...row, documentId: DOCS.news, unread: null },
      ],
      notImportant: [],
    },
  })
  const text = (id: string) =>
    document.querySelector(`[data-mail-row="${id}"]`)?.textContent
  expect(text(DOCS.letter)).toContain("(unread)")
  expect(text(DOCS.news)).toContain(row.subject)
  expect(text(DOCS.news)).not.toMatch(/\bread\b|unread/i)
})

describe("Not important", () => {
  test("is not offered for mail that names no sender", async () => {
    await openPage({
      "GET /api/core/mail": {
        ...mailList,
        others: [
          { ...shopSender, name: null, address: "unknown", archivable: 0 },
        ],
      },
    })
    expect(says("Unknown sender")).toBe(true)
    expect(control("Not important, Unknown sender")).toBeUndefined()
  })

  const SENDERS = "PUT /api/core/mail/senders"

  test("moves the sender to the closed last group, where it can be undone", async () => {
    let list: CoreApiMailList = {
      ...mailList,
      notImportant: [],
    }
    const server = await openPage({
      "GET /api/core/mail": () => list,
      [SENDERS]: (_: string, body: unknown) => {
        const { address, notImportant } = body as {
          address: string
          notImportant: boolean
        }
        list = {
          ...mailList,
          others: notImportant ? [] : [shopSender],
          notImportant: notImportant ? [shopSender] : [],
        }
        return { address, notImportant, dismissed: 0 }
      },
    })
    await click("Not important, Example Shop")
    await waitUntil(
      () => control("Not important1 sender") !== undefined,
      "the group never came"
    )
    expect(rowOf(DOCS.shop)).toBeNull()
    await click("Not important1 sender")
    await click("Undo not important, Example Shop")
    await waitUntil(() => control(ALL) !== undefined, "it did not come back")
    expect(server.to(SENDERS).map((call) => call.body)).toEqual([
      { address: shopSender.address, notImportant: true },
      { address: shopSender.address, notImportant: false },
    ])
  })

  test("a failure says so and leaves the sender where it was", async () => {
    await openPage({ [SENDERS]: "down" })
    await click("Not important, Example Shop")
    await shows("Can't reach Eido. Try again.")
    expect(control(ALL)).toBeDefined()
  })
})

test("the Mail tab carries the count of what needs a reply", async () => {
  stubMail()
  mount(
    <MailCountProvider>
      <PhoneTabBar />
    </MailCountProvider>
  )
  await waitUntil(
    () =>
      document.querySelector('a[href="/mail"]')?.getAttribute("aria-label") ===
      "Mail, 4 to answer",
    "the count never came"
  )
})
