// @vitest-environment happy-dom
import type { GateAssistantListening } from "@eido/schemas"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { AccessView } from "../components/access/access-view"
import { ActivityHistory } from "../components/activity-history"
import { AssistantListening } from "../components/assistant-listening"
import { accessRules, accessView } from "./fixtures/access"
import {
  listeningView,
  plotConversation,
  quietConversation,
} from "./fixtures/assistant-listening"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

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
let asked: string[]
type Answer = () => Promise<Response>
const json =
  (body: unknown, status = 200): Answer =>
  () =>
    Promise.resolve(Response.json(body, { status }))

beforeEach(() => {
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

/** The gate as it answers each route; `list` and `stop` can change on the way. */
function serve(gate: {
  list: Answer
  stop?: Answer
  others?: Record<string, Answer>
}) {
  asked = []
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const path = url.replace("/api/gate", "")
      const body = typeof init?.body === "string" ? ` ${init.body}` : ""
      asked.push(`${init?.method ?? "GET"} ${path}${body}`)
      if (path === "/assistant/listening") return gate.list()
      if (path === "/assistant/listening/stop" && gate.stop !== undefined)
        return gate.stop()
      return (gate.others?.[path] ?? json({}, 500))()
    })
  )
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
  })
const show = async (tree: React.ReactNode) => {
  act(() => root.render(tree))
  await settle()
}
const buttons = (name: string) =>
  [...container.querySelectorAll("button")].filter(
    (one) => one.textContent === name
  )
const click = async (name: string, at = 0) => {
  const found = buttons(name)[at]
  if (found === undefined) throw new Error(`no button ${name}`)
  act(() => found.click())
  await settle()
}
const rows = () =>
  [...container.querySelectorAll("li")].map((row) => row.textContent ?? "")
const text = () => container.textContent ?? ""
const LIST = "GET /assistant/listening"

describe("the list", () => {
  test("says of each who it went to, how much is heard and until when", async () => {
    serve({ list: json(listeningView()) })
    await show(<AssistantListening />)
    const [plot, quiet] = rows()
    expect(plot).toContain("The plot in spring")
    expect(plot).toContain("To ada@example.com, bea@example.com")
    expect(plot).toMatch(
      /Claude gets a short summary of the replies, until Jan 1\d, 2027, with account numbers and amounts hidden\./u
    )
    expect(plot).toMatch(/Claude last read replies on Dec 2\d, 2026/u)
    expect(plot).not.toContain("anyway")
    expect(quiet).toContain("No subject")
    expect(quiet).toMatch(/Claude gets only a count of the replies, until/u)
    expect(quiet).toContain("Claude hasn’t read a reply yet.")
    expect(quiet).toContain("Your rules let Claude read mail from them anyway.")
  })

  test("says so when there is none, and shows nothing on an older gate", async () => {
    serve({ list: json(listeningView({ conversations: [] })) })
    await show(<AssistantListening />)
    expect(text()).toBe("Email replies Claude hearsNo replies are heard now.")
    act(() => root.unmount())
    root = createRoot(container)
    serve({ list: json({ code: "not_found", message: "no" }, 404) })
    await show(<AssistantListening />)
    expect(text()).toBe("")
  })

  test("reads again after a failure", async () => {
    const gate = { list: json({}, 500) }
    serve(gate)
    await show(<AssistantListening />)
    expect(text()).toContain("What is heard could not be read.")
    gate.list = json(listeningView())
    await click("Retry")
    expect(rows()).toHaveLength(2)
  })
})

describe("stopping", () => {
  test("ends one with one tap, and shows what the gate still hears", async () => {
    const gate: { list: Answer; stop: Answer } = {
      list: json(listeningView()),
      stop: json(listeningView({ conversations: [quietConversation] })),
    }
    serve(gate)
    await show(<AssistantListening />)
    await click("Stop")
    expect(asked).toEqual([
      LIST,
      `POST /assistant/listening/stop {"id":"${plotConversation.id}"}`,
    ])
    expect(rows()).toHaveLength(1)
    const said = container.querySelector('[role="status"]')
    expect(said?.textContent).toBe(
      "Stopped. New replies in that conversation are not heard."
    )
    // The button went with its row, so the focus is on what came of it.
    expect(document.activeElement).toBe(said)
  })

  test("ends all of them at once", async () => {
    serve({
      list: json(listeningView()),
      stop: json(listeningView({ conversations: [] })),
    })
    await show(<AssistantListening />)
    await click("Stop all")
    expect(asked.at(-1)).toBe("POST /assistant/listening/stop {}")
    expect(text()).toBe(
      "Email replies Claude hearsStopped. No replies are heard now."
    )
  })

  test.each<[string, Answer, string]>([
    [
      "the Mac does not answer",
      () => Promise.reject(new TypeError("network")),
      "No answer from your Mac, so this may still be heard. Try again.",
    ],
    [
      "the gate cannot store it",
      json({ code: "unavailable", message: "no" }, 503),
      "Not stopped. Try again.",
    ],
    ["it is still there", json(listeningView()), "Not stopped. Try again."],
    [
      "nothing can be verified",
      json(listeningView({ verified: false, conversations: [] })),
      "Not stopped. Try again.",
    ],
  ])("never says it stopped where %s", async (what, stop, words) => {
    serve({ list: json(listeningView()), stop })
    await show(<AssistantListening />)
    await click("Stop")
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(words)
    expect(text()).not.toContain("Stopped.")
    if (what === "nothing can be verified") return
    expect(rows()).toHaveLength(2)
  })

  test("a list that was read before the stop does not bring it back", async () => {
    let late: (response: Response) => void = () => undefined
    const gate: { list: Answer; stop: Answer } = {
      list: json(listeningView()),
      stop: json(listeningView({ conversations: [quietConversation] })),
    }
    serve(gate)
    await show(<AssistantListening readAgain={0} />)
    gate.list = () =>
      new Promise((resolve) => {
        late = resolve
      })
    await show(<AssistantListening readAgain={1} />)
    await click("Stop")
    late(Response.json(listeningView()))
    await settle()
    expect(rows()).toHaveLength(1)
  })

  test("starts over where what was stopped does not verify", async () => {
    const none: Partial<GateAssistantListening> = { conversations: [] }
    const gate: { list: Answer; stop: Answer } = {
      list: json(listeningView({ ...none, verified: false })),
      stop: json(listeningView({ ...none, verified: false })),
    }
    serve(gate)
    await show(<AssistantListening />)
    await click("Stop all and start over")
    expect(text()).toContain("Not stopped. Try again.")
    gate.stop = json(listeningView(none))
    await click("Stop all and start over")
    expect(asked.at(-1)).toBe("POST /assistant/listening/stop {}")
    expect(text()).toContain("Stopped. No replies are heard now.")
  })
})

describe("where it stands", () => {
  test("on the history of an email that is heard, and on no other", async () => {
    const others = {
      [`/approvals/${plotConversation.id}/history`]: json({
        intentId: plotConversation.id,
        entries: [],
      }),
    }
    serve({
      list: json(listeningView()),
      stop: json(listeningView({ conversations: [] })),
      others,
    })
    await show(<ActivityHistory intentId={plotConversation.id} />)
    expect(rows()).toHaveLength(1)
    expect(text()).toContain("The plot in spring")
    expect(text()).toContain("No history recorded")
    await click("Stop")
    expect(text()).toContain("Stopped. New replies in that conversation")
    act(() => root.unmount())
    root = createRoot(container)
    serve({ list: json(listeningView()) })
    await show(
      <ActivityHistory intentId="33333333-3333-4333-8333-333333333333" />
    )
    expect(text()).not.toContain("Email replies")
  })

  test("under the rules, and read again once a change of them took effect", async () => {
    const view = { ...accessView(), waiting: [] }
    const closed = {
      ...view,
      rules: accessRules({
        lines: [
          {
            party: "claude",
            thing: "area:email",
            see: 0,
            hide: [],
            act: 0 as const,
          },
        ],
      }),
      hash: "f".repeat(64),
    }
    serve({
      list: json(listeningView()),
      others: { "/access": json(view), "/access/close": json(closed) },
    })
    await show(<AccessView params={{ thing: "area:email", party: "claude" }} />)
    expect(rows().join()).toContain("The plot in spring")
    const before = asked.filter((one) => one === LIST).length
    const stop = [...container.querySelectorAll("button")].find((one) =>
      /^Stop .*email/iu.test(one.textContent ?? "")
    )
    if (stop === undefined) throw new Error(text())
    act(() => stop.click())
    await settle()
    expect(asked.some((one) => one.startsWith("POST /access/close "))).toBe(
      true
    )
    expect(asked.filter((one) => one === LIST)).toHaveLength(before + 1)
  })
})
