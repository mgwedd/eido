// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { CoreApiProposalResponse } from "@eido/schemas"
import {
  KeepAsTodo,
  ProposalReply,
  refusedMessage,
  type OnProposed,
} from "../components/request-box"
import {
  needsCalendarReply,
  needsConnectorReply,
  needsReminderListReply,
  needsThingsListReply,
  partlyProposedReply,
  partlyRejectedReply,
  proposedTwo,
  rejectedReply,
} from "./fixtures/proposals"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}))

let container: HTMLElement
let root: Root
beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

async function flush(action: () => void) {
  await act(() => Promise.resolve().then(action))
}
const button = (label: string): HTMLButtonElement | undefined =>
  [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === label
  )
const press = (label: string) =>
  flush(() => {
    const target = button(label)
    if (!target) throw new Error(`Button missing: ${label}`)
    target.click()
  })
const reply = (
  request: string,
  response: CoreApiProposalResponse,
  onProposed: OnProposed = () => {}
) =>
  flush(() =>
    root.render(
      <ProposalReply
        request={request}
        response={response}
        onProposed={onProposed}
      />
    )
  )
/** Core answers with these, one per request. */
function core(...replies: CoreApiProposalResponse[]) {
  const fetcher = vi.fn<typeof fetch>()
  for (const next of replies) fetcher.mockResolvedValueOnce(Response.json(next))
  vi.stubGlobal("fetch", fetcher)
  return fetcher
}

describe("what a request in the chat came to", () => {
  test("each action is listed with what became of it and the way to its record", async () => {
    const fetcher = core()
    await reply("Remind me to call the plumber", proposedTwo)
    expect(fetcher).not.toHaveBeenCalled()
    expect(
      [...container.querySelectorAll("li a")].map((link) =>
        link.getAttribute("href")
      )
    ).toEqual([
      "/?open=done&intent=intent-approval-1",
      "/?open=done&intent=intent-auto-2",
    ])
    expect(
      [...container.querySelectorAll("li")].map((row) =>
        row.textContent?.replace(/Details$/, "")
      )
    ).toEqual([
      "Email · SendSent for your approval",
      "Buy stampsThings · Add a to-doDone",
    ])
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  test.each([
    [
      partlyProposedReply,
      "Can't reach Reminders on your Mac, so that part was not proposed.",
    ],
    [
      partlyRejectedReply,
      "eido couldn't turn the rest into an action. Ask for it on its own.",
    ],
    [
      { ...needsConnectorReply, intents: partlyRejectedReply.intents },
      "eido couldn't turn the rest into an action. Ask for it on its own.",
    ],
  ])(
    "what was proposed is shown, and what is missing said",
    async (response, missing) => {
      await reply("Buy stamps and remind me to post the letter", response)
      expect(container.querySelector('[role="status"]')?.textContent).toContain(
        "Buy stamps"
      )
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        missing
      )
      expect(container.querySelectorAll("button")).toHaveLength(0)
    }
  )

  test.each([
    [
      "a mail account",
      needsConnectorReply,
      "casey@proton.example.invalid",
      '{"text":"Email Sam the notes","connector":"proton-mail"}',
    ],
    [
      "a calendar",
      needsCalendarReply,
      "Work",
      '{"text":"Email Sam the notes","picks":{"appleCalendar":"cal-work"}}',
    ],
    [
      "a reminders list",
      needsReminderListReply,
      "Groceries",
      '{"text":"Email Sam the notes","picks":{"appleReminderList":"list-groceries"}}',
    ],
    [
      "a Things list",
      needsThingsListReply,
      "Garden shed",
      '{"text":"Email Sam the notes","picks":{"thingsList":"project:proj-garden"}}',
    ],
  ])(
    "picking %s sends the same words again with it",
    async (_what, question, label, body) => {
      const fetcher = core(proposedTwo)
      const onProposed = vi.fn<OnProposed>()
      await reply("Email Sam the notes", question, onProposed)
      expect(onProposed).not.toHaveBeenCalled()
      await press(label)
      expect(fetcher.mock.calls.map((call) => call[1]?.body)).toEqual([body])
      expect(onProposed.mock.calls).toEqual([
        ["Email Sam the notes", proposedTwo],
      ])
      expect(container.querySelectorAll("li")).toHaveLength(2)
    }
  )

  test("a request asked about twice, a calendar then a list, is sent with both picks", async () => {
    const fetcher = core(needsReminderListReply, proposedTwo)
    await reply("Lunch with Cleo, and remind me", needsCalendarReply)
    await press("Work")
    await press("Groceries")
    expect(fetcher.mock.calls[1]?.[1]?.body).toBe(
      '{"text":"Lunch with Cleo, and remind me","picks":{"appleCalendar":"cal-work","appleReminderList":"list-groceries"}}'
    )
  })

  test("while a pick is on its way it says so, and a second press sends nothing", async () => {
    const fetcher = vi.fn<typeof fetch>(() => new Promise(() => {}))
    vi.stubGlobal("fetch", fetcher)
    await reply("Lunch with Cleo", needsCalendarReply)
    const pick = button("Work")
    await flush(() => {
      pick?.click()
      pick?.click()
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Proposing…"
    )
  })

  test("words no action came of can be kept as a to-do, word for word and without the model", async () => {
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json({
          id: "intent-kept-4",
          tier: "approval",
          state: "pending",
        })
      )
    )
    vi.stubGlobal("fetch", fetcher)
    const onProposed = vi.fn<OnProposed>()
    await reply("Buy printer paper Thursday", rejectedReply, onProposed)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "eido couldn't turn that into an action. Say it another way."
    )
    await press("Add it to Things as written")
    expect(fetcher.mock.calls.map((call) => [call[0], call[1]?.body])).toEqual([
      [
        "/api/core/intents",
        '{"intent":{"kind":"things.add_todo","args":{"title":"Buy printer paper Thursday"}},"origin":"reactive"}',
      ],
    ])
    expect(onProposed.mock.calls[0]?.[1].intents[0]?.intentId).toBe(
      "intent-kept-4"
    )
    expect(container.querySelector("li")?.textContent).toBe(
      "Buy printer paper ThursdayThings · Add a to-doSent for your approvalDetails"
    )
    expect(button("Add it to Things as written")).toBeUndefined()
  })

  test("a session that ended sends the owner to unlock and back", async () => {
    const replace = vi.fn()
    vi.stubGlobal("location", { pathname: "/", search: "", replace })
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(null, { status: 401 }))
    )
    await reply("Lunch with Cleo", needsCalendarReply)
    await press("Work")
    expect(replace).toHaveBeenCalledWith("/unlock?next=%2F&expired=1")
  })
})

describe("KeepAsTodo", () => {
  const offer = () =>
    flush(() =>
      root.render(
        <KeepAsTodo request="Buy printer paper" onProposed={() => {}} />
      )
    )

  test("asks nothing until it is pressed", async () => {
    const fetcher = core()
    await offer()
    expect(container.textContent).toBe("Add it to Things as written")
    expect(fetcher).not.toHaveBeenCalled()
  })

  test("with the Mac out of reach it says nothing was proposed, and does not offer it again", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Load failed")))
    await offer()
    await press("Add it to Things as written")
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Can't reach eido on the Mac. Nothing was proposed."
    )
    expect(button("Add it to Things as written")).toBeUndefined()
  })

  test("a refused to-do can be tried again", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(null, { status: 500 }))
    )
    await offer()
    await press("Add it to Things as written")
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't send the request. Try again."
    )
    expect(button("Add it to Things as written")).toBeDefined()
  })
})

describe("refusedMessage", () => {
  test.each([
    ["calendar_unread", "Can't reach Calendar on your Mac."],
    ["reminders_unread", "Can't reach Reminders on your Mac."],
    [
      "calendar_and_reminders_unread",
      "Can't reach Calendar and Reminders on your Mac.",
    ],
  ])("names the app that could not be read: %s", (reason, words) => {
    expect(refusedMessage(reason)).toBe(`${words} Nothing was proposed.`)
  })

  test("a refusal for another reason says eido couldn't work on it, without the code", () => {
    expect(refusedMessage("no_reply_seed")).toBe(
      "eido couldn't work on that. Try again."
    )
  })
})
