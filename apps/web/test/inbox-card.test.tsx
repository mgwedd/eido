// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest"
import type { CoreApiCatchUp, GateMailSortStatus } from "@eido/schemas"
import InboxCard from "../components/things/inbox"
import { useWorkChanged } from "../hooks/use-work-changed"
import type * as Sign from "../lib/approval/sign"
import {
  digestOf,
  example,
  finished,
  group,
  inbox,
  newsletters,
  noneMoved,
  people,
  receipts,
  senders,
  sortStatus,
  suspicious,
  twoAccounts,
} from "./fixtures/inbox"
import {
  FakeInbox,
  choose,
  control,
  coreError,
  has,
  nameOf,
  step,
  stubPasskey,
  type,
} from "./inbox-stub"
import { InCard } from "./in-card"
import { stood } from "./stood"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string
    children: React.ReactNode
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

/** Hears that signing begins, before anything else is awaited. */
const onSign = vi.hoisted(() => vi.fn())
vi.mock("../lib/approval/sign", async (importOriginal) => {
  const real = await importOriginal<typeof Sign>()
  return {
    ...real,
    signApproval: (...args: Parameters<typeof real.signApproval>) => {
      onSign()
      return real.signApproval(...args)
    },
  }
})

const CLEAR = "Clear 4,812 emails with passkey"
const PROTON = "owner@proton.example.invalid (Proton Mail)"
const GMAIL = "owner@gmail.example.invalid (Gmail)"
const PUT = "PUT /api/core/catch-up"
const POST_CLEAR = "POST /api/core/catch-up/clear"

let container: HTMLElement
let root: Root
let server: FakeInbox

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  onSign.mockReset()
})

/** As the chat holds it: the card keeps the keyboard for whatever is in it. */
const inCard = (size: "card" | "full" = "card") => (
  <InCard>
    <InboxCard params={{}} size={size} />
  </InCard>
)
const text = () => container.textContent ?? ""
const shows = (part: string) =>
  waitUntil(() => text().includes(part), `"${part}" never came`).catch(
    (error: unknown) => {
      throw new Error(text(), { cause: error })
    }
  )
const press = (name: string) => step(() => control(container, name).click())
const alertText = () => container.querySelector('[role="alert"]')?.textContent
const items = (label: string) =>
  [...container.querySelectorAll(`ul[aria-label="${label}"] > li`)].map(
    (item) => item.textContent
  )

async function open(
  data: CoreApiCatchUp = inbox(),
  {
    size = "card",
    prepare = () => {},
  }: { size?: "card" | "full"; prepare?: (server: FakeInbox) => void } = {}
) {
  server = new FakeInbox(data)
  prepare(server)
  await act(async () => {
    root.render(inCard(size))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await waitUntil(() => !text().includes("Loading"), "it never loaded")
}

const openGroup = (name: string) =>
  step(() => {
    const row = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith(name)
    )
    if (row === undefined) throw new Error(`no row ${name}`)
    row.click()
  })

describe("inbox card", { timeout: WAITING_TEST_TIMEOUT_MS }, () => {
  describe("the sorted inbox", () => {
    test("says what stays, what goes, and what happens to each group", async () => {
      await open()
      expect(text()).toContain("612 stay4,812 to clear")
      expect(items("Groups")).toEqual([
        "NewslettersArchive, label “Newsletters”, mark read2,900",
        "ReceiptsArchive, label “Receipts”, mark read1,912",
      ])
      expect(control(container, "7 replies wait").getAttribute("href")).toBe(
        "/?open=replies"
      )
      expect(has(container, CLEAR)).toBe(true)
    })

    test("what stays is folded on a card and open at full size", async () => {
      await open()
      expect(text()).not.toContain("People")
      await openGroup("Stays in your inbox")
      expect(items("Stays in your inbox")).toEqual([
        "PeopleStays402",
        "SuspiciousStays210",
      ])
      act(() => root.unmount())
      root = createRoot(container)
      await open(inbox(), { size: "full" })
      expect(items("Stays in your inbox")).toHaveLength(2)
    })

    test("a group that holds people but is on can never be folded away", async () => {
      await open(
        inbox({
          groups: [
            newsletters,
            { ...people, on: true, change: { to: "archive", read: true } },
          ],
        })
      )
      await openGroup("Stays in your inbox")
      expect(text()).toContain("People")
      expect(has(container, "Clear 3,302 emails with passkey")).toBe(true)
    })

    test("with nothing on there is no button to press", async () => {
      await open(inbox({ groups: [people, suspicious], replies: 1 }))
      expect(text()).toContain("5,424 stay")
      expect(text()).toContain("1 reply waits")
      expect(text()).not.toMatch(/Clear \d/)
    })

    test("an account that needs its setup approved leads to Connections", async () => {
      const [proton, gmail] = twoAccounts
      if (!proton || !gmail) throw new Error("no accounts")
      await open(
        inbox({
          accounts: [
            { ...proton, problem: "needs_setup" },
            { ...gmail, problem: "unreachable" },
          ],
        })
      )
      expect(
        control(container, `Approve the new setup of ${PROTON}`).getAttribute(
          "href"
        )
      ).toBe("/?open=connections&connector=proton-mail")
      expect(text()).toContain(`Can't reach ${GMAIL}`)
    })

    test("an inbox that cannot be read is not called empty", async () => {
      await open(
        inbox({
          groups: [],
          accounts: inbox().accounts.map((account) => ({
            ...account,
            inbox: 0,
            problem: "unreachable" as const,
          })),
        })
      )
      expect(text()).not.toContain("Inbox is empty")
    })

    test("an inbox never read is read on request, and followed until it is sorted", async () => {
      await open(inbox({ state: "none", groups: [] }), {
        prepare: (fake) => {
          fake.onRead = () => {
            fake.data = inbox({ state: "reading", groups: [] })
          }
        },
      })
      await press("Read my inbox")
      await shows("Reading your inbox")
      server.data = inbox()
      await shows(CLEAR)
    })

    test("a read that is refused says so", async () => {
      await open()
      server.answer(
        "POST /api/core/catch-up/read",
        coreError(503, "gate_unavailable")
      )
      await press("Read the inbox again")
      expect(alertText()).toBe(
        "Couldn't read the inbox. Try again in a moment."
      )
    })

    test("Retry loads a card that failed", async () => {
      server = new FakeInbox(inbox())
      server.answer("GET /api/core/catch-up", "offline")
      act(() => root.render(inCard()))
      await shows("Couldn't load your inbox.")
      await press("Retry")
      await shows("612 stay")
    })

    test("a session that ended goes to unlock and back", async () => {
      const replace = vi
        .spyOn(window.location, "replace")
        .mockImplementation(() => {})
      server = new FakeInbox(inbox())
      server.answer(
        "GET /api/core/catch-up",
        new Response(null, { status: 401 })
      )
      act(() => root.render(inCard()))
      await waitUntil(() => replace.mock.calls.length > 0, "it never left")
      expect(replace).toHaveBeenCalledWith("/unlock?next=%2F&expired=1")
    })
  })

  describe("editing a group", () => {
    test("switching one off takes it out of the button at once and is saved", async () => {
      await open()
      server.onUpdate = () => {
        server.data = inbox({
          groups: [newsletters, { ...receipts, on: false }, people],
        })
      }
      await press("Clear “Receipts”")
      expect(has(container, "Clear 2,900 emails with passkey")).toBe(true)
      expect(items("Groups")[1]).toBe("ReceiptsStays1,912")
      expect(server.bodies(PUT)).toEqual([
        { group: { id: "receipts", on: false } },
      ])
    })

    test("switching on a group that does nothing gives it something to do", async () => {
      await open(inbox(), { size: "full" })
      await press("Clear “People”")
      expect(server.bodies(PUT)).toEqual([
        {
          group: {
            id: "people",
            on: true,
            change: { to: "archive", read: true },
          },
        },
      ])
    })

    test("a change that does nothing switches the group off", async () => {
      await open(
        inbox({
          groups: [
            group("social", {
              kind: "social",
              change: { to: "archive", read: false },
            }),
          ],
        })
      )
      await openGroup("Social")
      await choose(container, "Where “Social” goes", "stay")
      expect(server.bodies(PUT)).toEqual([
        {
          group: {
            id: "social",
            change: { to: "stay", read: false },
            on: false,
          },
        },
      ])
    })

    test("the blanks set the folder, the label and read", async () => {
      await open()
      await openGroup("Receipts")
      await choose(container, "Where “Receipts” goes", "folder:Travel")
      await choose(container, "Label for “Receipts”", "none")
      expect(server.bodies(PUT)).toEqual([
        {
          group: {
            id: "receipts",
            change: {
              to: "folder",
              folder: "Travel",
              label: "Receipts",
              read: true,
            },
          },
        },
        {
          group: { id: "receipts", change: { to: "archive", read: true } },
        },
      ])
    })

    test("mark read can be taken off", async () => {
      await open()
      await openGroup("Receipts")
      await step(() =>
        // The checkbox's own input: happy-dom toggles twice when its span is clicked.
        container
          .querySelector<HTMLElement>('[data-slot="checkbox"] ~ input')
          ?.click()
      )
      expect(server.bodies(PUT)).toEqual([
        {
          group: {
            id: "receipts",
            change: { to: "archive", label: "Receipts", read: false },
          },
        },
      ])
    })

    test("a new label is typed in place; a name the mailbox keeps is refused", async () => {
      await open()
      await openGroup("Receipts")
      await choose(container, "Label for “Receipts”", "new")
      const input = container.querySelector<HTMLInputElement>(
        'input[placeholder="New label"]'
      )
      if (input === null) throw new Error("no field")
      await type(input, "Trash")
      await press("Save")
      expect(alertText()).toBe("That name is taken by your mail")
      expect(server.bodies(PUT)).toEqual([])
      await type(input, " Bills ")
      await press("Save")
      expect(server.bodies(PUT)).toEqual([
        {
          group: {
            id: "receipts",
            change: { to: "archive", label: "Bills", read: true },
          },
        },
      ])
      expect(document.activeElement?.getAttribute("aria-label")).toBe(
        "Label for “Receipts”"
      )
    })

    test("a new folder is typed the same way, and Escape leaves it", async () => {
      await open()
      await openGroup("Receipts")
      await choose(container, "Where “Receipts” goes", "new")
      const field = () =>
        container.querySelector<HTMLInputElement>(
          'input[placeholder="New folder"]'
        )
      await step(() =>
        field()?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
        )
      )
      expect(field()).toBeNull()
      await choose(container, "Where “Receipts” goes", "new")
      const input = field()
      if (input === null) throw new Error("no field")
      await type(input, "Papers")
      await press("Save")
      expect(server.bodies(PUT)).toEqual([
        {
          group: {
            id: "receipts",
            change: {
              to: "folder",
              folder: "Papers",
              label: "Receipts",
              read: true,
            },
          },
        },
      ])
    })

    test("a group is renamed, and the button gets the focus back", async () => {
      await open()
      await openGroup("Receipts")
      await press("Rename “Receipts”")
      const input = container.querySelector<HTMLInputElement>(
        'input[placeholder="Group name"]'
      )
      if (input === null) throw new Error("no field")
      expect(input.value).toBe("Receipts")
      await type(input, " ")
      await press("Save")
      expect(alertText()).toBe("Type a name")
      for (const same of ["newsletters", "Newsletter\uff53"]) {
        await type(input, same)
        await press("Save")
        expect(alertText()).toBe("Another group has this name")
        await type(input, " ")
        await press("Save")
      }
      await type(input, "Bil\u200bls")
      await press("Save")
      expect(alertText()).toBe("Use letters and numbers")
      server.onUpdate = () => {
        server.data = inbox({
          groups: [newsletters, { ...receipts, name: "Bills" }],
        })
      }
      await type(input, "Bills")
      await press("Save")
      expect(server.bodies(PUT)).toEqual([
        { group: { id: "receipts", name: "Bills" } },
      ])
      expect(document.activeElement).toBe(control(container, "Rename “Bills”"))
    })

    test("an edit that was not saved says so and shows what holds", async () => {
      await open()
      server.answer(PUT, coreError(503, "busy"))
      await press("Clear “Receipts”")
      await shows("That change was not saved. Try again.")
      expect(has(container, CLEAR)).toBe(true)
    })
  })

  describe("the senders of a group", () => {
    test("a guess is called one, and a message opens", async () => {
      // A date of another year is written with its year.
      vi.useFakeTimers({
        toFake: ["Date"],
        now: new Date("2026-10-20T10:00:00.000Z"),
      })
      onTestFinished(() => void vi.useRealTimers())
      await open()
      await openGroup("Newsletters")
      expect(text()).toContain("41 are eido's guess")
      expect(items("Senders in “Newsletters”")).toEqual([
        "Trail Newsweekly@trailnews.example.com480Keep",
        "The Bakery Digesteido's guess · digest@bakery.example.org212Keep",
        "list@orchard.example.org96Keep",
      ])
      expect(
        [
          ...container.querySelectorAll(
            'ul[aria-label="Latest in “Newsletters”"] a'
          ),
        ].map((link) => [link.getAttribute("href"), link.textContent])
      ).toEqual([
        [
          "/?open=document&id=n1",
          "Snow on the north side weekly@trailnews.example.comOct 12",
        ],
        ["/?open=document&id=n2", "Rye, again digest@bakery.example.orgOct 12"],
        ["/?open=document&id=n3", "No subject list@orchard.example.org"],
      ])
    })

    test("Keep leaves one sender in the inbox, in its place, with an Undo", async () => {
      await open()
      server.onUpdate = ({ sender: moved }) => {
        server.data =
          moved?.to === null
            ? inbox({
                groups: [
                  {
                    ...newsletters,
                    count: 2_688,
                    senders: newsletters.senders.filter(
                      ({ address }) => address !== moved.address
                    ),
                  },
                  receipts,
                ],
              })
            : inbox()
      }
      await openGroup("Newsletters")
      await press("Keep The Bakery Digest in the inbox")
      expect(has(container, "Clear 4,600 emails with passkey")).toBe(true)
      expect(items("Senders in “Newsletters”")[1]).toContain("KeptUndo")
      expect(document.activeElement).toBe(
        control(container, "Undo: The Bakery Digest")
      )
      await press("Undo: The Bakery Digest")
      expect(has(container, CLEAR)).toBe(true)
      expect(server.bodies(PUT)).toEqual([
        { sender: { address: "digest@bakery.example.org", to: null } },
        { sender: { address: "digest@bakery.example.org", to: "newsletters" } },
      ])
    })

    test("a sender that could not be kept is offered again", async () => {
      await open()
      await openGroup("Receipts")
      server.answer(PUT, "offline")
      await press("Keep Hardware Store in the inbox")
      await waitUntil(
        () => has(container, "Keep Hardware Store in the inbox"),
        "Keep never came back"
      )
    })

    test("a person's mail can go to a group that is cleared; a suspicious sender's cannot", async () => {
      await open(inbox(), { size: "full" })
      await openGroup("Suspicious")
      expect(has(container, "Move prize@win.example.invalid to a group")).toBe(
        false
      )
      expect(
        has(container, "Keep prize@win.example.invalid in the inbox")
      ).toBe(false)
      await openGroup("People")
      const move = control(container, "Move Robin Example to a group")
      expect(
        [...move.querySelectorAll("option")].map((option) => option.textContent)
      ).toEqual(["Move", "Newsletters", "Receipts"])
      await choose(container, "Move Robin Example to a group", "receipts")
      expect(server.bodies(PUT)).toEqual([
        { sender: { address: "robin@orchard.example.org", to: "receipts" } },
      ])
      expect(text()).toContain("In “Receipts”")
    })

    test("hundreds of senders come a page at a time, and none is skipped after a Keep", async () => {
      await open()
      const path = "/api/core/catch-up/groups/newsletters"
      server.pages.set(path, {
        senders: senders(0, 100),
        messages: [],
        next: 100,
      })
      server.pages.set(`${path}?offset=99`, {
        senders: senders(100, 120),
        messages: [],
        next: null,
      })
      await openGroup("Newsletters")
      await press("All 312 senders")
      await waitUntil(
        () => items("Senders in “Newsletters”").length === 100,
        "the first page never came"
      )
      await press("Keep s7@list.example.org in the inbox")
      await press("Load more")
      await waitUntil(
        () => items("Senders in “Newsletters”").length === 120,
        "the second page never came"
      )
      expect(has(container, "Load more")).toBe(false)
    })

    test("a sender opens to its messages, and a page that fails can be tried again", async () => {
      await open()
      const path =
        "/api/core/catch-up/groups/receipts?sender=orders%40hardware.example.com"
      server.answer(`GET ${path}`, "offline")
      server.pages.set(path, {
        senders: [],
        messages: [example("r1", "orders@hardware.example.com", "Order 1")],
        next: 100,
      })
      server.pages.set(`${path}&offset=100`, {
        senders: [],
        messages: [example("r2", "orders@hardware.example.com", "Order 2")],
        next: null,
      })
      await openGroup("Receipts")
      await openGroup("Hardware Store")
      await shows("Couldn't load more.")
      await press("Load more")
      await shows("Order 1")
      await press("Load more")
      await shows("Order 2")
      expect(has(container, "Load more")).toBe(false)
    })
  })

  describe("clearing", () => {
    test("one press, one passkey: it asks for what is on screen and shows the progress", async () => {
      const prompt = stubPasskey()
      await open()
      await press(CLEAR)
      await shows("0 of 4,812")
      expect(server.bodies(POST_CLEAR)).toEqual([
        {
          groups: [newsletters, receipts].map(
            ({ id, count, change, digest }) => ({ id, count, change, digest })
          ),
        },
      ])
      expect(prompt).toHaveBeenCalledTimes(1)
      expect(
        server.calls.filter(({ path }) => path.endsWith("/decision"))
      ).toHaveLength(1)
      // The groups still count what is on its way out, so they are not offered now.
      expect(text()).not.toContain(CLEAR)
    })

    const GATE_SORT = "GET /api/gate/mail/sort/sort-1"

    test("the prompt goes up over the senders the gate read, and the stars", async () => {
      let seen = ""
      const prompt = stubPasskey(() => {
        seen = container.querySelector("section")?.textContent ?? ""
        return Promise.reject(new Error("NotAllowedError"))
      })
      // Whatever React puts off, the panel stands before signing so much as begins.
      onSign.mockImplementation(() =>
        expect(container.querySelector("section")?.textContent).toContain(
          "weekly@trailnews.example.com480"
        )
      )
      await open()
      await press(CLEAR)
      await shows("Cancelled.")
      expect(onSign).toHaveReturnedTimes(1)
      expect(prompt).toHaveBeenCalledTimes(1)
      expect(seen).toContain(
        "NewslettersArchive, label “Newsletters”, mark read2,9002 starred" +
          "weekly@trailnews.example.com480No sender3312 senders"
      )
      expect(seen).toContain("1,912orders@hardware.example.com1,912")
      expect(seen.match(/starred/g)).toHaveLength(1)
    })

    test("without the senders there is no prompt and no Approve, and Retry goes on", async () => {
      const prompt = stubPasskey()
      await open()
      server.answer(GATE_SORT, "offline", "offline", "offline")
      await press(CLEAR)
      await shows("Couldn't load the senders.")
      expect(has(container, "Clear with passkey")).toBe(false)
      expect(prompt).not.toHaveBeenCalled()
      server.answer(GATE_SORT, "offline")
      await press("Retry")
      await shows("Couldn't load the senders.")
      expect(prompt).not.toHaveBeenCalled()
      server.answer(GATE_SORT)
      await press("Retry")
      await shows("0 of 4,812")
      expect(prompt).toHaveBeenCalledTimes(1)
      expect(server.bodies(POST_CLEAR)).toHaveLength(1)
    })

    test("senders of another list are never put under this approval", async () => {
      const prompt = stubPasskey()
      await open()
      server.answer(GATE_SORT, () =>
        Response.json(sortStatus("sort-1", { connector: "gmail" }))
      )
      await press(CLEAR)
      await shows("What eido prepared is not what this card shows")
      expect(prompt).not.toHaveBeenCalled()
    })

    test("a group that holds other messages than the ones shown is not cleared", async () => {
      const prompt = stubPasskey()
      await open()
      server.data = inbox({
        groups: [newsletters, { ...receipts, digest: digestOf("receipts", 1) }],
      })
      await press(CLEAR)
      await shows("Your inbox changed. Nothing was cleared.")
      expect(prompt).not.toHaveBeenCalled()
      // The card shows what core has now, so the next press is for that.
      await press(CLEAR)
      await shows("0 of 4,812")
    })

    /** Core once the bakery's mail was kept: fewer messages, so another digest. */
    const withoutBakery = inbox({
      groups: [
        {
          ...newsletters,
          count: 2_688,
          digest: digestOf("newsletters", 1),
          senders: newsletters.senders.slice(0, 1),
        },
        receipts,
      ],
    })
    const keepBakery = async () => {
      await openGroup("Newsletters")
      await press("Keep The Bakery Digest in the inbox")
    }

    test("Clear right after a sender was kept asks for the messages core then has", async () => {
      stubPasskey()
      await open()
      server.onUpdate = () => {
        server.data = withoutBakery
      }
      let answer: () => void = () => {}
      // The edit is saved, and core's own numbers are still on their way.
      server.answer(
        "GET /api/core/catch-up",
        () =>
          new Promise((resolve) => {
            answer = () => resolve(Response.json(withoutBakery))
          })
      )
      await keepBakery()
      await press("Clear 4,600 emails with passkey")
      expect(server.bodies(POST_CLEAR)).toEqual([])
      await step(() => answer())
      await shows("0 of 4,600")
      expect(server.bodies(POST_CLEAR)).toHaveLength(1)
    })

    test("when those never came, Clear asks again, and says when it cannot", async () => {
      stubPasskey()
      await open()
      server.onUpdate = () => {
        server.data = withoutBakery
      }
      server.answer("GET /api/core/catch-up", "offline", "offline")
      await keepBakery()
      await press("Clear 4,600 emails with passkey")
      await shows("Can't reach eido. Nothing was cleared.")
      expect(server.bodies(POST_CLEAR)).toEqual([])
      await press("Clear 4,600 emails with passkey")
      await shows("0 of 4,600")
    })

    test("a group that is gone when an edit is saved is not asked for", async () => {
      await open()
      server.onUpdate = () => {
        server.data = inbox({ groups: [receipts] })
      }
      server.answer("GET /api/core/catch-up", "offline")
      await keepBakery()
      await press("Clear 4,600 emails with passkey")
      await shows("“Newsletters”: no longer included")
      expect(server.bodies(POST_CLEAR)).toEqual([])
    })

    test("two accounts take one passkey, and each is named with its own numbers", async () => {
      const prompt = stubPasskey(() => new Promise(() => {}))
      await open(inbox({ accounts: twoAccounts }))
      server.split = (groups) =>
        ["proton-mail", "gmail"].map((connector, index) => ({
          connector,
          groups: groups.map((part) => ({
            ...part,
            count: index === 0 ? 1_000 : part.count - 1_000,
          })),
        }))
      await press(CLEAR)
      await shows("Waiting for your passkey")
      const panel = container.querySelector("section")?.textContent
      expect(panel).toContain(`${PROTON}2,000`)
      expect(panel).toContain(`${GMAIL}2,812`)
      expect(panel).toContain("ReceiptsArchive, label “Receipts”, mark read912")
      await waitUntil(() => prompt.mock.calls.length > 0, "no prompt")
      expect(prompt).toHaveBeenCalledTimes(1)
    })

    test("both accounts are approved by one signature and shown side by side", async () => {
      stubPasskey()
      await open(inbox({ accounts: twoAccounts }))
      server.split = (groups) => [
        { connector: "proton-mail", groups: groups.slice(0, 1) },
        { connector: "gmail", groups: groups.slice(1) },
      ]
      await press(CLEAR)
      await shows("0 of 1,912")
      expect(text()).toContain("0 of 2,900")
      expect(
        server.calls
          .filter(({ path }) => path.endsWith("/decision"))
          .map(({ path }) => path)
      ).toEqual(["/api/gate/approvals/batch/decision"])
    })

    test("a payload that says something else is never signed, and does not stay waiting", async () => {
      const prompt = stubPasskey()
      await open()
      server.split = (groups) => [
        {
          connector: "proton-mail",
          groups: groups.map((part) => ({ ...part, count: part.count + 1 })),
        },
      ]
      await press(CLEAR)
      await shows("What eido prepared is not what this card shows")
      expect(prompt).not.toHaveBeenCalled()
      expect(server.sorts.get("sort-1")?.state).toBe("rejected")
      expect(has(container, CLEAR)).toBe(true)
    })

    test("a closed prompt leaves the approval on screen, and Approve asks again for the same", async () => {
      stubPasskey(() => Promise.reject(new Error("NotAllowedError")))
      await open()
      await press(CLEAR)
      await shows("Cancelled. Nothing was cleared.")
      expect(server.bodies(POST_CLEAR)).toHaveLength(1)
      stubPasskey()
      await stood()
      await press("Clear with passkey")
      await shows("0 of 4,812")
      expect(server.bodies(POST_CLEAR)).toHaveLength(1)
    })

    test("Change turns the approval down and goes back to the groups", async () => {
      stubPasskey(() => Promise.reject(new Error("NotAllowedError")))
      await open()
      await press(CLEAR)
      await shows("Cancelled.")
      await stood()
      await press("Change")
      await waitUntil(() => has(container, CLEAR), "the groups never came back")
      expect(server.sorts.get("sort-1")?.state).toBe("rejected")
    })

    test("an approval that cannot be turned down is still shown as waiting", async () => {
      stubPasskey(() => Promise.reject(new Error("NotAllowedError")))
      await open()
      await press(CLEAR)
      await shows("Cancelled.")
      server.answer("POST /api/gate/approvals/sort-1/decision", "offline")
      await stood()
      await press("Change")
      await shows("Couldn't turn it down. It still waits.")
      expect(has(container, "Clear with passkey")).toBe(true)
    })

    test("one approved elsewhere before Change is never said to wait", async () => {
      stubPasskey(() => Promise.reject(new Error("NotAllowedError")))
      await open()
      await press(CLEAR)
      await shows("Cancelled.")
      server.answer("POST /api/gate/approvals/sort-1/decision", () => {
        server.set("sort-1", { state: "running", done: 40 })
        return Response.json(
          { code: "already_decided", message: "decided" },
          { status: 409 }
        )
      })
      await stood()
      await press("Change")
      await shows("40 of 4,812")
      expect(text()).not.toContain("It still waits")
    })

    test("a device with no passkey is sent to enroll", async () => {
      stubPasskey(() => Promise.reject(new Error("NotAllowedError")))
      await open()
      server.enrolled = false
      await press(CLEAR)
      await shows("This device has no passkey yet.")
      expect(
        control(container, "Set up this device").getAttribute("href")
      ).toBe("/enroll?next=%2F%3Fopen%3Dinbox")
    })

    test("an inbox that changed says what, and keeps the group that was open", async () => {
      await open()
      await openGroup("Receipts")
      server.answer(POST_CLEAR, coreError(409, "changed"))
      server.data = inbox({
        groups: [{ ...newsletters, count: 2_931 }, receipts, people],
      })
      await press(CLEAR)
      await shows("Your inbox changed. Nothing was cleared.")
      expect(text()).toContain("“Newsletters”: 2,931, was 2,900")
      expect(has(container, "Clear 4,843 emails with passkey")).toBe(true)
      expect(has(container, "Where “Receipts” goes")).toBe(true)
    })

    test("more than one approval can hold says so", async () => {
      await open(inbox({ groups: [{ ...newsletters, count: 20_001 }] }))
      server.answer(POST_CLEAR, coreError(422, "invalid"))
      await press("Clear 20,001 emails with passkey")
      expect(alertText()).toBe(
        "One approval covers 20,000 emails at most. Turn a group off and clear it after."
      )
    })

    test("Clear waits until an edit is saved, and asks for the groups with it", async () => {
      stubPasskey()
      await open()
      let answer: (response: Response) => void = () => {}
      server.answer(PUT, () => new Promise((resolve) => (answer = resolve)))
      await press("Clear “Receipts”")
      await press("Clear 2,900 emails with passkey")
      expect(server.bodies(POST_CLEAR)).toEqual([])
      await step(() => answer(new Response(null, { status: 204 })))
      await waitUntil(
        () => server.bodies(POST_CLEAR).length > 0,
        "Clear was never sent"
      )
      expect(server.bodies(POST_CLEAR)).toEqual([
        {
          groups: [
            {
              id: "newsletters",
              count: 2_900,
              change: newsletters.change,
              digest: newsletters.digest,
            },
          ],
        },
      ])
    })

    test("Clear stops when that edit was refused, and works on the next press", async () => {
      stubPasskey()
      await open()
      let answer: (response: Response) => void = () => {}
      server.answer(PUT, () => new Promise((resolve) => (answer = resolve)))
      await press("Clear “Receipts”")
      await press("Clear 2,900 emails with passkey")
      await step(() => answer(coreError(503, "busy")))
      await shows("That change was not saved. Try again.")
      await waitUntil(() => has(container, CLEAR), "the group never came back")
      expect(server.bodies(POST_CLEAR)).toEqual([])
      await press(CLEAR)
      await shows("0 of 4,812")
    })

    test.each<[string, Response | "offline", string]>([
      [
        "a refusal",
        Response.json(
          { code: "verification_failed", message: "no" },
          { status: 403 }
        ),
        "eido refused this.See why",
      ],
      [
        "access rules that closed it since",
        Response.json(
          { code: "forbidden", message: "closed" },
          { status: 403 }
        ),
        "Not done. You closed this while it waited. One sender or more in these groups may be set to “Change nothing” for eido.Who gets what",
      ],
      [
        "an answer that never came",
        "offline",
        "No answer from your Mac. This card shows where it stands.",
      ],
    ])("%s after signing is said", async (_, answer, words) => {
      stubPasskey()
      await open()
      server.answer("POST /api/gate/approvals/sort-1/decision", answer)
      await press(CLEAR)
      await shows(words)
      expect(has(container, "Clear with passkey")).toBe(true)
    })

    test("a lost answer is not worth a word when the batch runs", async () => {
      stubPasskey()
      await open()
      server.answer("POST /api/gate/approvals/sort-1/decision", () => {
        server.set("sort-1", { state: "running" })
        return "offline"
      })
      await press(CLEAR)
      await shows("0 of 4,812")
      expect(text()).not.toContain("No answer from your Mac")
    })

    test("a gate that cannot be reached before the prompt signs nothing", async () => {
      const prompt = stubPasskey()
      await open()
      server.answer("POST /api/gate/approvals/sort-1/nonce", "offline")
      await press(CLEAR)
      await shows("Can't reach eido. Nothing was signed.")
      expect(prompt).not.toHaveBeenCalled()
    })

    test("one decided on another device is shown as it is now", async () => {
      await open()
      server.answer("POST /api/gate/approvals/sort-1/nonce", () => {
        server.set("sort-1", { state: "running" })
        return Response.json(
          { code: "already_decided", message: "decided" },
          { status: 409 }
        )
      })
      await press(CLEAR)
      await shows("0 of 4,812")
      expect(text()).not.toContain("decided already")
    })

    test("one that a newer choice replaced says so, and shows the newer one", async () => {
      await open()
      server.answer("POST /api/gate/approvals/sort-1/nonce", () => {
        server.set("sort-1", { state: "rejected" })
        server.sorts.set("newer", sortStatus("newer"))
        server.listed = ["newer"]
        return Response.json(
          { code: "already_decided", message: "decided" },
          { status: 409 }
        )
      })
      await press(CLEAR)
      await shows("Nothing was signed here.")
      await shows("You can undo it for 30 days.")
    })
  })

  describe("beside the other cards", () => {
    const heard = vi.fn()
    let tell: () => void = () => {}
    /** Another card that lists what waits, such as Waiting for you. */
    function Other() {
      const changed = useWorkChanged(heard)
      React.useEffect(() => {
        tell = changed
      }, [changed])
      return null
    }
    const both = async (prepare: (server: FakeInbox) => void = () => {}) => {
      heard.mockClear()
      server = new FakeInbox(inbox())
      prepare(server)
      await step(() =>
        root.render(
          <>
            {inCard()}
            <Other />
          </>
        )
      )
      await waitUntil(() => !text().includes("Loading"), "it never loaded")
    }

    test("they hear of an approval, and of how the run ended", async () => {
      stubPasskey()
      await both()
      await press(CLEAR)
      await shows("0 of 4,812")
      await waitUntil(() => heard.mock.calls.length === 1, "nobody was told")
      server.sorts.set("sort-1", finished("sort-1"))
      await shows("4,800 cleared")
      await waitUntil(() => heard.mock.calls.length === 2, "nobody was told")
    })

    test("what is decided in one of them shows here", async () => {
      await both((fake) => fake.has(sortStatus("s")))
      await shows("You can undo it for 30 days.")
      server.set("s", { state: "running", done: 40 })
      await step(() => tell())
      await shows("40 of 4,812")
    })

    test("also after its own prompt was closed", async () => {
      stubPasskey(() => Promise.reject(new Error("NotAllowedError")))
      await both()
      await press(CLEAR)
      await shows("Cancelled. Nothing was cleared.")
      server.set("sort-1", { state: "running", done: 40 })
      await step(() => tell())
      await shows("40 of 4,812")
      expect(text()).not.toContain("Cancelled")
      server.sorts.set("sort-1", finished("sort-1"))
      await shows("4,800 cleared")
      expect(has(container, "Clear with passkey")).toBe(false)
    })

    test("an approval that comes up by itself takes no press meant for the groups", async () => {
      const prompt = stubPasskey()
      await both()
      server.has(sortStatus("s"))
      await step(() => tell())
      await shows("You can undo it for 30 days.")
      await press("Clear with passkey")
      expect(prompt).not.toHaveBeenCalled()
      await stood()
      await press("Clear with passkey")
      await shows("0 of 4,812")
    })
  })

  describe("the senders of an approval", () => {
    const waiting = () =>
      open(inbox(), { prepare: (fake) => fake.has(sortStatus("s")) })
    const PATH = "/api/gate/mail/sort/s/senders?group=0&offset="
    const page = (from: number, to: number, next: number | null) => ({
      senders: senders(from, to).map(({ address, count }) => ({
        address,
        count,
      })),
      next,
    })
    /** The rows of the opened list, without the senders named above it. */
    const opened = () =>
      [
        ...container.querySelectorAll('[data-slot="collapsible-content"] li'),
      ].map((row) => row.textContent)

    test("open in place, a page at a time, each sender once", async () => {
      await waiting()
      await shows("312 senders")
      server.senderPages.set(`${PATH}0`, {
        ...page(0, 98, 100),
        senders: [
          { address: "weekly@trailnews.example.com", count: 480 },
          { address: "", count: 3 },
          ...page(0, 98, 100).senders,
        ],
      })
      server.senderPages.set(`${PATH}100`, page(98, 100, null))
      await press("312 senders in “Newsletters”")
      await waitUntil(() => opened().length === 98, "the list never came")
      expect(opened()[0]).toBe("s0@list.example.org1")
      await press("Load more")
      await waitUntil(() => opened().length === 100, "no second page")
      expect(opened()[99]).toBe("s99@list.example.org1")
      expect(has(container, "Load more")).toBe(false)
      // A group with no more senders than are named has nothing to open.
      expect(text()).not.toContain("1 senders")
    })

    test("how many are not on screen is said beside the button, until they are", async () => {
      const [news, ...others] = sortStatus("s").groups
      if (news === undefined) throw new Error("no group")
      await open(inbox(), {
        prepare: (fake) =>
          fake.has(
            sortStatus("s", {
              groups: [{ ...news, senderCount: 152 }, ...others],
            })
          ),
      })
      await shows("Not shown above: Senders, 150 more")
      server.senderPages.set(`${PATH}0`, page(0, 100, 100))
      server.senderPages.set(`${PATH}100`, page(100, 150, null))
      await press("152 senders in “Newsletters”")
      await shows("Not shown above: Senders, 50 more")
      await press("Load more")
      await waitUntil(
        () => !text().includes("Not shown above"),
        "it still says some are not shown"
      )
      await press("152 senders in “Newsletters”")
      await shows("Not shown above: Senders, 150 more")
    })

    test("with two accounts under one button, it says whose they are", async () => {
      await open(inbox({ accounts: twoAccounts }), {
        prepare: (fake) =>
          fake.has(sortStatus("p"), sortStatus("g", { connector: "gmail" })),
      })
      await shows(
        "Not shown above: Proton Mail senders, 310 more; Gmail senders, 310 more"
      )
    })

    test("what happens to the mail is explained when asked", async () => {
      await waiting()
      await shows("You can undo it for 30 days.")
      expect(document.body.textContent).not.toContain("Nothing is deleted.")
      await press("What happens to the mail")
      await waitUntil(
        () =>
          document.body.textContent.includes(
            "It stays in your mailbox, where each group says. Nothing is deleted."
          ),
        "the help never opened"
      )
    })

    test("one that waits and names nobody cannot be approved yet", async () => {
      const status = sortStatus("s")
      await open(inbox(), {
        prepare: (fake) =>
          fake.has({
            ...status,
            groups: status.groups.map((group) => ({
              ...group,
              senders: [],
              senderCount: 0,
            })),
          }),
      })
      await shows("Couldn't load the senders.")
      expect(has(container, "Clear with passkey")).toBe(false)
    })

    test("a page that fails can be tried again", async () => {
      await waiting()
      await shows("312 senders")
      server.answer(`GET ${PATH}0`, "offline")
      server.senderPages.set(`${PATH}0`, page(0, 2, null))
      await press("312 senders in “Newsletters”")
      await shows("Couldn't load more.")
      await press("Load more")
      await waitUntil(() => opened().length === 2, "the list never came")
    })

    test("an address is text, whatever is in it", async () => {
      const status = sortStatus("s")
      const [group, ...rest] = status.groups
      if (group === undefined) throw new Error("no group")
      const address = "<img src=x>\u202emoc.knab@evil.example"
      await open(inbox(), {
        prepare: (fake) =>
          fake.has({
            ...status,
            groups: [{ ...group, senders: [{ address, count: 1 }] }, ...rest],
          }),
      })
      await shows("312 senders")
      expect(container.querySelector("img")).toBeNull()
      expect(
        [...container.querySelectorAll("bdi")].map((bdi) => bdi.textContent)
        // What nobody can see is shown as a mark, and turns nothing around.
      ).toContain("<img src=x>\ufffdmoc.knab@evil.example")
    })
  })

  describe("a batch", () => {
    const withBatch = (status: GateMailSortStatus, data = inbox()) =>
      open(data, { prepare: (fake) => fake.has(status) })
    const STOP = "POST /api/gate/mail/sort/s/stop"
    const UNDO = "POST /api/gate/mail/sort/s/undo"

    test("one that waited before a reload can be approved from here", async () => {
      stubPasskey()
      await withBatch(sortStatus("s"))
      await shows("You can undo it for 30 days.")
      // A card that opens with it does not take the focus from the page.
      expect(document.activeElement).toBe(document.body)
      await stood()
      await press("Clear with passkey")
      await shows("0 of 4,812")
    })

    test("Undo takes no press that was meant for Stop", async () => {
      await withBatch(sortStatus("s", { state: "running", done: 1_000 }))
      await shows("1,000 of 4,812")
      server.sorts.set("s", finished("s"))
      await shows("4,800 cleared")
      await press("Undo all in Proton Mail")
      expect(server.bodies(UNDO)).toEqual([])
      await stood()
      await press("Undo all in Proton Mail")
      expect(server.bodies(UNDO)).toHaveLength(1)
    })

    test("its result gives the keyboard to what is pressed after it", async () => {
      await withBatch(sortStatus("s", { state: "running", done: 1_000 }))
      await shows("1,000 of 4,812")
      server.sorts.set("s", finished("s"))
      await shows("4,800 cleared")
      expect(container.querySelector("[data-sort] [data-next-focus]")).not.toBe(
        null
      )
      await stood()
      expect(container.querySelector("[data-sort] [data-next-focus]")).toBe(
        null
      )
    })

    test("it is followed to its end, and the inbox is read again", async () => {
      await withBatch(sortStatus("s", { state: "running", done: 1_000 }))
      await shows("1,000 of 4,812")
      server.onRead = () => {
        server.data = inbox({ groups: [people, suspicious] })
      }
      server.sorts.set("s", finished("s"))
      await shows("4,800 cleared, 12 left as they were")
      await waitUntil(
        () => !text().includes("to clear"),
        "the groups were never read again"
      )
      await press("Groups, and what was left")
      expect(text()).toContain("8 no longer in the inbox")
      expect(text()).toContain("4 starred since")
    })

    test("a paused one says who it waits for and goes on by itself", async () => {
      await withBatch(sortStatus("s", { state: "paused", done: 9 }))
      await shows("Waiting for Proton Mail")
      expect(has(container, "Stop Proton Mail")).toBe(true)
    })

    test("Stop is sent once and stays pressed until the run has ended", async () => {
      await withBatch(sortStatus("s", { state: "running", done: 150 }))
      await step(() => control(container, "Stop Proton Mail").focus())
      await press("Stop Proton Mail")
      expect(control(container, "Stop Proton Mail").textContent).toBe(
        "Stopping…"
      )
      expect(
        control(container, "Stop Proton Mail").hasAttribute("disabled")
      ).toBe(true)
      expect(server.bodies(STOP)).toEqual([{}])
      server.sorts.set("s", {
        ...sortStatus("s", { state: "done" }),
        done: 300,
        groups: sortStatus("s", { state: "done" }).groups.map(
          (part, index) => ({ ...part, done: index === 0 ? 300 : 0 })
        ),
        skipped: [{ reason: "stopped", count: 4_512 }],
      })
      await shows("300 cleared, 4,512 left as they were")
      // The button that had the focus is gone: the result has it now.
      await waitUntil(
        () =>
          document.activeElement?.textContent ===
          "300 cleared, 4,512 left as they were",
        "the keyboard was left nowhere"
      )
    })

    test("one the access rules ended says so in place, and where to change them", async () => {
      await withBatch(sortStatus("s", { state: "running", done: 150 }))
      server.set("s", {
        state: "done",
        done: 300,
        skipped: [{ reason: "stopped", count: 4_512 }],
        endedBy: "rules",
      })
      await shows("Your access rules stopped this: 4,512 left as they were.")
      expect(control(container, "Who gets what").getAttribute("href")).toBe(
        "/?open=access&party=eido"
      )
      expect(text()).not.toContain("before Stop")
      await press("Groups")
      expect(text()).not.toContain("before Stop")
    })

    test("a Stop the gate did not take can be pressed again", async () => {
      await withBatch(sortStatus("s", { state: "running" }))
      server.answer(STOP, "offline")
      await press("Stop Proton Mail")
      await shows("Couldn't stop it. Try again.")
      expect(control(container, "Stop Proton Mail").textContent).toBe("Stop")
    })

    test("an earlier one is folded, and undone as a whole", async () => {
      await withBatch(finished("s"))
      await openGroup("Cleared before")
      expect(text()).toContain("Undo until Nov 17")
      server.answer(UNDO, Response.json({}, { status: 202 }))
      const press_ = press("Undo all in Proton Mail")
      server.set("s", { state: "undoing" })
      await press_
      await shows("Putting back 0 of 4,800")
      expect(server.bodies(UNDO)).toEqual([{}])
      server.set("s", { state: "undone", undone: 4_790, undoUntil: null })
      await shows("4,790 put back, 10 left where they are now")
    })

    test("one group is undone alone, once", async () => {
      await withBatch(finished("s"))
      await openGroup("Cleared before")
      await press("Groups, and what was left")
      server.set("s", {
        undone: 1_912,
        groups: finished("s").groups.map((part, index) =>
          index === 1 ? { ...part, undone: 1_912 } : part
        ),
      })
      await press("Undo “Receipts”")
      expect(server.bodies(UNDO)).toEqual([{ group: 1 }])
      await shows("1,912 put back")
      expect(has(container, "Undo “Receipts”")).toBe(false)
      expect(has(container, "Undo “Newsletters”")).toBe(true)
    })

    test("an Undo the gate refused says so", async () => {
      await withBatch(finished("s"))
      await openGroup("Cleared before")
      server.answer(UNDO, new Response(null, { status: 409 }))
      await press("Undo all in Proton Mail")
      await shows("Couldn't undo it. Try again.")
    })

    test("one that failed says nothing was changed and has no Undo", async () => {
      await withBatch(
        sortStatus("s", {
          state: "failed",
          skipped: [{ reason: "refused", count: 4_812 }],
        })
      )
      await openGroup("Cleared before")
      expect(text()).toContain("Nothing was changed")
      expect(has(container, "Undo all in Proton Mail")).toBe(false)
    })

    test("one whose move was refused says what it did, and has its Undo", async () => {
      await withBatch(noneMoved("s"))
      await openGroup("Cleared before")
      await shows(
        "None moved. 6 got their label and stay in your inbox, 3 left as they were"
      )
      expect(text()).not.toContain("Nothing was changed")
      server.answer(UNDO, Response.json({}, { status: 202 }))
      const press_ = press("Undo all in Proton Mail")
      server.set("s", {
        state: "undone",
        done: 6,
        undone: 6,
        groups: noneMoved("s").groups.map((part) => ({
          ...part,
          done: 6,
          undone: 6,
          partly: { labelled: 0, read: 0 },
        })),
        undoUntil: null,
      })
      await press_
      await shows("6 put back")
    })

    test("a group that only got its label can be undone alone", async () => {
      const status = finished("s")
      await withBatch({
        ...status,
        groups: status.groups.map((part, index) =>
          index === 1
            ? { ...part, done: 0, partly: { labelled: 1_912, read: 0 } }
            : { ...part, partly: { labelled: 12, read: 0 } }
        ),
      })
      await openGroup("Cleared before")
      await press("Groups, and what was left")
      expect(text()).toContain("Newsletters2,888, 12 stay")
      expect(text()).toContain("Receipts1,912 stay")
      await press("Undo “Receipts”")
      expect(server.bodies(UNDO)).toEqual([{ group: 1 }])
    })

    test("one that core never heard of is shown, and can be stopped", async () => {
      server = new FakeInbox(inbox())
      server.has(sortStatus("s", { state: "running", done: 150 }))
      await act(async () => {
        root.render(inCard())
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      await shows("150 of 4,812")
      expect(server.bodies("GET /api/gate/mail/sort")).toHaveLength(1)
      await press("Stop Proton Mail")
      expect(server.bodies(STOP)).toEqual([{}])
    })

    test("one that waits although the answer to Clear was lost is found", async () => {
      await open()
      server.answer("POST /api/core/catch-up/clear", () => {
        server.has(sortStatus("s"))
        return coreError(503, "gate_unavailable")
      })
      await press(CLEAR)
      await shows("Can't reach eido. Nothing was cleared.")
      await shows("You can undo it for 30 days.")
      expect(server.bodies("GET /api/gate/mail/sort/s")).not.toEqual([])
    })

    test("one that fails stays on the card, though the gate lists it no more", async () => {
      await withBatch(sortStatus("s", { state: "running", done: 0 }))
      await shows("0 of 4,812")
      server.listed = []
      server.set("s", {
        state: "failed",
        skipped: [{ reason: "refused", count: 4_812 }],
      })
      await shows("Nothing was changed")
      // Coming back to the page after a while asks for the list again.
      const later = Date.now() + 60_000
      vi.spyOn(Date, "now").mockReturnValue(later)
      await step(() => window.dispatchEvent(new Event("focus")))
      await waitUntil(
        () => server.bodies("GET /api/gate/mail/sort").length > 1,
        "the list was never asked for again"
      )
      expect(text()).toContain("Nothing was changed")
    })

    test("one the gate has forgotten is not shown", async () => {
      await open(inbox(), {
        prepare: (fake) => {
          fake.listed = ["gone"]
        },
      })
      await waitUntil(
        () => server.bodies("GET /api/gate/mail/sort/gone").length > 0,
        "it was never asked for"
      )
      expect(text()).not.toContain("Cleared before")
      expect(text()).not.toContain("Can't reach")
    })

    test("a gate that comes back is asked again without a press", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      try {
        server = new FakeInbox(inbox())
        server.has(sortStatus("s", { state: "running", done: 77 }))
        server.answer("GET /api/gate/mail/sort/s", "offline")
        await act(async () => {
          root.render(inCard())
          await vi.advanceTimersByTimeAsync(10)
        })
        expect(alertText()).toBe("Can't reach eido. Trying again.")
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5_000)
        })
        expect(text()).toContain("77 of 4,812")
        expect(text()).not.toContain("Can't reach")
      } finally {
        vi.useRealTimers()
      }
    })
  })

  test("every control has a name of its own", async () => {
    await open(inbox(), { size: "full" })
    await openGroup("Newsletters")
    const names = [
      ...container.querySelectorAll('button, select, [role="switch"]'),
    ].map(nameOf)
    expect(names).not.toContain("")
    expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([])
  })
})
