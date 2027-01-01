// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  opensAccess,
  takeOffers,
  validateGateAccessValue,
  type GateAccessLine,
  type GateAccessRules,
  type GateAccessView,
} from "@eido/schemas"
import AccessCard from "../components/access/access-card"
import {
  OpenThingProvider,
  UnsavedWorkProvider,
} from "../components/things/context"
import { keepAccessDraft } from "../lib/access/kept-draft"
import { clearUserCaches } from "../lib/clear-user-caches"
import { ASK_AFTER_MS } from "../hooks/use-asked"
import { REFRESH_MESSAGE } from "../hooks/use-refresh-on-return"
import {
  ACCESS_HASH,
  accessRules,
  accessView,
  ROWAN,
  suggestion,
} from "./fixtures/access"
import { FakeCredential, stubPasskey } from "./admin-webauthn"
import {
  json,
  preparedSettings,
  stubOwnerGate,
  type GateCall,
} from "./owner-gate"
import { waitUntil } from "./wait-until"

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
  clearUserCaches()
})

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
async function show(
  params: Record<string, string> = {},
  size: "card" | "full" = "full"
) {
  act(() => root.render(<AccessCard params={params} size={size} />))
  await settle()
}
function button(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (one) => one.textContent === name
  )
  if (found === undefined) throw new Error(`no button ${name}`)
  return found
}
async function press(name: string) {
  act(() => button(name).click())
  await settle()
  await settle()
}
/** The ticks' own inputs: happy-dom toggles a wrapped checkbox twice when its span is clicked. */
const ticks = () => [
  ...container.querySelectorAll<HTMLInputElement>("li label input"),
]
/** One press of a key on the main dial. */
const turn = (key: string) =>
  act(() => {
    container
      .querySelector('input[type="range"]')
      ?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))
  })
/** Another stop of the main dial, picked from the list a card has for it. */
const pickDial = (stop: string) =>
  act(() => {
    const select = container.querySelector<HTMLSelectElement>("select")
    const option = [...(select?.options ?? [])].find(
      (one) => one.textContent === stop
    )
    if (select == null || option === undefined) throw new Error(`no ${stop}`)
    select.value = option.value
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })
const cell = (thing: string, party = "claude") =>
  container.querySelector<HTMLElement>(`[data-cell="${thing} ${party}"]`)
/** The name of the rule that is open. */
const title = () =>
  container.querySelector('[aria-label="Rule"] h2')?.textContent
const sentence = () => container.querySelector("[data-sentence]")?.textContent

/** Rules from earlier settings, which the owner never chose: Email opens a little, the rest not. */
const earlier: GateAccessRules = accessRules({
  dial: 0,
  groups: [],
  lines: [
    {
      party: "claude",
      thing: "area:todos",
      see: 100,
      hide: ["numbers", "sensitive", "contact"],
      act: 1,
    },
  ],
})
const due = accessView({ rules: earlier, chosen: false, review: true })
const PARTIES = ["eido", "claude"]
const take = (...ids: string[]) =>
  takeOffers(earlier, false, PARTIES, new Set(ids))
const answered = (rules: GateAccessRules): GateAccessView =>
  accessView({ rules, hash: "c".repeat(64) })

/** A gate that prepares and completes whatever rules it is sent. */
function openGate(
  view: GateAccessView,
  over: Parameters<typeof stubOwnerGate>[0] = {}
): GateCall[] {
  return stubOwnerGate({
    "/access": json(200, view),
    "/access/prepare": ({ body }) => {
      const { settings, ...prepared } = preparedSettings("access-rules", body)
      return json(200, { ...prepared, value: settings })
    },
    "/access/complete": ({ body }) => {
      const sent = validateGateAccessValue((body as { value: unknown }).value)
      if (!sent.ok) throw new Error("not a value")
      return json(200, answered(sent.value.rules))
    },
    "/access/close": ({ body }) => {
      const sent = validateGateAccessValue(body)
      if (!sent.ok) throw new Error("not a value")
      return json(200, answered(sent.value.rules))
    },
    ...over,
  })
}
const sentTo = (calls: readonly GateCall[], path: string) =>
  calls.filter((call) => call.path === path).map((call) => call.body)

test("the one list says only what each default would change, in under 90 words", async () => {
  // What the update leaves an owner with who had changed nothing: to-dos and the calendar are read.
  const hide = ["numbers" as const, "sensitive" as const, "contact" as const]
  const line = { party: "claude", hide, act: 1 as const }
  openGate(
    accessView({
      rules: accessRules({
        dial: 0,
        groups: [],
        lines: [
          { ...line, thing: "area:todos", see: 100 },
          { ...line, thing: "area:calendar", see: 80 },
          { ...line, thing: "area:email", see: 0 },
        ],
      }),
      chosen: false,
      review: true,
    })
  )
  await show()
  const words = [
    ...container.querySelectorAll("h2, h3, li, section > p, button"),
  ].map((one) => one.textContent)
  expect(words).toEqual([
    "Let Claude have this?",
    "Gets nothing today",
    "Email: a short summary; can ask eido questions and see who is owed a reply",
    "Texts: who, when and the gist",
    "Money: who, when and the subject",
    "Documents: a short summary",
    "Open today, gets more",
    "Calendar: contact details no longer hidden",
    "To-dos: contact details no longer hidden; changes them without asking",
    "Hidden in all of these: account numbers and sensitive subjects.",
    "What Claude reads leaves your Mac and can’t be taken back. Hiding can miss something.",
    "Allow with passkey",
    "Keep as is",
    "See rules",
  ])
  // The buttons aside, which are not part of what is read before them.
  expect(words.slice(0, 11).join(" ").split(/\s+/).length).toBeLessThan(90)
  expect(
    [...container.querySelectorAll("[role=checkbox]")].map((box) =>
      box.getAttribute("aria-checked")
    )
  ).toEqual(Array.from({ length: 6 }, () => "true"))
  // What it opens is never behind a tooltip.
  expect(container.querySelector("[aria-label^=About]")).toBeNull()
})

test("people who are not as they were last signed are listed beside the defaults", async () => {
  const signed = accessRules({ ...earlier, groups: [ROWAN] })
  const groups = [{ ...ROWAN, match: ["rowan@example.net"] }]
  openGate(accessView({ ...due, rules: { ...earlier, groups }, signed }))
  await show()
  expect(
    container.querySelector("[aria-label='People and topics']")?.textContent
  ).toBe(
    "Rowan Hale: changedAdded: rowan@example.netTaken out: rowan@example.com"
  )
})

test("invariant: one passkey opens what is ticked, and nothing that is not", async () => {
  const get = stubPasskey(() => Promise.resolve(new FakeCredential()))
  const calls = openGate(due)
  await show()
  // Texts and Money are left out.
  for (const at of [1, 2]) act(() => ticks()[at]?.click())
  await press("Allow with passkey")
  await waitUntil(() => sentence() !== undefined, "the rules never showed")
  const [value] = sentTo(calls, "/access/prepare")
  expect(value).toEqual({
    rules: take(
      "claude email",
      "claude docs",
      "claude calendar",
      "claude todos"
    ),
    replaces: ACCESS_HASH,
  })
  expect(get).toHaveBeenCalledOnce()
  expect(sentTo(calls, "/access/close")).toEqual([])
  expect(document.activeElement?.textContent).toBe(
    "Done. The new rules are in force."
  )
})

test("invariant: keeping things as they are is a tap, and opens nothing", async () => {
  const get = stubPasskey(() => Promise.resolve(new FakeCredential()))
  const calls = openGate(due)
  await show()
  expect(button("Keep as is").dataset["strength"]).toBe("tap")
  await press("Keep as is")
  const [value] = sentTo(calls, "/access/close")
  expect(value).toEqual({ rules: take(), replaces: ACCESS_HASH })
  expect(opensAccess([earlier], [take()], PARTIES)).toBe(false)
  expect(get).not.toHaveBeenCalled()
  expect(document.activeElement?.textContent).toBe("Kept as it was.")
  // Then the rules, as they are now.
  expect(sentence()).toBe(
    "Claude gets nothing from email about any topic from anyone, and may change nothing."
  )
})

test("with nothing ticked there is nothing to open", async () => {
  openGate(due)
  await show()
  for (const box of ticks()) act(() => box.click())
  expect(button("Allow").disabled).toBe(true)
  expect(container.textContent).not.toContain("Always hidden")
})

test("a gate that wants the passkey to keep things gets it, and the reason is said", async () => {
  stubOwnerGate({
    "/access": json(200, due),
    "/access/close": json(409, {
      code: "opens_access",
      message: "this opens something",
    }),
  })
  await show()
  await press("Keep as is")
  expect(container.querySelector("[role=alert]")?.textContent).toBe(
    "This opens something after all, so it needs your passkey. Nothing changed."
  )
  expect(button("Keep as is with passkey").disabled).toBe(false)
})

test("rules changed elsewhere make the list again, with what was left out still out", async () => {
  const calls = openGate(due)
  await show()
  act(() => ticks()[0]?.click())
  const now = {
    ...due,
    rules: { ...earlier, lines: [] },
    hash: "d".repeat(64),
  }
  stubOwnerGate({
    "/access": json(200, now),
    "/access/close": json(409, { code: "stale", message: "changed" }),
  })
  await press("Keep as is")
  expect(container.querySelector("[role=alert]")?.textContent).toContain(
    "The rules changed somewhere else."
  )
  expect(container.querySelectorAll("li label")).toHaveLength(6)
  expect(button("Allow with passkey").disabled).toBe(false)
  expect(sentTo(calls, "/access/close")).toEqual([])
})

test("the list can wait: the rules show first", async () => {
  openGate(due)
  await show()
  await press("See rules")
  expect(sentence()).toMatch(/^Claude gets nothing from email/)
  expect(container.querySelector("li label")).toBeNull()
  // And there is a way back to it for as long as it is not answered.
  await press("See the new defaults")
  expect(container.querySelectorAll("li label")).toHaveLength(6)
})

test("a link opens the list, or one rule, and an unknown one the usual place", async () => {
  openGate(accessView({ rules: earlier, chosen: false }))
  await show({ review: "1" })
  expect(container.querySelectorAll("li label")).toHaveLength(6)

  openGate(accessView())
  act(() => root.render(null))
  await show({ thing: "group:garden", party: "claude" })
  expect(sentence()).toContain("that looks to be about Garden")
  act(() => root.render(null))
  await show({ thing: "area:docs", party: "nobody" })
  expect(sentence()).toMatch(/^Claude gets a short summary of email/)
})

test("the way in from the memories opens their rule for Claude, which gets none of them", async () => {
  openGate(accessView())
  await show({ thing: "area:memories" })
  expect(title()).toBe("Memories for Claude")
  expect(sentence()).toBe("Claude gets nothing from memories about any topic.")
  expect(cell("area:memories")?.getAttribute("aria-expanded")).toBe("true")
})

test("a link that names only who opens on the first area that gives them something", async () => {
  openGate(
    accessView({
      rules: accessRules({
        lines: [
          { party: "lumo", thing: "area:docs", see: 45, hide: ["numbers"] },
        ],
      }),
    })
  )
  await show({ party: "lumo" })
  expect(sentence()).toMatch(/^Proton Lumo gets a short summary of documents/)
  expect(cell("area:docs", "lumo")?.getAttribute("aria-label")).toBe(
    "Documents for Proton Lumo, Short summary, your rule"
  )
  expect(cell("area:email", "lumo")?.getAttribute("aria-label")).toBe(
    "Email for Proton Lumo, Nothing"
  )
  act(() => root.render(null))
  await show({ party: "gemini" })
  expect(sentence()).toMatch(/^Gemini gets nothing from email/)
  act(() => root.render(null))
  await show({ party: "nobody" })
  expect(sentence()).toMatch(/^Claude gets/)
})

test("a link with only a party shows what it may do with each sender", async () => {
  openGate(
    accessView({
      rules: accessRules({
        lines: [{ party: "eido", thing: "group:rowan-hale", act: 0 }],
      }),
    })
  )
  await show({ party: "eido" })
  expect(cell("group:rowan-hale", "eido")?.getAttribute("aria-label")).toBe(
    "Rowan Hale in Email for eido, Every word, your rule"
  )
  expect(cell("area:email", "eido")?.getAttribute("aria-label")).toBe(
    "Email for eido, Every word, Some unasked"
  )
})

test.each(["card", "full"] as const)(
  "a link to a rule opens that rule at %s size, and the new defaults stay a press away",
  async (size) => {
    openGate(due)
    await show({ thing: "area:todos", party: "claude" }, size)
    expect(title()).toBe("To-dos for Claude")
    expect(container.querySelector("li label")).toBeNull()
    const rule = container.querySelector('[aria-label="Rule"]')
    expect(
      (rule?.compareDocumentPosition(button("See the new defaults")) ?? 0) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    await press("See the new defaults")
    expect(container.querySelectorAll("li label")).toHaveLength(6)
    await press("See rules")
    expect(title()).toBe("To-dos for Claude")
  }
)

test("a link that names only who opens on them too while new defaults wait", async () => {
  openGate(due)
  await show({ party: "lumo" })
  expect(sentence()).toMatch(/^Proton Lumo gets/)
  expect(container.querySelector("li label")).toBeNull()
  expect(button("See the new defaults")).toBeDefined()
})

test("a change is drawn with an arrow and read aloud from what is to what will be", async () => {
  openGate({
    ...due,
    rules: accessRules({
      dial: 0,
      groups: [],
      lines: [
        { party: "claude", thing: "area:email", see: 5, hide: [], act: 0 },
      ],
    }),
  })
  await show()
  const email = [...container.querySelectorAll("li")].find((one) =>
    one.textContent.startsWith("Email")
  )
  expect(email?.textContent).toContain("Email: only a count to a short summary")
  expect(email?.querySelectorAll("svg[aria-hidden]").length).toBeGreaterThan(0)
  expect(email?.querySelector("span.sr-only")?.textContent).toBe(" to ")
})

/** How the chat mounts any card: fetched when it first opens, given its link's names and a size. */
const InChat: React.ComponentType<{
  params: Readonly<Record<string, string>>
  size: "card" | "full"
}> = React.lazy(() => import("../components/things/access"))

test("it is a card like any other in the chat, and keeps a draft when it grows", async () => {
  openGate(accessView())
  const chat = (size: "card" | "full") =>
    act(async () => {
      root.render(
        <React.Suspense fallback={null}>
          <InChat params={{ thing: "area:todos", party: "eido" }} size={size} />
        </React.Suspense>
      )
      await Promise.resolve()
    })
  await chat("card")
  await waitUntil(() => title() !== undefined, "the card never showed")
  expect(title()).toBe("To-dos for eido")
  // The chat draws the title.
  expect(container.querySelector("h1")).toBeNull()
  pickDial("Guarded")
  await chat("full")
  const bar = container.querySelector("[aria-label=Changes]")
  expect(bar?.textContent).toContain("Balanced to Guarded")
  expect(bar?.className).toContain("bottom-0")
})

test("coming back reads the rules again, and a draft stays over them", async () => {
  const worker = new EventTarget()
  vi.stubGlobal("navigator", { serviceWorker: worker, userAgent: "" })
  stubOwnerGate({ "/access": json(200, accessView()) })
  await show({}, "full")
  let later = Date.now()
  const back = async () => {
    later += 60_000
    vi.spyOn(Date, "now").mockReturnValue(later)
    act(() => {
      worker.dispatchEvent(
        new MessageEvent("message", { data: REFRESH_MESSAGE })
      )
    })
    await settle()
    vi.mocked(Date.now).mockRestore()
  }
  const now = accessView({
    rules: accessRules({ dial: 5 }),
    hash: "c".repeat(64),
  })
  stubOwnerGate({ "/access": json(200, now) })
  await back()
  expect(sentence()).toMatch(/^Claude gets every word of email/)
  expect(container.querySelector("[aria-label=Changes]")).toBeNull()

  turn("ArrowLeft")
  stubOwnerGate({ "/access": json(500, {}) })
  await back()
  // A read that fails leaves everything on screen.
  expect(container.querySelector("[aria-label=Changes]")).not.toBeNull()
  stubOwnerGate({ "/access": json(200, accessView()) })
  await back()
  expect(
    container.querySelector("[aria-label=Changes]")?.textContent
  ).toContain("Balanced to Open")
})

/** Moves the main dial by one stop. */
function nudge(key: "ArrowLeft" | "ArrowRight") {
  act(() => {
    container
      .querySelector('input[type="range"]')
      ?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))
  })
}
const bar = () => container.querySelector("[aria-label=Changes]")?.textContent
/** The card folds, or its page is left, and is opened again. */
async function again(params: Record<string, string> = {}) {
  act(() => root.render(null))
  await show(params, "full")
}

describe("a draft lives in the tab until it is saved or discarded", () => {
  test("the card folds and opens again, with a line that says it is not saved", async () => {
    openGate(accessView())
    await show({}, "full")
    nudge("ArrowLeft")
    await again()
    expect(bar()).toContain("Balanced to Guarded")
    expect(document.activeElement?.textContent).toBe("You left this unsaved.")
    // Undo goes back to what is in force, and there is nothing left to keep.
    await press("Undo")
    expect(bar()).toBeUndefined()
    await again()
    expect(bar()).toBeUndefined()
  })

  test("saved and discarded ones do not come back", async () => {
    const calls = openGate(accessView())
    await show({}, "full")
    nudge("ArrowLeft")
    await press("Cancel")
    await again()
    expect(bar()).toBeUndefined()
    nudge("ArrowLeft")
    await press("Save")
    expect(sentTo(calls, "/access/close")).toHaveLength(1)
    await again()
    expect(bar()).toBeUndefined()
  })

  test("over rules that changed meanwhile it says so, and signs what it does to those", async () => {
    openGate(accessView())
    await show({}, "full")
    nudge("ArrowRight")
    const now = accessView({
      rules: accessRules({ dial: 2, linesOnly: true }),
      hash: "d".repeat(64),
    })
    stubPasskey(() => Promise.resolve(new FakeCredential()))
    const calls = openGate(now)
    await again()
    expect(bar()).toContain("Guarded to Open")
    expect(bar()).toContain(
      "The rules changed somewhere else. This is what your change does to them now."
    )
    await press("See all 6")
    await press("Allow with passkey")
    expect(sentTo(calls, "/access/prepare")).toEqual([
      {
        rules: { ...accessRules({ dial: 4 }), linesOnly: true },
        replaces: "d".repeat(64),
      },
    ])
  })

  test("the list of new defaults waits for it, since its answer replaces all the rules", async () => {
    openGate(due)
    await show({}, "full")
    await press("See rules")
    nudge("ArrowRight")
    expect(container.textContent).not.toContain("See the new defaults")
    await again({ review: "1" })
    expect(container.querySelector("li label")).toBeNull()
    expect(bar()).toContain(
      "You left this unsaved. Save or cancel it to see the new defaults."
    )
    await press("Cancel")
    expect(container.querySelectorAll("li label")).toHaveLength(6)
  })

  test("once it is saved, the list is about the rules it became", async () => {
    const calls = openGate(due, {
      "/access/close": ({ body }) => {
        const sent = validateGateAccessValue(body)
        if (!sent.ok) throw new Error("not a value")
        const rules = sent.value.rules
        return json(200, { ...due, rules, hash: "c".repeat(64) })
      },
    })
    keepAccessDraft({
      rules: { ...earlier, lines: [] },
      replaces: due.hash,
    })
    await show({ review: "1" }, "full")
    await press("Save")
    await press("Keep as is")
    const closes = sentTo(calls, "/access/close")
    expect(closes.at(-1)).toMatchObject({ replaces: "c".repeat(64) })
  })
})

test("a card has fewer groups than the full size", async () => {
  const groups = Array.from({ length: 20 }, (_, n) => ({
    id: `person-${String(n)}`,
    kind: "person" as const,
    name: `Person ${String(n)}`,
    match: [`p${String(n)}@example.com`],
    about: "",
    areas: [],
  }))
  openGate(accessView({ rules: accessRules({ groups, lines: [] }) }))
  await show({}, "card")
  expect(button("People and topics, 19 more")).toBeDefined()
  act(() => root.render(null))
  await show({}, "full")
  expect(button("15 more")).toBeDefined()
})

test("a card says where people and topics are, also before there are any", async () => {
  openGate(accessView({ rules: accessRules({ groups: [], lines: [] }) }))
  await show({}, "card")
  expect(button("People and topics")).toBeDefined()
})

describe("in a card", () => {
  test("a dial turned up before the new defaults are answered says that email stays shut", async () => {
    const shut: GateAccessLine = {
      party: "claude",
      thing: "area:email",
      see: 0,
      hide: [],
      act: 0,
    }
    openGate(
      accessView({
        rules: { ...earlier, lines: [...earlier.lines, shut] },
        chosen: false,
        review: true,
      })
    )
    await show({}, "card")
    await press("See rules")
    expect(container.textContent).not.toContain("allows less")
    pickDial("Balanced")
    expect(container.textContent).toContain("Your rules allow less:")
    // The way to open it, in the same change.
    act(() => button("Email").click())
    expect(title()).toBe("Email for Claude")
  })

  const relax = (id: string) => suggestion({ id: id.repeat(64) })
  const has = (name: string) =>
    [...container.querySelectorAll("button")].some(
      (one) => one.textContent === name
    )

  test("the dial and the table are there, a cell opens its rule, and the rest is one press away over the same draft", async () => {
    openGate(accessView({ suggestions: [relax("b"), relax("c")] }))
    const open = vi.fn()
    const draw = (size: "card" | "full") => {
      act(() =>
        root.render(
          <OpenThingProvider value={open}>
            <AccessCard params={{}} size={size} />
          </OpenThingProvider>
        )
      )
      return settle()
    }
    await draw("card")
    expect(container.querySelector("label")?.textContent).toBe("Main dial")
    expect(
      container.querySelector('table[aria-label="Who gets what"]')
    ).not.toBeNull()
    expect(title()).toBeUndefined()
    act(() => cell("area:email")?.click())
    expect(title()).toBe("Email for Claude")
    expect(
      container.querySelectorAll('[aria-label="Suggestions"] li')
    ).toHaveLength(1)
    for (const name of [
      "Guide me",
      "Undo",
      "New rule",
      "Stop all email for Claude",
    ])
      expect(has(name), name).toBe(false)
    expect(container.textContent).not.toContain("Whatever you set")
    expect(container.textContent).not.toContain("What Claude gets")

    // A change made in the card is still waiting at full size.
    await press("Change the rule")
    expect(container.querySelector("[aria-label=Changes]")).not.toBeNull()
    await press("People and topics, 2 more")
    expect(open).toHaveBeenCalledWith("access", {}, { full: true })
    await draw("full")
    expect(button("Stop all email for Claude")).toBeDefined()
    expect(container.textContent).toContain("Whatever you set")
    expect(container.querySelector("[aria-label=Changes]")).not.toBeNull()
  })

  test("invariant: what a passkey would open is said beside the button", async () => {
    openGate(accessView({ suggestions: [relax("b")] }))
    await show({}, "card")
    await press("Change the rule")
    const changes = container.querySelector("[aria-label=Changes]")
    expect(changes?.textContent).toContain(
      "Email for Claude: sends without asking to businesses you’ve emailed before"
    )
    expect(changes?.textContent).toContain(
      "What Claude reads leaves your Mac and can’t be taken back."
    )
    expect(
      changes?.querySelector("[data-strength]")?.getAttribute("data-strength")
    ).toBe("passkey")
  })

  test("invariant: with more to open than the bar has room for, a list of all of it holds the button", async () => {
    openGate(accessView())
    await show({}, "card")
    pickDial("Relay")
    const signs = () => container.querySelectorAll("[data-strength]")
    expect(signs()).toHaveLength(0)
    await press("See all 6")
    expect(container.querySelector("h2")?.textContent).toBe(
      "Allow all of this?"
    )
    const rows = [...container.querySelectorAll("li")]
    expect(rows.map((row) => row.textContent?.split(":")[0])).toEqual([
      "Email for Claude",
      "Texts for Claude",
      "Money for Claude",
      "Documents for Claude",
      "Calendar for Claude",
      "To-dos for Claude",
    ])
    expect(signs()).toHaveLength(1)
    expect(button("Allow with passkey").dataset["strength"]).toBe("passkey")
  })

  test("what goes on past a closed area is said beside the rule, and can be closed too", async () => {
    const rules = accessRules({ dial: 0 })
    const calls = openGate(accessView({ rules }))
    await show({}, "card")
    act(() => cell("area:email")?.click())
    expect(container.textContent).toContain(
      "Claude still gets every word about Garden in email"
    )
    await press("Stop that too")
    const [sent] = sentTo(calls, "/access/close")
    expect(sent).toMatchObject({
      rules: { lines: [{ thing: "group:garden", see: 0, act: 0 }] },
      replaces: ACCESS_HASH,
    })
    expect(container.textContent).not.toContain("still gets")
    // What was closed can be put back, which takes the passkey.
    await press("Put back")
    expect(button("Allow with passkey")).toBeDefined()
  })

  test("the rest of the rules are at full size", async () => {
    const groups = Array.from({ length: 4 }, (_, n) => ({
      id: `person-${String(n)}`,
      kind: "person" as const,
      name: `Person ${String(n)}`,
      match: [`p${String(n)}@example.com`],
      about: "",
      areas: [],
    }))
    openGate(accessView({ rules: accessRules({ groups, lines: [] }) }))
    const open = vi.fn()
    const draw = (size: "card" | "full") => {
      act(() =>
        root.render(
          <OpenThingProvider value={open}>
            <AccessCard params={{}} size={size} />
          </OpenThingProvider>
        )
      )
      return settle()
    }
    await draw("card")
    await press("People and topics, 3 more")
    expect(open).toHaveBeenCalledWith("access", {}, { full: true })
    const people = () =>
      container.querySelectorAll('[data-thing^="group:person"]').length
    expect(people()).toBe(1)
    await draw("full")
    expect(people()).toBe(4)
  })

  test("rules that could not be checked say so", async () => {
    openGate(accessView({ verified: false }))
    await show({}, "card")
    expect(container.querySelector("[role=alert]")?.textContent).toContain(
      "Your rules could not be checked"
    )
  })
})

test("what still does as an earlier setting said is on the screen, with what ends it", async () => {
  const carried: GateAccessView["carried"] = [
    { kind: "things.update_todo", act: 2 },
    { kind: "things.cancel_todo", act: 2 },
    { kind: "things.complete_todo", act: 1 },
  ]
  openGate({ ...due, carried })
  await show()
  const said =
    "Claude still does these without asking, as you set before: change a to-do, cancel a to-do."
  expect(container.textContent).toContain(said)
  expect(container.textContent).toContain(
    "Claude can still ask to do these, as you set before: complete a to-do."
  )
  expect(container.textContent).toContain(
    "After you allow any of this, only your rules count."
  )
  expect(button("Keep as is").disabled).toBe(false)
  await press("See rules")
  expect(container.textContent).toContain(said)
  expect(container.textContent).toContain(
    "After you sign, only your rules count."
  )
})

const NOTHING: Pick<GateAccessLine, "see" | "hide" | "act"> = {
  see: 0,
  hide: ["numbers", "sensitive", "contact", "amounts", "people", "when"],
  act: 0,
}

test("closing goes to the gate in one request, over the rules on screen", async () => {
  const closed = accessView({ hash: "c".repeat(64) })
  const calls = stubOwnerGate({
    "/access": json(200, accessView()),
    "/access/close": json(200, closed),
  })
  await show({}, "full")
  await press("Stop all email for Claude")
  expect(container.textContent).toContain("Claude gets nothing from email now.")
  const [close] = calls.filter((call) => call.path === "/access/close")
  expect(close?.body).toEqual({
    replaces: ACCESS_HASH,
    rules: accessRules({
      lines: [
        ...accessRules().lines,
        // Garden's own rule would go on giving its mail, so it is closed there too.
        { party: "claude", thing: "group:email/garden", ...NOTHING },
        { party: "claude", thing: "area:email", ...NOTHING },
      ],
    }),
  })
})

test("a session that ended offers the way back here, and a draft stays on screen", async () => {
  window.history.replaceState({}, "", "/?open=access&thing=area:docs")
  const signIn = () =>
    [...container.querySelectorAll("a")]
      .find((link) => link.textContent === "Sign in")
      ?.getAttribute("href")
  const back =
    "/unlock?next=%2F%3Fopen%3Daccess%26thing%3Darea%3Adocs&expired=1"
  stubOwnerGate({ "/access": json(401, {}) })
  await show()
  expect(signIn()).toBe(back)

  stubOwnerGate({
    "/access": json(200, accessView()),
    "/access/close": json(401, {}),
  })
  act(() => root.render(<AccessCard key="again" params={{}} size="full" />))
  await settle()
  turn("Home")
  await press("Save")
  expect(
    container.querySelector("[aria-label=Changes]")?.textContent
  ).toContain("Your session ended. Nothing changed.")
  expect(signIn()).toBe(back)
  expect(container.textContent).toContain("Balanced to Closed")
})

test("Retry reads the rules again", async () => {
  stubOwnerGate({ "/access": json(500, {}) })
  await show()
  stubOwnerGate({ "/access": json(200, accessView()) })
  await press("Retry")
  expect(container.querySelector('[aria-label="Rule"] h2')?.textContent).toBe(
    "Email for Claude"
  )
})

test("keeping things as they are leaves what still runs on the screen", async () => {
  const carried: GateAccessView["carried"] = [
    { kind: "things.update_todo", act: 2 },
  ]
  stubOwnerGate({
    "/access": json(200, { ...due, carried }),
    "/access/close": json(200, { ...answered(take()), carried }),
  })
  await show()
  await press("Keep as is")
  await waitUntil(() => sentence() !== undefined, "the rules never showed")
  expect(container.textContent).toContain(
    "Claude still does these without asking, as you set before: change a to-do."
  )
})

test("an answer that needs the passkey says that it ends what still runs", async () => {
  stubOwnerGate({
    "/access": json(200, {
      ...due,
      carried: [{ kind: "things.update_todo", act: 2 }],
    }),
    "/access/close": json(409, {
      code: "opens_access",
      message: "this opens something",
    }),
  })
  await show()
  await press("Keep as is")
  expect(container.textContent).toContain(
    "After you sign, only your rules count."
  )
  expect(button("Allow nothing with passkey").disabled).toBe(false)
})

/** The gate is asked a moment after the last change. */
const asked = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ASK_AFTER_MS + 50))
  })
const TOLD = "/access/prepare/tools"

test("invariant: nothing on the list is signed before it says what that switches on again", async () => {
  stubPasskey(() => Promise.resolve(new FakeCredential()))
  const calls = openGate(
    { ...due, off: ["reply_tracking", "propose_email"] },
    {
      // As the gate does: writing email comes with email, and who is owed a reply does too.
      [TOLD]: ({ body }) =>
        json(200, {
          tools: JSON.stringify(body).includes('"area:email"')
            ? []
            : ["reply_tracking", "propose_email"],
        }),
    }
  )
  await show()
  expect(container.textContent).toContain("Checking what this switches on…")
  expect(button("Allow with passkey").disabled).toBe(true)
  // Keeping everything signs nothing, so it does not wait.
  expect(button("Keep as is").disabled).toBe(false)
  await asked()
  expect(container.textContent).toContain(
    "Switches on what you had off: seeing who is owed a reply, writing email."
  )
  // Without Email neither comes back, and it is asked again.
  act(() => ticks()[0]?.click())
  expect(button("Allow with passkey").disabled).toBe(true)
  await asked()
  expect(container.textContent).not.toContain("switches on")
  await press("Allow with passkey")
  expect(sentTo(calls, "/access/prepare")).toEqual([sentTo(calls, TOLD).at(-1)])
})

test("a list that could not ask reads the rules once more, and does not go on asking", async () => {
  const calls = openGate(
    { ...due, off: ["reply_tracking"] },
    { [TOLD]: json(503, {}) }
  )
  await show()
  await asked()
  await asked()
  await asked()
  expect(sentTo(calls, TOLD)).toHaveLength(1)
  expect(sentTo(calls, "/access")).toHaveLength(2)
  expect(container.textContent).toContain(
    "Couldn’t check what this switches on."
  )
  expect(button("Allow with passkey").disabled).toBe(true)
  // The rules had changed since they were read: it is asked about those by itself.
  const now = { ...due, off: ["reply_tracking"], hash: "d".repeat(64) }
  const later = openGate(now, { [TOLD]: json(200, { tools: [] }) })
  await press("Retry")
  await asked()
  expect(sentTo(later, TOLD)).toHaveLength(1)
  expect(button("Allow with passkey").disabled).toBe(false)
})

test("a gate that wants a signature to keep things says what that alone switches on", async () => {
  stubPasskey(() => Promise.resolve(new FakeCredential()))
  const calls = openGate(
    { ...due, off: ["things_list", "reply_tracking"] },
    {
      "/access/close": json(409, { code: "opens_access", message: "opens" }),
      [TOLD]: json(200, { tools: ["things_list"] }),
    }
  )
  await show()
  await press("Keep as is")
  await asked()
  // Nothing is ticked any more, so the one button signs the rules as they are.
  expect(button("Keep as is with passkey").disabled).toBe(false)
  expect(container.textContent).toContain(
    "Switches on what you had off: seeing to-do lists."
  )
  const kept = { rules: take(), replaces: ACCESS_HASH }
  expect(sentTo(calls, TOLD).at(-1)).toEqual(kept)
  await press("Keep as is with passkey")
  expect(sentTo(calls, "/access/prepare")).toEqual([kept])
})

test("an older eido says to update it, and offers nothing that cannot work", async () => {
  stubOwnerGate({ "/access": json(404, { code: "not_found", message: "no" }) })
  await show()
  expect(container.querySelector("[role=alert]")?.textContent).toBe(
    "eido on your Mac is out of date. Update it to set who gets what."
  )
  expect(container.querySelector("button")).toBeNull()
})

/**
 * Rules of the first edition with the dial at its end, where the second gives Apple's model every
 * area. The owner closed some of those to it with lines of their own.
 */
const closedToApple = (...areas: string[]) =>
  accessRules({
    dial: 5,
    groups: [],
    lines: areas.map((area) => ({
      party: "apple",
      thing: `area:${area}`,
      see: 0,
      hide: [],
      act: 0,
    })),
  })
const EVERY_AREA = ["email", "texts", "money", "docs", "calendar", "todos"]
const ticked = () => ticks().map((tick) => tick.checked)

test("invariant: an offer that reopens a line of the owner's starts unticked", async () => {
  const tell = vi.fn()
  stubOwnerGate({
    "/access": json(
      200,
      accessView({ rules: closedToApple("email"), review: true })
    ),
  })
  act(() =>
    root.render(
      <UnsavedWorkProvider value={tell}>
        <AccessCard params={{}} size="full" />
      </UnsavedWorkProvider>
    )
  )
  await settle()
  // Email is the first row.
  expect(ticks()[0]?.closest("label")?.textContent).toContain("Email for")
  expect(ticked()).toEqual([false, true, true, true, true, true])
  // A list nobody touched is not unsaved work.
  expect(tell).not.toHaveBeenCalled()
  act(() => ticks()[0]?.click())
  expect(tell).toHaveBeenLastCalledWith(expect.anything(), true)
  act(() => ticks()[0]?.click())
  expect(tell).toHaveBeenLastCalledWith(expect.anything(), false)
})

test("a list that only reopens lines of the owner's has nothing to allow until one is ticked", async () => {
  openGate(accessView({ rules: closedToApple(...EVERY_AREA), review: true }))
  await show()
  expect(ticked()).toEqual([false, false, false, false, false, false])
  expect(button("Allow").disabled).toBe(true)
  expect(button("Keep as is").disabled).toBe(false)
  act(() => ticks()[1]?.click())
  expect(button("Allow with passkey").disabled).toBe(false)
})
