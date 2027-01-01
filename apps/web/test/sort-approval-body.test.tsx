// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { BodyLoadedProvider } from "../components/approval-parts"
import { ApprovalBody } from "../components/queue-bodies"
import { QueueView } from "../components/queue-view"
import { OpenThingProvider } from "../components/things/context"
import { SECOND_PRESS_MS } from "../hooks/use-second-press"
import { strengthOf } from "../lib/approval/sign"
import { CLEARING_TEXT, itemText } from "../lib/queue/batch"
import { buildCard } from "../lib/queue/card"
import { editableFields } from "../lib/queue/edit"
import type { PendingIntent } from "../lib/today"
import { bothGroups, inbox, sortPayload, sortStatus } from "./fixtures/inbox"
import { FakeInbox, control, has, step, stubPasskey } from "./inbox-stub"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
  }: {
    href: string
    children: React.ReactNode
  }) => <a href={href}>{children}</a>,
}))

let container: HTMLElement
let root: Root
let server: FakeInbox

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  server = new FakeInbox(inbox())
  server.has(sortStatus("s"))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const onLoaded = vi.fn()
const text = () => container.textContent ?? ""
const body = (payload = sortPayload(bothGroups)) =>
  step(() =>
    root.render(
      <BodyLoadedProvider value={onLoaded}>
        <ApprovalBody intent={{ intentId: "s", kind: "email.sort", payload }} />
      </BodyLoadedProvider>
    )
  )

describe("what an approval to clear mail shows", () => {
  test("the account, every group with all that happens to it, and its biggest senders", async () => {
    await body()
    expect(
      [...container.querySelectorAll("li")]
        .filter((li) => li.parentElement?.closest("li") === null)
        .map((li) => li.textContent)
    ).toEqual([
      "NewslettersArchive, label “Newsletters”, mark read2,9002 starredweekly@trailnews.example.com480No sender3312 senders",
      "ReceiptsArchive, label “Receipts”, mark read1,912orders@hardware.example.com1,912",
    ])
    expect(text()).toContain("Proton Mail")
    expect(onLoaded).toHaveBeenLastCalledWith("s", true)
    expect(text()).toContain("You can undo it for 30 days.")
  })

  test("senders of another list are not shown as this one's", async () => {
    server.set("s", { connector: "gmail" })
    onLoaded.mockClear()
    await body()
    expect(onLoaded).not.toHaveBeenCalledWith("s", true)
    expect(text()).not.toContain("weekly@trailnews.example.com")
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't load the senders."
    )
  })

  test("a gate that names no sender has not shown them", async () => {
    server.set("s", {
      groups: sortStatus("s").groups.map((group) => ({
        ...group,
        senders: [],
        senderCount: 0,
      })),
    })
    onLoaded.mockClear()
    await body()
    expect(onLoaded).not.toHaveBeenCalledWith("s", true)
    expect(has(container, "Retry")).toBe(true)
  })

  test("the groups stay on screen when the senders cannot be read", async () => {
    server.answer("GET /api/gate/mail/sort/s", "offline")
    await body()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't load the senders."
    )
    expect(text()).toContain("2,900")
    await step(() => control(container, "Retry").click())
    expect(text()).toContain("weekly@trailnews.example.com")
    expect(has(container, "Retry")).toBe(false)
  })

  test("a payload that does not add up says so and lists nothing", async () => {
    await body(sortPayload(bothGroups, "gmail", 1))
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't read what this clears."
    )
    expect(container.querySelectorAll("li")).toHaveLength(0)
  })

  test("a session that ended goes to unlock", async () => {
    const replace = vi
      .spyOn(window.location, "replace")
      .mockImplementation(() => {})
    server.answer(
      "GET /api/gate/mail/sort/s",
      new Response(null, { status: 401 })
    )
    await body()
    expect(replace).toHaveBeenCalledTimes(1)
  })
})

describe("the card of an email.sort", () => {
  test("has one row per group, and nothing the signature covers is changed", () => {
    expect(buildCard("email.sort", sortPayload(bothGroups, "gmail"))).toEqual({
      heading: "Email · Clear mail",
      title: "Clear 4,812 emails",
      fields: [
        { label: "Account", value: "Gmail" },
        {
          label: "Newsletters",
          value: "2,900 emails · Archive, label “Newsletters”, mark read",
        },
        {
          label: "Receipts",
          value: "1,912 emails · Archive, label “Receipts”, mark read",
        },
      ],
    })
  })

  test("one whose counts disagree has no card, so it cannot be approved", () => {
    expect(
      buildCard("email.sort", sortPayload(bothGroups, "gmail", 4_811))
    ).toBeUndefined()
  })

  test("invariant: it takes the passkey, and there is nothing in it to edit", () => {
    expect(strengthOf({ kind: "email.sort" })).toBe("passkey")
    expect(editableFields(sortPayload(bothGroups))).toEqual([])
  })

  test("a long run in a batch of approvals is under way, not in doubt", () => {
    expect(itemText("running", "email.sort")).toBe(
      "Approved. eido is clearing it now."
    )
    expect(itemText("running", "things.add_todo")).toContain("Still running")
    expect(itemText("executed", "email.sort")).toBe("Done.")
  })
})

describe("in Waiting for you", { timeout: WAITING_TEST_TIMEOUT_MS }, () => {
  const pending = (id: string): PendingIntent => ({
    id,
    kind: "email.sort",
    tier: "approval",
    state: "pending",
    origin: "reactive",
    createdAt: "2026-10-18T10:00:00.000Z",
    batchEligible: true,
  })
  const open = vi.fn()
  /** One clearing waits per account, so the second is of the other one. */
  const CONNECTORS = ["proton-mail", "gmail"] as const
  const queue = async (...ids: string[]) => {
    const intents = ids.map((id, index) => ({
      ...pending(id),
      connector: CONNECTORS[index] ?? "gmail",
    }))
    server.has(
      ...ids.map((id, index) =>
        sortStatus(id, { connector: CONNECTORS[index] ?? "gmail" })
      )
    )
    server.always("GET /api/gate/approvals", () => Response.json({ intents }))
    const prompt = stubPasskey()
    await step(() =>
      root.render(
        <OpenThingProvider value={open}>
          <QueueView />
        </OpenThingProvider>
      )
    )
    return prompt
  }

  test("it is approved like the others, and has no Edit", async () => {
    await queue("s")
    await waitUntil(() => text().includes("312 senders"), "the body never came")
    expect(text()).toContain("Clear 4,812 emails")
    expect(text()).toContain("Not shown above: Senders, 310 more")
    expect(has(container, "Edit")).toBe(false)
    await step(() => control(container, "Clear with passkey").click())
    await waitUntil(() => text().includes(CLEARING_TEXT), "no result")
    // How far it is, and Stop, are on the card that clears the inbox.
    await step(() => control(container, "See progress").click())
    expect(open).toHaveBeenCalledWith("inbox")
  })

  const rows = () =>
    [...container.querySelectorAll("[data-queue-row]")].map(
      (row) => row.textContent
    )
  const approveButton = (label: string) =>
    [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith(label)
    )
  /** A key counts where the keyboard is, so it is put on the open approval. */
  const press = (key: string) =>
    step(() => {
      const open = container.querySelector<HTMLElement>("article")
      open?.focus()
      open?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))
    })

  test("it cannot be approved before its senders are on screen", async () => {
    server.answer("GET /api/gate/mail/sort/s", "offline")
    const prompt = await queue("s")
    await waitUntil(
      () => text().includes("Couldn't load the senders."),
      "it never said so"
    )
    expect(approveButton("Clear with")?.disabled).toBe(true)
    await press("a")
    expect(prompt).not.toHaveBeenCalled()
    await step(() => control(container, "Retry").click())
    await waitUntil(
      () => approveButton("Clear with")?.disabled === false,
      "it never could be approved"
    )
    await press("a")
    await waitUntil(() => prompt.mock.calls.length === 1, "no prompt")
  })

  test("two are not approved together while the senders of one are missing", async () => {
    await queue("s", "t")
    await waitUntil(() => has(container, "Approve several"), "no batch")
    await step(() => control(container, "Approve several").click())
    await step(() => control(container, "Select all").click())
    server.answer("GET /api/gate/mail/sort/t", "offline")
    await step(() => control(container, "Review 2").click())
    await waitUntil(() => has(container, "Retry"), "it never said so")
    // Past the moment in which a second press does not count, only the senders hold it back.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, SECOND_PRESS_MS + 100))
    })
    expect(approveButton("Approve 2")?.disabled).toBe(true)
    let answer: (response: Response) => void = () => {}
    server.answer(
      "GET /api/gate/mail/sort/t",
      () => new Promise((resolve) => (answer = resolve))
    )
    await step(() => control(container, "Retry").click())
    await step(() => answer(Response.json(server.sorts.get("t"))))
    await waitUntil(() => !has(container, "Retry"), "they never came")
    // They have only just come, so a press now was for something else.
    expect(approveButton("Approve 2")?.disabled).toBe(true)
    await waitUntil(
      () => approveButton("Approve 2")?.disabled === false,
      "they never could be approved"
    )
  })

  test("two accounts are reviewed and approved together", async () => {
    await queue("s", "t")
    await waitUntil(() => rows().length === 2, "they are not listed")
    // The first is open, and named by what it clears.
    await waitUntil(
      () => rows()[0] === "Clear 4,812 emailsProton Mail",
      "the open one never said what it clears"
    )
    expect(rows()[1]).toMatch(/^Email · Clear mailGmail · You asked/)
    await waitUntil(() => has(container, "Approve several"), "no batch")
    await step(() => control(container, "Approve several").click())
    expect(
      [...container.querySelectorAll("li label")].map((row) => row.textContent)
    ).toEqual([
      expect.stringMatching(/^Email · Clear mailProton Mail · Waiting /),
      expect.stringMatching(/^Email · Clear mailGmail · Waiting /),
    ])
    await step(() => control(container, "Select all").click())
    await step(() => control(container, "Review 2").click())
    await waitUntil(
      () => has(container, "Approve 2 with passkey"),
      "never reviewed"
    )
    expect(container.querySelectorAll("ol article li").length).toBeGreaterThan(
      3
    )
    await waitUntil(
      () =>
        text().includes(
          "Not shown above: Proton Mail senders, 310 more; Gmail senders, 310 more"
        ),
      "the accounts are not told apart"
    )
    await waitUntil(
      () => approveButton("Approve 2")?.disabled === false,
      "they never could be approved"
    )
    await step(() => control(container, "Approve 2 with passkey").click())
    await waitUntil(() => text().includes(CLEARING_TEXT), "no result")
  })
})
