// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { GateProtonDriveView } from "@eido/schemas"
import { ProtonDriveView } from "../components/proton-drive-view"
import { onConnectionsChanged } from "../lib/connections"
import { FakeCredential, stubPasskey } from "./admin-webauthn"
import {
  json,
  preparedSettings,
  sentPart,
  settingHash,
  STEP_UP,
  stubOwnerGate,
  type GateCall,
} from "./owner-gate"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const TRIPS = { id: "trips", name: "Trips", token: "TOKEN1" }
const NEW_LINK = "https://drive.proton.me/urls/TOKEN2#link-secret"
const LISTING = {
  files: [
    {
      id: "v~1",
      revision: "v~1~1",
      name: "plan.md",
      path: ["Japan"],
      mediaType: "text/markdown",
      size: 5,
      modifiedAt: "2026-12-01T10:00:00.000Z",
    },
  ],
  unreadable: 1,
  truncated: false,
}
const EMPTY: GateProtonDriveView = {
  verified: true,
  settings: { folders: [] },
  locked: [],
}
const ONE: GateProtonDriveView = { ...EMPTY, settings: { folders: [TRIPS] } }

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
        /Signing…|Removing…|Asking Proton Drive…|Loading Proton Drive…/
      )
    },
    { timeout: 4000, interval: 5 }
  )
}

/** Renders the page against a gate that shows `view` and saves what is signed. */
async function open(
  view: GateProtonDriveView,
  answers: Parameters<typeof stubOwnerGate>[0] = {}
): Promise<GateCall[]> {
  stubPasskey(() => Promise.resolve(new FakeCredential()))
  const calls = stubOwnerGate({
    "/proton-drive": json(200, view),
    "/proton-drive/prepare": (call) =>
      json(
        200,
        preparedSettings("proton-drive", sentPart(call.body, "settings"))
      ),
    "/proton-drive/complete": json(200, { saved: true }),
    "/proton-drive/look": json(200, LISTING),
    "/control/narrow": json(200, {}),
    ...STEP_UP,
    ...answers,
  })
  act(() => {
    root.render(<ProtonDriveView />)
  })
  await settle()
  return calls
}

const text = () => container.textContent ?? ""
const button = (name: string) => {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === name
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
/** The input under the label that starts with `label`. */
function field(label: string): HTMLInputElement {
  const found = [...container.querySelectorAll("label")].find((candidate) =>
    candidate.textContent.startsWith(label)
  )
  const input = document.getElementById(found?.htmlFor ?? "")
  if (!(input instanceof HTMLInputElement)) throw new Error(`no ${label}`)
  return input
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
const sent = (calls: GateCall[], path: string) =>
  calls.filter((call) => call.path === path).map((call) => call.body)

describe("adding a folder", () => {
  test("signs the public half of the link, sends the secret half once and shows neither again", async () => {
    const changed = vi.fn()
    const stop = onConnectionsChanged(changed)
    const calls = await open(ONE)
    type("Name", "Home papers")
    type("View-only link", NEW_LINK)
    type("Password on the link", "own words")
    await press("Add with passkey")
    const settings = {
      folders: [
        TRIPS,
        { id: "home-papers", name: "Home papers", token: "TOKEN2" },
      ],
    }
    expect(sent(calls, "/proton-drive/prepare")).toEqual([
      { settings, replaces: settingHash(ONE.settings) },
    ])
    expect(sent(calls, "/proton-drive/complete")).toMatchObject([
      {
        settings,
        secrets: [
          { id: "home-papers", key: "link-secret", password: "own words" },
        ],
      },
    ])
    expect(field("View-only link").value).toBe("")
    expect(field("Password on the link").value).toBe("")
    expect(text()).toContain("Signed and saved.")
    expect(changed).toHaveBeenCalledOnce()
    stop()
    expect(container.innerHTML).not.toMatch(/link-secret|own words/)
  })

  test("sends no password when there is none", async () => {
    const calls = await open(EMPTY)
    type("Name", "Trips")
    type("View-only link", NEW_LINK)
    await press("Add with passkey")
    expect(sent(calls, "/proton-drive/complete")).toMatchObject([
      { secrets: [{ id: "trips", key: "link-secret" }] },
    ])
  })

  test("keeps a browser from filling a saved login into either secret", async () => {
    await open(EMPTY)
    expect(field("View-only link").autocomplete).toBe("new-password")
    expect(field("Password on the link").autocomplete).toBe("new-password")
  })

  test("asks for a name and for a whole share link before anything is sent", async () => {
    const calls = await open(EMPTY)
    type("View-only link", NEW_LINK)
    await press("Add with passkey")
    expect(text()).toContain("Give the folder a name.")
    type("Name", "Trips")
    type("View-only link", "https://drive.proton.me/urls/TOKEN2")
    await press("Add with passkey")
    expect(text()).toContain("That is not a Proton Drive share link.")
    expect(calls).toHaveLength(1)
  })

  test("stops at the most the gate takes", async () => {
    await open({
      ...EMPTY,
      settings: {
        folders: Array.from({ length: 16 }, (_, n) => ({
          id: `f${String(n)}`,
          name: `Folder ${String(n)}`,
          token: `TOKEN${String(n)}`,
        })),
      },
    })
    expect(text()).toContain("eido takes 16 folders.")
    expect(() => button("Add with passkey")).toThrow()
  })
})

describe("a signed folder", () => {
  test("can be removed on a tap, with no passkey", async () => {
    const calls = await open(ONE)
    const passkey = vi.fn(() => Promise.resolve(new FakeCredential()))
    stubPasskey(passkey)
    await press("Remove")
    expect(sent(calls, "/control/narrow")).toEqual([
      {
        target: "proton-drive",
        value: { folders: [] },
        replaces: settingHash(ONE.settings),
      },
    ])
    expect(passkey).not.toHaveBeenCalled()
    expect(text()).toContain("Done.")
  })

  test("stays, and the folders are read again, when they changed somewhere else", async () => {
    const home = { id: "home", name: "Home papers", token: "TOKEN2" }
    const views = [
      ONE,
      { ...ONE, settings: { folders: [...ONE.settings.folders, home] } },
    ]
    await open(ONE, {
      "/proton-drive": () => json(200, views.shift() ?? ONE),
      "/control/narrow": json(409, { code: "stale", message: "changed" }),
    })
    expect(text()).not.toContain("Home papers")
    await press("Remove")
    expect(text()).toContain(
      "This changed since you opened it. Nothing was saved."
    )
    expect(text()).toContain("Trips")
    expect(text()).toContain("Home papers")
  })

  test("stays, and says why, when the gate does not take the removal", async () => {
    const calls = await open(ONE, {
      "/control/narrow": json(503, {
        code: "unavailable",
        message: "the control state cannot be verified",
      }),
    })
    await press("Remove")
    expect(text()).toContain("the control state cannot be verified")
    expect(text()).toContain("Trips")
    expect(sent(calls, "/proton-drive")).toHaveLength(1)
  })

  test("shows what eido sees as a tree, after a fresh passkey", async () => {
    let steppedUp = false
    const calls = await open(ONE, {
      "/proton-drive/look": () => {
        if (steppedUp) return json(200, LISTING)
        steppedUp = true
        return json(403, {
          code: "step_up_required",
          message: "a fresh passkey check is needed",
        })
      },
    })
    await press("Show what eido sees")
    expect(sent(calls, "/proton-drive/look")).toEqual([
      { folder: "trips" },
      { folder: "trips" },
    ])
    expect(text()).toContain("1 file. 1 more could not be read.")
    expect(text()).not.toContain("plan.md")
    await press("Japan")
    expect(text()).toContain("plan.md")
  })

  test("says in the gate's words why it could not be read", async () => {
    await open(ONE, {
      "/proton-drive/look": json(503, {
        code: "unavailable",
        message: "the link lets people edit, so eido will not use it",
      }),
    })
    await press("Show what eido sees")
    expect(text()).toContain("Not done: the link lets people edit")
  })

  test("says when the gate does not hold its link", async () => {
    await open({ ...ONE, locked: ["trips"] })
    expect(text()).toContain("eido has no link to this folder")
    expect(button("Show what eido sees").disabled).toBe(true)
  })
})

describe("what stops it", () => {
  test("says when the stored folders do not verify", async () => {
    await open({ ...EMPTY, verified: false })
    expect(text()).toContain("could not be checked")
  })

  test("offers another try when the gate does not answer", async () => {
    const answers = [json(500, {}), json(200, EMPTY)]
    await open(EMPTY, {
      "/proton-drive": () => answers.shift() ?? json(500, {}),
    })
    expect(text()).toContain("could not be read")
    await press("Retry")
    expect(text()).toContain("Add a folder")
  })

  test("says the gate is unreachable", async () => {
    stubOwnerGate({})
    act(() => {
      root.render(<ProtonDriveView />)
    })
    await settle()
    expect(text()).toContain("Check that Tailscale is connected.")
  })

  test("adds nothing when the passkey prompt is cancelled", async () => {
    const calls = await open(ONE)
    stubPasskey(() => Promise.reject(new DOMException("no", "NotAllowedError")))
    type("Name", "Home papers")
    type("View-only link", NEW_LINK)
    await press("Add with passkey")
    expect(text()).toContain("Nothing changed.")
    expect(sent(calls, "/proton-drive/complete")).toEqual([])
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

test("coming back shows a folder added elsewhere, and a failed read keeps what is there", async () => {
  const answers = [json(200, EMPTY), json(500, {}), json(200, ONE)]
  await open(EMPTY, {
    "/proton-drive": () => answers.shift() ?? json(500, {}),
  })
  await comeBack(1)
  expect(answers).toHaveLength(1)
  expect(text()).toContain("Add a folder")
  await comeBack(2)
  expect(text()).toContain("Trips")
})
