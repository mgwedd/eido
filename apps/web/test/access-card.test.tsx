// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  opensAccess,
  takeOffers,
  validateGateAccessValue,
  type GateAccessRules,
  type GateAccessView,
} from "@eido/schemas"
import AccessCard from "../components/access/access-card"
import { OpenThingProvider } from "../components/things/context"
import { REFRESH_MESSAGE } from "../hooks/use-refresh-on-return"
import {
  ACCESS_HASH,
  accessRules,
  accessView,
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
})

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
async function show(
  params: Record<string, string> = {},
  size: "card" | "full" = "card"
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
function openGate(view: GateAccessView): GateCall[] {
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
  })
}
const sentTo = (calls: readonly GateCall[], path: string) =>
  calls.filter((call) => call.path === path).map((call) => call.body)

test("the one list says what each default would open and what there is today", async () => {
  openGate(due)
  await show()
  const rows = [...container.querySelectorAll("li label")]
  expect(rows.map((row) => row.textContent)).toHaveLength(6)
  expect(rows[0]?.textContent).toBe(
    "Claude gets a short summary of email, with account and other numbers, sensitive subjects, contact details and amounts hidden, and asks before every change.Today it gets nothing from email, and may change nothing."
  )
  expect(container.textContent).toContain(
    "The main dial goes from Closed to Balanced."
  )
  expect(
    [...container.querySelectorAll("[role=checkbox]")].map((box) =>
      box.getAttribute("aria-checked")
    )
  ).toEqual(Array.from({ length: 6 }, () => "true"))
  // What it opens is never behind a tooltip.
  expect(container.querySelector("[aria-label^=About]")).toBeNull()
})

test("invariant: one passkey opens what is ticked, and nothing that is not", async () => {
  const get = stubPasskey(() => Promise.resolve(new FakeCredential()))
  const calls = openGate(due)
  await show()
  // Texts and Money are left out.
  for (const at of [1, 2]) act(() => ticks()[at]?.click())
  await press("Open 4 with passkey")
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
})

test("invariant: keeping things as they are is a tap, and opens nothing", async () => {
  const get = stubPasskey(() => Promise.resolve(new FakeCredential()))
  const calls = openGate(due)
  await show()
  expect(button("Keep things as they are").dataset["strength"]).toBe("tap")
  await press("Keep things as they are")
  const [value] = sentTo(calls, "/access/close")
  expect(value).toEqual({ rules: take(), replaces: ACCESS_HASH })
  expect(opensAccess([earlier], [take()], PARTIES)).toBe(false)
  expect(get).not.toHaveBeenCalled()
  // Then the rules, as they are now.
  expect(sentence()).toBe(
    "Claude gets nothing from email about any topic from anyone, and may change nothing."
  )
})

test("with nothing ticked there is nothing to open", async () => {
  openGate(due)
  await show()
  for (const box of ticks()) act(() => box.click())
  expect(button("Open 0").disabled).toBe(true)
  expect(container.textContent).not.toContain("The main dial goes")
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
  await press("Keep things as they are")
  expect(container.querySelector("[role=alert]")?.textContent).toBe(
    "This opens something after all, so it needs your passkey. Nothing changed."
  )
  expect(button("Keep things as they are with passkey").disabled).toBe(false)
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
  await press("Keep things as they are")
  expect(container.querySelector("[role=alert]")?.textContent).toContain(
    "The rules changed somewhere else."
  )
  expect(container.querySelectorAll("li label")).toHaveLength(6)
  expect(button("Open 5 with passkey").disabled).toBe(false)
  expect(sentTo(calls, "/access/close")).toEqual([])
})

test("the list can wait: the rules show first", async () => {
  openGate(due)
  await show()
  await press("See the rules first")
  expect(sentence()).toMatch(/^Claude gets nothing from email/)
  expect(container.querySelector("li label")).toBeNull()
})

test("a link opens the list, or one rule, and an unknown one the usual place", async () => {
  openGate(accessView({ rules: earlier, chosen: false }))
  await show({ review: "1" })
  expect(container.querySelectorAll("li label")).toHaveLength(6)

  openGate(accessView())
  act(() => root.render(null))
  await show({ thing: "group:boats", party: "claude" })
  expect(sentence()).toContain("that looks to be about Boats")
  act(() => root.render(null))
  await show({ thing: "area:docs", party: "nobody" })
  expect(sentence()).toMatch(/^Claude gets a short summary of email/)
})

test("the way in from the memories opens their rule for Claude, which gets none of them", async () => {
  openGate(accessView())
  await show({ thing: "area:memories" })
  expect(
    container.querySelector('[aria-label="Selected line"] h2')?.textContent
  ).toBe("Memories → Claude")
  expect(sentence()).toBe(
    "Claude gets nothing from memories about any topic from anyone."
  )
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

  await press("Close access")
  stubOwnerGate({ "/access": json(500, {}) })
  await back()
  // A read that fails leaves everything on screen.
  expect(container.querySelector("[aria-label=Changes]")).not.toBeNull()
  stubOwnerGate({ "/access": json(200, accessView()) })
  await back()
  expect(sentence()).toMatch(/^Claude gets nothing from email/)
  expect(
    container.querySelector("[aria-label=Changes]")?.textContent
  ).toContain("Relay")
})

test("a card draws fewer groups than the full size", async () => {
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
  expect(button("19 more")).toBeDefined()
  act(() => root.render(null))
  await show({}, "full")
  expect(button("15 more")).toBeDefined()
})

describe("in a card", () => {
  const relax = (id: string) => suggestion({ id: id.repeat(64) })
  const has = (name: string) =>
    [...container.querySelectorAll("button")].some(
      (one) => one.textContent === name
    )

  test("the dial, the graph and the rule are there, and the rest is one press away over the same draft", async () => {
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
    expect(container.querySelector('input[type="range"]')).not.toBeNull()
    expect(
      container.querySelector('[aria-label="Access graph"]')
    ).not.toBeNull()
    expect(sentence()).toMatch(/^Claude gets a short summary of email/)
    expect(
      container.querySelectorAll('[aria-label="Suggestions"] li')
    ).toHaveLength(1)
    for (const name of ["Guide me", "Undo", "Close access"])
      expect(has(name), name).toBe(false)
    expect(container.textContent).not.toContain("Always, whatever you set")
    expect(container.textContent).not.toContain("What Claude gets")

    // A change made in the card is still waiting at full size.
    await press("Change it")
    expect(container.querySelector("[aria-label=Changes]")).not.toBeNull()
    await press("All controls, people and topics")
    expect(open).toHaveBeenCalledWith("access", {}, { full: true })
    await draw("full")
    expect(button("Close access")).toBeDefined()
    expect(container.textContent).toContain("Always, whatever you set")
    expect(container.querySelector("[aria-label=Changes]")).not.toBeNull()
  })

  test("invariant: what a passkey would open is said beside the button", async () => {
    openGate(accessView({ suggestions: [relax("b")] }))
    await show()
    await press("Change it")
    const changes = container.querySelector("[aria-label=Changes]")
    expect(changes?.textContent).toContain("More for Claude in Email")
    expect(
      changes?.querySelector("[data-strength]")?.getAttribute("data-strength")
    ).toBe("passkey")
  })

  test("rules that could not be checked say so", async () => {
    openGate(accessView({ verified: false }))
    await show()
    expect(container.querySelector("[role=alert]")?.textContent).toContain(
      "Eido could not check these rules"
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
    "Claude still does these without asking, from your earlier settings: Change a to-do, Cancel a to-do."
  expect(container.textContent).toContain(said)
  expect(container.textContent).toContain(
    "Claude can still ask to do these, from your earlier settings: Complete a to-do."
  )
  expect(container.textContent).toContain(
    "This ends if you open any of these. Then your to-do rule decides. It goes on if you keep things as they are."
  )
  expect(button("Keep things as they are").disabled).toBe(false)
  await press("See the rules first")
  expect(container.textContent).toContain(said)
  expect(container.textContent).toContain(
    "This goes on until you end it or sign rules here."
  )
})

test("closing goes to the gate in one request, over the rules on screen", async () => {
  const closed = accessView({ hash: "c".repeat(64) })
  const calls = stubOwnerGate({
    "/access": json(200, accessView()),
    "/access/close": json(200, closed),
  })
  await show({}, "full")
  await press("Close access")
  await press("Close now")
  expect(container.textContent).toContain("Done.")
  const [close] = calls.filter((call) => call.path === "/access/close")
  expect(close?.body).toEqual({
    replaces: ACCESS_HASH,
    rules: accessRules({
      lines: [
        ...accessRules().lines,
        {
          party: "claude",
          thing: "area:email",
          see: 0,
          hide: [
            "numbers",
            "sensitive",
            "contact",
            "amounts",
            "people",
            "when",
          ],
          act: 0,
        },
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
  await press("Close access")
  await press("Close now")
  expect(
    container.querySelector("[aria-label=Changes]")?.textContent
  ).toContain("Your session ended. Nothing changed.")
  expect(signIn()).toBe(back)
  expect(container.textContent).toContain("Less for Claude in")
})

test("Retry reads the rules again", async () => {
  stubOwnerGate({ "/access": json(500, {}) })
  await show()
  stubOwnerGate({ "/access": json(200, accessView()) })
  await press("Retry")
  expect(
    container.querySelector('[aria-label="Selected line"] h2')?.textContent
  ).toBe("Email → Claude")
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
  await press("Keep things as they are")
  await waitUntil(() => sentence() !== undefined, "the rules never showed")
  expect(container.textContent).toContain(
    "Claude still does these without asking, from your earlier settings: Change a to-do."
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
  await press("Keep things as they are")
  expect(container.textContent).toContain(
    "Either answer below takes your passkey and ends this. Then your to-do rule decides."
  )
  expect(button("Open nothing with passkey").disabled).toBe(false)
})
