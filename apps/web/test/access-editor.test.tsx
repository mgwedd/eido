// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  ACCESS_AREAS,
  ACCESS_PARTIES,
  accessRulesProblem,
  opensAccess,
  LEAST_TO_ASK,
  WHEN_WORDS,
  type AccessWhen,
  type GateAccessLine,
  type GateAccessRules,
  type GateAccessView,
} from "@eido/schemas"
import { Dialog, DialogContent, DialogTitle } from "@eido/ui/components/dialog"
import { TRY_AFTER_MS } from "../components/access/access-bench"
import {
  AccessEditor,
  READ_OUT_MS,
  type AccessEditorProps,
} from "../components/access/access-editor"
import { ASK_AFTER_MS } from "../hooks/use-asked"
import type { AccessSave, AccessTry } from "../lib/access/api"
import { stopArea } from "../lib/access/draft"
import {
  ACCESS_HASH,
  accessRules,
  accessView,
  GARDEN,
  NEW,
  ROWAN,
  suggestion,
  tryAnswer,
  WRITTEN,
  NURSERY,
} from "./fixtures/access"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
const onSave = vi.fn<AccessEditorProps["onSave"]>()
const onDecline = vi.fn<AccessEditorProps["onDecline"]>()
const onTry = vi.fn<AccessEditorProps["onTry"]>()
const onSwitchedOn = vi.fn<AccessEditorProps["onSwitchedOn"]>()

beforeEach(() => {
  vi.useFakeTimers()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  onSave.mockResolvedValue({ status: "cancelled" })
  onDecline.mockResolvedValue(undefined)
  onTry.mockResolvedValue({ status: "ready", answer: tryAnswer() })
  onSwitchedOn.mockResolvedValue({ status: "ready", tools: [] })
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
        view={view}
        onSave={onSave}
        onDecline={onDecline}
        onTry={onTry}
        onSwitchedOn={onSwitchedOn}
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
    '[aria-label="Rule"] button, [aria-label^="Test and settings"] button'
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
const title = () =>
  document.querySelector('[aria-label="Rule"] h2')?.textContent
const sentence = () => document.querySelector("[data-sentence]")?.textContent
const bar = () => document.querySelector('[aria-label="Changes"]')
/** The one list of everything the draft opens, when the bar has no room for it. */
const list = () =>
  all("h2").find((one) => one.textContent === "Allow all of this?")
    ?.parentElement
const confirm = () => {
  const found = (list() ?? bar())?.querySelector("[data-strength]")
  if (found == null) throw new Error("nothing to save")
  return found
}
/** What the bar or the list says the draft does, line by line. */
const changes = () =>
  [...((list() ?? bar())?.querySelectorAll("li, p:not([role])") ?? [])].map(
    (one) => one.textContent
  )
const said = () =>
  document.querySelector('[aria-label="Rule"] > p[role=status]:last-child')
    ?.textContent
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
      "Email, A short summary · asks first"
    )
    expect(node("area:calendar").getAttribute("aria-label")).toBe(
      "Calendar, Most · asks first"
    )
    expect(node("group:garden").getAttribute("aria-label")).toBe(
      "Garden, Every word · asks first"
    )
  })

  test("a thing: who gets it", async () => {
    render()
    await click(node("area:todos"))
    expect(node("claude").getAttribute("aria-label")).toBe(
      "Claude, Every word · some without asking"
    )
    expect(node("eido").getAttribute("aria-label")).toBe(
      "eido, Some without asking"
    )
    expect(title()).toBe("To-dos for Claude")
  })

  test("a line is as thick as what gets through, with an arrow back where it may act", () => {
    render(accessView({ rules: accessRules({ dial: 0, lines: [] }) }))
    const lines = all<SVGGElement>("[data-line]")
    expect(lines).toHaveLength(10)
    expect(lines.every((line) => line.dataset["line"] === "closed")).toBe(true)
    expect(all("[data-arrow]")).toHaveLength(0)
    key(slider("Main dial"), "End")
    // No setting opens Memories, not even this one.
    expect(all("[data-line=open]")).toHaveLength(9)
    expect(node("area:memories").getAttribute("aria-label")).toBe(
      "Memories, Nothing"
    )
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
      "Open. Most of it. Some changes run without asking."
    )
    expect(node("area:email").getAttribute("aria-label")).toBe(
      "Email, Most · some without asking, changed"
    )
    expect(changes()).toEqual(["Balanced to Open", "This opens 5 things."])
    expect(onSave).not.toHaveBeenCalled()
  })

  test("it names what holds back and what goes further, and lets the dial decide", async () => {
    render(
      accessView({
        rules: accessRules({
          lines: [
            ...accessRules().lines,
            { party: "claude", thing: "area:email", see: 0, hide: [] },
          ],
        }),
      })
    )
    const dial = document.querySelector("section[aria-labelledby]")?.textContent
    expect(dial).toContain("Your rule allows less:Email")
    expect(dial).toContain("Your rule allows more:Garden")
    await click(
      [...document.querySelectorAll("section button")].find(
        (one) => one.textContent === "Email"
      ) ?? document.body
    )
    expect(title()).toBe("Email for Claude")
    await click(button("Remove rule"))
    expect(sentence()).toMatch(/^Claude gets a short summary of email/)
    expect(changes()).toContain("Email for Claude: nothing to a short summary")
    await click(button("Garden"))
    expect(title()).toBe("Garden for Claude")
    expect(document.activeElement?.hasAttribute("data-sentence")).toBe(true)
  })

  test("the rules it has no room for are one press away", async () => {
    const groups = Array.from({ length: 20 }, (_, n) => ({
      ...ROWAN,
      id: `person-${String(n)}`,
      name: `Person ${String(n)}`,
    }))
    const lines = groups.map(({ id }) => ({
      party: "claude",
      thing: `group:${id}`,
      see: 100,
      hide: [],
    }))
    render(accessView({ rules: accessRules({ groups, lines }) }))
    await click(button("and 17 more"))
    expect(all('[aria-label="People"] li')).toHaveLength(20)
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
    // More than the bar can list, so it has no button that signs.
    expect(bar()?.querySelector("[data-strength]")).toBeNull()
    await click(button("See all 6"))
    expect(document.activeElement?.textContent).toBe("Allow all of this?")
    expect(changes()).toEqual([
      "Balanced to Relay",
      "Email for Claude: a short summary to every word; sensitive subjects, contact details and amounts no longer hidden; sends without asking to businesses you’ve emailed before, and asks for the rest",
      "Texts for Claude: who, when and the gist to every word; sensitive subjects, contact details and amounts no longer hidden",
      "Money for Claude: who, when and the subject to every word; sensitive subjects, contact details and amounts no longer hidden",
      "Documents for Claude: a short summary to every word; sensitive subjects, contact details and amounts no longer hidden",
      "Calendar for Claude: most to every word; sensitive subjects no longer hidden",
      "To-dos for Claude: sensitive subjects no longer hidden",
      "What Claude reads leaves your Mac and can’t be taken back. Hiding can miss something.",
    ])
    expect(all("[data-strength]")).toHaveLength(1)
    expect(confirm().textContent).toBe("Allow with passkey")
    await click(confirm())
    expect(onSave.mock.calls).toEqual([
      [{ rules: opened, replaces: ACCESS_HASH }, "passkey"],
    ])
    expect(bar()?.textContent).toBe("Done. The new rules are in force.")
    expect(document.activeElement?.textContent).toBe(
      "Done. The new rules are in force."
    )
    // The next change is made from the new rules.
    key(slider("Main dial"), "Home")
    expect(confirm().textContent).toBe("Save")
    await click(confirm())
    expect(onSave.mock.lastCall?.[0].replaces).toBe("c".repeat(64))
  })

  test("a few things that open are listed in the bar, beside the button", async () => {
    render(undefined, { start: { thing: "area:texts", party: "claude" } })
    key(slider("Gets"), "End")
    expect(changes()).toEqual([
      "Texts for Claude: who, when and the gist to every word",
      "What Claude reads leaves your Mac and can’t be taken back. Hiding can miss something.",
    ])
    expect(confirm().textContent).toBe("Allow with passkey")
    // eido itself is on the Mac, so nothing leaves it.
    await click(button("Undo"))
    await click(node("eido"))
    key(slider("May change"), "Home")
    expect(changes()).toEqual(["Texts for eido: may change nothing"])
  })

  test("back from the list leaves the draft, with the focus on the way on", async () => {
    render()
    key(slider("Main dial"), "End")
    await click(button("See all 6"))
    await click(button("Back"))
    expect(document.activeElement).toBe(button("See all 6"))
    expect(slider("Main dial").value).toBe("5")
  })

  test("a change nobody feels is saved on a tap", async () => {
    render()
    await click(button("Add"))
    await click(choice("Person"))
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
    await click(button("Cancel"))
    expect(bar()).toBeNull()
    expect(document.activeElement?.hasAttribute("data-sentence")).toBe(true)
    await click(button("Undo"))
    expect(changes()[0]).toBe("Balanced to Closed")
  })

  test.each<[string, AccessSave, string]>([
    ["cancelled", { status: "cancelled" }, "Cancelled. Nothing changed."],
    [
      "failed",
      { status: "failed", message: "Not saved. Nothing changed." },
      "Not saved. Nothing changed.",
    ],
    ["expired", { status: "expired" }, "Your session ended. Nothing changed."],
    [
      "a passkey that is not taken",
      { status: "refused" },
      "Your passkey wasn’t accepted. Nothing changed.",
    ],
  ])("%s keeps the draft and says so", async (_, outcome, message) => {
    onSave.mockResolvedValue(outcome)
    render(undefined, { start: { thing: "area:texts", party: "claude" } })
    key(slider("Gets"), "End")
    await click(confirm())
    expect(bar()?.querySelector("[role]")?.textContent).toBe(message)
    expect(document.activeElement?.textContent).toBe(message)
    expect(confirm().textContent).toBe("Allow with passkey")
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
    expect(bar()?.textContent).toContain("Privacy gateway to Guarded")
    // What only closed something a moment ago now opens it.
    await click(button(/^See all/))
    expect(strength()).toBe("passkey")
    await click(confirm())
    expect(onSave.mock.lastCall).toEqual([
      { rules: accessRules({ dial: 2 }), replaces: "c".repeat(64) },
      "passkey",
    ])
  })

  test.each([
    [1, "Ask me every time"],
    [0, "Stop these"],
  ] as const)(
    "what runs from an earlier setting ends with a tap, and a draft stays (%i)",
    async (act, action) => {
      const rules = accessRules({
        dial: 0,
        lines: [{ party: "claude", thing: "area:todos", act }],
      })
      const ended = { ...rules, linesOnly: true as const }
      onSave.mockResolvedValue({
        status: "saved",
        view: accessView({ rules: ended, hash: "c".repeat(64) }),
      })
      render(
        accessView({
          rules,
          chosen: false,
          carried: [{ kind: "things.update_todo", act: 2 }],
        })
      )
      key(slider("Main dial"), "ArrowRight")
      expect(button(action).dataset["strength"]).toBe("tap")
      await click(button(action))
      // The rules in force, and not the draft that opens something.
      expect(onSave.mock.lastCall).toEqual([
        { rules: ended, replaces: accessView().hash },
        "tap",
      ])
      expect(has(action)).toBe(false)
      expect(document.body.textContent).toContain(
        "Done. It took effect at once."
      )
      await click(confirm())
      expect(onSave.mock.lastCall).toEqual([
        { rules: { ...ended, dial: 1 }, replaces: "c".repeat(64) },
        "passkey",
      ])
    }
  )

  test("what still runs stays on the screen when ending it did not work", async () => {
    const view = accessView({
      chosen: true,
      carried: [{ kind: "things.update_todo", act: 2 }],
    })
    render(view)
    onSave.mockResolvedValueOnce({
      status: "failed",
      message: "Not saved. Nothing changed.",
    })
    await click(button("Ask me every time"))
    expect(document.body.textContent).toContain("Not saved. Nothing changed.")
    onSave.mockResolvedValueOnce({
      status: "stale",
      view: { ...view, hash: "c".repeat(64) },
    })
    await click(button("Ask me every time"))
    expect(document.body.textContent).toContain(
      "The rules changed somewhere else."
    )
    expect(has("Ask me every time")).toBe(true)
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

  test("no answer: it may be in force, and Check finds out", async () => {
    const check = vi.fn<() => Promise<AccessSave>>()
    onSave.mockResolvedValue({ status: "unknown", check })
    render()
    key(slider("Main dial"), "Home")
    await click(confirm())
    expect(document.activeElement?.textContent).toBe(
      "No answer from your Mac. This may or may not be in force."
    )
    check.mockResolvedValueOnce({ status: "unknown", check })
    await click(button("Check"))
    expect(has("Check")).toBe(true)
    check.mockResolvedValueOnce({
      status: "saved",
      view: accessView({
        rules: accessRules({ dial: 0 }),
        hash: "c".repeat(64),
      }),
    })
    await click(button("Check"))
    expect(document.activeElement?.textContent).toBe(
      "Done. It took effect at once."
    )
    // And the way back is there after a check as well.
    expect(has("Put back")).toBe(true)
  })

  test("what a change would do is read out once nothing changes any more", async () => {
    render(undefined, { start: { thing: "area:texts", party: "claude" } })
    const read = () => document.querySelector("[data-read-out]")?.textContent
    expect(read()).toBe("")
    const wait = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms)
      })
    key(slider("Gets"), "Home")
    await wait(READ_OUT_MS - 1)
    key(slider("Gets"), "End")
    await wait(READ_OUT_MS - 1)
    expect(read()).toBe("")
    await wait(1)
    expect(read()).toBe(
      "Opens: Texts for Claude, who, when and the gist to every word. Needs your passkey."
    )
  })

  test("rules that could not be checked are signed again, as shown", async () => {
    render(accessView({ verified: false, chosen: false }))
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "Your rules could not be checked"
    )
    expect(confirm().textContent).toBe("Sign with passkey")
    expect(has("Cancel")).toBe(false)
    await click(confirm())
    expect(onSave.mock.lastCall?.[1]).toBe("passkey")
  })
})

describe("invariant: what is signed is what the words beside the button say", () => {
  const EMAIL_ROW = /^Email for Claude: a short summary to /
  /** What the gate answers when it is asked what these rules switch on again. */
  const asked = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ASK_AFTER_MS)
    })
  }

  /** Runs a step as a browser does: what is urgent is on screen after it, and the rest is not. */
  async function midway(step: () => void) {
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    env.IS_REACT_ACT_ENVIRONMENT = false
    step()
    for (let turn = 0; turn < 5; turn++) await Promise.resolve()
    env.IS_REACT_ACT_ENVIRONMENT = true
  }

  test("a press while the slider still moves signs nothing", async () => {
    render()
    key(slider("Gets"), "PageUp")
    const first = changes()
    expect(first[0]).toMatch(EMAIL_ROW)
    await midway(() => {
      slider("Gets").dispatchEvent(
        new KeyboardEvent("keydown", { key: "End", bubbles: true })
      )
    })
    // The slider is at the end already, and the bar still says what it said before.
    expect(slider("Gets").value).toBe("100")
    expect(changes()).toEqual(first)
    expect(confirm()).toHaveProperty("disabled", true)
    await midway(() => {
      confirm().dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })
    expect(onSave).not.toHaveBeenCalled()
    // Once the words are about where it stopped, the same press signs that.
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(changes()[0]).toMatch(/to every word$/)
    await click(confirm())
    expect(draft().lines.at(-1)).toMatchObject({
      thing: "area:email",
      see: 100,
    })
  })

  test("the button waits until the gate said what it switches on again", async () => {
    onSwitchedOn.mockResolvedValue({
      status: "ready",
      tools: ["ask_local", "propose_things_todo"],
    })
    const view = { ...accessView(), off: ["ask_local", "propose_things_todo"] }
    render(view)
    key(slider("Gets"), "End")
    expect(changes()).toContain("Checking what this switches on…")
    expect(confirm()).toHaveProperty("disabled", true)
    await click(confirm())
    expect(onSave).not.toHaveBeenCalled()
    await asked()
    expect(changes()).toContain(
      "Switches on what you had off: asking eido questions, adding to-dos."
    )
    await act(() => vi.advanceTimersByTimeAsync(READ_OUT_MS))
    expect(document.querySelector("[data-read-out]")?.textContent).toMatch(
      /Switches on what you had off: asking eido questions, adding to-dos\. Needs your passkey\.$/
    )
    const [value] = onSwitchedOn.mock.lastCall ?? []
    await click(confirm())
    // Asked about exactly what was signed.
    expect(onSave.mock.lastCall?.[0]).toEqual(value)

    // Every other change is asked about again, and closing switches nothing on.
    key(slider("Gets"), "PageDown")
    expect(changes()).toContain("Checking what this switches on…")
    await asked()
    expect(onSwitchedOn).toHaveBeenCalledTimes(2)
    key(slider("Gets"), "Home")
    await asked()
    expect(changes().join(" ")).not.toMatch(/switches on/i)
    expect(confirm()).toHaveProperty("disabled", false)
    expect(onSwitchedOn).toHaveBeenCalledTimes(2)
  })

  test("the long list waits for it too", async () => {
    onSwitchedOn.mockResolvedValue({ status: "ready", tools: ["ask_local"] })
    render({ ...accessView(), off: ["ask_local"] })
    key(slider("Main dial"), "End")
    await click(button("See all 6"))
    expect(confirm()).toHaveProperty("disabled", true)
    await asked()
    expect(changes()).toContain(
      "Switches on what you had off: asking eido questions."
    )
    expect(confirm()).toHaveProperty("disabled", false)
  })

  test("without an answer nothing is signed, and it can be asked again", async () => {
    onSwitchedOn.mockResolvedValue({ status: "error" })
    render({ ...accessView(), off: ["ask_local"] })
    key(slider("Gets"), "End")
    await asked()
    expect(bar()?.textContent).toContain(
      "Couldn’t check what this switches on."
    )
    expect(confirm()).toHaveProperty("disabled", true)
    onSwitchedOn.mockResolvedValue({ status: "ready", tools: [] })
    await click(button("Retry"))
    await asked()
    expect(bar()?.textContent).not.toMatch(/switches on/i)
    expect(confirm()).toHaveProperty("disabled", false)
  })

  test("while the passkey is asked for, nothing moves under the words", async () => {
    let answer: (outcome: AccessSave) => void = () => undefined
    onSave.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    render()
    key(slider("Gets"), "End")
    const body = () => slider("Gets").closest("[inert]")
    expect(body()).toBeNull()
    await click(confirm())
    // All that changes the draft is out of reach, the main dial and the graph too.
    expect(body()).not.toBeNull()
    expect(body()?.contains(slider("Main dial"))).toBe(true)
    expect(body()?.contains(node("area:email"))).toBe(true)
    expect(body()?.contains(button("Undo"))).toBe(true)
    expect(button("Cancel").disabled).toBe(true)
    await act(async () => {
      answer({ status: "cancelled" })
      await Promise.resolve()
    })
    expect(body()).toBeNull()
  })

  test("rules that could not be checked say that nobody knows what was off", () => {
    render(accessView({ verified: false, chosen: false }))
    expect(changes()).toEqual([
      "Rowan Hale: newStands for: rowan@example.com",
      "Example Nursery: newStands for: example.org",
      "Garden: newIs about: plots, plants and bedsCounts in: Email, Documents",
      "Switches on anything you had off.",
    ])
    expect(confirm()).toHaveProperty("disabled", false)
    expect(onSwitchedOn).not.toHaveBeenCalled()
  })

  test("nobody is asked where nothing was switched off", async () => {
    render()
    key(slider("Gets"), "End")
    expect(confirm()).toHaveProperty("disabled", false)
    await asked()
    expect(onSwitchedOn).not.toHaveBeenCalled()
  })
})

describe("one line", () => {
  test("Gets, Hides and May change change it, and each can be reset", async () => {
    render(undefined, { start: { thing: "area:email", party: "claude" } })
    key(slider("Gets"), "End")
    expect(slider("Gets").getAttribute("aria-valuetext")).toBe("Every word")
    await click(button("Amounts"))
    expect(button("Amounts").getAttribute("aria-pressed")).toBe("false")
    key(slider("May change"), "End")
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

  test("where a party can change nothing there is nothing to set", () => {
    render(undefined, { start: { thing: "area:money", party: "claude" } })
    expect(document.body.textContent).toContain(
      "Claude can’t change anything here."
    )
    expect(() => slider("May change")).toThrow()
  })

  test("eido itself has only what it may do, and no test", async () => {
    render(undefined, { start: { thing: "area:email", party: "eido" } })
    expect(() => slider("Gets")).toThrow()
    expect(slider("May change").getAttribute("aria-valuetext")).toBe(
      "Drafts, labels, archives and marks read without asking, and asks for the rest"
    )
    await settle()
    expect(onTry).not.toHaveBeenCalled()
    key(slider("May change"), "Home")
    expect(changes()).toEqual(["Email for eido: may change nothing"])
  })

  test("a recommendation shows once, when the line is drawn, and blocks nothing", async () => {
    render(undefined, { start: { thing: "area:texts", party: "claude" } })
    const advice = "These are other people’s words too. It’s your choice."
    key(slider("Gets"), "End")
    expect(document.body.textContent).toContain(advice)
    expect(confirm().textContent).toBe("Allow with passkey")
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

/** The words of the choices a blank of the sentence offers, after opening it. */
async function openBlank(name: string) {
  const blank = document.querySelector(`[data-blank="${name}"]`)
  if (blank === null) throw new Error(`no blank ${name}`)
  if (blank.getAttribute("aria-expanded") === "true") return
  await act(async () => {
    blank.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0 })
    )
    blank.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
    blank.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }))
    await vi.advanceTimersByTimeAsync(50)
  })
}
const OPTIONS = "[role=menuitemradio], [role=menuitemcheckbox], [role=option]"
const options = () => all(OPTIONS)
const choose = (option: Element) =>
  act(async () => {
    option.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }))
    option.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    await vi.advanceTimersByTimeAsync(50)
  })
async function pickIn(blank: string, words: string) {
  await openBlank(blank)
  const found =
    options().find((one) => one.textContent === words) ??
    options().find((one) => one.textContent?.startsWith(words))
  if (found === undefined)
    throw new Error(
      `no ${words} in ${options()
        .map((one) => one.textContent)
        .join("|")}`
    )
  await choose(found)
}

describe("the sentence", () => {
  test("each blank changes the same line the dials and the graph show", async () => {
    render(undefined, { start: { thing: "area:email", party: "claude" } })
    expect(sentence()).toBe(
      "Claude gets a short summary of email about any topic from anyone, with account numbers, sensitive subjects, contact details and amounts hidden, and asks before every change."
    )
    await pickIn("see", "every word")
    expect(slider("Gets").getAttribute("aria-valuetext")).toBe("Every word")
    expect(node("claude").getAttribute("aria-label")).toBe(
      "Claude, Every word · asks first, changed"
    )
    await pickIn("hide", "Amounts")
    expect(button("Amounts").getAttribute("aria-pressed")).toBe("false")
    await pickIn("act", "sends without asking")
    expect(slider("May change").getAttribute("aria-valuetext")).toBe(
      "Sends without asking to businesses you’ve emailed before, and asks for the rest"
    )
    // And the other way round.
    key(slider("Gets"), "Home")
    expect(sentence()).toBe(
      "Claude gets nothing from email about any topic from anyone, and sends without asking to businesses you’ve emailed before, and asks for the rest."
    )
  })

  test("a closed topic that is looked for in fewer areas says what opens, beside the passkey", () => {
    const rules = accessRules({
      dial: 4,
      groups: [{ ...GARDEN, areas: ["email", "texts", "docs"] }],
      lines: [
        { party: "claude", thing: "group:garden", see: 0, hide: [], act: 0 },
      ],
    })
    render(accessView({ rules }), {
      unsaved: { ...rules, groups: [{ ...GARDEN, areas: ["texts", "docs"] }] },
    })
    expect(strength()).toBe("passkey")
    expect(changes()[0]).toBe(
      "Garden in email for Claude: nothing to most; sends without asking to businesses you’ve emailed before, and asks for the restplots, plants and beds"
    )
    expect(changes()).not.toContain("Nothing changes for anyone.")
  })

  test("a topic with a sender makes one combined rule, and clearing a blank shows as opening", async () => {
    render(undefined, { start: { thing: "group:garden", party: "claude" } })
    expect(sentence()).toBe(
      "Claude gets every word of email and documents that looks to be about Garden from anyone, with account numbers hidden, and asks as usual."
    )
    await pickIn("who", "Any business I’ve written to")
    expect(sentence()).toContain(
      "about Garden from any business I’ve written to"
    )
    expect(node("group:garden+written-business").getAttribute("title")).toBe(
      "Garden from any business I’ve written to"
    )
    // The rule in force stays where it is, so the new one beside it changes nothing yet.
    expect(changes()).toEqual([
      "Nothing changes for anyone.",
      "Any business I’ve written to: new",
    ])
    expect(confirm().textContent).toBe("Save")
    await click(confirm())
    expect(draft()).toMatchObject({
      groups: [
        ROWAN,
        NURSERY,
        GARDEN,
        { kind: "sender", match: ["written-business"] },
      ],
      lines: [
        accessRules().lines[0],
        { thing: "group:garden+written-business", see: 100 },
      ],
    })

    await pickIn("topic", "any topic")
    expect(
      document.querySelector("[data-blank=topic]")?.getAttribute("data-empty")
    ).toBe("true")
    expect(sentence()).toContain(
      "of email and texts about any topic from any business"
    )
    expect(strength()).toBe("passkey")
    expect(changes()[0]).toBe(
      "Any business I’ve written to in email for Claude: a short summary to every word; sensitive subjects, contact details and amounts no longer hidden"
    )
  })

  test("from whom leads with the kinds of sender, then companies, then people", async () => {
    render(undefined, { start: { thing: "group:garden", party: "claude" } })
    await openBlank("who")
    expect(
      all("[data-slot=combobox-content] [data-slot=combobox-label]").map(
        (one) => one.textContent
      )
    ).toEqual(["Kinds of sender", "Companies", "People"])
    expect(options().map((one) => one.textContent)).toEqual([
      "anyone",
      "Anyone I’ve written to",
      "Any business I’ve written to",
      "Someone I’ve never written toOnly takes away",
      "Newsletters and automatic mailOnly takes away",
      "Example Nursery",
      "Rowan Hale",
      "Add someone…",
    ])
    const find = document.querySelector('[data-slot="combobox-input"]')
    if (find === null) throw new Error("no search")
    type(find, "rowan")
    expect(options().map((one) => one.textContent)).toEqual([
      "Rowan Hale",
      "Add “rowan”",
    ])
  })

  test("a kind anyone can be says so, and never gets more than the area", async () => {
    render(undefined, { start: { thing: "area:email", party: "claude" } })
    await pickIn("who", "Someone I’ve never written to")
    await click(button("About this kind of sender"))
    expect(
      document.querySelector('[data-slot="popover-content"]')?.textContent
    ).toBe(
      "Anyone can be this, so it only takes away. It never gets more than the area gives."
    )
    key(slider("Gets"), "End")
    expect(slider("Gets").getAttribute("aria-valuetext")).toBe(
      "A short summary"
    )
    expect(button("Amounts").disabled).toBe(true)
    await openBlank("see")
    expect(
      options()
        .filter((one) => one.getAttribute("aria-disabled") !== "true")
        .map((one) => one.textContent)
    ).toEqual([
      "nothing",
      "only a count",
      "only who and when",
      "who, when and the subject",
      "a short summary",
    ])
    await pickIn("see", "nothing")
    expect(strength()).toBe("tap")
    await click(confirm())
    expect(draft().groups).toContainEqual(NEW)
    expect(draft().lines.at(-1)).toMatchObject({
      thing: "group:email/new",
      see: 0,
    })
  })

  test("another area starts a rule beside the one in force, and moves a new one", async () => {
    render(undefined, { start: { thing: "group:garden", party: "claude" } })
    await openBlank("area")
    // Anything, and each area it is not looked for in yet, has it looked for there too.
    expect(
      options()
        .filter((one) => one.getAttribute("aria-disabled") !== "true")
        .map((one) => one.textContent)
    ).toEqual([
      "email and documents",
      "anything",
      "email",
      "texts",
      "money",
      "documents",
      "the calendar",
      "to-dos",
      "memories",
    ])
    await pickIn("area", "documents")
    expect(sentence()).toContain("every word of documents that looks to be")
    const [kept] = accessRules().lines
    await click(confirm())
    expect(draft().lines).toEqual([
      kept,
      { ...kept, thing: "group:docs/garden" },
    ])
    await pickIn("area", "email")
    await click(confirm())
    expect(draft().lines).toEqual([
      kept,
      { ...kept, thing: "group:email/garden" },
    ])
    await pickIn("party", "eido")
    expect(sentence()).toMatch(/^eido works on email/)
  })

  test("anything has the topic looked for in every area, which opens those too", async () => {
    render(undefined, { start: { thing: "group:garden", party: "claude" } })
    await pickIn("area", "anything")
    expect(sentence()).toMatch(/^Claude gets every word of anything/)
    expect(changes()[0]).toBe("This opens 5 things.")
    await click(button("See all 5"))
    expect(
      changes()
        .slice(0, 5)
        .map((one) => one?.split(":")[0])
    ).toEqual([
      "Garden in texts for Claude",
      "Garden in money for Claude",
      "Garden in the calendar for Claude",
      "Garden in to-dos for Claude",
      "Garden in memories for Claude",
    ])
  })

  test("a rule already there is not written over, and that is said", async () => {
    render(
      accessView({
        rules: accessRules({
          lines: [{ party: "claude", thing: "group:email/garden", act: 0 }],
        }),
      }),
      { start: { thing: "area:email", party: "claude" } }
    )
    await pickIn("topic", "Garden")
    expect(said()).toBe("There is a rule for this already.")
    expect(bar()).toBeNull()
  })

  test("someone who is not in the list yet is added into the blank", async () => {
    render(undefined, { start: { thing: "group:garden", party: "claude" } })
    await openBlank("who")
    const find = document.querySelector('[data-slot="combobox-input"]')
    if (find === null) throw new Error("no search")
    type(find, "Kai Mercer")
    await pickIn("who", "Add “Kai Mercer”")
    expect(document.activeElement?.textContent).toBe("Add someone")
    expect(field("Name").value).toBe("Kai Mercer")
    await click(choice("Person"))
    type(field("Email addresses, domains or phone numbers"), "kai@example.com")
    await click(all("form button[type=submit]")[0] ?? container)
    expect(sentence()).toContain("about Garden from Kai Mercer")
    expect(document.activeElement?.hasAttribute("data-sentence")).toBe(true)
    await pickIn("topic", "Add a topic…")
    type(field("Name"), "Seedlings")
    await click(all("form button[type=submit]")[0] ?? container)
    expect(sentence()).toContain("about Seedlings from Kai Mercer")
    await click(confirm())
    expect(draft().lines.map((line) => line.thing)).toEqual([
      "group:garden",
      "group:seedlings+kai-mercer",
    ])
    // A new topic is looked for everywhere to start with, but not in what the owner told eido.
    expect(draft().groups.at(-1)?.areas).toEqual(
      ACCESS_AREAS.filter((area) => area !== "memories")
    )
  })

  test("where nobody sends anything, the sentence does not ask from whom", () => {
    render(undefined, { start: { thing: "area:todos", party: "claude" } })
    expect(document.querySelector("[data-blank=topic]")).not.toBeNull()
    expect(document.querySelector("[data-blank=who]")).toBeNull()
  })

  test("removing the rule leaves the group, which follows the area again", async () => {
    render(undefined, { start: { thing: "group:garden", party: "claude" } })
    await click(button("Remove rule"))
    expect(has("Remove rule")).toBe(false)
    expect(sentence()).toMatch(
      /^Claude gets a short summary of email that looks to be about Garden/
    )
    await click(confirm())
    expect(draft().lines).toEqual([])
    expect(draft().groups).toContainEqual(GARDEN)
  })
})

describe("groups", () => {
  test("where a topic is used can be changed, down to one area", async () => {
    render(undefined, { start: { thing: "group:garden", party: "claude" } })
    await click(choice("Documents"))
    expect(choice("Email").disabled).toBe(true)
    await click(choice("Money"))
    await click(confirm())
    expect(
      draft().groups.find((group) => group.id === "garden")?.areas
    ).toEqual(["email", "money"])
  })

  test("a form says what is wrong beside the field, and adds nothing", async () => {
    render()
    await click(button("Add"))
    expect(document.activeElement?.textContent).toBe("What do you want to add?")
    await click(button("Topic"))
    type(field("Name"), "Seedlings")
    // It starts with every area on but memories.
    expect(choice("Memories").getAttribute("aria-pressed")).toBe("false")
    for (const area of [
      "Email",
      "Texts",
      "Money",
      "Documents",
      "Calendar",
      "To-dos",
    ]) {
      expect(choice(area).getAttribute("aria-pressed")).toBe("true")
      await click(choice(area))
    }
    await click(all("form button[type=submit]")[0] ?? container)
    expect(document.querySelector("form [role=alert]")?.textContent).toBe(
      "Pick at least one area."
    )
    await click(choice("Documents"))
    type(field("What belongs to it"), "trays and pots")
    await click(all("form button[type=submit]")[0] ?? container)
    expect(title()).toBe("Seedlings for Claude")
  })

  test("who one is changes with the passkey, and the bar says who it is now", async () => {
    render(undefined, {
      start: { thing: "group:rowan-hale", party: "claude" },
    })
    await click(button("Change Rowan Hale"))
    type(field("Name"), "R. Hale")
    const [match] = all<HTMLTextAreaElement>("form textarea")
    type(match ?? field("Name"), "rowan@example.com\nother@example.net")
    await click(button("Done"))
    expect(changes()).toEqual([
      "R. Hale: changedWas called: Rowan HaleAdded: other@example.net",
    ])
    expect(confirm().textContent).toBe("Sign with passkey")
    await click(confirm())
    expect(onSave.mock.lastCall?.[1]).toBe("passkey")
    expect(draft().lines).toEqual(accessRules().lines)
  })

  test("one can be changed or removed, with its lines", async () => {
    render(undefined, { start: { thing: "group:garden", party: "claude" } })
    await click(button("Change Garden"))
    type(field("Name"), "Plants")
    await click(button("Done"))
    expect(node("group:garden").textContent).toContain("Plants")
    await click(button("Remove Plants"))
    await click(confirm())
    expect(draft().lines).toEqual([])
    expect(draft().groups.map((group) => group.id)).toEqual([
      "rowan-hale",
      "example-nursery",
    ])
  })

  test("a rule says whose mail counts, a few at first and all after a press", async () => {
    const match = ["a", "b", "c", "d", "e"].map((one) => `${one}@example.com`)
    render(
      accessView({
        rules: accessRules({
          groups: [{ ...ROWAN, match }],
          lines: [{ party: "claude", thing: "group:rowan-hale", see: 0 }],
        }),
      }),
      { start: { thing: "group:rowan-hale", party: "claude" } }
    )
    const rule = () =>
      document.querySelector('[aria-label="Rule"]')?.textContent
    expect(rule()).toContain("a@example.com, b@example.com, c@example.com")
    expect(rule()).not.toContain("d@example.com")
    await click(button("and 2 more"))
    expect(rule()).toContain(match.join(", "))
  })

  test("a new address for someone in force is shown and takes the passkey, though no rule moves", async () => {
    render(undefined, {
      start: { thing: "group:rowan-hale", party: "claude" },
    })
    await click(button("Change Rowan Hale"))
    type(
      field("Email addresses, domains or phone numbers"),
      "rowan@example.com, rowan@example.net"
    )
    await click(button("Done"))
    expect(changes()).toContain("Rowan Hale: changedAdded: rowan@example.net")
    expect(changes()).not.toContain("Nothing changes for anyone.")
    expect(strength()).toBe("passkey")
  })

  test("300 of them are a list with a search, not 300 nodes", async () => {
    const groups = Array.from({ length: 300 }, (_, n) => ({
      ...ROWAN,
      id: `person-${String(n)}`,
      name: `Person ${String(n)}`,
    }))
    render(accessView({ rules: accessRules({ groups, lines: [] }) }))
    // Seven areas, five groups and two parties.
    expect(all("[data-node]")).toHaveLength(14)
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
    expect(all("[data-node]")).toHaveLength(14)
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
    expect(title()).toBe("Money for Claude")
    expect(slider("Gets").getAttribute("aria-valuetext")).toBe(
      "Only who and when"
    )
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
    expect(document.body.textContent).toContain("Now tap what it gets")
    await click(node("area:docs"))
    expect(node("claude").getAttribute("aria-label")).toBe(
      "Claude, Only who and when, changed"
    )
  })
})

describe("joining by tapping", () => {
  const port = (index: number) => {
    const found = all("[data-port]")[index]
    if (found === undefined) throw new Error("no port")
    return found
  }
  const tap = (element: Element) => {
    for (const name of ["pointerdown", "pointerup"])
      act(() => {
        element.dispatchEvent(
          new PointerEvent(name, { clientX: 5, clientY: 5, bubbles: true })
        )
      })
  }
  const prompt = () =>
    document.querySelector("figcaption [role=status]")?.textContent

  test("it says what to do next to everyone, until Cancel or Escape", async () => {
    render()
    expect(prompt()).toBe("")
    tap(port(0))
    expect(prompt()).toBe("Now tap who gets it")
    await click(button("Cancel"))
    expect(prompt()).toBe("")
    expect(document.activeElement).toBe(node("area:email"))
    expect(bar()).toBeNull()
    tap(port(0))
    key(node("area:email"), "Escape")
    expect(prompt()).toBe("")
  })

  test("two that are joined already say so, and nothing changes", async () => {
    render()
    tap(port(0))
    await click(node("claude"))
    expect(said()).toBe("Claude gets a short summary from Email already.")
    expect(bar()).toBeNull()
    tap(port(0))
    await click(node("eido"))
    expect(said()).toBe("eido is joined to Email already.")
  })

  test("a kind that only takes away cannot be joined where there is nothing", async () => {
    render(
      accessView({
        rules: accessRules({ dial: 0, groups: [NEW], lines: [] }),
      })
    )
    tap(port(ACCESS_AREAS.length))
    await click(node("claude"))
    expect(said()).toBe(
      "Claude can’t get more from Someone I’ve never written to than the area gives."
    )
  })
})

describe("the graph's question and its room", () => {
  const caption = () => document.querySelector("figcaption span")?.textContent
  function narrow(width: number, rem = 16) {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width)
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(rem)
  }
  afterEach(() => vi.restoreAllMocks())

  test("it says what the lines answer", async () => {
    render()
    expect(caption()).toBe("What does Claude get?")
    await click(node("eido"))
    expect(caption()).toBe("What may eido do?")
    await click(node("area:money"))
    expect(caption()).toBe("Who gets Money?")
  })

  test("each side is one tab stop", async () => {
    render()
    const stops = () =>
      all("[data-column]")
        .filter((one) => one.tabIndex === 0)
        .map((one) => one.getAttribute("data-node"))
    expect(stops()).toEqual(["area:email", "claude"])
    await click(node("area:docs"))
    await click(node("eido"))
    expect(stops()).toEqual(["area:docs", "eido"])
  })

  test("text twice as large gets boxes twice as high", () => {
    render()
    const height = () => parseFloat(node("area:email").style.height)
    const usual = height()
    act(() => root.unmount())
    root = createRoot(container)
    narrow(1200, 32)
    render()
    expect(height()).toBe(usual * 2)
  })

  test.each([
    ["a very narrow screen", 250, 16],
    ["large text", 500, 32],
  ])(
    "%s has a plain list with the levels in place of it",
    async (_, width, rem) => {
      narrow(width, rem)
      render(undefined, { start: { thing: "area:email", party: "claude" } })
      expect(document.querySelector('[aria-label="Access graph"]')).toBeNull()
      expect(
        all('[aria-label="Areas"] button').map((one) =>
          [...one.children].map((part) => part.textContent)
        )
      ).toEqual([
        ["Email", "A short summary · asks first"],
        ["Texts", "Who, when and the gist"],
        ["Money", "Who, when and the subject"],
        ["Documents", "A short summary"],
        ["Calendar", "Most · asks first"],
        ["To-dos", "Every word · some without asking"],
        ["Memories", "Nothing"],
      ])
      expect(node("group:garden").textContent).toBe(
        "GardenEvery word · asks first"
      )
      await click(node("area:texts"))
      expect(title()).toBe("Texts for Claude")
      key(slider("Gets"), "End")
      expect(node("area:texts").textContent).toBe("TextsEvery word, changed")
      await click(node("eido"))
      expect(title()).toBe("Texts for eido")
    }
  )

  test("the rest of 300 open the full list from there too", async () => {
    narrow(360)
    const groups = Array.from({ length: 300 }, (_, n) => ({
      ...ROWAN,
      id: `person-${String(n)}`,
      name: `Person ${String(n)}`,
    }))
    render(accessView({ rules: accessRules({ groups, lines: [] }) }))
    await click(button("295 more"))
    expect(all('[aria-label="People"] li')).toHaveLength(300)
  })

  describe("on the narrowest phones the parties stand over one column of things", () => {
    const stage = () => document.querySelector('[aria-label="Access graph"]')
    const lines = () =>
      all("[data-line]").map((one) => one.getAttribute("data-line"))
    const at = (id: string) => {
      const { left, top, width, height } = node(id).style
      return [left, top, width, height].map(parseFloat)
    }

    test("with every level in words, and a line for each thing", () => {
      narrow(320)
      render(accessView({ rules: accessRules({ dial: 1, lines: [] }) }))
      expect(stage()).not.toBeNull()
      const [, partyTop = 0, , partyHeight = 0] = at("claude")
      const [left = 0, top = 0, width = 0, height = 0] = at("area:email")
      expect(at("eido")[1]).toBe(partyTop)
      expect(top).toBeGreaterThan(partyTop + partyHeight)
      expect(at("area:todos")[0]).toBe(left)
      expect(left + width).toBeLessThanOrEqual(320)
      expect(Math.min(height, partyHeight)).toBeGreaterThanOrEqual(44)
      expect(node("area:email").textContent).toBe("EmailCount")
      expect(node("area:money").textContent).toBe("MoneyNothing")
      expect(lines().slice(0, 3)).toEqual(["open", "closed", "closed"])
    })

    test("the arrow keys move as it is drawn", () => {
      narrow(320)
      render()
      node("claude").focus()
      const go = (name: string) => {
        key(document.activeElement ?? document.body, name)
        return document.activeElement?.getAttribute("data-node")
      }
      expect(go("ArrowLeft")).toBe("eido")
      expect(go("ArrowDown")).toBe("area:email")
      expect(go("ArrowRight")).toBe("area:email")
      expect(go("ArrowDown")).toBe("area:texts")
      expect(go("ArrowUp")).toBe("area:email")
      expect(go("ArrowUp")).toBe("claude")
      expect(go("ArrowRight")).toBe("claude")
    })

    test("a thing asks who gets it, with a line from each", async () => {
      narrow(320)
      render()
      await click(node("area:docs"))
      await click(node("area:docs"))
      await click(node("eido"))
      await click(node("area:docs"))
      expect(caption()).toBe("Who gets Documents?")
      // eido and Claude: a model that gets nothing is not drawn.
      expect(lines()).toEqual(["open", "open"])
      expect(node("claude").textContent).toBe("ClaudeShort summary")
    })

    test("what the draft changes waits, dashed", () => {
      narrow(320)
      render(undefined, { start: { thing: "area:email", party: "claude" } })
      const dashes = () =>
        all("[data-line] path[stroke-dasharray]").filter(
          (one) => one.getAttribute("stroke-dasharray") === "8 5"
        ).length
      expect(dashes()).toBe(0)
      key(slider("Gets"), "End")
      expect(dashes()).toBe(1)
      expect(node("claude").getAttribute("aria-label")).toMatch(/changed$/)
    })
  })

  test("on a phone the card keeps the two sides, with short words that its label says in full", async () => {
    narrow(356)
    render(undefined, { size: "card" })
    const { left, width } = node("claude").style
    const email = node("area:email")
    const end = parseFloat(email.style.left) + parseFloat(email.style.width)
    expect(parseFloat(left) - end).toBeGreaterThanOrEqual(88)
    expect(parseFloat(left) + parseFloat(width)).toBeLessThanOrEqual(356)
    expect(email.textContent).toBe("EmailShort summary")
    expect(email.getAttribute("aria-label")).toBe(
      "Email, A short summary · asks first"
    )
    expect(email.title).toBe("Email, A short summary · asks first")
    // What runs without asking is never what the narrow node cuts off.
    expect(node("area:todos").textContent).toBe(
      "To-dosSome unasked · every word"
    )
    await click(node("area:todos"))
    expect(node("eido").textContent).toBe("eidoSome unasked")
    expect(node("eido").title).toBe("eido, Some without asking")
  })

  test("on a narrow screen the rule and its way out come before the graph", () => {
    render()
    const rule = document.querySelector('[aria-label="Rule"]')
    const graph = document.querySelector("figure")
    if (rule === null || graph === null) throw new Error("not there")
    expect(rule.contains(button("Stop all email for Claude"))).toBe(true)
    expect(
      rule.compareDocumentPosition(graph) & Node.DOCUMENT_POSITION_FOLLOWING
    ).not.toBe(0)
  })
})

describe("what is not there yet", () => {
  test("a name that is not found can be added from the search", async () => {
    render()
    const find = document.querySelector(
      '[aria-label="Find a person, topic or area"]'
    )
    if (find === null) throw new Error("no search")
    type(find, "Seedlings")
    await click(button("Add “Seedlings”"))
    expect(document.activeElement?.textContent).toBe("What do you want to add?")
    expect(field("Name").value).toBe("Seedlings")
    // One that is there is not offered again.
    await click(button("Cancel"))
    expect(document.activeElement?.hasAttribute("data-sentence")).toBe(true)
    type(find, "garden")
    expect(has("Add “garden”")).toBe(false)
  })

  test("new defaults the owner has not answered are one press away", async () => {
    const onReview = vi.fn()
    render()
    expect(has("See the new defaults")).toBe(false)
    render(undefined, { onReview })
    await click(button("See the new defaults"))
    expect(onReview).toHaveBeenCalledOnce()
  })
})

describe("a rule about a topic", () => {
  test.each([
    [100, "A wrong guess would show Claude every word of something else."],
    [0, "eido can miss some. Those follow the rule for the area."],
  ])("says what a wrong guess does, at %i", (see, words) => {
    render(
      accessView({
        rules: accessRules({
          lines: [{ party: "claude", thing: "group:garden", see, hide: [] }],
        }),
      }),
      { start: { thing: "group:garden", party: "claude" } }
    )
    expect(
      document.querySelector('[aria-label="Rule"]')?.textContent
    ).toContain(words)
  })
})

test("in the calendar and to-dos a tooltip says how sensitive subjects are known", async () => {
  render(undefined, { start: { thing: "area:calendar", party: "claude" } })
  await click(button("About sensitive subjects here"))
  expect(
    document.querySelector('[data-slot="popover-content"]')?.textContent
  ).toBe(
    "In the calendar and to-dos, sensitive subjects go by a fixed list of words."
  )
  await click(node("area:email"))
  expect(has("About sensitive subjects here")).toBe(false)
})

test("beside Names a tooltip says how they are found", async () => {
  render(undefined, { start: { thing: "area:calendar", party: "claude" } })
  const tip = button("About names")
  expect(tip.previousElementSibling?.textContent).toBe("Names")
  await click(tip)
  expect(
    document.querySelector('[data-slot="popover-content"]')?.textContent
  ).toBe(
    "eido finds names by how they are written, so some in titles can still show."
  )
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
    // The Mac knows whether the owner has written there; saying "no" could show less than Claude gets.
    expect(lastTry()).not.toHaveProperty("senderKinds")
    await click(button("Example. Try your own"))
    type(field("Text"), "My own words")
    await settle()
    expect(lastTry().text).toBe("My own words")
    await click(button("Back to the example"))
    await settle()
    expect(lastTry().text).toContain("the window cleaners will be")
  })

  test("a topic is tested on a text about it, and says how sure it has to be", async () => {
    onTry.mockResolvedValue({
      status: "ready",
      answer: tryAnswer({
        matches: { topics: [{ group: "garden", sure: 55 }], unjudged: [] },
        readFrom: "dial",
        actFrom: "area:email",
      }),
    })
    render(undefined, { start: { thing: "group:garden", party: "claude" } })
    await settle()
    expect(lastTry().text).toContain("This is about plots, plants and beds.")
    expect(
      document.querySelector('[aria-label="Found in it"]')?.textContent
    ).toBe("Garden · 55% sure, opens from 70%")
    expect(document.body.textContent).toContain(
      "What it gets is set by the main dial, what it may do by your Email rule."
    )
  })

  test("a topic of any name has a text about it, and one not judged yet says so", async () => {
    const chess = { ...GARDEN, id: "chess", name: "Chess", about: "" }
    onTry.mockResolvedValue({
      status: "ready",
      answer: tryAnswer({
        matches: { topics: [], unjudged: ["chess"] },
      }),
    })
    render(
      accessView({
        rules: accessRules({
          groups: [chess],
          lines: [{ party: "claude", thing: "group:chess", see: 0, hide: [] }],
        }),
      }),
      { start: { thing: "group:chess", party: "claude" } }
    )
    await settle()
    expect(lastTry().text).toContain("This is about Chess.")
    expect(
      document.querySelector('[aria-label="Found in it"]')?.textContent
    ).toBe("Chess · not judged yet, closes from 40%")
  })

  test("a group in several areas is tested in the one picked", async () => {
    render(undefined, { start: { thing: "group:garden", party: "claude" } })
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

describe("a model eido can ask", () => {
  const parties = () =>
    all('[data-column="party"]').map((one) => one.getAttribute("data-node"))
  const rules = (see = 45) =>
    accessRules({
      edition: 2,
      lines: [{ party: "openai", thing: "area:email", see, hide: ["numbers"] }],
    })
  const start = { thing: "area:email", party: "openai" }

  test("is drawn once a rule names it, and can be picked wherever a party is", async () => {
    render()
    expect(parties()).toEqual(["eido", "claude"])
    await openBlank("party")
    expect(options().map((one) => one.textContent)).toEqual([
      "eido",
      "Claude",
      "Apple’s model",
      "Proton Lumo",
      "Anthropic",
      "OpenAI",
      "Gemini",
    ])
    await pickIn("party", "Gemini")
    expect(parties()).toEqual(["eido", "claude", "gemini"])
    await click(node("claude"))
    expect(parties()).toEqual(["eido", "claude"])
    await click(button("Guide me"))
    await click(choice("Proton Lumo"))
    expect(choice("Proton Lumo").getAttribute("aria-pressed")).toBe("true")
    render(accessView({ rules: rules(), hash: "d".repeat(64) }))
    expect(parties()).toEqual(["eido", "claude", "openai"])
  })

  test("has no say in what may be done, and one in when it is asked", async () => {
    render(accessView({ rules: rules() }), { start })
    expect(() => slider("May act")).toThrow()
    expect(document.body.textContent).not.toContain(
      "can’t change anything here"
    )
    expect(choice(WHEN_WORDS.fails).getAttribute("aria-pressed")).toBe("true")
    expect(sentence()).toMatch(
      /and eido asks it only when my Mac’s answer isn’t good enough\.$/
    )
    await click(choice(WHEN_WORDS.first))
    expect(sentence()).toContain("and eido asks it before my Mac")
    expect(bar()?.textContent).toContain(
      "Email for OpenAI: asked before your Mac"
    )
    expect(strength()).toBe("passkey")
    // The sentence changes the same line.
    await pickIn("when", WHEN_WORDS.only)
    expect(choice(WHEN_WORDS.only).getAttribute("aria-pressed")).toBe("true")
    await click(confirm())
    expect(draft().lines).toEqual([
      {
        party: "openai",
        thing: "area:email",
        see: 45,
        hide: ["numbers"],
        when: "only",
      },
    ])
  })

  /** The rule on screen, with when it is asked. */
  const askedWhen = (when: AccessWhen) => {
    const of = rules()
    return { ...of, lines: of.lines.map((line) => ({ ...line, when })) }
  }
  const LEAVES = "What OpenAI reads leaves your Mac"

  test("asked in place of the Mac rather than before it opens, and says that it leaves the Mac", async () => {
    render(accessView({ rules: askedWhen("first") }), { start })
    await click(choice(WHEN_WORDS.only))
    expect(changes()[0]).toBe("Email for OpenAI: asked in place of your Mac")
    expect(bar()?.textContent).toContain(LEAVES)
    expect(confirm().textContent).toBe("Allow with passkey")
    await act(() => vi.advanceTimersByTimeAsync(READ_OUT_MS))
    expect(document.querySelector("[data-read-out]")?.textContent).toBe(
      "Opens: Email for OpenAI, asked in place of your Mac. Needs your passkey."
    )
  })

  test("asked before the Mac rather than in its place closes on a tap", async () => {
    render(accessView({ rules: askedWhen("only") }), { start })
    await click(choice(WHEN_WORDS.first))
    expect(changes()).toEqual(["Email for OpenAI: asked before your Mac"])
    expect(confirm().textContent).toBe("Save")
    await act(() => vi.advanceTimersByTimeAsync(READ_OUT_MS))
    expect(document.querySelector("[data-read-out]")?.textContent).toBe(
      "Closes: Email for OpenAI, asked before your Mac."
    )
    // Beside something that opens it is less.
    key(slider("Main dial"), "End")
    await click(button(/^See all/))
    expect(document.body.textContent).toContain("Also less: Email for OpenAI.")
  })

  test("a sender anyone can be has it asked no more than the area, and says why the rest is off", async () => {
    const area = askedWhen("first")
    render(
      accessView({
        rules: {
          ...area,
          groups: [...area.groups, NEW],
          lines: [
            ...area.lines,
            {
              party: "openai",
              thing: "group:email/new",
              see: 30,
              hide: ["numbers"],
              when: "first",
            },
          ],
        },
      }),
      { start: { thing: "group:email/new", party: "openai" } }
    )
    const why =
      "The rest are off. Anyone can be this, so it’s asked no more than your Email rule says."
    expect(choice(WHEN_WORDS.only).disabled).toBe(true)
    const group = choice(WHEN_WORDS.only).closest('[role="group"]')
    expect(
      document.getElementById(group?.getAttribute("aria-describedby") ?? "")
        ?.textContent
    ).toBe(why)
    await openBlank("when")
    expect(
      options().map((one) => one.getAttribute("aria-disabled") === "true")
    ).toEqual([false, false, true])
    const menu = options()[0]?.parentElement
    expect(
      document.getElementById(menu?.getAttribute("aria-describedby") ?? "")
        ?.textContent
    ).toBe(why)
    // Less than the area is kept.
    await pickIn("when", WHEN_WORDS.fails)
    expect(choice(WHEN_WORDS.fails).getAttribute("aria-pressed")).toBe("true")
    expect(confirm().textContent).toBe("Save")
  })

  test("a test for one party never shows under another's name", async () => {
    render(accessView({ rules: rules() }), {
      start: { thing: "area:email", party: "claude" },
    })
    await settle()
    expect(document.body.textContent).toContain("Visit on Tuesday")
    onTry.mockReturnValue(new Promise(() => undefined))
    await click(node("openai"))
    expect(document.body.textContent).not.toContain("Visit on Tuesday")
    await settle()
    expect(lastTry().party).toBe("openai")
    expect(document.body.textContent).not.toContain("Visit on Tuesday")
  })

  test.each([
    ["nothing", 0],
    ["only a count", LEAST_TO_ASK - 1],
  ])("that gets %s has no time to be asked, and says why", (_, see) => {
    render(accessView({ rules: rules(see) }), { start })
    for (const words of Object.values(WHEN_WORDS)) {
      expect(choice(words).disabled).toBe(true)
      expect(choice(words).getAttribute("aria-pressed")).toBe("false")
    }
    const group = choice(WHEN_WORDS.first).closest('[role="group"]')
    expect(
      document.getElementById(group?.getAttribute("aria-describedby") ?? "")
        ?.textContent
    ).toBe("Not asked. To answer, it has to get at least who and when.")
    expect(document.querySelector('[data-blank="when"]')).toBeNull()
    expect(sentence()).not.toContain("eido asks it")
  })

  test("that gets who and when can be asked", () => {
    render(accessView({ rules: rules(LEAST_TO_ASK) }), { start })
    expect(choice(WHEN_WORDS.first).disabled).toBe(false)
    expect(document.body.textContent).not.toContain("Not asked.")
    expect(sentence()).toContain("and eido asks it only when")
  })

  test("the stop takes all it gets, and never offers to end to-do changes that are not its own", async () => {
    const carried: GateAccessView["carried"] = [
      { kind: "things.update_todo", act: 2 },
    ]
    render(accessView({ rules: rules(), carried }), { start })
    await click(button("Stop all email for OpenAI"))
    expect(onSave.mock.lastCall?.[1]).toBe("tap")
    expect(draft().lines).toEqual([
      {
        party: "openai",
        thing: "area:email",
        see: 0,
        hide: ["numbers", "sensitive", "contact", "amounts", "people", "when"],
      },
    ])
    await click(node("area:todos"))
    await click(node("openai"))
    expect(sentence()).toMatch(/^OpenAI gets nothing from to-dos/)
    expect(has("Stop all to-dos for OpenAI")).toBe(false)
    await click(node("claude"))
    expect(has("Stop all to-dos for Claude")).toBe(true)
  })

  test("the guide asks how much and when", async () => {
    render()
    await click(button("Guide me"))
    await click(choice("Anthropic"))
    for (let step = 0; step < 3; step += 1) await click(button("Next"))
    expect(document.activeElement?.textContent).toBe(
      "How much should Anthropic get, and when?"
    )
    expect(sentence()).toMatch(/^Anthropic gets nothing from email/)
  })

  test("the test shows how the one item would be sent, as text, and says the question goes too and nothing was sent", async () => {
    const sends =
      '[M1]\n<item id="example">\nFrom or with: PERSON_ABCDEF\n\n<img src="https://example.invalid/x.png"> [a](https://example.invalid)\n</item id="example">'
    onTry.mockResolvedValue({
      status: "ready",
      answer: tryAnswer({ sends, act: 0, readFrom: "area:email" }),
    })
    render(accessView({ rules: rules() }), { start })
    await settle()
    const block = document.querySelector("pre")
    expect(block?.textContent).toBe(sends)
    expect(block?.children).toHaveLength(0)
    // It scrolls, so the keyboard reaches it, and it has a name there.
    expect(block?.tabIndex).toBe(0)
    expect(block?.getAttribute("role")).toBe("region")
    expect(
      document.getElementById(block?.getAttribute("aria-labelledby") ?? "")
        ?.textContent
    ).toBe("How this item would be sent")
    expect(block?.nextElementSibling?.textContent).toBe(
      "Your question is sent too, with the same details hidden. This is a test. Nothing was sent."
    )
  })

  test("the test of anyone else shows no such block", async () => {
    render()
    await settle()
    expect(document.querySelector("pre")).toBeNull()
  })
})

describe("the made-up rule", () => {
  test("one outside agent gets every word about one topic and nothing about another", async () => {
    render(undefined, { start: { thing: "area:email", party: "claude" } })
    const select = document.querySelector<HTMLSelectElement>(
      '[aria-label="Rule to test"]'
    )
    if (select === null) throw new Error("no rule to pick")
    expect([...select.options].map((option) => option.textContent)).toEqual([
      "This rule",
      "Example: every word about the garden",
      "Example: nothing about health",
    ])
    const choose = (value: string) =>
      act(() => {
        select.value = value
        select.dispatchEvent(new Event("change", { bubbles: true }))
      })
    choose("example-garden")
    await settle()
    expect(lastTry()).toMatchObject({
      party: "example-agent",
      area: "email",
      rules: { dial: 0, groups: [{ name: "Garden" }, { name: "Health" }] },
    })
    expect(document.body.textContent).toContain(
      "Test: what an outside agent gets"
    )
    expect(document.body.textContent).toContain(
      "A made-up rule, agent and email."
    )
    choose("example-health")
    await settle()
    expect(lastTry().about).toBe("Your test results")
    // Nothing of it is in the owner's draft.
    expect(bar()).toBeNull()
  })
})

describe("suggestions", () => {
  test("taking one changes only the draft, and it still takes the passkey", async () => {
    render(accessView({ suggestions: [suggestion()] }))
    expect(
      document.querySelector('[aria-label="Suggestions"]')?.textContent
    ).toContain("You approved the last 9. Let these run without asking?")
    await click(button("Change the rule"))
    expect(slider("May change").getAttribute("aria-valuetext")).toBe(
      "Sends without asking to businesses you’ve emailed before, and asks for the rest"
    )
    expect(confirm().textContent).toBe("Allow with passkey")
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
      "You turned down the last 4. Stop them?"
    )
    await click(button("Change the rule"))
    expect(confirm().textContent).toBe("Save")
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

describe("the guide", () => {
  const asked = () => document.activeElement?.textContent
  const next = () => click(button("Next"))

  test("asks who, where, from whom and how much, then points at the change", async () => {
    render(accessView({ rules: accessRules({ dial: 0, lines: [] }) }))
    await click(button("Guide me"))
    expect(asked()).toBe("Who is it for?")
    await click(choice("Claude"))
    await next()
    expect(asked()).toBe("Where?")
    await click(choice("Email"))
    await next()
    expect(asked()).toBe("From whom, and about what?")
    await click(choice("Anyone I’ve written to"))
    await click(choice("Garden"))
    await next()
    expect(sentence()).toBe(
      "Claude gets nothing from email that looks to be about Garden from anyone I’ve written to, and may change nothing."
    )
    key(slider("Gets"), "End")
    await click(button("Done"))
    expect(document.activeElement).toBe(confirm())
    expect(confirm().textContent).toBe("Allow with passkey")
    await click(confirm())
    expect(draft()).toEqual(
      accessRules({
        dial: 0,
        groups: [ROWAN, NURSERY, GARDEN, WRITTEN],
        lines: [
          {
            party: "claude",
            thing: "group:email/garden+written",
            see: 100,
            hide: [
              "numbers",
              "sensitive",
              "contact",
              "amounts",
              "people",
              "when",
            ],
          },
        ],
      })
    )
  })

  test("going back moves the rule it made, and leaves the owner's own alone", async () => {
    render()
    await click(button("Guide me"))
    await click(choice("Claude"))
    await next()
    await click(choice("Email"))
    await next()
    await click(choice("Someone I’ve never written to"))
    await next()
    await click(button("Back"))
    expect(asked()).toBe("From whom, and about what?")
    await click(choice("Newsletters and automatic mail"))
    await next()
    key(slider("Gets"), "Home")
    await click(confirm())
    expect(draft().groups.map((group) => group.id)).toEqual([
      "rowan-hale",
      "example-nursery",
      "garden",
      "bulk",
    ])
    expect(draft().lines).toEqual([
      ...accessRules().lines,
      expect.objectContaining({ thing: "group:email/bulk", see: 0 }),
    ])
  })

  test("there is no dead end: a topic can be looked for there, or added on the way", async () => {
    render()
    await click(button("Guide me"))
    await next()
    await click(choice("Money"))
    await next()
    // eido knows nobody in Money.
    expect(has("Add someone")).toBe(false)
    expect(has("Anyone I’ve written to")).toBe(false)
    await click(button("Add a topic"))
    type(field("Name"), "Seedlings")
    await click(all("form button[type=submit]")[0] ?? container)
    expect(asked()).toBe("From whom, and about what?")
    expect(choice("Seedlings").getAttribute("aria-pressed")).toBe("true")
    await click(button("Add a topic"))
    await click(button("Cancel"))
    expect(choice("Seedlings").getAttribute("aria-pressed")).toBe("true")
    await click(choice("Garden (adds Money)"))
    await next()
    expect(sentence()).toContain("money that looks to be about Garden")
    await click(button("Back"))
    await click(button("Back"))
    await click(button("Back"))
    // eido can do nothing in Money, so it is not asked about there.
    await click(choice("eido"))
    await next()
    expect(() => choice("Money")).toThrow()
    await click(button("Back"))
    await click(button("Cancel"))
    expect(document.activeElement?.hasAttribute("data-sentence")).toBe(true)
  })

  test("a new rule starts with whom and what, for the party and area on screen", async () => {
    render(undefined, { start: { thing: "area:email", party: "claude" } })
    await click(button("New rule"))
    expect(asked()).toBe("From whom, and about what?")
    await click(choice("Example Nursery"))
    await next()
    expect(sentence()).toMatch(/^Claude gets .* from Example Nursery/)
    await click(button("Done"))
    await click(confirm())
    // The one in force is still there.
    expect(draft().lines.map(({ thing }) => thing)).toEqual([
      "group:garden",
      "group:email/example-nursery",
    ])
  })
})

describe("stopping", () => {
  const inForce = (rules: GateAccessRules): GateAccessView =>
    accessView({ rules, hash: "c".repeat(64) })
  /** A gate that takes whatever closes. */
  const takes = () =>
    onSave.mockImplementation(({ rules }) =>
      Promise.resolve({ status: "saved", view: inForce(rules) })
    )

  test("one press stops an area, with every rule in it, and says so", async () => {
    takes()
    render(undefined, { start: { thing: "area:email", party: "claude" } })
    await click(button("Stop all email for Claude"))
    expect(onSave).toHaveBeenCalledOnce()
    expect(onSave.mock.lastCall?.[1]).toBe("tap")
    expect(draft().lines).toMatchObject([
      { thing: "group:garden", see: 100 },
      { thing: "group:email/garden", see: 0, act: 0 },
      { thing: "area:email", see: 0, act: 0 },
    ])
    expect(document.activeElement?.textContent).toBe(
      "Claude gets nothing from email now."
    )
    expect(has("Stop all email for Claude")).toBe(false)

    // The way back is a draft, which takes the passkey.
    await click(button("Put back"))
    expect(document.activeElement).toBe(confirm())
    expect(changes()[0]).toBe(
      "Email for Claude: nothing to a short summary; may ask to make changes"
    )
    expect(strength()).toBe("passkey")
    await click(confirm())
    expect(draft()).toEqual(accessRules())
  })

  test("a draft is not sent with it, and stays", async () => {
    takes()
    render(undefined, { start: { thing: "area:email", party: "claude" } })
    key(slider("Main dial"), "End")
    await click(button("Stop all email for Claude"))
    expect(draft().dial).toBe(3)
    expect(slider("Main dial").value).toBe("5")
    expect(node("claude").getAttribute("aria-label")).toBe("Claude, Nothing")
    // Going back puts the whole draft back as it was.
    await click(button("Put back"))
    expect(sentence()).toMatch(/^Claude gets every word of email/)
  })

  test("when it does not go through, nothing is stopped and that is said", async () => {
    onSave.mockResolvedValue({
      status: "failed",
      message: "Not saved. Nothing changed.",
    })
    render(undefined, { start: { thing: "area:email", party: "claude" } })
    await click(button("Stop all email for Claude"))
    expect(document.activeElement?.textContent).toBe(
      "Not saved. Nothing changed."
    )
    expect(sentence()).toMatch(/^Claude gets a short summary of email/)
  })

  test("before the press it says what waits and is dropped by it", async () => {
    const view = {
      ...accessView(),
      waiting: [{ party: "claude", area: "email" as const, count: 3 }],
    }
    render(view, { start: { thing: "area:email", party: "claude" } })
    expect(document.body.textContent).toContain(
      "Stopping it drops 3 changes waiting for you."
    )
    // The same goes for closing it with the dials.
    key(slider("Gets"), "Home")
    expect(changes()).not.toContain(
      "3 changes waiting for you will be dropped."
    )
    key(slider("May change"), "Home")
    expect(changes()).toContain("3 changes waiting for you will be dropped.")
    await click(node("area:docs"))
    expect(
      document.querySelector('[aria-label="Rule"]')?.textContent
    ).not.toMatch(/drop/i)
  })

  test("the gate says how many a narrower closing drops, for exactly those rules", async () => {
    const onDrops = vi.fn(() => Promise.resolve(1))
    const waiting = [{ party: "claude", area: "email" as const, count: 3 }]
    const line: Omit<GateAccessLine, "thing"> = {
      party: "claude",
      hide: [],
      see: 100,
      act: 1,
    }
    render(
      {
        ...accessView({
          rules: accessRules({
            lines: [{ ...line, thing: "group:email/garden" }],
          }),
        }),
        waiting,
      },
      { onDrops, start: { thing: "group:email/garden", party: "claude" } }
    )
    const rule = () =>
      document.querySelector('[aria-label="Rule"]')?.textContent ?? ""
    // Until it answers, no number is guessed.
    expect(rule()).toContain("Stopping it can drop changes waiting for you.")
    await act(() => vi.advanceTimersByTimeAsync(500))
    expect(rule()).toContain("Stopping it drops 1 change waiting for you.")
    expect(onDrops).toHaveBeenCalledOnce()
    // A draft that closes is asked about as it is on screen.
    key(slider("Gets"), "Home")
    key(slider("May change"), "Home")
    await act(() => vi.advanceTimersByTimeAsync(500))
    expect(onDrops).toHaveBeenCalledTimes(2)
    expect(changes()).toContain("1 change waiting for you will be dropped.")
    vi.useRealTimers()
  })

  test.each(["card", "full"] as const)(
    "what a rule under a closed one would drop is said at %s size too, and counted for that rule",
    async (size) => {
      const onDrops = vi.fn<NonNullable<AccessEditorProps["onDrops"]>>(() =>
        Promise.resolve(2)
      )
      const line = { party: "claude", hide: [] }
      render(
        {
          ...accessView({
            rules: accessRules({
              lines: [
                { ...line, thing: "group:docs/garden", see: 0, act: 0 },
                { ...line, thing: "group:garden", see: 100, act: 1 },
              ],
            }),
          }),
          waiting: [{ party: "claude", area: "email", count: 3 }],
        },
        {
          size,
          onDrops,
          start: { thing: "group:docs/garden", party: "claude" },
        }
      )
      const rule = () =>
        document.querySelector('[aria-label="Rule"]')?.textContent ?? ""
      expect(has("Stop that too")).toBe(true)
      expect(rule()).toContain("Stopping it can drop changes waiting for you.")
      await act(() => vi.advanceTimersByTimeAsync(500))
      expect(rule()).toContain("Stopping it drops 2 changes waiting for you.")
      expect(onDrops.mock.lastCall?.[0].rules.lines).toEqual([
        expect.objectContaining({ thing: "group:docs/garden", see: 0 }),
        expect.objectContaining({ thing: "group:garden", see: 0, act: 0 }),
      ])
    }
  )

  test("nothing is asked where nothing waits", async () => {
    const onDrops = vi.fn(() => Promise.resolve(1))
    render({ ...accessView(), waiting: [] }, { onDrops })
    key(slider("Gets"), "Home")
    await act(() => vi.advanceTimersByTimeAsync(500))
    expect(onDrops).not.toHaveBeenCalled()
  })

  test("a rule closed before this page was opened can still be put back", async () => {
    const signed = accessRules()
    const rules = stopArea(signed, { party: "claude", area: "email" })
    render(
      { ...accessView({ rules }), signed },
      { start: { thing: "area:email", party: "claude" } }
    )
    await click(button("Put back"))
    expect(changes().join(" ")).toContain("Email")
    expect(document.activeElement?.hasAttribute("data-next")).toBe(true)
    expect(has("Put back")).toBe(false)
    await click(button(/^Allow with/))
    expect(draft()).toEqual(signed)
    expect(onSave.mock.lastCall?.[1]).toBe("passkey")
    act(() => root.unmount())
    root = createRoot(container)
    render(
      { ...accessView({ rules }), signed },
      { start: { thing: "area:docs", party: "claude" } }
    )
    expect(has("Put back")).toBe(false)
  })

  test("closing one rule says what is still given, and closes that too", async () => {
    takes()
    const line = { party: "claude", hide: [], see: 100 }
    render(
      accessView({
        rules: accessRules({
          lines: [
            { ...line, thing: "group:docs/garden" },
            { ...line, thing: "group:garden" },
          ],
        }),
      }),
      { start: { thing: "group:docs/garden", party: "claude" } }
    )
    await click(button("Stop everything about Garden in documents for Claude"))
    expect(document.activeElement?.textContent).toBe(
      "Claude gets nothing about Garden in documents now."
    )
    expect(
      document.querySelector('[aria-label="Rule"]')?.textContent
    ).toContain("Claude still gets every word about Garden in email.")
    await click(button("Stop that too"))
    expect(draft().lines.map(({ see }) => see)).toEqual([0, 0])
    expect(has("Stop that too")).toBe(false)
  })

  test("an area at nothing whose own rules still give is stopped as a whole", async () => {
    takes()
    render(
      accessView({
        rules: accessRules({
          lines: [
            ...accessRules().lines,
            { party: "claude", thing: "area:email", see: 0, hide: [], act: 0 },
          ],
        }),
      }),
      { start: { thing: "area:email", party: "claude" } }
    )
    expect(
      document.querySelector('[aria-label="Rule"]')?.textContent
    ).toContain("Claude still gets every word about Garden in email.")
    await click(button("Stop all email for Claude"))
    expect(draft().lines).toContainEqual(
      expect.objectContaining({ thing: "group:email/garden", see: 0 })
    )
  })

  test("to-do changes that still run from before end with to-dos", async () => {
    takes()
    render(
      accessView({
        rules: accessRules({
          lines: [
            { party: "claude", thing: "area:todos", see: 0, hide: [], act: 0 },
          ],
        }),
        chosen: false,
        carried: [{ kind: "things.update_todo", act: 2 }],
      }),
      { start: { thing: "area:todos", party: "claude" } }
    )
    await click(button("Stop all to-dos for Claude"))
    expect(draft().linesOnly).toBe(true)
    // Those have ended for good, so there is nothing to put back.
    expect(has("Put back")).toBe(false)
  })

  test("a rule that is not in force yet is closed in the draft alone", async () => {
    render(undefined, { start: { thing: "area:email", party: "claude" } })
    await click(button("Add"))
    await click(choice("Person"))
    type(field("Name"), "Kai Mercer")
    type(field("Email addresses, domains or phone numbers"), "kai@example.com")
    await click(all("form button[type=submit]")[0] ?? container)
    await click(button("Stop everything from Kai Mercer for Claude"))
    expect(onSave).not.toHaveBeenCalled()
    expect(changes()).toEqual([
      "Kai Mercer in email for Claude: a short summary to nothing; may change nothingkai@example.com",
      "Kai Mercer in texts for Claude: who, when and the gist to nothingkai@example.com",
      "Kai Mercer: newStands for: kai@example.com",
    ])
    await click(button("Cancel rule"))
    expect(changes()).toEqual([
      "Nothing changes for anyone.",
      "Kai Mercer: newStands for: kai@example.com",
    ])
  })

  test("eido reads what the owner connected, so its changes are what stops", async () => {
    takes()
    render(undefined, { start: { thing: "area:email", party: "eido" } })
    await click(button("Stop eido changing email"))
    expect(draft().lines.at(-1)).toEqual({
      party: "eido",
      thing: "area:email",
      act: 0,
    })
    expect(document.activeElement?.textContent).toBe(
      "eido changes nothing in email now."
    )
  })
})

test("it works inside a dialog, and Escape in the list does not close the dialog", async () => {
  const onOpenChange = vi.fn()
  await act(async () => {
    root.render(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>Who gets what</DialogTitle>
          <AccessEditor
            view={accessView()}
            start={{ thing: "area:docs", party: "claude" }}
            onSave={onSave}
            onDecline={onDecline}
            onTry={onTry}
            onSwitchedOn={onSwitchedOn}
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
  type(find, "garden")
  key(find, "Escape")
  expect(onOpenChange).not.toHaveBeenCalled()
  key(slider("Gets"), "End")
  await click(confirm())
  expect(onSave.mock.lastCall?.[1]).toBe("passkey")
})

/** A small fixed sequence of numbers from 0 to 1 (mulberry32), the same on every run. */
function numbers(seed: number) {
  let state = seed
  return () => {
    state = (state + 0x6d_2b_79_f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

// Each press draws the whole editor again, which may take long on a busy machine.
const MANY_PRESSES_MS = 30_000
describe("invariant: opening takes the passkey, and closing never does", () => {
  // Many short runs: once one has opened something, whatever it does next needs the passkey.
  const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
  test.each(SEEDS)(
    "whatever is pressed, run %i",
    async (seed) => {
      const next = numbers(seed * 7919)
      const pick = <T,>(from: readonly T[]): T => {
        const one = from[Math.floor(next() * from.length)]
        if (one === undefined) throw new Error("nothing to pick from")
        return one
      }
      const saved = accessRules({
        edition: pick([1, 2]),
        dial: pick([0, 1, 2, 3, 4, 5]),
        lines: [
          ...accessRules().lines,
          {
            party: "openai",
            thing: "area:email",
            see: 45,
            hide: ["numbers"],
            ...pick([
              {},
              { when: "first" as const },
              { when: "only" as const },
            ]),
          },
        ],
      })
      render(accessView({ rules: saved }))
      const KEYS = ["Home", "End", "ArrowLeft", "ArrowRight", "PageUp"]
      for (let step = 0; step < 12; step += 1) {
        const what = pick(["node", "slider", "blank", "blank", "press"])
        if (what === "node") {
          // Another rule on screen, and the draft as it was.
          await click(pick(all("[data-node]")))
          continue
        }
        if (what === "slider")
          key(pick(all('input[type="range"]:not(:disabled)')), pick(KEYS))
        else if (what === "blank") {
          const blanks = all("[data-blank]")
          await openBlank(pick(blanks).getAttribute("data-blank") ?? "")
          const free = options().filter(
            (one) =>
              one.getAttribute("aria-disabled") !== "true" &&
              !one.textContent.startsWith("Add ")
          )
          if (free.length > 0) await choose(pick(free))
        } else {
          const free = all<HTMLButtonElement>("button").filter(
            (one) =>
              !one.disabled &&
              /^(Account numbers|Amounts|Names|Sensitive subjects|Reset .*|Close access|Undo|Money|Texts|Remove .*|Only when my Mac.*|Before my Mac.*|In place of my Mac.*)$/.test(
                one.getAttribute("aria-label") ?? one.textContent
              )
          )
          if (free.length > 0) await click(pick(free))
        }
        if (bar()?.querySelector("[data-strength]") == null) continue
        const label = confirm().textContent
        const said = strength()
        await click(confirm())
        expect(accessRulesProblem(draft())).toBeUndefined()
        const opens = opensAccess(
          [saved],
          [draft()],
          ACCESS_PARTIES.map((party) => party.id)
        )
        expect(said, JSON.stringify(draft())).toBe(opens ? "passkey" : "tap")
        expect(label.endsWith(" with passkey")).toBe(opens)
        expect(onSave.mock.lastCall?.[1]).toBe(said)
      }
    },
    MANY_PRESSES_MS
  )
})
