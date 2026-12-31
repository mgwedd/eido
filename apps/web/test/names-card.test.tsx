// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  validateGateAccessValue,
  validateGateStandInsRequest,
  type GateAccessView,
} from "@eido/schemas"
import NamesCard from "../components/names/names-card"
import {
  OpenThingProvider,
  UnsavedWorkProvider,
  type Open,
} from "../components/things/context"
import type { HiddenPerson } from "../lib/names/api"
import { FakeCredential, stubPasskey } from "./admin-webauthn"
import { ACCESS_HASH, accessRules, accessView, ROWAN } from "./fixtures/access"
import {
  AVERY,
  DANA,
  DRAWN_DANA,
  SHOWN_MARINA,
  standIns,
  TEO,
} from "./fixtures/names"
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

let container: HTMLElement
let root: Root
const open = vi.fn<Open>()
beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  open.mockClear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
async function show(find?: string, size: "card" | "full" = "full") {
  act(() =>
    root.render(
      <OpenThingProvider value={open}>
        <NamesCard params={find === undefined ? {} : { find }} size={size} />
      </OpenThingProvider>
    )
  )
  await settle()
}

const buttons = () => [...container.querySelectorAll("button")]
const named = (name: string) =>
  buttons().find(
    (one) => (one.getAttribute("aria-label") ?? one.textContent) === name
  )
function button(name: string): HTMLButtonElement {
  const found = named(name)
  if (found === undefined) throw new Error(`no button ${name}`)
  return found
}
/** As a keyboard does it: the button has the focus. Then what it started is waited for. */
async function press(name: string) {
  act(() => {
    button(name).focus()
    button(name).click()
  })
  await settle()
  await waitUntil(
    () => container.querySelector("[aria-busy=true]") === null,
    `${name} never ended`
  )
}
function field(label: string): HTMLInputElement {
  const id = [...container.querySelectorAll("label")].find(
    (one) => one.textContent === label
  )?.htmlFor
  const found =
    id === undefined
      ? container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)
      : document.getElementById(id)
  if (!(found instanceof HTMLInputElement)) throw new Error(`no field ${label}`)
  return found
}
function type(label: string, value: string) {
  act(() => {
    const input = field(label)
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set?.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
const SEARCH = "Find a stand-in, a name or an address"
async function search(value: string) {
  type(SEARCH, value)
  act(() => {
    container
      .querySelector("[role=search]")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
  })
  await settle()
}
const rows = (list: string) =>
  [...container.querySelectorAll(`ul[aria-label="${list}"] > li`)].map(
    (row) => row.textContent
  )
const alert = () => container.querySelector("[role=alert]")?.textContent
const focused = () => document.activeElement?.textContent
const text = () => container.textContent

const EMAIL = "Email address, phone number or domain"
const SIGN = "Always show with passkey"

/** A gate that keeps what it is sent, as the real one does. */
function gate(
  start: Partial<GateAccessView> = {},
  people: HiddenPerson[] = [DANA, AVERY, TEO],
  over: Parameters<typeof stubOwnerGate>[0] = {}
): GateCall[] {
  let view = accessView(start)
  let hidden = people
  const put = (sent: unknown) => {
    const value = validateGateAccessValue(sent)
    if (!value.ok) throw new Error("not a value")
    view = accessView({ rules: value.value.rules, hash: "c".repeat(64) })
    return json(200, view)
  }
  return stubOwnerGate({
    "/access": () => json(200, view),
    "/access/prepare": ({ body }) => {
      const { settings, ...prepared } = preparedSettings("access-rules", body)
      return json(200, { ...prepared, value: settings })
    },
    "/access/complete": ({ body }) => put((body as { value: unknown }).value),
    "/access/close": ({ body }) => put(body),
    "/stand-ins/find": ({ body }) => {
      const asked = validateGateStandInsRequest(body)
      if (!asked.ok) throw new Error("not a request")
      const { find } = asked.value
      return json(
        200,
        standIns(
          hidden.filter((one) =>
            find === undefined
              ? true
              : JSON.stringify(one).toLowerCase().includes(find.toLowerCase())
          )
        )
      )
    },
    "/stand-ins/reset": () => {
      hidden = []
      return json(200, standIns([]))
    },
    ...over,
  })
}
const passkey = () => stubPasskey(() => Promise.resolve(new FakeCredential()))
const sentTo = (calls: readonly GateCall[], path: string) =>
  calls.filter((call) => call.path === path).map((call) => call.body)

test("each list says who, and by what", async () => {
  gate({ rules: accessRules({ groups: [ROWAN, SHOWN_MARINA] }) })
  await show()
  expect(rows("Always shown")).toEqual([
    "Blue Heron Marinablueheron.exampleHide again",
  ])
  expect(rows("Stand-ins")).toEqual([
    "Dana Whitlockdana@yard.exampleClaude knows them as [Person KQR21]Always show",
    "+15550100123Claude knows them as [Person KQR13]Always show",
    // With no address there is nothing to know them by, so nothing to press.
    "Teo MarshClaude knows them as [Person KQR37]",
  ])
})

describe("looking someone up", () => {
  test("asks the gate for what was typed, and for the newest when it is emptied", async () => {
    const calls = gate()
    await show()
    await search(" [Person KQR21] ")
    expect(rows("Stand-ins")).toHaveLength(1)
    await search("nobody")
    expect(text()).toContain("Nobody found for “nobody”.")
    type(SEARCH, "")
    await settle()
    expect(rows("Stand-ins")).toHaveLength(3)
    expect(sentTo(calls, "/stand-ins/find")).toEqual([
      {},
      { find: "[Person KQR21]" },
      { find: "nobody" },
      {},
    ])
  })

  test("a link opens on one stand-in, and another link on another", async () => {
    gate()
    await show("KQR21")
    expect(field(SEARCH).value).toBe("KQR21")
    expect(rows("Stand-ins")).toHaveLength(1)
    await show("Teo")
    expect(rows("Stand-ins")).toEqual([
      "Teo MarshClaude knows them as [Person KQR37]",
    ])
  })

  test("a search that fails never shows the people of the one before", async () => {
    let fail = false
    gate({}, [DANA], {
      "/stand-ins/find": () =>
        fail ? json(500, {}) : json(200, standIns([DANA])),
    })
    await show()
    fail = true
    type(SEARCH, "Avery")
    act(() => {
      container
        .querySelector("[role=search]")
        ?.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true })
        )
    })
    // Before the answer is there, too.
    expect(rows("Stand-ins")).toEqual([])
    await settle()
    expect(rows("Stand-ins")).toEqual([])
    expect(alert()).toBe("The stand-ins could not be read.")
    fail = false
    await press("Retry")
    expect(rows("Stand-ins")).toHaveLength(1)
  })
})

test("someone eido has no name or address for is said so, with nothing to press", async () => {
  gate({}, [{ party: "claude", standIn: "[Person KQR26]" }])
  await show()
  expect(rows("Stand-ins")).toEqual([
    "No name to showClaude knows them as [Person KQR26]",
  ])
})

describe("showing a name", () => {
  test("a mail provider's whole domain is refused before anything is sent", async () => {
    const calls = gate()
    await show()
    await press("Add someone")
    type("Name", "Kai Moss")
    type(EMAIL, "gmail.com")
    await press(SIGN)
    expect(text()).toContain(
      "Anyone can have an address at gmail.com. Add their own address instead."
    )
    expect(sentTo(calls, "/access/prepare")).toEqual([])
  })

  test("a name being typed is unsaved work until it is signed or dropped", async () => {
    passkey()
    gate()
    const unsaved = new Set<object>()
    await act(async () => {
      root.render(
        <UnsavedWorkProvider
          value={(work, on) => {
            if (on) unsaved.add(work)
            else unsaved.delete(work)
          }}
        >
          <NamesCard params={{}} size="full" />
        </UnsavedWorkProvider>
      )
      await Promise.resolve()
    })
    await settle()
    await press("Always show Dana Whitlock")
    expect(unsaved.size).toBe(0)
    type("Name", "Dana W")
    expect(unsaved.size).toBe(1)
    await press("Cancel")
    expect(unsaved.size).toBe(0)
  })

  test("with no answer to the signature, the owner can look later what came of it", async () => {
    passkey()
    let away = false
    const gone = () => {
      throw new TypeError("network")
    }
    let kept = accessView({ rules: accessRules({ groups: [ROWAN] }) })
    gate({}, [], {
      "/access": () => (away ? gone() : json(200, kept)),
      "/access/complete": ({ body }) => {
        const { rules } = (body as { value: Pick<GateAccessView, "rules"> })
          .value
        kept = accessView({ rules, hash: "c".repeat(64) })
        away = true
        return gone()
      },
    })
    await show()
    await press("Add someone")
    type("Name", "Dana Whitlock")
    type(EMAIL, "dana@yard.example")
    await press(SIGN)
    const unsure = "No answer from your Mac. This may or may not be in force."
    expect(alert()).toBe(unsure)
    await press("Check")
    expect(alert()).toBe(unsure)
    expect(rows("Always shown")).toEqual([])
    away = false
    await press("Check")
    expect(focused()).toBe("Dana Whitlock always shows now.")
    expect(rows("Always shown")).toHaveLength(1)
  })

  test("invariant: adding someone signs the rules in force and that one name, with the passkey", async () => {
    const get = passkey()
    const calls = gate({ rules: accessRules({ groups: [ROWAN] }) })
    await show()
    await press("Add someone")
    expect(focused()).toBe("Add someone")
    type("Name", "Dana Whitlock")
    type(EMAIL, "Dana@yard.example")
    expect(text()).toContain(
      "Claude will always see this name, also where people are hidden."
    )
    expect(button(SIGN).dataset["strength"]).toBe("passkey")
    await press(SIGN)
    const [value] = sentTo(calls, "/access/prepare")
    expect(value).toEqual({
      replaces: ACCESS_HASH,
      rules: accessRules({
        groups: [
          ROWAN,
          {
            id: "shown-dana-whitlock",
            kind: "person",
            name: "Dana Whitlock",
            match: ["dana@yard.example"],
            about: "",
            areas: [],
            showName: true,
          },
        ],
      }),
    })
    expect(get).toHaveBeenCalledOnce()
    expect(sentTo(calls, "/access/close")).toEqual([])
    expect(rows("Always shown")).toEqual([
      "Dana Whitlockdana@yard.exampleHide again",
    ])
    // The form went, so the focus is on what came of it.
    expect(focused()).toBe("Dana Whitlock always shows now.")
    // And the person is no longer offered in the other list.
    expect(rows("Stand-ins")[0]).toMatch(/Always shown$/)
  })

  test("what a company's name opens is said before it is signed", async () => {
    gate()
    await show()
    await press("Add someone")
    type(EMAIL, "blueheron.example")
    expect(text()).toContain(
      "Claude will always see this company’s name. People who write from it stay hidden."
    )
  })

  test("one the rules have is flagged there, with all it is matched by in view", async () => {
    passkey()
    const calls = gate({ rules: accessRules({ groups: [DRAWN_DANA] }) })
    await show()
    await press("Always show Dana Whitlock")
    expect(text()).toContain(
      "In your access rules as Dana W, with dana@yard.example, +15550100777. Claude will see the name for all of these."
    )
    await press(SIGN)
    const [value] = sentTo(calls, "/access/prepare")
    expect(value).toMatchObject({
      rules: { groups: [{ ...DRAWN_DANA, showName: true }] },
    })
  })

  test("a hidden person is added from their row, under a name the owner can put right", async () => {
    passkey()
    const calls = gate()
    await show()
    await press("Always show +15550100123")
    // Only the name can change: the address is the row's.
    expect(() => field(EMAIL)).toThrow()
    await press(SIGN)
    expect(alert()).toBe("Give it a name.")
    type("Name", "Avery Quinn")
    await press(SIGN)
    const [value] = sentTo(calls, "/access/prepare") as {
      rules: { groups: unknown[] }
    }[]
    expect(value?.rules.groups.at(-1)).toMatchObject({
      kind: "person",
      name: "Avery Quinn",
      match: ["+15550100123"],
      showName: true,
    })
    expect(focused()).toBe("Avery Quinn always shows now.")
  })

  test("a name that hides a character is marked before it is signed", async () => {
    gate({}, [{ ...DANA, name: "Dana\u200b Whitlock" }])
    await show()
    await press(`Always show Dana\u200b Whitlock`)
    expect(text()).toContain("Holds characters you cannot see")
  })

  test("what is wrong is said at its field, and nothing is sent", async () => {
    const calls = gate()
    await show()
    await press("Add someone")
    type("Name", "Dana")
    type(EMAIL, "yard")
    await press(SIGN)
    const input = field(EMAIL)
    expect(input.getAttribute("aria-invalid")).toBe("true")
    expect(
      document.getElementById(input.getAttribute("aria-describedby") ?? "")
        ?.textContent
    ).toBe("“yard” is not an email address, a domain or a phone number.")
    expect(sentTo(calls, "/access/prepare")).toEqual([])
  })

  test("a cancelled passkey changes nothing and keeps what was typed", async () => {
    stubPasskey(() => Promise.reject(new DOMException("no", "NotAllowedError")))
    const calls = gate()
    await show()
    await press("Add someone")
    type("Name", "Dana Whitlock")
    type(EMAIL, "dana@yard.example")
    await press(SIGN)
    expect(text()).toContain("Cancelled. Nothing changed.")
    expect(field(EMAIL).value).toBe("dana@yard.example")
    expect(focused()).toBe("Cancelled. Nothing changed.")
    expect(sentTo(calls, "/access/complete")).toEqual([])
    await press("Cancel")
    expect(text()).not.toContain("Cancelled.")
    expect(named("Add someone")).toBeDefined()
  })

  test("the gate's own reason for refusing is shown", async () => {
    gate({}, [], {
      "/access/prepare": json(400, {
        code: "invalid_request",
        message: "the name is too long",
      }),
    })
    await show()
    await press("Add someone")
    type("Name", "Dana Whitlock")
    type(EMAIL, "dana@yard.example")
    await press(SIGN)
    expect(alert()).toBe("Not saved: the name is too long.")
  })

  test("a session that ended keeps the form, with a way to sign in", async () => {
    gate({}, [], { "/access/prepare": json(401, {}) })
    await show()
    await press("Add someone")
    type("Name", "Dana Whitlock")
    type(EMAIL, "dana@yard.example")
    await press(SIGN)
    expect(alert()).toBe("Your session ended. Nothing changed.")
    expect(container.querySelector("a")?.textContent).toBe("Sign in")
    expect(field("Name").value).toBe("Dana Whitlock")
  })

  test("rules changed elsewhere show, and nothing is signed over them", async () => {
    const now = accessView({
      rules: accessRules({ groups: [SHOWN_MARINA] }),
      hash: "d".repeat(64),
    })
    const get = passkey()
    let changed = false
    const calls = gate({}, [], {
      "/access": () => json(200, changed ? now : accessView()),
      "/access/prepare": () => {
        changed = true
        return json(409, { code: "stale", message: "changed" })
      },
    })
    await show()
    await press("Add someone")
    type("Name", "Dana Whitlock")
    type(EMAIL, "dana@yard.example")
    await press(SIGN)
    expect(alert()).toBe(
      "Your access rules changed somewhere else, so nothing was saved. This is how they are now."
    )
    expect(rows("Always shown")).toHaveLength(1)
    expect(get).not.toHaveBeenCalled()
    // Trying again signs over the rules as they are now.
    await press(SIGN)
    expect(sentTo(calls, "/access/prepare").at(-1)).toMatchObject({
      replaces: "d".repeat(64),
      rules: { groups: [SHOWN_MARINA, { name: "Dana Whitlock" }] },
    })
  })

  test("rules nobody chose yet are signed too, and what that ends is said", async () => {
    gate({
      chosen: false,
      carried: [{ kind: "things.todo.create", act: 2 }],
    })
    await show()
    expect(text()).not.toContain("as you set before")
    await press("Add someone")
    expect(text()).toContain(
      "This also signs the access rules you have now, as they are."
    )
    expect(text()).toContain(
      "Claude still does these without asking, as you set before"
    )
    expect(text()).toContain(
      "This goes on until you end it or sign rules here."
    )
    await press("Ask me every time")
    expect(focused()).toBe("Done. It took effect at once.")
    expect(text()).not.toContain("as you set before")
    // The form is still there to be signed.
    expect(named(SIGN)).toBeDefined()
  })

  test("rules that could not be checked are not added to", async () => {
    gate({ verified: false })
    await show()
    expect(named("Add someone")).toBeUndefined()
    expect(named("Always show Dana Whitlock")).toBeUndefined()
    // Who stands behind a stand-in can still be looked up.
    expect(rows("Stand-ins")).toHaveLength(3)
    await press("Who gets what")
    expect(open).toHaveBeenCalledWith("access", undefined, { full: true })
  })
})

describe("hiding a name again", () => {
  const have = { rules: accessRules({ groups: [ROWAN, SHOWN_MARINA] }) }

  test("invariant: is one tap, never the passkey, and only takes that name off", async () => {
    const get = passkey()
    const calls = gate(have)
    await show()
    expect(button("Hide again: Blue Heron Marina").dataset["strength"]).toBe(
      "tap"
    )
    await press("Hide again: Blue Heron Marina")
    expect(sentTo(calls, "/access/close")).toEqual([
      { replaces: ACCESS_HASH, rules: accessRules({ groups: [ROWAN] }) },
    ])
    expect(sentTo(calls, "/access/prepare")).toEqual([])
    expect(get).not.toHaveBeenCalled()
    expect(rows("Always shown")).toEqual([])
    // The row went with its button, so the focus is on what came of it.
    expect(focused()).toBe("Blue Heron Marina is hidden again.")
  })

  test("a failure leaves the row, with the focus on what was said", async () => {
    const answers = {
      "/access/close": json(500, {
        code: "unavailable",
        message: "the vault did not answer",
      }),
    }
    gate(have, [], answers)
    await show()
    await press("Hide again: Blue Heron Marina")
    expect(alert()).toBe("Not saved. Nothing changed.")
    expect(focused()).toBe(alert())
    expect(named("Hide again: Blue Heron Marina")).toBeDefined()
  })

  test("a gate that wants the passkey after all gets it on the next press", async () => {
    const get = passkey()
    const calls = gate(have, [], {
      "/access/close": json(409, {
        code: "opens_access",
        message: "this opens something",
      }),
    })
    await show()
    await press("Hide again: Blue Heron Marina")
    expect(alert()).toBe(
      "This opens something after all, so it needs your passkey. Nothing changed."
    )
    expect(button("Hide again: Blue Heron Marina").textContent).toBe(
      "Hide again with passkey"
    )
    await press("Hide again: Blue Heron Marina")
    expect(get).toHaveBeenCalledOnce()
    expect(sentTo(calls, "/access/complete")).toHaveLength(1)
    expect(rows("Always shown")).toEqual([])
  })
})

test("cancelling a form gives the focus back to what opened it", async () => {
  gate({}, [DANA])
  await show()
  for (const opener of ["Add someone", "Always show Dana Whitlock"]) {
    await press(opener)
    expect(named(opener)).toBeUndefined()
    await press("Cancel")
    expect(document.activeElement).toBe(button(opener))
  }
})

describe("starting over", () => {
  test("invariant: takes two presses, and the first sends nothing", async () => {
    const calls = gate()
    await show()
    expect(text()).toContain(
      "Starting over gives everyone hidden a new stand-in. Claude can't use the old ones after that."
    )
    await press("Start over")
    expect(focused()).toBe("Cancel")
    await press("Cancel")
    expect(focused()).toBe("Start over")
    expect(sentTo(calls, "/stand-ins/reset")).toEqual([])

    await search("Dana")
    await press("Start over")
    await press("Yes, start over")
    expect(sentTo(calls, "/stand-ins/reset")).toHaveLength(1)
    expect(focused()).toBe("Done. The earlier ones are refused.")
    // What was looked for is gone with them.
    expect(field(SEARCH).value).toBe("")
    expect(text()).toContain("Nobody has one yet.")
  })

  test("works while the keychain is locked", async () => {
    const locked = json(200, standIns([], { readable: false }))
    const calls = gate({}, [], {
      "/stand-ins/find": locked,
      "/stand-ins/reset": locked,
    })
    await show()
    expect(container.querySelector("[role=search]")).toBeNull()
    await press("Start over")
    await press("Yes, start over")
    expect(sentTo(calls, "/stand-ins/reset")).toHaveLength(1)
    expect(text()).toContain("Done. The earlier ones are refused.")
    expect(alert()).toContain("keychain on your Mac is locked")
    expect(alert()).toContain("If that doesn't help, start over below.")
  })

  test.each([
    [json(500, {}), "Not done. Try again."],
    [json(401, {}), "Your session ended. Nothing changed."],
    [
      undefined,
      "No answer from your Mac, so this may not have happened. Try again.",
    ],
  ])("says when it did not come through (%#)", async (answer, said) => {
    const answers: Parameters<typeof stubOwnerGate>[0] =
      answer === undefined
        ? {
            "/stand-ins/reset": () => {
              throw new TypeError("network")
            },
          }
        : { "/stand-ins/reset": answer }
    gate({}, [DANA], answers)
    await show()
    await press("Start over")
    await press("Yes, start over")
    expect(alert()).toBe(said)
    expect(named("Yes, start over")).toBeDefined()
    expect(rows("Stand-ins")).toHaveLength(1)
  })
})

describe("in the chat", () => {
  const many = Array.from({ length: 8 }, (_, n) => ({
    ...DANA,
    standIn: `[Person KQR${String(n + 40)}]`,
    address: `p${String(n)}@yard.example`,
  }))
  const groups = many.map(({ address }, n) => ({
    ...SHOWN_MARINA,
    id: `g${String(n)}`,
    match: [address],
  }))

  test("the card shows five of each, and the rest at full size", async () => {
    gate({ rules: accessRules({ groups }) }, many)
    await show(undefined, "card")
    expect(rows("Always shown")).toHaveLength(5)
    expect(rows("Stand-ins")).toHaveLength(5)
    await press("3 more always shown")
    await press("3 more")
    expect(open.mock.calls).toEqual([
      ["names", {}, { full: true }],
      ["names", {}, { full: true }],
    ])
    await show()
    expect(rows("Always shown")).toHaveLength(8)
    expect(rows("Stand-ins")).toHaveLength(8)
  })

  test("the rest of what was looked for opens at full size", async () => {
    gate({}, many)
    await show(undefined, "card")
    await search("Dana")
    await press("3 more")
    expect(open).toHaveBeenLastCalledWith(
      "names",
      { find: "Dana" },
      { full: true }
    )
  })

  test("a list the gate cut short says so", async () => {
    gate({}, [], {
      "/stand-ins/find": json(200, standIns(many, { more: true })),
    })
    await show(undefined, "card")
    expect(named("Over 3 more")).toBeDefined()
    await show()
    expect(text()).toContain("There are more. Search to find someone.")
  })
})

test("the card and its full size say the same after a change in one", async () => {
  gate({ rules: accessRules({ groups: [SHOWN_MARINA] }) }, [DANA])
  act(() =>
    root.render(
      <>
        <NamesCard params={{}} size="card" />
        <NamesCard params={{}} size="full" />
      </>
    )
  )
  await settle()
  expect(rows("Always shown")).toHaveLength(2)
  await press("Hide again: Blue Heron Marina")
  await settle()
  expect(rows("Always shown")).toEqual([])
  expect(rows("Stand-ins")).toHaveLength(2)
  await press("Start over")
  await press("Yes, start over")
  await settle()
  expect(rows("Stand-ins")).toEqual([])
})

test("coming back reads both again, and a read that fails leaves the rows and the form", async () => {
  let down = false
  gate({ rules: accessRules({ groups: [SHOWN_MARINA] }) }, [DANA])
  const answer = vi.mocked(fetch).getMockImplementation()
  vi.stubGlobal(
    "fetch",
    vi.fn((...args: Parameters<typeof fetch>) =>
      down ? Promise.reject(new TypeError("network")) : answer?.(...args)
    )
  )
  await show()
  await press("Always show Dana Whitlock")
  type("Name", "Dana W")
  let later = Date.now()
  const back = async () => {
    later += 60_000
    vi.spyOn(Date, "now").mockReturnValue(later)
    act(() => {
      window.dispatchEvent(new Event("focus"))
    })
    await settle()
    vi.mocked(Date.now).mockRestore()
  }
  const reads = () => vi.mocked(fetch).mock.calls.length
  const before = reads()
  down = true
  await back()
  expect(reads()).toBe(before + 2)
  expect(rows("Always shown")).toHaveLength(1)
  expect(rows("Stand-ins")).toHaveLength(1)
  expect(field("Name").value).toBe("Dana W")
  expect(alert()).toBeUndefined()
})

test("a read from before a change never brings back what the change took off", async () => {
  gate({ rules: accessRules({ groups: [SHOWN_MARINA] }) }, [DANA])
  const answer = vi.mocked(fetch).getMockImplementation()
  let hold = false
  let arrive: (response: Response) => void = () => undefined
  vi.stubGlobal(
    "fetch",
    vi.fn((...args: Parameters<typeof fetch>) =>
      hold && args[0] === "/api/gate/access"
        ? new Promise<Response>((resolve) => {
            arrive = resolve
          })
        : answer?.(...args)
    )
  )
  await show()
  hold = true
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000)
  act(() => {
    window.dispatchEvent(new Event("focus"))
  })
  await settle()
  await press("Hide again: Blue Heron Marina")
  expect(rows("Always shown")).toEqual([])
  arrive(
    json(200, accessView({ rules: accessRules({ groups: [SHOWN_MARINA] }) }))
  )
  await settle()
  expect(rows("Always shown")).toEqual([])
})
