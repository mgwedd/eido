// @vitest-environment happy-dom
import * as React from "react"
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
import { clearUserCaches } from "../lib/clear-user-caches"
import { ASK_AFTER_MS } from "../hooks/use-asked"
import { REFRESH_MESSAGE } from "../hooks/use-refresh-on-return"
import { ACCESS_HASH, accessRules, accessView } from "./fixtures/access"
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
    ...container.querySelectorAll("h2, li, section > p, button"),
  ].map((one) => one.textContent)
  expect(words).toEqual([
    "Let Claude have this?",
    "Email: nothing → a short summary; can ask Eido questions and see who is owed a reply",
    "Texts: nothing → who, when and the gist",
    "Money: nothing → who, when and the subject",
    "Documents: nothing → a short summary",
    "Calendar: contact details no longer hidden",
    "To-dos: contact details no longer hidden; changes them without asking",
    "Hidden in all of these: account numbers and sensitive subjects.",
    "What Claude reads leaves your Mac and can’t be taken back. Hiding can miss something.",
    "Allow with passkey",
    "Keep as is",
    "See rules",
  ])
  // The buttons aside, which are not part of what is read before them.
  expect(words.slice(0, 9).join(" ").split(/\s+/).length).toBeLessThan(90)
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

/** How the chat mounts any card: fetched when it first opens, given its link's names and a size. */
const InChat: React.ComponentType<{
  params: Readonly<Record<string, string>>
  size: "card" | "full"
}> = React.lazy(() => import("../components/access/access-card"))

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
  await waitUntil(() => sentence() !== undefined, "the card never showed")
  expect(sentence()).toMatch(/^Eido works on to-dos/)
  // The chat draws the title, and says nothing of what covers the foot of the screen.
  expect(container.querySelector("h1")).toBeNull()
  expect(container.innerHTML).not.toContain("[--below-bar:")
  const dial = container.querySelector('input[type="range"]')
  act(() => {
    dial?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })
    )
  })
  await chat("full")
  const bar = container.querySelector("[aria-label=Changes]")
  expect(bar?.textContent).toContain("Balanced → Guarded")
  expect(bar?.className).toContain("bottom-[var(--below-bar,0px)]")
})

test("coming back reads the rules again, and a draft stays over them", async () => {
  const worker = new EventTarget()
  vi.stubGlobal("navigator", { serviceWorker: worker, userAgent: "" })
  stubOwnerGate({ "/access": json(200, accessView()) })
  await show()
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

  const dial = container.querySelector('input[type="range"]')
  act(() => {
    dial?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })
    )
  })
  stubOwnerGate({ "/access": json(500, {}) })
  await back()
  // A read that fails leaves everything on screen.
  expect(container.querySelector("[aria-label=Changes]")).not.toBeNull()
  stubOwnerGate({ "/access": json(200, accessView()) })
  await back()
  expect(
    container.querySelector("[aria-label=Changes]")?.textContent
  ).toContain("Balanced → Open")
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
    expect(bar()).toContain("Balanced → Guarded")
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
    expect(bar()).toContain("Guarded → Open")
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
  expect(button("17 more")).toBeDefined()
  act(() => root.render(null))
  await show({}, "full")
  expect(button("15 more")).toBeDefined()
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
  await press("Try again")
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
    "Eido on your Mac is older than this page. Update it to set who gets what."
  )
  expect(container.querySelector("button")).toBeNull()
})
