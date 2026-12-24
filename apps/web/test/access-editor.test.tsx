// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  ACCESS_PARTIES,
  opensAccess,
  type GateAccessRules,
  type GateAccessView,
} from "@eido/schemas"
import { Dialog, DialogContent, DialogTitle } from "@eido/ui/components/dialog"
import { TRY_AFTER_MS } from "../components/access/access-bench"
import {
  AccessEditor,
  type AccessEditorProps,
} from "../components/access/access-editor"
import type { AccessSave, AccessTry } from "../lib/access/api"
import {
  ACCESS_HASH,
  accessRules,
  accessView,
  ROWAN,
  suggestion,
  tryAnswer,
} from "./fixtures/access"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
const onSave = vi.fn<AccessEditorProps["onSave"]>()
const onDecline = vi.fn<AccessEditorProps["onDecline"]>()
const onTry = vi.fn<AccessEditorProps["onTry"]>()

beforeEach(() => {
  vi.useFakeTimers()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  onSave.mockResolvedValue({ status: "cancelled" })
  onDecline.mockResolvedValue(undefined)
  onTry.mockResolvedValue({ status: "ready", answer: tryAnswer() })
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.resetAllMocks()
  vi.useRealTimers()
})

function render(
  view: GateAccessView = accessView(),
  props: Partial<AccessEditorProps> = {}
) {
  act(() =>
    root.render(
      <AccessEditor
        initial={view}
        onSave={onSave}
        onDecline={onDecline}
        onTry={onTry}
        {...props}
      />
    )
  )
}

const all = <T extends Element = HTMLElement>(selector: string) => [
  ...document.querySelectorAll<T>(selector),
]
function button(name: string | RegExp): HTMLButtonElement {
  const found = all<HTMLButtonElement>("button").find((element) => {
    const label = element.getAttribute("aria-label") ?? element.textContent
    return typeof name === "string" ? label === name : name.test(label)
  })
  if (found === undefined) throw new Error(`no button ${String(name)}`)
  return found
}
/** A choice on the panel, whatever the graph calls its nodes. */
function choice(name: string): HTMLButtonElement {
  const found = all<HTMLButtonElement>(
    '[aria-label="Selected line"] button'
  ).find((element) => element.textContent === name)
  if (found === undefined) throw new Error(`no choice ${name}`)
  return found
}
const has = (name: string) =>
  all("button").some(
    (element) =>
      (element.getAttribute("aria-label") ?? element.textContent) === name
  )
const click = (element: Element) =>
  act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    await Promise.resolve()
  })
function key(element: Element, name: string) {
  act(() => {
    element.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true })
    )
  })
}
/** A slider by the words of its label. */
function slider(label: string): HTMLInputElement {
  const found = all<HTMLInputElement>('input[type="range"]').find(
    (input) =>
      document.getElementById(input.getAttribute("aria-labelledby") ?? "")
        ?.textContent === label
  )
  if (found === undefined) throw new Error(`no slider ${label}`)
  return found
}
function type(element: Element, value: string) {
  act(() => {
    // The prototype's own setter, so React sees a change it did not make.
    Reflect.set(
      Object.getPrototypeOf(element) as object,
      "value",
      value,
      element
    )
    element.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
function field(label: string): HTMLInputElement | HTMLTextAreaElement {
  const id = all<HTMLLabelElement>("label").find(
    (element) => element.textContent === label
  )?.htmlFor
  const found = document.getElementById(id ?? "")
  if (found instanceof HTMLInputElement || found instanceof HTMLTextAreaElement)
    return found
  throw new Error(`no field ${label}`)
}
const node = (id: string) => {
  const found = document.querySelector<HTMLElement>(`[data-node="${id}"]`)
  if (found === null) throw new Error(`no node ${id}`)
  return found
}
const bar = () => document.querySelector('[aria-label="Changes"]')
const confirm = () => {
  const found = bar()?.querySelector("[data-strength]")
  if (found == null) throw new Error("nothing to save")
  return found
}
const strength = () => confirm().getAttribute("data-strength")
const draft = (): GateAccessRules => {
  const [value] = onSave.mock.lastCall ?? []
  if (value === undefined) throw new Error("nothing was saved")
  return value.rules
}
const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(TRY_AFTER_MS)
  })
const lastTry = () => {
  const [request] = onTry.mock.lastCall ?? []
  if (request === undefined) throw new Error("nothing was tested")
  return request
}

describe("the graph answers both questions", () => {
  test("a party: what it gets of everything", () => {
    render()
    expect(node("claude").getAttribute("aria-pressed")).toBe("true")
    expect(node("area:email").getAttribute("aria-label")).toBe(
      "Email, Summary · asks"
    )
    expect(node("area:calendar").getAttribute("aria-label")).toBe(
      "Calendar, Most of it · asks"
    )
    expect(node("group:boats").getAttribute("aria-label")).toBe(
      "Boats, Every word · asks"
    )
  })

  test("a thing: who gets it", async () => {
    render()
    await click(node("area:todos"))
    expect(node("claude").getAttribute("aria-label")).toBe(
      "Claude, Every word · asks if it matters"
    )
    expect(node("eido").getAttribute("aria-label")).toBe(
      "Eido, Asks when it matters"
    )
    expect(document.querySelector("h2.text-lg")?.textContent).toBe(
      "To-dos → Claude"
    )
  })

  test("a line is as thick as what gets through, with an arrow back where it may act", () => {
    render(accessView({ rules: accessRules({ dial: 0, lines: [] }) }))
    const lines = all<SVGGElement>("[data-line]")
    expect(lines).toHaveLength(9)
    expect(lines.every((line) => line.dataset["line"] === "closed")).toBe(true)
    expect(all("[data-arrow]")).toHaveLength(0)
    key(slider("Main dial"), "End")
    expect(all("[data-line=open]")).toHaveLength(9)
    // At Relay, Claude acts in Email and To-dos, asks in Calendar, and changes nothing elsewhere.
    // The three groups are looked at in Email.
    expect(
      all("[data-arrow]").map((arrow) => arrow.getAttribute("data-arrow"))
    ).toEqual(["2", "1", "2", "2", "2", "2"])
  })
})

describe("the main dial", () => {
  test("turning it shows what would change, and saves nothing", () => {
    render()
    expect(bar()).toBeNull()
    key(slider("Main dial"), "ArrowRight")
    expect(slider("Main dial").getAttribute("aria-valuetext")).toBe(
      "Open. Most of it. It asks when a step matters."
    )
    expect(node("area:email").getAttribute("aria-label")).toBe(
      "Email, Most of it · asks if it matters, changed"
    )
    expect(bar()?.querySelector("p")?.textContent).toBe(
      "Balanced → Open. More for Claude in 6 places."
    )
    expect(onSave).not.toHaveBeenCalled()
  })

  test("it names the lines that go further than it, and opens one", async () => {
    render()
    await click(node("area:texts"))
    expect(document.body.textContent).toContain(
      "One exception goes further than the dial:"
    )
    await click(button("Boats"))
    expect(document.querySelector("h2.text-lg")?.textContent).toBe(
      "Boats → Claude"
    )
  })
})

describe("saving", () => {
  test("opening signs the whole draft once, over the rules it was made from", async () => {
    const opened = accessRules({ dial: 5 })
    onSave.mockResolvedValue({
      status: "saved",
      view: accessView({ rules: opened, hash: "c".repeat(64) }),
    })
    render()
    key(slider("Main dial"), "End")
    expect(confirm().textContent).toBe("Open with passkey")
    await click(confirm())
    expect(onSave.mock.calls).toEqual([
      [{ rules: opened, replaces: ACCESS_HASH }, "passkey"],
    ])
    expect(bar()?.textContent).toBe("Opened with your passkey. It’s in force.")
    // The next change is made from the new rules.
    key(slider("Main dial"), "Home")
    expect(confirm().textContent).toBe("Close now")
    await click(confirm())
    expect(onSave.mock.lastCall?.[0].replaces).toBe("c".repeat(64))
  })

  test("a change nobody feels is saved on a tap", async () => {
    render()
    await click(button("Add"))
    type(field("Name"), "Kai Mercer")
    type(field("Email addresses, domains or phone numbers"), "Kai@example.com")
    await click(all("form button[type=submit]")[0] ?? container)
    expect(bar()?.querySelector("p")?.textContent).toBe(
      "Nothing changes for anyone."
    )
    expect(confirm().textContent).toBe("Save")
    await click(confirm())
    expect(draft().groups.at(-1)).toEqual({
      id: "kai-mercer",
      kind: "person",
      name: "Kai Mercer",
      match: ["kai@example.com"],
      about: "",
      areas: [],
    })
  })

  test("discard puts everything back, and undo brings the draft again", async () => {
    render()
    key(slider("Main dial"), "Home")
    await click(button("Discard"))
    expect(bar()).toBeNull()
    await click(button("Undo"))
    expect(bar()?.querySelector("p")?.textContent).toBe(
      "Balanced → Closed. Less for Claude in 7 places."
    )
  })

  test.each<[string, AccessSave, string]>([
    ["cancelled", { status: "cancelled" }, "Cancelled. Nothing changed."],
    [
      "failed",
      { status: "failed", message: "Not saved. Nothing changed." },
      "Not saved. Nothing changed.",
    ],
    ["expired", { status: "expired" }, "Your session ended. Sign in again."],
  ])("%s keeps the draft and says so", async (_, outcome, message) => {
    onSave.mockResolvedValue(outcome)
    render()
    key(slider("Main dial"), "End")
    await click(confirm())
    expect(bar()?.querySelector("[role]")?.textContent).toBe(message)
    expect(confirm().textContent).toBe("Open with passkey")
  })

  test("rules changed elsewhere: the draft stays, against the ones in force now", async () => {
    const now = accessView({
      rules: accessRules({ dial: 1 }),
      hash: "c".repeat(64),
    })
    onSave.mockResolvedValue({ status: "stale", view: now })
    render()
    key(slider("Main dial"), "ArrowLeft")
    expect(strength()).toBe("tap")
    await click(confirm())
    expect(bar()?.textContent).toContain("Privacy gateway → Guarded.")
    // What only closed something a moment ago now opens it.
    expect(strength()).toBe("passkey")
    await click(confirm())
    expect(onSave.mock.lastCall).toEqual([
      { rules: accessRules({ dial: 2 }), replaces: "c".repeat(64) },
      "passkey",
    ])
  })

  test("the gate has the last word on what opens something", async () => {
    onSave.mockResolvedValue({ status: "opens" })
    render()
    key(slider("Main dial"), "Home")
    expect(strength()).toBe("tap")
    await click(confirm())
    expect(strength()).toBe("passkey")
    // Another draft is judged afresh.
    key(slider("Main dial"), "ArrowRight")
    expect(strength()).toBe("tap")
  })

  test("rules that could not be checked are signed again, as shown", async () => {
    render(accessView({ verified: false, chosen: false }))
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "Eido could not check these rules"
    )
    expect(confirm().textContent).toBe("Sign with passkey")
    expect(has("Discard")).toBe(false)
    await click(confirm())
    expect(onSave.mock.lastCall?.[1]).toBe("passkey")
  })
})

describe("one line", () => {
  test("Gets, Hides and May act change it, and each can be reset", async () => {
    render(undefined, { start: { thing: "area:email", party: "claude" } })
    key(slider("Gets"), "End")
    expect(slider("Gets").getAttribute("aria-valuetext")).toBe("Every word")
    await click(button("Amounts"))
    expect(button("Amounts").getAttribute("aria-pressed")).toBe("false")
    key(slider("May act"), "End")
    await click(confirm())
    expect(draft().lines.at(-1)).toEqual({
      party: "claude",
      thing: "area:email",
      see: 100,
      hide: ["numbers", "sensitive", "contact"],
      act: 2,
    })
    await click(button("Reset what it gets"))
    await click(button("Reset what it may do"))
    expect(bar()).toBeNull()
  })

  test("close access stops both at once, on a tap", async () => {
    render(undefined, { start: { thing: "area:calendar", party: "claude" } })
    await click(button("Close access"))
    expect(button("Close access").disabled).toBe(true)
    expect(button("Amounts").disabled).toBe(true)
    expect(confirm().textContent).toBe("Close now")
    await click(confirm())
    expect(draft().lines.at(-1)).toMatchObject({
      thing: "area:calendar",
      see: 0,
      act: 0,
    })
  })

  test("where a party can change nothing there is nothing to set", () => {
    render(undefined, { start: { thing: "area:money", party: "claude" } })
    expect(document.body.textContent).toContain(
      "Claude can’t change anything here."
    )
    expect(() => slider("May act")).toThrow()
  })

  test("eido itself has only what it may do, and no test", async () => {
    render(undefined, { start: { thing: "area:email", party: "eido" } })
    expect(() => slider("Gets")).toThrow()
    expect(slider("May act").getAttribute("aria-valuetext")).toBe(
      "Asks when it matters"
    )
    await settle()
    expect(onTry).not.toHaveBeenCalled()
    key(slider("May act"), "Home")
    expect(bar()?.querySelector("p")?.textContent).toBe(
      "Less for Eido in Email."
    )
  })

  test("a recommendation shows once, when the line is drawn, and blocks nothing", async () => {
    render(undefined, { start: { thing: "area:texts", party: "claude" } })
    const advice = "These are other people’s words too. It’s your choice."
    key(slider("Gets"), "End")
    expect(document.body.textContent).toContain(advice)
    expect(confirm().textContent).toBe("Open with passkey")
    await click(node("area:email"))
    await click(node("area:texts"))
    key(slider("Gets"), "ArrowLeft")
    expect(document.body.textContent).not.toContain(advice)
  })

  test("a line that is in force already is not commented on again", () => {
    const line = {
      party: "claude",
      thing: "area:texts",
      see: 45,
      hide: ["numbers" as const],
    }
    render(accessView({ rules: accessRules({ lines: [line] }) }), {
      start: { thing: "area:texts", party: "claude" },
    })
    key(slider("Gets"), "End")
    expect(document.body.textContent).not.toContain("other people’s words")
  })
})

describe("groups", () => {
  test("where a topic is used can be changed, down to one area", async () => {
    render(undefined, { start: { thing: "group:boats", party: "claude" } })
    await click(choice("Documents"))
    expect(choice("Email").disabled).toBe(true)
    await click(choice("Money"))
    await click(confirm())
    expect(draft().groups.find((group) => group.id === "boats")?.areas).toEqual(
      ["email", "money"]
    )
  })

  test("a form says what is wrong beside the field, and adds nothing", async () => {
    render()
    await click(button("Add"))
    expect(document.activeElement?.textContent).toBe("Add to the graph")
    await click(button("Topic"))
    type(field("Name"), "Moorings")
    await click(choice("Email"))
    await click(choice("Documents"))
    await click(all("form button[type=submit]")[0] ?? container)
    expect(document.querySelector("form [role=alert]")?.textContent).toBe(
      "Pick at least one area."
    )
    await click(choice("Documents"))
    type(field("What belongs to it"), "berths")
    await click(all("form button[type=submit]")[0] ?? container)
    expect(document.querySelector("h2.text-lg")?.textContent).toBe(
      "Moorings → Claude"
    )
  })

  test("one can be changed or removed, with its lines", async () => {
    render(undefined, { start: { thing: "group:boats", party: "claude" } })
    await click(button("Change Boats"))
    type(field("Name"), "Ships")
    await click(button("Done"))
    expect(node("group:boats").textContent).toContain("Ships")
    await click(button("Remove"))
    await click(confirm())
    expect(draft().lines).toEqual([])
    expect(draft().groups.map((group) => group.id)).toEqual([
      "rowan-hale",
      "example-yard",
    ])
  })

  test("300 of them are a list with a search, not 300 nodes", async () => {
    const groups = Array.from({ length: 300 }, (_, n) => ({
      ...ROWAN,
      id: `person-${String(n)}`,
      name: `Person ${String(n)}`,
    }))
    render(accessView({ rules: accessRules({ groups, lines: [] }) }))
    // Six areas, five groups and two parties.
    expect(all("[data-node]")).toHaveLength(13)
    await click(button("295 more"))
    const find = document.querySelector<HTMLInputElement>(
      '[aria-label="Find a person, topic or area"]'
    )
    if (find === null) throw new Error("no search")
    expect(document.activeElement).toBe(find)
    const list = () => all('[aria-label="People"] li')
    expect(list()).toHaveLength(300)
    type(find, "person 29")
    expect(list().map((row) => row.querySelector("span")?.textContent)).toEqual(
      ["29", ...Array.from({ length: 10 }, (_, n) => `29${String(n)}`)].map(
        (n) => `Person ${n}`
      )
    )
    key(find, "Enter")
    expect(node("group:person-29").getAttribute("aria-pressed")).toBe("true")
    expect(all("[data-node]")).toHaveLength(13)
    expect(document.querySelector('[aria-label="People"]')).toBeNull()
  })

  test("the list says when nothing matches, and Escape puts it away", () => {
    render()
    const find = document.querySelector(
      '[aria-label="Find a person, topic or area"]'
    )
    if (find === null) throw new Error("no search")
    type(find, "nobody")
    expect(
      document.querySelector(
        '[aria-label="Everything you can pick"] [role=status]'
      )?.textContent
    ).toBe("No match")
    key(find, "Escape")
    expect(
      document.querySelector('[aria-label="Everything you can pick"]')
    ).toBeNull()
  })
})

describe("by keyboard", () => {
  test("arrows move along a side and across to the selected end of the other", () => {
    render()
    node("area:email").focus()
    key(node("area:email"), "ArrowDown")
    expect(document.activeElement).toBe(node("area:texts"))
    key(node("area:texts"), "ArrowRight")
    expect(document.activeElement).toBe(node("claude"))
    key(node("claude"), "ArrowUp")
    expect(document.activeElement).toBe(node("eido"))
    key(node("eido"), "ArrowUp")
    expect(document.activeElement).toBe(node("eido"))
    key(node("eido"), "ArrowLeft")
    expect(document.activeElement).toBe(node("area:email"))
  })

  test("Delete closes the line of the node it is pressed on", async () => {
    render()
    key(node("area:docs"), "Delete")
    expect(node("area:docs").getAttribute("aria-label")).toBe(
      "Documents, Nothing, changed"
    )
    await click(confirm())
    expect(draft().lines.at(-1)).toEqual({
      party: "claude",
      thing: "area:docs",
      see: 0,
      hide: ["numbers", "sensitive", "contact", "amounts", "people", "when"],
      act: 0,
    })
  })

  test("everything that can be pressed is a button, a field or a slider with a name", () => {
    render(accessView({ suggestions: [suggestion()] }))
    const named = (element: Element) =>
      [
        element.getAttribute("aria-label"),
        document.getElementById(element.getAttribute("aria-labelledby") ?? "")
          ?.textContent,
        element.textContent,
        document.querySelector(`label[for="${element.id}"]`)?.textContent,
      ].some((name) => (name ?? "").trim() !== "")
    const controls = all("button, input, textarea, select").filter(
      (element) => element.closest("[aria-hidden]") === null
    )
    expect(controls.filter((element) => !named(element))).toEqual([])
    // What only a pointer can use is hidden from everyone else and out of the tab order.
    expect(
      all("[aria-hidden] button").every((element) => element.tabIndex === -1)
    ).toBe(true)
  })
})

describe("drawing a line", () => {
  const port = (id: string) => {
    const nodes = all("[data-node]").map((element) =>
      element.getAttribute("data-node")
    )
    const found = all("[data-port]")[nodes.indexOf(id)]
    if (found === undefined) throw new Error(`no port ${id}`)
    return found
  }
  const pointer = (element: Element, name: string, x: number, y: number) =>
    act(() => {
      element.dispatchEvent(
        new PointerEvent(name, { clientX: x, clientY: y, bubbles: true })
      )
    })
  const closed = () =>
    render(accessView({ rules: accessRules({ dial: 0, lines: [] }) }))

  test("from one end to the other by dragging", async () => {
    closed()
    pointer(port("area:money"), "pointerdown", 0, 0)
    pointer(port("area:money"), "pointermove", 200, 90)
    document.elementFromPoint = () => node("claude").firstElementChild
    pointer(port("area:money"), "pointerup", 200, 90)
    expect(document.querySelector("h2.text-lg")?.textContent).toBe(
      "Money → Claude"
    )
    expect(slider("Gets").getAttribute("aria-valuetext")).toBe("Who and when")
    await click(confirm())
    expect(draft().lines).toEqual([
      {
        party: "claude",
        thing: "area:money",
        see: 15,
        hide: ["numbers", "sensitive", "contact", "amounts", "people", "when"],
      },
    ])
  })

  test("by tapping both ends, and dropping it nowhere draws nothing", async () => {
    closed()
    pointer(port("claude"), "pointerdown", 0, 0)
    pointer(port("claude"), "pointermove", 90, 90)
    document.elementFromPoint = () => null
    pointer(port("claude"), "pointerup", 90, 90)
    expect(bar()).toBeNull()

    pointer(port("claude"), "pointerdown", 0, 0)
    pointer(port("claude"), "pointerup", 0, 0)
    expect(document.body.textContent).toContain("Now pick the other end.")
    await click(node("area:docs"))
    expect(node("claude").getAttribute("aria-label")).toBe(
      "Claude, Who, when, changed"
    )
  })
})

describe("the test", () => {
  test("asks once, a moment after the last change, with the rules on screen", async () => {
    render(undefined, { start: { thing: "area:email", party: "claude" } })
    key(slider("Gets"), "ArrowRight")
    key(slider("Gets"), "End")
    expect(onTry).not.toHaveBeenCalled()
    await settle()
    expect(onTry).toHaveBeenCalledOnce()
    expect(lastTry()).toMatchObject({
      area: "email",
      party: "claude",
      rules: { lines: [{}, { thing: "area:email", see: 100 }] },
    })
  })

  test("a text of the owner's own is tested in place of the example", async () => {
    render(undefined, { start: { thing: "group:rowan-hale", party: "claude" } })
    await settle()
    expect(lastTry().who).toBe("Rowan Hale <rowan@example.com>")
    await click(button("This is an example. Try your own"))
    type(field("Text"), "My own words")
    await settle()
    expect(lastTry().text).toBe("My own words")
    await click(button("Back to the example"))
    await settle()
    expect(lastTry().text).toContain("the survey is booked")
  })

  test("a group in several areas is tested in the one picked", async () => {
    render(undefined, { start: { thing: "group:boats", party: "claude" } })
    const select = document.querySelector<HTMLSelectElement>(
      '[aria-label="Example from"]'
    )
    if (select === null) throw new Error("no area to pick")
    expect([...select.options].map((option) => option.value)).toEqual([
      "email",
      "docs",
    ])
    act(() => {
      select.value = "docs"
      select.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await settle()
    expect(lastTry().area).toBe("docs")
  })

  test("an answer to an older question is dropped", async () => {
    const answers: ((outcome: AccessTry) => void)[] = []
    onTry.mockImplementation(
      () => new Promise((resolve) => answers.push(resolve))
    )
    render(undefined, { start: { thing: "area:email", party: "claude" } })
    await settle()
    key(slider("Gets"), "Home")
    await settle()
    await act(async () => {
      answers[1]?.({ status: "ready", answer: tryAnswer({ gets: "nothing" }) })
      answers[0]?.({ status: "ready", answer: tryAnswer({ gets: "count" }) })
      await Promise.resolve()
    })
    expect(document.body.textContent).toContain(
      "Nothing. Not even that it exists."
    )
    expect(onTry.mock.calls[0]?.[1].aborted).toBe(true)
  })
})

describe("suggestions", () => {
  test("taking one changes only the draft, and it still takes the passkey", async () => {
    render(accessView({ suggestions: [suggestion()] }))
    expect(
      document.querySelector('[aria-label="Suggestions"]')?.textContent
    ).toContain("You approved the last 9 of these. Ask only when it matters?")
    await click(button("Change it"))
    expect(slider("May act").getAttribute("aria-valuetext")).toBe(
      "Asks when it matters"
    )
    expect(confirm().textContent).toBe("Open with passkey")
    expect(onDecline).not.toHaveBeenCalled()
  })

  test("a refusal to stop them only closes, so a tap is enough", async () => {
    render(
      accessView({
        suggestions: [
          suggestion({ suggests: "tighten", answers: 4 }, { act: 0 }),
        ],
      })
    )
    expect(document.body.textContent).toContain(
      "You turned down the last 4 of these. Stop them?"
    )
    await click(button("Change it"))
    expect(confirm().textContent).toBe("Close now")
  })

  test("no thanks puts it away for good, or says it did not", async () => {
    render(accessView({ suggestions: [suggestion()] }))
    await click(button("No thanks"))
    expect(document.querySelector("[role=alert]")?.textContent).toBe(
      "That was not saved. Try again."
    )
    onDecline.mockResolvedValue(accessView())
    await click(button("No thanks"))
    expect(onDecline).toHaveBeenLastCalledWith("b".repeat(64))
    expect(document.querySelector('[aria-label="Suggestions"]')).toBeNull()
  })
})

test("the guide asks who, what and how much, then points at the change", async () => {
  render(accessView({ rules: accessRules({ dial: 0, lines: [] }) }))
  await click(button("Guide me"))
  expect(document.activeElement?.textContent).toBe("Who is it for?")
  await click(choice("Claude"))
  await click(button("Next"))
  expect(document.activeElement?.textContent).toBe("What is it about?")
  await click(choice("Money"))
  await click(button("Next"))
  key(slider("Gets"), "End")
  await click(button("Back"))
  expect(document.activeElement?.textContent).toBe("What is it about?")
  await click(button("Next"))
  await click(button("Review change"))
  expect(document.activeElement).toBe(confirm())
  expect(confirm().textContent).toBe("Open with passkey")
})

test("it works inside a dialog, and Escape in the list does not close the dialog", async () => {
  const onOpenChange = vi.fn()
  await act(async () => {
    root.render(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>Who gets what</DialogTitle>
          <AccessEditor
            initial={accessView()}
            start={{ thing: "area:docs", party: "claude" }}
            onSave={onSave}
            onDecline={onDecline}
            onTry={onTry}
          />
        </DialogContent>
      </Dialog>
    )
    await vi.advanceTimersByTimeAsync(0)
  })
  const find = document.querySelector(
    '[aria-label="Find a person, topic or area"]'
  )
  if (find === null) throw new Error("no search")
  type(find, "boats")
  key(find, "Escape")
  expect(onOpenChange).not.toHaveBeenCalled()
  key(slider("Gets"), "End")
  await click(confirm())
  expect(onSave.mock.lastCall?.[1]).toBe("passkey")
})

/** A small fixed sequence of numbers from 0 to 1, the same on every run. */
function numbers(seed: number) {
  let state = seed
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
}

describe("invariant: opening takes the passkey, and closing never does", () => {
  const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8]
  test.each(SEEDS)("whatever is pressed, run %i", async (seed) => {
    const next = numbers(seed * 7919)
    const pick = <T,>(from: readonly T[]): T => {
      const one = from[Math.floor(next() * from.length)]
      if (one === undefined) throw new Error("nothing to pick from")
      return one
    }
    const saved = accessRules({ dial: pick([0, 1, 2, 3, 4, 5]) })
    render(accessView({ rules: saved }))
    const KEYS = ["Home", "End", "ArrowLeft", "ArrowRight", "PageUp"]
    for (let step = 0; step < 40; step += 1) {
      const what = pick(["node", "slider", "slider", "press", "press"])
      if (what === "node") await click(pick(all("[data-node]")))
      else if (what === "slider")
        key(pick(all('input[type="range"]:not(:disabled)')), pick(KEYS))
      else {
        const free = all<HTMLButtonElement>("button").filter(
          (one) =>
            !one.disabled &&
            /^(Numbers|Amounts|People|Sensitive subjects|Reset .*|Close access|Undo|Money|Texts|Remove)$/.test(
              one.getAttribute("aria-label") ?? one.textContent
            )
        )
        if (free.length > 0) await click(pick(free))
      }
      if (bar()?.querySelector("[data-strength]") == null) continue
      const label = confirm().textContent
      const said = strength()
      await click(confirm())
      const opens = opensAccess(
        [saved],
        [draft()],
        ACCESS_PARTIES.map((party) => party.id)
      )
      expect(said, JSON.stringify(draft())).toBe(opens ? "passkey" : "tap")
      expect(label.endsWith(" with passkey")).toBe(opens)
      expect(onSave.mock.lastCall?.[1]).toBe(said)
    }
  })
})
