// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { OpenThingProvider, type ThingSize } from "../components/things/context"
import ConnectionsCard from "../components/things/connections"
import DriveCard from "../components/things/drive"
import FoldersCard from "../components/things/folders"
import FoldersReviewCard from "../components/things/folders-review"
import MessagesCard from "../components/things/messages"
import MessagesReviewCard from "../components/things/messages-review"
import PassCard from "../components/things/pass"
import { repinConnector } from "../lib/connector-repin"
import { connectionsChanged } from "../lib/connections"
import { formatDateTime, type Connector } from "../lib/connectors"
import type { ThingParams } from "../lib/things"
import {
  connector,
  driveEmpty,
  driveSet,
  passSet,
  passUnset,
  READ_AT,
  signedOut,
} from "./fixtures/connections"
import {
  driveDrifted,
  gmailNoEntity,
  gmailSynced,
  personalEntity,
  rentalEntity,
  sharedBridgeOpen,
  thingsRunFailed,
} from "./fixtures/connectors"
import { stubIphone } from "./platform"

vi.mock("../lib/connector-repin", () => ({ repinConnector: vi.fn() }))
const repin = vi.mocked(repinConnector)
const router = { push: vi.fn() }
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/",
}))

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
const open = vi.fn()

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  repin.mockReset()
  open.mockReset()
  router.push.mockReset()
})

const SETTINGS = "/api/gate/connector-settings"
const SYNC = "/api/core/connectors/sync-status"
const roots = (...ids: string[]) => ({
  roots: ids.map((id) => ({
    id,
    root: {
      path: `/Users/owner.example/${id}`,
      dev: "1",
      ino: "2",
      trashDir: ".eido-trash",
    },
  })),
})

type Answers = Record<string, unknown>
type Write = { method: string; url: string; body: unknown }

/**
 * Everything the card reads, by address: a value is answered as JSON, a Response as it is, and an
 * address that is not here does not answer at all. Returns what was written, and every read.
 */
function serve(connectors: Connector[], more: Answers = {}) {
  const answers: Answers = {
    [SETTINGS]: { connectors, asOf: READ_AT },
    [SYNC]: { connectors: [] },
    "/api/gate/file-roots": roots(),
    "/api/gate/pass": passUnset,
    "/api/gate/proton-drive": driveEmpty,
    "/api/gate/auth/step-up": { expiresAt: null },
    ...more,
  }
  const writes: Write[] = []
  const reads: string[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET"
      if (method === "GET") reads.push(url)
      else
        writes.push({
          method,
          url,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
        })
      const answer = answers[method === "GET" ? url : `${method} ${url}`]
      if (answer === undefined) return Promise.reject(new TypeError("net"))
      return Promise.resolve(
        answer instanceof Response ? answer.clone() : Response.json(answer)
      )
    })
  )
  return { answers, writes, reads }
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
  })

async function show(thing: React.ReactElement) {
  act(() =>
    root.render(<OpenThingProvider value={open}>{thing}</OpenThingProvider>)
  )
  await settle()
  await settle()
}

const render = (params: ThingParams = {}, size: ThingSize = "card") =>
  show(<ConnectionsCard params={params} size={size} />)

const nodes = () =>
  [
    ...container.querySelectorAll<HTMLButtonElement>(
      'ul[aria-label="Connections"] button'
    ),
  ].map((node) => node.textContent)
const chosen = () =>
  container.querySelector('ul[aria-label="Connections"] [aria-pressed="true"]')
    ?.textContent
const panel = () => {
  const found = container.querySelector<HTMLElement>("section[aria-label]")
  if (found === null) throw new Error("no connection is shown")
  return found
}
const wires = (id: string) =>
  [...container.querySelectorAll(`[data-wire="${id}"]`)].map(
    (path) => path.getAttribute("class") ?? ""
  )

const button = (name: string, scope: ParentNode = container) => {
  const found = [...scope.querySelectorAll("button")].find(
    (b) => b.textContent === name
  )
  if (found === undefined) throw new Error(`no button ${name}`)
  return found
}
const click = async (name: string, scope?: ParentNode) => {
  act(() => button(name, scope).click())
  await settle()
}
const rowsOf = (label: string) =>
  [...panel().querySelectorAll(`ul[aria-label="${label}"] > li`)].map(
    (row) => row.textContent
  )

test("after the folders are signed the connection says so", async () => {
  serve([connector("files")])
  await render({ connector: "files", saved: "folders" }, "full")
  expect(
    [...document.querySelectorAll("[role=status]")].map((el) => el.textContent)
  ).toContain("Allowed folders updated.")
})

describe("the graph", () => {
  test("names every connection with its state in words, and draws a line only for a connected one", async () => {
    serve([
      signedOut("gmail"),
      connector("simplefin", { health: "degraded", lastError: "timeout" }),
      connector("things", {
        update: { manifestHash: "e".repeat(64), added: ["x"], removed: [] },
      }),
      connector("apple-eventkit"),
    ])
    await render({}, "full")
    expect(nodes().map((text) => text?.replace(/\d+:\d+.*/, "at"))).toEqual([
      "Gmail Stopped",
      "Google Drive Not connected",
      "Proton Mail Not connected",
      "Bank Paused",
      "Folders Not connected",
      "Things Waits for you",
      "Apple Calendar at",
      "Messages Not connected",
      "Password manager Not connected",
      "Proton Drive Not connected",
    ])
    // One that has stopped is not counted as connected.
    expect(document.querySelector("[data-slot=count]")?.textContent).toBe(
      "1 of 10 connected, 1 waits for you, 2 stopped"
    )
    // Each connection is drawn twice, for a narrow and a wide card; a stopped one in two pieces.
    expect(wires("gmail")).toHaveLength(4)
    expect(wires("gmail").every((c) => c.includes("destructive"))).toBe(true)
    expect(wires("simplefin")).toHaveLength(4)
    expect(wires("simplefin").some((c) => c.includes("destructive"))).toBe(
      false
    )
    expect(wires("things")).toHaveLength(2)
    expect(wires("things").every((c) => c.includes("stroke-wait"))).toBe(true)
    expect(wires("apple-eventkit")).toEqual(["stroke-flow", "stroke-flow"])
    expect(wires("drive")).toEqual([])
  })

  test("opens at what needs the owner, and shows another when it is chosen", async () => {
    serve([connector("gmail"), signedOut("drive")])
    await render()
    expect(chosen()).toBe("Google Drive Stopped")
    expect(panel().textContent).toContain(
      "Google refused eido's access. Sign in again."
    )
    await click(nodes().find((text) => text?.startsWith("Gmail")) ?? "")
    expect(panel().getAttribute("aria-label")).toBe("Gmail")
    expect(panel().textContent).toContain("Gmail is working")
    expect(
      panel().querySelector("time[datetime='2026-10-18T11:28:00.000Z']")
        ?.textContent
    ).toMatch(/:28/)
  })

  test("opens at the connection it is asked for, and at another when opened again", async () => {
    serve([signedOut("gmail")])
    await render({ connector: "things" })
    expect(chosen()).toBe("Things Not connected")
    await render({ connector: "proton-calendar" })
    expect(chosen()).toBe("Proton Mail Not connected")
  })

  test("a card draws eight, what is connected first, and leads to the rest", async () => {
    serve([connector("messages")], {
      "/api/gate/proton-drive": driveSet,
    })
    await render()
    expect(nodes()).toHaveLength(8)
    expect(nodes()).toContain("Proton Drive 2 folders")
    await click("2 more")
    expect(open).toHaveBeenCalledWith("connections", {}, { full: true })
  })

  test("with a connector it does not know, that one has a node and a record of its own", async () => {
    serve([connector("future-thing")])
    await render({ connector: "future-thing" }, "full")
    expect(nodes()).toHaveLength(11)
    expect(panel().textContent).toContain("future-thing is working")
    expect(button("future-thing details")).toBeTruthy()
  })
})

describe("reading", () => {
  test("says when the gate made the answer, not when it was read", async () => {
    serve([connector("gmail")])
    await render({}, "full")
    expect(container.textContent).toContain(`As of ${formatDateTime(READ_AT)}`)
  })

  test("a gate that does not answer can be tried again", async () => {
    const { answers } = serve([connector("gmail")])
    const settings = answers[SETTINGS]
    delete answers[SETTINGS]
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "No answer from your Mac. Check that Tailscale is connected."
    )
    answers[SETTINGS] = settings
    await click("Retry")
    expect(panel().textContent).toContain("Gmail is working")
  })

  test("an answer it does not understand is an error, not an empty graph", async () => {
    serve([], { [SETTINGS]: { connectors: [{ name: "gmail" }] } })
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The connections could not be read."
    )
    expect(nodes()).toEqual([])
  })

  test("an ended session goes to unlock and comes back here", async () => {
    window.history.replaceState(null, "", "/?open=connections")
    serve([], { [SETTINGS]: Response.json({}, { status: 401 }) })
    await render()
    const to = String(router.push.mock.calls[0]?.[0])
    expect(to).toContain("/unlock")
    expect(decodeURIComponent(to)).toContain("/?open=connections")
    window.history.replaceState(null, "", "/")
  })

  test("with core away the gate's word still shows and no sync is claimed", async () => {
    const { answers } = serve([connector("gmail")])
    delete answers[SYNC]
    await render({}, "full")
    expect(panel().textContent).toContain("Gmail is working")
    await click("Gmail details")
    expect(panel().textContent).not.toContain("Last core sync")
  })

  test("reads again when something was signed elsewhere, and keeps what it shows if that fails", async () => {
    const { answers } = serve([signedOut("gmail")])
    await render()
    expect(panel().textContent).toContain("Gmail stopped")
    answers[SETTINGS] = { connectors: [connector("gmail")], asOf: READ_AT }
    act(connectionsChanged)
    await settle()
    await settle()
    expect(panel().textContent).toContain("Gmail is working")
    delete answers[SETTINGS]
    act(connectionsChanged)
    await settle()
    await settle()
    expect(panel().textContent).toContain("Gmail is working")
  })

  test("keeps nothing on the device", async () => {
    serve([...sharedBridgeOpen])
    await render()
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0])
  })
})

describe("one connection", () => {
  test("a closed Bridge says so once, with what waits", async () => {
    serve([...sharedBridgeOpen])
    await render()
    expect(chosen()).toBe("Proton Mail Stopped")
    expect(panel().textContent).toContain("Open Proton Mail Bridge on the Mac.")
    expect(panel().textContent).toContain(
      "Invitations are sent once Bridge recovers."
    )
  })

  test("the gate's own record is at full size only, and closed until asked for", async () => {
    serve([...sharedBridgeOpen], { [SYNC]: { connectors: [gmailSynced] } })
    await render({ connector: "proton-mail" }, "full")
    expect(panel().textContent).not.toContain("handshake_failed")
    await click("Proton Mail details")
    for (const fact of [
      "Last error: handshake_failed",
      "Failures3",
      "BreakerOpen",
      `Next probe${formatDateTime("2026-10-18T10:14:00.000Z")}`,
      sharedBridgeOpen[1]?.manifestHash,
    ])
      expect(panel().textContent).toContain(fact)
    await click(nodes().find((text) => text?.startsWith("Gmail")) ?? "")
    await click("Gmail details")
    for (const fact of [
      `Last core sync${formatDateTime(gmailSynced.at)}`,
      "None scheduled",
      "mail.read",
    ])
      expect(panel().textContent).toContain(fact)
  })

  test("Google without a client leads to its steps", async () => {
    serve([], {
      [SETTINGS]: {
        connectors: [],
        googleTargets: { gmail: { clientIdConfigured: false } },
      },
    })
    await render({ connector: "gmail" })
    await click("Set up")
    expect(open).toHaveBeenCalledWith(
      "connections",
      { connector: "gmail" },
      { full: true }
    )
  })

  test("a failed sync says so only where nothing else explains it", async () => {
    const things = connector("things")
    const { answers } = serve([things], {
      [SYNC]: { connectors: [thingsRunFailed] },
    })
    await render()
    expect(panel().textContent).toContain("The last sync failed.")
    answers[SETTINGS] = {
      connectors: [{ ...things, unavailable: "session_unavailable" }],
    }
    act(connectionsChanged)
    await settle()
    await settle()
    expect(panel().textContent).toContain("Your Mac is signed out.")
    expect(panel().textContent).not.toContain("The last sync failed.")
  })
})

describe("folders, conversations, keys and shared folders", () => {
  test("Folders lists three and leads to choosing and to checking them again", async () => {
    serve([connector("files")], {
      "/api/gate/file-roots": roots("boat", "docs", "notes", "taxes"),
    })
    await render({ connector: "files" })
    expect(rowsOf("Allowed folders")).toEqual([
      "boat/Users/owner.example/boat",
      "docs/Users/owner.example/docs",
      "notes/Users/owner.example/notes",
    ])
    await click("1 more")
    expect(open).toHaveBeenLastCalledWith("folders", {}, { full: true })
    await render({ connector: "files" }, "full")
    expect(rowsOf("Allowed folders")).toHaveLength(4)
    await click("Check them again")
    expect(open).toHaveBeenLastCalledWith("folders-review", {}, { full: true })
    await click("Choose folders")
    expect(open).toHaveBeenLastCalledWith("folders", {}, { full: true })
  })

  test("Messages lists who eido may read, a group by its name", async () => {
    const conversation = (
      guid: string,
      displayName: string | null,
      approved: boolean
    ) => ({
      approved,
      conversation: {
        guid,
        service: "iMessage",
        style: displayName === null ? "direct" : "group",
        displayName,
        participants: [`${guid}@example.invalid`],
        lastMessageAt: null,
      },
    })
    serve([connector("messages")], {
      [SETTINGS]: {
        connectors: [connector("messages")],
        messagesReader: "ready",
      },
      "/api/gate/messages/conversations": {
        conversations: [
          conversation("friend", null, true),
          conversation("crew", "Boat crew", true),
          conversation("stranger", null, false),
        ],
      },
    })
    await render({ connector: "messages" }, "full")
    expect(rowsOf("Allowed conversations")).toEqual([
      "friend@example.invalid",
      "Boat crewcrew@example.invalid",
    ])
    expect(panel().textContent).toContain("Full Disk AccessGranted")
    await click("Choose conversations")
    expect(open).toHaveBeenCalledWith("messages", {}, { full: true })
  })

  test("without Full Disk Access Messages says how to grant it and does not ask for conversations", async () => {
    const { reads } = serve([], {
      [SETTINGS]: { connectors: [], messagesReader: "no_full_disk_access" },
    })
    await render({ connector: "messages" }, "full")
    expect(panel().textContent).toContain(
      "Grant it on the Mac in System Settings › Privacy & Security."
    )
    expect(panel().textContent).toContain("Full Disk AccessMissing")
    expect(reads).not.toContain("/api/gate/messages/conversations")
  })

  test("a password manager lists the keys it hands over, Proton Drive its folders", async () => {
    serve([], {
      "/api/gate/pass": passSet,
      "/api/gate/proton-drive": { ...driveSet, locked: ["trips"] },
    })
    await render({ connector: "password-manager" })
    expect(rowsOf("Keys read from Proton Pass")).toEqual(["OpenAIWork key"])
    await click("Choose keys")
    expect(open).toHaveBeenLastCalledWith("pass", {}, { full: true })
    await render({ connector: "proton-drive" })
    expect(rowsOf("Shared folders")).toEqual(["Boat papers", "TripsNo link"])
    await click("Choose folders")
    expect(open).toHaveBeenLastCalledWith("drive", {}, { full: true })
  })

  test("a Proton service that is not connected offers just that", async () => {
    serve([])
    await render({ connector: "password-manager" })
    expect(button("Connect a password manager")).toBeTruthy()
    await render({ connector: "proton-drive" })
    expect(button("Add a folder")).toBeTruthy()
  })
})

describe("the things that open from here", () => {
  const all: [string, React.ReactElement, string][] = [
    ["folders", <FoldersCard key="f" params={{}} size="card" />, "Folders"],
    ["messages", <MessagesCard key="m" params={{}} size="card" />, "Messages"],
    ["pass", <PassCard key="p" params={{}} size="card" />, "Password manager"],
    ["drive", <DriveCard key="d" params={{}} size="card" />, "Proton Drive"],
  ]
  test.each(all)(
    "%s as a card is that connection alone, with no graph",
    async (_kind, thing, name) => {
      serve([])
      await show(thing)
      expect(panel().getAttribute("aria-label")).toBe(name)
      expect(container.querySelector('ul[aria-label="Connections"]')).toBeNull()
    }
  )

  test("at full size each is where the choice is made", async () => {
    serve([], {
      "/api/gate/messages/conversations": {
        conversations: [
          {
            approved: true,
            conversation: {
              guid: "friend",
              service: "SMS",
              style: "direct",
              displayName: null,
              participants: ["friend@example.invalid"],
              lastMessageAt: null,
            },
          },
        ],
      },
    })
    await show(<FoldersCard params={{}} size="full" />)
    expect(container.textContent).toContain("No folders yet.")
    await show(<MessagesCard params={{ saved: "1" }} size="full" />)
    expect(container.textContent).toContain("Saved.")
    expect(container.textContent).toContain("1 of 1 allowed")
    await show(<PassCard params={{}} size="full" />)
    expect(button("Save token with passkey")).toBeTruthy()
    await show(<DriveCard params={{}} size="full" />)
    expect(button("Add with passkey")).toBeTruthy()
    await show(<MessagesReviewCard />)
    expect(container.textContent).toContain("There is no change to review.")
    await show(<FoldersReviewCard params={{}} size="full" />)
    expect(container.textContent).toContain("No folders are allowed yet.")
    await show(<FoldersReviewCard params={{ list: "edited" }} size="full" />)
    expect(container.textContent).toContain("There is no change to review.")
  })
})

describe("re-pin", () => {
  const review = async (name = "Approve with passkey") => {
    act(() => button(name).click())
    await settle()
  }

  test("lists everything that changed, not tools only, signs it and reads again", async () => {
    const { answers } = serve([driveDrifted])
    repin.mockResolvedValueOnce({ ok: true })
    await render()
    expect(panel().textContent).toContain(
      "What Google Drive can do changed since you approved it. Review the change to turn it back on."
    )
    const lists = [...panel().querySelectorAll("section ul")].map((list) => [
      document.getElementById(list.getAttribute("aria-labelledby") ?? "")
        ?.textContent,
      ...[...list.children].map((li) => li.textContent),
    ])
    expect(lists).toEqual([
      [
        "Opens",
        "+ drive.move_bulk",
        "+ network: POST files.example.invalid/v3 and below",
      ],
      ["Takes away", "- drive.save"],
    ])
    // Only what the signature opens has the mark of what waits for the owner.
    const marks = [...panel().querySelectorAll('section [data-mark="waits"]')]
    expect(marks.map((mark) => mark.parentElement?.textContent)).toEqual([
      "Opens",
    ])
    answers[SETTINGS] = { connectors: [connector("drive")] }
    await review()
    await settle()
    expect(repin).toHaveBeenCalledWith("drive", driveDrifted.update)
    expect(panel().textContent).toContain("Google Drive is working")
    expect(() => button("Approve with passkey")).toThrow()
  })

  test("a paused connection lists all that differs, not only its tools, and signs just that", async () => {
    const update = {
      manifestHash: "e".repeat(64),
      added: ['drive.save: defaultTier "approval"'],
      removed: ['drive.save: defaultTier "forbidden"'],
    }
    serve([{ ...driveDrifted, drift: { added: [], removed: [] }, update }])
    repin.mockResolvedValueOnce({ ok: true })
    await render()
    expect(
      [...panel().querySelectorAll("section li")].map((li) => li.textContent)
    ).toEqual([
      '+ drive.save: defaultTier "approval"',
      '- drive.save: defaultTier "forbidden"',
    ])
    await review()
    expect(repin).toHaveBeenCalledWith("drive", update, {
      shown: update.manifestHash,
    })
  })

  test("a paused connection whose change is not known says so, and never that nothing changed", async () => {
    serve([{ ...driveDrifted, drift: { added: [], removed: [] } }])
    await render()
    expect(panel().querySelector("section")?.textContent).toContain(
      "eido can’t say what changed yet."
    )
  })

  test("a newer setup is signed as exactly what it lists", async () => {
    const update = {
      manifestHash: "e".repeat(64),
      added: ["send: POST mail.example.invalid/send"],
      removed: ["label"],
    }
    serve([connector("gmail", { update })])
    repin.mockResolvedValueOnce({ ok: true })
    await render()
    const section = panel().querySelector('section[aria-label^="New setup"]')
    expect(section?.textContent).toContain("What would change")
    expect(
      [...(section?.querySelectorAll("li") ?? [])].map((li) => li.textContent)
    ).toEqual(["+ send: POST mail.example.invalid/send", "- label"])
    await review("Approve with passkey")
    expect(repin).toHaveBeenCalledWith("gmail", update)
  })

  test("where only a host changed, the host is listed", async () => {
    const line = "network: GET moved.example.invalid/simplefin and below"
    serve([
      {
        ...driveDrifted,
        drift: { added: [], removed: [] },
        update: { manifestHash: "e".repeat(64), added: [line], removed: [] },
      },
    ])
    await render()
    const section = panel().querySelector('section[aria-label^="What changed"]')
    expect(section?.textContent).toContain(line)
    expect(section?.textContent).not.toContain("Takes away")
  })

  test("a new version that allows the same says so, and is still signed", async () => {
    const update = { manifestHash: "e".repeat(64), added: [], removed: [] }
    serve([{ ...driveDrifted, drift: { added: [], removed: [] }, update }])
    repin.mockResolvedValueOnce({ ok: true })
    await render()
    expect(panel().textContent).toContain(
      "Nothing it may do changes, only its version."
    )
    await review()
    expect(repin).toHaveBeenCalledWith("drive", update)
  })

  test("invariant: with nothing whole to show there is nothing to sign", async () => {
    serve([{ ...driveDrifted, update: undefined }])
    await render()
    expect(panel().textContent).toContain("drive.move_bulk")
    expect(panel().textContent).toContain(
      "eido has no setup that fits this yet, so there is nothing to approve."
    )
    expect(() => button("Approve with passkey")).toThrow()
  })

  test("a setup that changed meanwhile is listed again, and nothing is signed", async () => {
    const { answers } = serve([driveDrifted])
    repin.mockResolvedValueOnce({
      ok: false,
      stale: true,
      message: "Changed. This is how it is now. Nothing was signed.",
    })
    await render()
    answers[SETTINGS] = {
      connectors: [
        {
          ...driveDrifted,
          update: {
            manifestHash: "f".repeat(64),
            added: ["sign-in: another.scope"],
            removed: [],
          },
        },
      ],
    }
    await review()
    await settle()
    expect(panel().textContent).toContain("sign-in: another.scope")
    expect(panel().textContent).toContain("This is how it is now.")
  })

  test("a connection that is off for another reason offers no review", async () => {
    serve([
      connector("drive", {
        enabled: false,
        update: { manifestHash: "e".repeat(64), added: ["x"], removed: [] },
      }),
    ])
    await render({ connector: "drive" })
    expect(panel().textContent).toContain(
      "eido turned Google Drive off. It stays off until its access is approved again."
    )
    expect(panel().querySelector("section")).toBeNull()
  })

  test("a refused signature says so and can be tried again", async () => {
    serve([driveDrifted])
    repin.mockResolvedValueOnce({
      ok: false,
      message: "eido did not take the approval. Nothing was changed.",
    })
    await render()
    await review()
    expect(panel().querySelector('[role="alert"]')?.textContent).toContain(
      "eido did not take the approval. Nothing was changed."
    )
    expect(button("Approve with passkey").disabled).toBe(false)
  })

  test.each([
    ["the passkey", () => undefined, "Waiting for your passkey…"],
    ["Face ID on an iPhone", stubIphone, "Waiting for Face ID…"],
  ])("while it waits for %s it says so", async (what, device, line) => {
    device()
    serve([driveDrifted])
    repin.mockReturnValueOnce(new Promise(() => undefined))
    await render()
    await review(
      what === "the passkey" ? "Approve with passkey" : "Approve with Face ID"
    )
    expect(
      [...panel().querySelectorAll('[role="status"]')].map((p) => p.textContent)
    ).toContain(line)
    expect(button(line).disabled).toBe(true)
  })

  test("an ended session goes to unlock", async () => {
    serve([driveDrifted])
    repin.mockResolvedValueOnce({ ok: false, expired: true })
    await render()
    const replace = vi.fn()
    vi.stubGlobal("location", {
      ...window.location,
      replace,
      pathname: "/",
      search: "",
      hash: "",
    })
    await review()
    expect(String(replace.mock.calls[0]?.[0])).toContain("/unlock")
  })
})

describe("what the accounts count as", () => {
  const ENTITIES = "/api/core/entities"
  const DEFAULT = "/api/core/default-entity"
  const asked = (more: Answers = {}) =>
    serve([connector("gmail"), connector("drive")], {
      [SYNC]: { connectors: [gmailNoEntity] },
      [ENTITIES]: { entities: [personalEntity, rentalEntity] },
      [DEFAULT]: { entityId: null },
      ...more,
    })
  const question = () => panel().querySelector('[data-slot="entity-question"]')
  const picked = () =>
    question()?.querySelector('[data-slot="select-value"]')?.textContent
  const options = () => [
    ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
  ]
  const pick = async (name: string) => {
    act(() =>
      question()?.querySelector<HTMLElement>('[role="combobox"]')?.click()
    )
    await settle()
    act(() =>
      options()
        .find((option) => option.textContent === name)
        ?.click()
    )
    await settle()
    await settle()
  }

  test("is asked on the connection core could not store, and only there", async () => {
    asked()
    await render()
    expect(chosen()).toBe("Gmail Waits for you")
    expect(question()?.textContent).toContain("These accounts count as")
    expect(picked()).toBe("Choose")
    await click(nodes().find((text) => text?.startsWith("Google Drive")) ?? "")
    expect(question()).toBeNull()
  })

  test("a choice is saved as the default and said", async () => {
    const { writes } = asked({
      [`PUT ${DEFAULT}`]: { entityId: rentalEntity.id },
    })
    await render()
    await pick("Rental")
    expect(writes).toEqual([
      { method: "PUT", url: DEFAULT, body: { entityId: rentalEntity.id } },
    ])
    expect(picked()).toBe("Rental")
    expect(question()?.textContent).toContain(
      "Saved. Rental applies when Gmail syncs next."
    )
  })

  test("a refused choice says so and is not shown as saved", async () => {
    asked({
      [`PUT ${DEFAULT}`]: Response.json(
        { error: { code: "not_found", message: "no such entity" } },
        { status: 404 }
      ),
    })
    await render()
    await pick("Personal")
    expect(
      question()?.querySelector('[data-slot="entity-question-error"]')
        ?.textContent
    ).toBe("Not saved. Try again.")
    expect(picked()).toBe("Choose")
  })

  test("with nothing to choose from it leads to where a business is added", async () => {
    asked({ [ENTITIES]: { entities: [] } })
    await render()
    expect(question()).toBeNull()
    await click("Add a business")
    expect(open).toHaveBeenCalledWith("you")
  })
})
