// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, describe, expect, test, vi } from "vitest"
import type { GatePrepareApproval } from "@eido/schemas"
import { QueueCountProvider, useQueueCount } from "../components/queue-count"
import WaitingCard from "../components/things/waiting"
import type { ThingProps } from "../components/things/context"
import type { ApprovalFailure } from "../lib/approval/sign"
import { forgetQueue } from "../lib/queue/api"
import {
  againFailureText,
  lapsesText,
  type LapsedIntent,
} from "../lib/queue/lapsed"
import type { PendingIntent } from "../lib/today"
import { hashOf } from "./batch-gate-stub"
import { batchPrepared, batchQueue } from "./fixtures/queue-batch"
import {
  answerFetch,
  cardPage,
  NETWORK_DOWN,
  type Asked,
} from "./thing-harness"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

vi.setConfig({ testTimeout: WAITING_TEST_TIMEOUT_MS })
vi.mock("next/navigation", () => ({ usePathname: () => "/" }))
const replace = vi.spyOn(window.location, "replace")

const page = cardPage()
afterEach(() => {
  vi.useRealTimers()
  replace.mockReset()
})

const todo = {
  ...batchQueue[0],
  title: "Call the plumber",
} as PendingIntent
const reminder = { ...batchQueue[1], title: "Buy stamps" } as PendingIntent
const waited: LapsedIntent = {
  id: "old-1",
  kind: "things.add_todo",
  title: "Water the ferns",
  createdAt: "2026-10-01T10:00:00.000Z",
  lapsedAt: "2026-10-15T10:00:00.000Z",
  reason: "lapsed_waited",
  again: true,
}
const began: LapsedIntent = {
  ...waited,
  id: "old-2",
  kind: "calendar.edit",
  title: "Dentist",
  reason: "lapsed_event_began",
  again: false,
}

const lapseAnswer = (message = "It waited too long.") =>
  Response.json({ code: "lapsed", message }, { status: 409 })
const refused = (code: string, status: number) =>
  Response.json({ code, message: "for the log" }, { status })

type Gate = {
  intents?: readonly PendingIntent[]
  lapsed?: readonly LapsedIntent[]
  prepared?: Partial<GatePrepareApproval>
  /** Answers by the end of the path, ahead of the usual ones. */
  answers?: Record<string, (asked: Asked) => unknown>
}

/** The gate's side of the card. The test may change `gate` as it goes. */
function serve(gate: Gate) {
  return answerFetch((asked) => {
    const { path } = asked
    const own = Object.entries(gate.answers ?? {}).find(([end]) =>
      path.endsWith(end)
    )
    if (own !== undefined) return own[1](asked)
    if (path === "/api/gate/passkey/status")
      return { enrolled: true, sessionExpiresAt: null }
    if (path === "/api/gate/approvals")
      return { intents: gate.intents ?? [], lapsed: gate.lapsed ?? [] }
    const id = /\/approvals\/([^/]+)\/nonce$/.exec(path)?.[1]
    // "new-1" holds the same change as "todo-1".
    const as = id === "new-1" ? "todo-1" : id
    if (id !== undefined && as !== undefined)
      return {
        ...batchPrepared(as, hashOf(as)),
        intentId: id,
        ...gate.prepared,
      }
    return undefined
  })
}

/** The gate puts "new-1" up when `id` is asked for again. */
const renews = (gate: Gate, id: string) => {
  gate.answers = {
    ...gate.answers,
    [`/approvals/${id}/again`]: () => {
      gate.intents = [
        ...(gate.intents ?? []),
        { ...todo, id: "new-1", createdAt: "2026-10-18T10:00:00.000Z" },
      ]
      gate.lapsed = gate.lapsed?.filter((item) => item.id !== id)
      return {
        ...batchPrepared("todo-1", hashOf("todo-1")),
        intentId: "new-1",
      }
    },
  }
}

const show = (props: Partial<ThingProps> = {}) =>
  page.show(<WaitingCard params={{}} size="card" {...props} />)
const enabled = (name: string) =>
  waitUntil(
    () => page.find(name)[0]?.hasAttribute("disabled") === false,
    `"${name}" never became ready: ${page.text()}`
  )
const shows = (said: string) =>
  waitUntil(
    () => page.text().includes(said),
    `"${said}" never came: ${page.text()}`
  )
const fold = () =>
  [...page.el().querySelectorAll<HTMLElement>("[aria-expanded]")].find(
    (button) => button.textContent.endsWith("lapsed")
  )
const lapsedRows = () =>
  [...page.el().querySelectorAll<HTMLElement>("[data-lapsed]")].map((row) => [
    row.dataset["lapsed"],
    row.querySelector("button")?.textContent,
  ])
const openCard = () => page.el().querySelector("article")?.id
const decided = () =>
  page.el().querySelector("[data-decided]")?.parentElement?.parentElement
const posts = (asked: Asked[], end: string) =>
  asked.filter(({ method, path }) => method === "POST" && path.endsWith(end))

describe("when it lapses", () => {
  const now = new Date(2026, 9, 14, 9, 0)
  test.each([
    [new Date(2026, 9, 14, 15, 10), "Lapses today, 3:10 PM"],
    [new Date(2026, 9, 15, 0, 5), "Lapses tomorrow, 12:05 AM"],
    [new Date(2026, 9, 17, 15, 10), "Lapses Saturday, 3:10 PM"],
    // The same weekday next week is not "Wednesday".
    [new Date(2026, 9, 21, 15, 10), "Lapses Oct 21, 3:10 PM"],
  ])("%s", (at, said) => {
    expect(lapsesText(at.toISOString(), now)).toBe(said)
  })

  test("the open card says it, with what it means behind a tip", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(now)
    serve({
      intents: [todo],
      prepared: { lapsesAt: new Date(2026, 9, 17, 15, 10).toISOString() },
    })
    await show()
    await shows("Lapses Saturday, 3:10 PM")
    expect(page.find("What lapsing means")).toHaveLength(1)
    expect(page.text()).not.toContain("Nothing is done then")
  })

  test.each([
    [
      "one eido asked for",
      undefined,
      "You can propose it again, unless its event has begun.",
    ],
    [
      "one of a routine",
      { id: "water-the-plants", name: "Water the plants" },
      "The next run of its routine makes a new one.",
    ],
  ])("the tip on %s says how it can come back", async (_, routine, after) => {
    serve({
      intents: [todo],
      prepared: {
        lapsesAt: "2026-10-17T15:10:00.000Z",
        ...(routine === undefined ? {} : { routine }),
      },
    })
    await show()
    await shows("Lapses ")
    await page.press("What lapsing means")
    expect(
      document.querySelector('[data-slot="popover-content"]')?.textContent
    ).toBe(`Nothing is done then, and it stops waiting. ${after}`)
  })

  test("a card the gate gives no time for says nothing", async () => {
    serve({ intents: [todo] })
    await show()
    await enabled("Add to-do")
    expect(page.text()).not.toContain("Lapses")
  })
})

describe("one that lapsed while it was on screen", () => {
  const SAID = "Lapsed. It waited too long. Nothing was done."

  test.each([
    ["is opened", "/nonce", () => Promise.resolve()],
    [
      "is approved",
      "/intents/todo-1/tap",
      async () => {
        await enabled("Add to-do")
        await page.press("Add to-do")
      },
    ],
    [
      "is turned down",
      "/approvals/todo-1/decision",
      async () => {
        await enabled("Turn down")
        await page.press("Turn down")
        act(() =>
          [...document.querySelectorAll("button")]
            .find((button) => button.textContent === "No reason")
            ?.click()
        )
        await page.settle()
      },
    ],
  ])("when it %s, says why and offers it again", async (_, end, does) => {
    const asked = serve({
      intents: [todo],
      answers: { [end]: () => lapseAnswer() },
    })
    await show()
    await does()
    await shows(SAID)
    expect(decided()?.textContent).toBe(`Call the plumber${SAID}Propose again`)
    expect(decided()?.querySelector("[role=status]")?.textContent).toBe(SAID)
    expect(page.alert()).toBeNull()
    expect(posts(asked, end).length).toBeGreaterThan(0)
  })

  test("the next one opens, and the lapsed one stands in one place only", async () => {
    const gate: Gate = {
      intents: [todo, reminder],
      lapsed: [waited],
      answers: {
        "/approvals/todo-1/nonce": () => {
          gate.intents = [reminder]
          gate.lapsed = [{ ...waited, id: "todo-1" }, waited]
          return lapseAnswer()
        },
      },
    }
    renews(gate, "old-1")
    serve(gate)
    await show()
    await shows(SAID)
    await enabled("Add reminder with passkey")
    expect(openCard()).toBe("card-reminder-2")
    expect(page.title()).toBe("1 waiting for you")
    // It lapsed by itself, so the focus is not pulled into the card.
    expect(document.activeElement).toBe(document.body)
    // Another one put up again has the list read anew, with this one among the lapsed.
    await page.press("1 lapsed")
    await page.press("Propose again: Water the ferns")
    await enabled("Add to-do")
    expect(decided()?.textContent).toContain(SAID)
    expect(lapsedRows()).toEqual([])
    expect(fold()).toBeUndefined()
  })

  test("a change to an event that has begun is not offered again", async () => {
    serve({
      intents: [todo],
      answers: { "/nonce": () => lapseAnswer("The event has begun.") },
    })
    await show()
    await shows("Lapsed. The event has begun. Nothing was done.")
    expect(page.text()).not.toContain("Propose again")
  })

  test("saving an edit says it too", async () => {
    serve({
      intents: [todo],
      answers: { "/edit": () => lapseAnswer() },
    })
    await show()
    await enabled("Edit")
    await page.press("Edit")
    const title = document.querySelector<HTMLInputElement>(
      '[role="dialog"] input[type="text"], [role="dialog"] textarea'
    )
    act(() => {
      if (title === null) throw new Error("no field to edit")
      Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(title) as object,
        "value"
      )?.set?.call(title, "Call the electrician")
      title.dispatchEvent(new Event("input", { bubbles: true }))
    })
    act(() =>
      document
        .querySelector<HTMLElement>('[role="dialog"] button[type="submit"]')
        ?.click()
    )
    await shows(SAID)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })
})

describe("what lapsed, below what waits", () => {
  const Count = () => <output>{JSON.stringify(useQueueCount())}</output>

  test("one folded line, which counts as nothing waiting", async () => {
    serve({ intents: [todo], lapsed: [waited, began] })
    await page.show(
      <QueueCountProvider>
        <Count />
        <WaitingCard params={{}} size="card" />
      </QueueCountProvider>
    )
    await enabled("Add to-do")
    expect(page.title()).toBe("1 waiting for you")
    expect(page.el().querySelector("output")?.textContent).toBe(
      '{"status":"ready","count":1}'
    )
    expect(fold()?.textContent).toBe("2 lapsed")
    expect(page.text()).not.toContain("Water the ferns")
    await page.press("2 lapsed")
    expect(lapsedRows()).toEqual([
      ["old-1", "Propose again"],
      ["old-2", undefined],
    ])
    expect(page.rows("Lapsed")[0]).toMatch(
      /^Water the fernsIt waited too long, Oct 15, /
    )
    expect(page.rows("Lapsed")[1]).toMatch(/^DentistThe event has begun, /)
  })

  test("stands there when nothing waits, and not when nothing lapsed", async () => {
    serve({ lapsed: [waited] })
    await show()
    expect(page.title()).toBe("Nothing is waiting")
    expect(fold()?.textContent).toBe("1 lapsed")
    forgetQueue()
    serve({})
    forgetQueue()
    await show({ params: { intent: "x" } })
    expect(fold()).toBeUndefined()
  })

  test("a to-do with no title of its own has the name Things gives", async () => {
    serve({
      lapsed: [{ ...waited, title: undefined, thingsTodoId: "t-1" }],
      answers: {
        "/things/todos": () => ({
          todos: [{ id: "t-1", title: "Prune the roses", status: "open" }],
        }),
      },
    })
    await show()
    await page.press("1 lapsed")
    await shows("Prune the roses")
  })

  test("a link to one opens the fold on it and says why, with nothing else open", async () => {
    serve({ intents: [todo], lapsed: [waited, began] })
    await show({ params: { intent: "old-2" } })
    expect(fold()?.getAttribute("aria-expanded")).toBe("true")
    expect(
      page.el().querySelector("[data-lapsed] [role=status]")?.textContent
    ).toMatch(/^The event has begun, /)
    expect(page.text()).not.toContain("no longer waiting")
    expect(openCard()).toBeUndefined()
    // It can be closed again like any other fold.
    await page.press("2 lapsed")
    expect(lapsedRows()).toEqual([])
  })

  test("full size keeps one open beside the list", async () => {
    serve({ intents: [todo], lapsed: [waited] })
    await show({ params: { intent: "old-1" }, size: "full" })
    expect(openCard()).toBe("card-todo-1")
    expect(lapsedRows()).toHaveLength(1)
    // Nobody went to that one, so it takes no press at first.
    await waitUntil(
      () => page.find("Add to-do").length === 1,
      "the change that waits never came"
    )
    expect(page.find("Add to-do")[0]?.hasAttribute("disabled")).toBe(true)
    await enabled("Add to-do")
  })
})

describe("Propose again", () => {
  const AGAIN = "Propose again: Water the ferns"
  const opened = async (gate: Gate) => {
    const asked = serve(gate)
    await show()
    await page.press(`${String(gate.lapsed?.length)} lapsed`)
    return asked
  }

  test("puts it up once, however often it is pressed, and opens the new one ready to approve", async () => {
    const gate: Gate = { intents: [reminder], lapsed: [waited] }
    renews(gate, "old-1")
    const asked = await opened(gate)
    page.get(AGAIN).focus()
    act(() => {
      page.get(AGAIN).click()
      page.get(AGAIN).click()
    })
    await enabled("Add to-do")
    expect(
      posts(asked, "/approvals/old-1/again").map(({ body }) => body)
    ).toEqual([{}])
    expect(openCard()).toBe("card-new-1")
    expect(document.activeElement?.id).toBe("card-new-1")
    expect(page.title()).toBe("2 waiting for you")
    expect(page.text()).toContain("Proposed again.")
    expect(fold()).toBeUndefined()
    // It waits: nothing was approved on the way.
    expect(posts(asked, "/tap")).toHaveLength(0)
  })

  test("works from the row of one that lapsed just now, which it then replaces", async () => {
    const gate: Gate = {
      intents: [todo],
      answers: {
        "/approvals/todo-1/nonce": () => {
          gate.intents = []
          gate.lapsed = [{ ...waited, id: "todo-1" }]
          return lapseAnswer()
        },
      },
    }
    renews(gate, "todo-1")
    serve(gate)
    await show()
    await shows("Propose again")
    await page.press("Propose again: Call the plumber")
    await enabled("Add to-do")
    expect(openCard()).toBe("card-new-1")
    expect(page.text()).not.toContain("Lapsed.")
  })

  test("a refusal is said in plain words and can be tried again", async () => {
    let answer: unknown = refused("forbidden", 403)
    await opened({
      lapsed: [waited],
      answers: { "/again": () => answer },
    })
    await page.press(AGAIN)
    expect(page.alert()).toBe(
      "Not proposed. Your access rules no longer let this be done."
    )
    answer = NETWORK_DOWN
    await page.press(AGAIN)
    expect(page.alert()).toBe("Can't reach your Mac. Try again.")
    expect(page.find(AGAIN)).toHaveLength(1)
  })

  test("one put up again elsewhere is said, and the list shows where it is", async () => {
    const gate: Gate = {
      lapsed: [waited],
      answers: {
        "/again": () => {
          gate.lapsed = []
          gate.intents = [todo]
          return refused("already_decided", 409)
        },
      },
    }
    await opened(gate)
    await page.press(AGAIN)
    await enabled("Add to-do")
    expect(page.text()).toContain("It was already proposed again.")
    expect(openCard()).toBe("card-todo-1")
    expect(page.text()).not.toContain("Water the ferns")
  })

  test("a session that ended goes to unlock", async () => {
    replace.mockImplementation(() => undefined)
    await opened({
      lapsed: [waited],
      answers: { "/again": () => refused("unauthenticated", 401) },
    })
    await page.press(AGAIN)
    expect(replace).toHaveBeenCalledTimes(1)
    expect(String(replace.mock.calls[0]?.[0])).toContain("/unlock")
  })

  test.each<[ApprovalFailure["code"], string]>([
    ["lapsed", "It can't be proposed again. The event has begun."],
    ["unavailable", "Not proposed. eido couldn't read Messages. Try again."],
    ["invalid_response", "Couldn't propose it again. Try again."],
  ])("%s has its own words", (code, said) => {
    expect(againFailureText({ code, message: "The event has begun." })).toBe(
      said
    )
  })
})
