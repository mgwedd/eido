// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { SortApprovalBody } from "../components/inbox/sort-approval-body"
import { QueueView } from "../components/queue-view"
import { CLEARING_TEXT, itemText } from "../lib/queue/batch"
import { buildCard } from "../lib/queue/card"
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

const onShown = vi.fn()
const text = () => container.textContent ?? ""
const body = (payload = sortPayload(bothGroups)) =>
  step(() =>
    root.render(
      <SortApprovalBody intent={{ intentId: "s", payload }} onShown={onShown} />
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
    expect(onShown).toHaveBeenLastCalledWith("s", true)
    expect(text()).toContain("Undo works for 30 days. Nothing is deleted.")
  })

  test("senders of another list are not shown as this one's", async () => {
    server.set("s", { connector: "gmail" })
    onShown.mockClear()
    await body()
    expect(onShown).not.toHaveBeenCalledWith("s", true)
    expect(text()).not.toContain("weekly@trailnews.example.com")
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not load the senders."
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
    onShown.mockClear()
    await body()
    expect(onShown).not.toHaveBeenCalledWith("s", true)
    expect(has(container, "Retry")).toBe(true)
  })

  test("the groups stay on screen when the senders cannot be read", async () => {
    server.answer("GET /api/gate/mail/sort/s", "offline")
    await body()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not load the senders."
    )
    expect(text()).toContain("2,900")
    await step(() => control(container, "Retry").click())
    expect(text()).toContain("weekly@trailnews.example.com")
    expect(has(container, "Retry")).toBe(false)
  })

  test("a payload that does not add up says so and lists nothing", async () => {
    await body(sortPayload(bothGroups, "gmail", 1))
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not read what this clears."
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

  test("a long run in a batch of approvals is under way, not in doubt", () => {
    expect(itemText("running", "email.sort")).toBe(
      "Approved. eido is clearing it now."
    )
    expect(itemText("running", "things.add_todo")).toContain("Did not run")
    expect(itemText("executed", "email.sort")).toBe("Done.")
  })
})

describe("in the Queue", { timeout: WAITING_TEST_TIMEOUT_MS }, () => {
  const pending = (id: string): PendingIntent => ({
    id,
    kind: "email.sort",
    tier: "approval",
    state: "pending",
    origin: "reactive",
    createdAt: "2026-10-18T10:00:00.000Z",
    batchEligible: true,
  })
  const queue = async (...ids: string[]) => {
    const intents = ids.map(pending)
    server.has(...ids.map((id) => sortStatus(id)))
    server.always("GET /api/gate/approvals", () => Response.json({ intents }))
    const prompt = stubPasskey()
    await step(() => root.render(<QueueView />))
    return prompt
  }

  test("it is approved like the others, and has no Edit", async () => {
    await queue("s")
    await waitUntil(() => text().includes("312 senders"), "the body never came")
    expect(text()).toContain("Clear 4,812 emails")
    const approve = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith("Approve")
    )
    expect(has(container, "Edit and approve")).toBe(false)
    await step(() => approve?.click())
    await waitUntil(() => text().includes(CLEARING_TEXT), "no result")
  })

  const approveButton = (label: string) =>
    [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith(label)
    )
  const press = (key: string) =>
    step(() => window.dispatchEvent(new KeyboardEvent("keydown", { key })))

  test("it cannot be approved before its senders are on screen", async () => {
    server.answer("GET /api/gate/mail/sort/s", "offline")
    const prompt = await queue("s")
    await waitUntil(
      () => text().includes("Could not load the senders."),
      "it never said so"
    )
    expect(approveButton("Approve")?.disabled).toBe(true)
    await press("a")
    expect(prompt).not.toHaveBeenCalled()
    await step(() => control(container, "Retry").click())
    await waitUntil(
      () => approveButton("Approve")?.disabled === false,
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
    await step(() => control(container, "Review 2 selected").click())
    await waitUntil(() => has(container, "Retry"), "it never said so")
    expect(approveButton("Approve 2")?.disabled).toBe(true)
    await step(() => control(container, "Retry").click())
    await waitUntil(
      () => approveButton("Approve 2")?.disabled === false,
      "they never could be approved"
    )
  })

  test("two accounts are reviewed and approved together", async () => {
    await queue("s", "t")
    await waitUntil(() => has(container, "Approve several"), "no batch")
    await step(() => control(container, "Approve several").click())
    await step(() => control(container, "Select all").click())
    await step(() => control(container, "Review 2 selected").click())
    await waitUntil(
      () => has(container, "Approve 2 with passkey"),
      "never reviewed"
    )
    expect(container.querySelectorAll("ol article li").length).toBeGreaterThan(
      3
    )
    await step(() => control(container, "Approve 2 with passkey").click())
    await waitUntil(() => text().includes(CLEARING_TEXT), "no result")
  })
})
