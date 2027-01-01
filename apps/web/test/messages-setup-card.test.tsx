// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { GateMessagesSetup } from "@eido/schemas"
import { MessagesSetup, useMessagesSetup } from "../components/messages-setup"
import { connectionsChanged } from "@/lib/connections"
import type { BroughtStep } from "@/lib/messages-setup"
import { setup } from "./fixtures/messages"
import { describeStates } from "./render-states"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const READ = "/api/gate/messages/setup"
const LINE = '[data-region="messages-setup"]'
const choose = vi.fn()
const setUp = vi.fn()
const noop = () => undefined

const pure =
  (
    over: Partial<GateMessagesSetup>,
    ask: "idle" | "asking" | "failed" = "idle"
  ) =>
  () => (
    <MessagesSetup
      state={{ status: "ready", setup: setup(over) }}
      ask={ask}
      size="card"
      onChoose={noop}
      onSetUp={noop}
      onNames={noop}
      onSending={noop}
      onAgain={noop}
    />
  )

/** The card wired to the gate. */
function Wired({ brought }: { brought?: BroughtStep }) {
  return (
    <MessagesSetup
      {...useMessagesSetup()}
      size="card"
      brought={brought}
      onChoose={choose}
      onSetUp={setUp}
    />
  )
}

describeStates("Messages setup", [
  {
    state: "loading",
    render: () => <Wired />,
    role: "status",
    selector: '[role="status"][aria-label="Checking texts"]',
    message: null,
  },
  {
    state: "failed read",
    render: () => <Wired />,
    fetch: { kind: "network-failure" },
    role: "alert",
    message: "Could not check what texts need.",
  },
  {
    state: "reader not installed",
    render: pure({ reader: "not_installed" }),
    role: "status",
    selector: LINE,
    message: "eido reads no texts until the reader is on the Mac.",
  },
  {
    state: "reader stopped",
    render: pure({ reader: "not_running" }),
    role: "status",
    selector: LINE,
    message: "Run this on the Mac, in the eido folder:",
  },
  {
    state: "reader outdated",
    render: pure({ reader: "outdated" }),
    role: "status",
    selector: LINE,
    message: "Run this on the Mac, in the eido folder:",
  },
  {
    state: "macOS changed the database",
    render: pure({ reader: "unknown_layout" }),
    role: "status",
    selector: LINE,
    message:
      "macOS changed how Messages keeps texts. They are read again after an eido update.",
  },
  {
    state: "reader failed",
    render: pure({ reader: "failed" }),
    role: "status",
    selector: LINE,
    message: "It did not give a usable answer.",
  },
  {
    state: "Full Disk Access missing",
    render: pure({ reader: "no_disk_access" }),
    role: "status",
    selector: LINE,
    message: "eido reads no texts until the reader has Full Disk Access.",
  },
  {
    state: "off in Eido",
    render: pure({ connector: "off" }),
    role: "status",
    selector: LINE,
    message: "Run this on the Mac, in the eido folder:",
  },
  {
    state: "names not asked for",
    render: pure({ contacts: "not_asked", open: 0 }),
    role: "status",
    selector: LINE,
    message: "The Mac will ask whether eido may see the names in Contacts.",
  },
  {
    state: "nobody chosen",
    render: pure({ open: 0 }),
    role: "status",
    selector: LINE,
    message: "eido reads no texts until you choose who.",
  },
  {
    state: "choice unreadable",
    render: pure({ open: null }),
    role: "status",
    selector: LINE,
    message: "eido could not read your choice.",
  },
  {
    state: "sending not checked",
    render: pure({ sending: "not_checked" }),
    role: "status",
    selector: LINE,
    message: "The Mac will ask to let eido control Messages. Nothing is sent.",
  },
  {
    state: "sending not allowed",
    render: pure({ sending: "not_allowed" }),
    role: "status",
    selector: LINE,
    message:
      "On the Mac, open System Settings › Privacy & Security › Automation and turn on Messages under “node”, the program that runs eido.",
  },
  {
    state: "no account in Messages",
    render: pure({ sending: "no_account" }),
    role: "status",
    selector: LINE,
    message: "On the Mac, open Messages and sign in under Settings › iMessage.",
  },
  {
    state: "sending check failed",
    render: pure({ sending: "failed" }),
    role: "status",
    selector: LINE,
    message: "Look for a question on the Mac's screen, then check again.",
  },
  {
    state: "a press that did not reach the gate",
    render: pure({ sending: "not_checked" }, "failed"),
    role: "alert",
    message: "That did not go through. Try again.",
  },
  {
    state: "all done",
    render: pure({}),
    role: "status",
    selector: LINE,
    message: "3 chats open · sends over iMessage and SMS",
  },
])

describe("using the card", () => {
  let container: HTMLElement
  let root: Root

  beforeEach(() => {
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
    choose.mockClear()
    setUp.mockClear()
  })
  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  const buttons = () => [...container.querySelectorAll("button")]
  const names = () => buttons().map((b) => b.textContent)
  async function press(name: string) {
    const found = buttons().find((b) => b.textContent === name)
    if (found === undefined) throw new Error(`no button ${name}`)
    await act(async () => {
      found.click()
      await settle()
    })
  }
  const line = () => container.querySelector(LINE)?.textContent

  /** Answers each address in turn from its list; the last answer repeats. */
  async function render(
    answers: Record<string, (() => Response)[]>,
    brought?: BroughtStep
  ) {
    const calls: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${url}`)
        const list = answers[url] ?? []
        const next = list.length > 1 ? list.shift() : list[0]
        return next === undefined
          ? Promise.reject(new TypeError("net"))
          : Promise.resolve(next())
      })
    )
    await act(async () => {
      root.render(<Wired brought={brought} />)
      await settle()
    })
    return calls
  }
  const say = (over: Partial<GateMessagesSetup>) => () =>
    Response.json(setup(over))

  test("goes from the guided setup to one line, one step at a time", async () => {
    const calls = await render({
      [READ]: [
        say({ reader: "not_installed", contacts: "unknown", open: null }),
        say({ contacts: "not_asked", open: 0, sending: "not_checked" }),
      ],
      [`${READ}/contacts`]: [say({ open: 0, sending: "not_checked" })],
    })
    expect(container.textContent).toContain("Messages readerNot installed")
    // The command and the Mac's setting are said in the guided setup only.
    expect(container.querySelector("code")).toBeNull()
    expect(names()).toEqual(["", "Set it up"])
    await press("Set it up")
    expect(setUp).toHaveBeenCalledOnce()
    // Back from there, the card reads the Mac again.
    await act(async () => {
      connectionsChanged()
      await settle()
    })
    expect(names()).toEqual(["Show names", "Not now"])
    await press("Show names")
    expect(names()).toEqual(["Choose who"])
    await press("Choose who")
    expect(choose).toHaveBeenCalledOnce()
    expect(calls).toEqual([
      `GET ${READ}`,
      `GET ${READ}`,
      `POST ${READ}/contacts`,
    ])
  })

  test("Not now goes past the names", async () => {
    await render({ [READ]: [say({ contacts: "not_asked", open: 0 })] })
    await press("Not now")
    expect(line()).toBe("eido reads no texts until you choose who.")
  })

  test("Check sending waits for the Mac, then shows the result", async () => {
    let answer: (response: Response) => void = noop
    await render({ [READ]: [say({ sending: "not_checked" })] })
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)))
    )
    await press("Check sending")
    const waiting = buttons().find(
      (b) => b.textContent === "Answer on the Mac…"
    )
    expect(waiting?.disabled).toBe(true)
    await act(async () => {
      answer(Response.json(setup()))
      await settle()
    })
    expect(line()).toBe("3 chats open · sends over iMessage and SMS")
    expect(names()).toEqual(["Change who"])
  })

  test("a failed read is tried again on a press", async () => {
    await render({
      [READ]: [() => Response.json({}, { status: 502 }), say({})],
    })
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
    await press("Try again")
    expect(line()).toBe("3 chats open · sends over iMessage and SMS")
  })

  test("shows one step and, once someone is chosen, how many are open", async () => {
    await render({
      [READ]: [say({ sending: "no_account", contacts: "not_asked", open: 1 })],
    })
    expect(
      [...container.querySelectorAll("li")].map((item) => item.textContent)
    ).toEqual([
      "SendingNo accountOn the Mac, open Messages and sign in under Settings › iMessage.Check sending",
      "1 chat openChange who",
    ])
    expect(
      [...container.querySelectorAll("[data-mark]")].map((dot) =>
        dot.getAttribute("data-mark")
      )
    ).toEqual(["stopped", "so"])
  })

  test("the step the owner came for goes first, runs only on a press, then the rest follows", async () => {
    const missing = { open: 0, sending: "not_checked" } as const
    const calls = await render(
      {
        [READ]: [say(missing)],
        [`${READ}/sending`]: [say({ open: 0 })],
      },
      "sending"
    )
    expect(calls).toEqual([`GET ${READ}`])
    await press("Check sending")
    expect(calls).toEqual([`GET ${READ}`, `POST ${READ}/sending`])
    expect(names()).toEqual(["Choose who"])
  })

  test("names the owner came for can be left, also where macOS refused them", async () => {
    await render({ [READ]: [say({ contacts: "denied" })] }, "names")
    expect(line()).toContain("Privacy & Security › Contacts")
    expect(names()).toEqual(["Check again", "Not now", "Change who"])
    await press("Not now")
    expect(line()).toBe("3 chats open · sends over iMessage and SMS")
  })

  test("a choice confirmed on another card is counted here", async () => {
    await render({ [READ]: [say({ open: 3 }), say({ open: 1 })] })
    await act(async () => {
      connectionsChanged()
      await settle()
    })
    expect(line()).toBe("1 chat open · sends over iMessage and SMS")
  })

  test("a check that fails leaves the step on screen", async () => {
    await render({
      [READ]: [
        say({ reader: "failed" }),
        () => Response.json({}, { status: 502 }),
      ],
    })
    await press("Check again")
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "That did not go through. Try again."
    )
    expect(line()).toBe("It did not give a usable answer.")
  })

  test("an expired session sends the owner to unlock", async () => {
    const replace = vi.fn()
    vi.stubGlobal("location", {
      ...window.location,
      replace,
      pathname: "/",
      search: "?open=messages",
    })
    await render({ [READ]: [() => Response.json({}, { status: 401 })] })
    expect(String(replace.mock.calls[0]?.[0])).toContain("/unlock")
  })

  test("the command can be copied, and says when it could not", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(() =>
      Promise.resolve()
    )
    vi.stubGlobal("navigator", { clipboard: { writeText } })
    await render({ [READ]: [say({ reader: "not_running" })] })
    await press("Copy")
    expect(writeText).toHaveBeenCalledWith("pnpm install:messages-reader")
    expect(names()).toContain("Copied")
    writeText.mockRejectedValueOnce(new Error("blocked"))
    await press("Copied")
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not copy. Select the command instead."
    )
  })
})
