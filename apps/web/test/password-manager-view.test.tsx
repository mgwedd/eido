// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { GatePassView } from "@eido/schemas"
import { PasswordManagerView } from "../components/password-manager-view"
import { onConnectionsChanged } from "../lib/connections"
import { FakeCredential, stubPasskey } from "./admin-webauthn"
import {
  json,
  preparedSettings,
  sentPart,
  settingHash,
  stubOwnerGate,
  type GateCall,
} from "./owner-gate"
import { OP_TOKEN, passCommands } from "./pass-commands"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const READY = passCommands("ready")
const TOKEN = "pst_synthetic::key-0123456789"
const EMPTY: GatePassView = {
  commands: passCommands("not_set_up", { proton_pass: "ready" }),
  tokenSet: false,
  verified: true,
  settings: { token: "keep", keys: [] },
}
const WITH_TOKEN: GatePassView = {
  ...EMPTY,
  tokenSet: true,
  settings: { token: "set", tokenExpiresOn: "2099-01-01", keys: [] },
}
const LUMO = {
  vendor: "lumo" as const,
  shareId: "share-1",
  itemId: "item-1",
  field: "password",
  title: "Lumo API",
}
const ITEMS = {
  items: [
    {
      shareId: "share-1",
      itemId: "item-1",
      vault: "eido",
      title: "Lumo API",
      field: "password",
    },
  ],
}

let container: HTMLElement
let root: Root

beforeEach(() => {
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
  vi.unstubAllGlobals()
})

/** Waits until nothing the page started is still under way, however slow the machine is. */
async function settle() {
  await vi.waitFor(
    async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(container.textContent).not.toMatch(
        /Signing…|Removing…|Saving…|Asking your password manager…|Loading the password manager…/
      )
    },
    { timeout: 4000, interval: 5 }
  )
}

/** Renders the page against a gate that shows `view` and saves what is signed. */
async function open(
  view: GatePassView,
  answers: Parameters<typeof stubOwnerGate>[0] = {}
): Promise<GateCall[]> {
  stubPasskey(() => Promise.resolve(new FakeCredential()))
  const calls = stubOwnerGate({
    "/pass": json(200, view),
    "/pass/prepare": (call) =>
      json(
        200,
        preparedSettings("proton-pass", sentPart(call.body, "settings"))
      ),
    "/pass/complete": json(200, { saved: true }),
    "/control/narrow": json(200, {}),
    ...answers,
  })
  act(() => {
    root.render(<PasswordManagerView />)
  })
  await settle()
  return calls
}

const text = () => container.textContent ?? ""
const button = (name: string) => {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) =>
      (candidate.getAttribute("aria-label") ?? candidate.textContent) === name
  )
  if (found === undefined) throw new Error(`no button named ${name}`)
  return found
}
async function press(name: string) {
  act(() => {
    button(name).click()
  })
  await settle()
}
function type(input: Element | null, value: string) {
  if (
    !(input instanceof HTMLInputElement) &&
    !(input instanceof HTMLSelectElement)
  )
    throw new Error("no such field")
  const proto =
    input instanceof HTMLInputElement
      ? HTMLInputElement.prototype
      : HTMLSelectElement.prototype
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value)
    input.dispatchEvent(
      new Event(input instanceof HTMLInputElement ? "input" : "change", {
        bubbles: true,
      })
    )
  })
}
const manager = () => container.querySelector("select")
const tokenField = () =>
  container.querySelector<HTMLInputElement>("input[type=password]")
const sent = (calls: GateCall[], path: string) =>
  calls.filter((call) => call.path === path).map((call) => call.body)

describe("the access token", () => {
  test("is signed with its date, sent once and cleared from the field", async () => {
    const changed = vi.fn()
    const stop = onConnectionsChanged(changed)
    const calls = await open(EMPTY)
    expect(text()).toContain("None")
    type(tokenField(), `PROTON_PASS_PERSONAL_ACCESS_TOKEN=${TOKEN}`)
    type(container.querySelector("input[type=date]"), "2027-03-01")
    await press("Save token with passkey")
    const settings = {
      manager: "proton_pass",
      token: "set",
      tokenExpiresOn: "2027-03-01",
      keys: [],
    }
    expect(sent(calls, "/pass/prepare")).toEqual([
      { settings, replaces: settingHash(EMPTY.settings) },
    ])
    expect(sent(calls, "/pass/complete")).toMatchObject([
      { settings, token: TOKEN },
    ])
    expect(tokenField()?.value).toBe("")
    // A browser would fill the saved recovery key into a field that does not say it is new.
    expect(tokenField()?.autocomplete).toBe("new-password")
    expect(text()).toContain("Signed and saved.")
    expect(changed).toHaveBeenCalledOnce()
    stop()
    expect(container.innerHTML).not.toContain(TOKEN)
  })

  test("is not sent when it is something else, or has no date", async () => {
    const calls = await open(EMPTY)
    type(tokenField(), "hunter2-hunter2")
    await press("Save token with passkey")
    expect(text()).toContain("It starts with pst_")
    type(tokenField(), TOKEN)
    await press("Save token with passkey")
    expect(text()).toContain("Give the expiry date")
    expect(sent(calls, "/pass/prepare")).toEqual([])
  })

  test("can be removed on a tap, which also stops every read from Pass", async () => {
    const calls = await open(WITH_TOKEN)
    expect(text()).toContain("Expires on 2099-01-01.")
    await press("Remove the token")
    expect(sent(calls, "/control/narrow")).toEqual([
      {
        target: "proton-pass",
        value: { manager: "proton_pass", token: "remove", keys: [] },
        replaces: settingHash(WITH_TOKEN.settings),
      },
    ])
    expect(sent(calls, "/pass/prepare")).toEqual([])
  })
})

describe("the vendor keys", () => {
  test("are picked from the token's items by title and signed by id", async () => {
    const calls = await open(WITH_TOKEN, { "/pass/items": json(200, ITEMS) })
    expect(button("Save").disabled).toBe(true)
    await press("Choose from Proton Pass")
    const select = container.querySelector(
      "select[aria-label='Item with the Proton Lumo key']"
    )
    expect(select?.textContent).toContain("Lumo API (eido)")
    type(select, "share-1/item-1")
    await press("Save with passkey")
    expect(sent(calls, "/pass/prepare")).toEqual([
      {
        settings: {
          manager: "proton_pass",
          token: "keep",
          tokenExpiresOn: "2099-01-01",
          keys: [LUMO],
        },
        replaces: settingHash(WITH_TOKEN.settings),
      },
    ])
  })

  test("name another field, never an empty one, and can go back to not from Pass", async () => {
    const calls = await open({
      ...WITH_TOKEN,
      settings: { ...WITH_TOKEN.settings, keys: [LUMO] },
    })
    const field = () =>
      [...container.querySelectorAll("input")].find(
        (input) => input.type === "text" && !input.readOnly
      ) ?? null
    type(field(), "")
    expect(button("Save with passkey").disabled).toBe(true)
    type(field(), "API key")
    expect(button("Test").disabled).toBe(true)
    await press("Save with passkey")
    expect(sent(calls, "/pass/prepare")).toMatchObject([
      { settings: { keys: [{ ...LUMO, field: "API key" }] } },
    ])
    type(
      container.querySelector(
        "select[aria-label='Item with the Proton Lumo key']"
      ),
      ""
    )
    // Going back to nothing only takes the key away, so the same button is now a tap.
    await press("Save")
    expect(sent(calls, "/pass/prepare")).toHaveLength(1)
    expect(sent(calls, "/control/narrow")).toMatchObject([
      { target: "proton-pass", value: { token: "keep", keys: [] } },
    ])
  })

  test("are tested with a word for each", async () => {
    await open(
      {
        ...WITH_TOKEN,
        settings: { ...WITH_TOKEN.settings, keys: [LUMO] },
      },
      {
        "/pass/check": json(200, {
          results: [{ vendor: "lumo", status: "not_readable" }],
        }),
      }
    )
    await press("Test")
    expect(text()).toContain("Proton Lumo: the item or field could not be read")
  })

  test("say why the list could not be read, or that it is empty", async () => {
    const answers = [
      json(503, {
        code: "unavailable",
        message: "Proton Pass refused the access token",
      }),
      json(200, { items: [] }),
    ]
    await open(WITH_TOKEN, {
      "/pass/items": () => answers.shift() ?? json(500, {}),
    })
    await press("Choose from Proton Pass")
    expect(text()).toContain("Not done: Proton Pass refused the access token.")
    await press("Choose from Proton Pass")
    expect(text()).toContain("The token sees no items.")
  })
})

describe("choosing the manager", () => {
  test("favors none, and asks for nothing until one is chosen", async () => {
    await open({ ...EMPTY, commands: READY })
    expect(manager()?.value).toBe("")
    expect(tokenField()).toBeNull()
    expect(button("Why yours may not be listed")).toBeDefined()
  })

  test("switches whole: says what goes, needs no expiry and drops the old items", async () => {
    const calls = await open({
      ...WITH_TOKEN,
      commands: READY,
      settings: { ...WITH_TOKEN.settings, keys: [LUMO] },
    })
    type(manager(), "onepassword")
    expect(text()).toContain("deletes the Proton Pass token from eido")
    expect(text()).toContain("eido uses any model key you typed in before")
    expect(text()).not.toContain("Model API keys")
    expect(text()).toContain("None")
    type(tokenField(), `OP_SERVICE_ACCOUNT_TOKEN=${OP_TOKEN}`)
    await press("Save token with passkey")
    const settings = { manager: "onepassword", token: "set", keys: [] }
    expect(sent(calls, "/pass/prepare")).toMatchObject([{ settings }])
    expect(sent(calls, "/pass/complete")).toMatchObject([
      { settings, token: OP_TOKEN },
    ])
  })

  test("shows what is signed after the gate took the signature but not the token", async () => {
    const after: GatePassView = {
      ...EMPTY,
      commands: READY,
      settings: { manager: "onepassword", token: "set", keys: [] },
    }
    const before: GatePassView = {
      ...WITH_TOKEN,
      commands: READY,
      settings: { ...WITH_TOKEN.settings, keys: [LUMO] },
    }
    const views = [before, after]
    await open(before, {
      "/pass": () => json(200, views.shift() ?? after),
      "/pass/complete": json(503, {
        code: "unavailable",
        message: "the vault did not take the change",
      }),
    })
    type(manager(), "onepassword")
    type(tokenField(), OP_TOKEN)
    await press("Save token with passkey")
    expect(text()).toContain("the vault did not take the change")
    expect(text()).not.toContain("deletes the Proton Pass token")
    expect(button("Choose from 1Password").disabled).toBe(true)
    expect(text()).not.toContain("Lumo API")
  })

  test("shows a Bitwarden secret with no field to choose", async () => {
    const calls = await open(
      {
        ...EMPTY,
        commands: READY,
        tokenSet: true,
        settings: { manager: "bitwarden", token: "set", keys: [] },
      },
      {
        "/pass/items": json(200, {
          items: [{ ...ITEMS.items[0], field: "value" }],
        }),
      }
    )
    await press("Choose from Bitwarden")
    type(
      container.querySelector(
        "select[aria-label='Item with the Proton Lumo key']"
      ),
      "share-1/item-1"
    )
    expect(text()).not.toContain("Field with the")
    await press("Save with passkey")
    expect(sent(calls, "/pass/prepare")).toMatchObject([
      {
        settings: {
          manager: "bitwarden",
          token: "keep",
          keys: [{ ...LUMO, field: "value" }],
        },
      },
    ])
  })
})

describe("what stops it", () => {
  test.each([
    [
      {
        ...WITH_TOKEN,
        commands: { ...EMPTY.commands, proton_pass: "not_set_up" as const },
      },
      "is not set up on the Mac",
    ],
    [
      {
        ...WITH_TOKEN,
        commands: { ...EMPTY.commands, proton_pass: "refused" as const },
      },
      "eido did not run pass-cli",
    ],
    [EMPTY, "None"],
  ])("offers no list to choose from: %#", async (view, line) => {
    await open(view)
    expect(text()).toContain(line)
    expect(button("Choose from Proton Pass").disabled).toBe(true)
  })

  test("says when the stored settings do not verify", async () => {
    await open({ ...EMPTY, verified: false })
    expect(text()).toContain("nothing is read from your password manager")
  })

  test("offers another try when the gate does not answer", async () => {
    const answers = [json(500, {}), json(200, EMPTY)]
    await open(EMPTY, { "/pass": () => answers.shift() ?? json(500, {}) })
    expect(text()).toContain("could not be read")
    await press("Retry")
    expect(text()).toContain("Access token")
  })

  test("says the gate is unreachable", async () => {
    stubOwnerGate({})
    act(() => {
      root.render(<PasswordManagerView />)
    })
    await settle()
    expect(text()).toContain("Check that Tailscale is connected.")
  })
})

/** The owner comes back to the page after some minutes. */
async function comeBack(minutes: number) {
  const later = Date.now() + minutes * 60_000
  vi.spyOn(Date, "now").mockReturnValue(later)
  act(() => {
    window.dispatchEvent(new Event("focus"))
  })
  await settle()
  vi.mocked(Date.now).mockRestore()
}

test("coming back reads again, and a failed read leaves the form and the pasted token", async () => {
  const answers = [
    json(200, { ...EMPTY, commands: READY }),
    json(500, {}),
    json(200, { ...EMPTY, commands: READY, verified: false }),
  ]
  await open(EMPTY, { "/pass": () => answers.shift() ?? json(500, {}) })
  type(manager(), "onepassword")
  type(tokenField(), OP_TOKEN)
  await comeBack(1)
  expect(answers).toHaveLength(1)
  expect(tokenField()?.value).toBe(OP_TOKEN)
  await comeBack(2)
  expect(text()).toContain("nothing is read from your password manager")
  expect(tokenField()?.value).toBe(OP_TOKEN)
})
