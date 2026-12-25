// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import {
  OpenThingProvider,
  ThingTitleProvider,
} from "../components/things/context"
import { ServerFactsProvider } from "../components/things/server-facts"
import { AdminStatusView } from "../components/admin-status-view"
import {
  doctorAllOk,
  doctorMixed,
  job,
  llamaOnly,
  portInUse,
  running,
  stackAvailable,
  stackUnavailable,
  starting,
  stopped,
  updateWaits,
} from "./fixtures/admin-status"
import {
  backupFresh,
  backupNeverRun,
  backupStale,
  chainBroken,
  chainOk,
} from "./fixtures/settings"

const admin = vi.hoisted(() => ({
  elevated: vi.fn(),
  tapped: vi.fn(),
  sessionEnded: vi.fn(),
}))
vi.mock("../components/admin-step-up", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useAdmin: () => admin,
}))

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root

beforeEach(() => {
  // Every prompt is confirmed at once.
  for (const confirm of [admin.elevated, admin.tapped])
    confirm.mockImplementation((_what: unknown, run: () => unknown) => run())
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  admin.elevated.mockReset()
  admin.tapped.mockReset()
  admin.sessionEnded.mockReset()
})

const urlOf = (input: Parameters<typeof fetch>[0]) =>
  typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url

const apiError = (status: number, code: string) =>
  Response.json({ code, message: code }, { status })

type Table = Record<string, () => Response>

/** Answers each gate path from `table`; the table can change between calls. */
function gate(table: Table) {
  const fetchMock = vi.fn<typeof fetch>((input) => {
    const path = urlOf(input).replace("/api/gate", "")
    const make = table[path]
    return Promise.resolve(make ? make() : apiError(404, "not_found"))
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

const healthy = (processes = running, enabled = true): Table => ({
  "/admin/stack": () => Response.json(stackAvailable(processes)),
  "/admin/doctor": () => Response.json(doctorMixed),
  "/admin/login-item": () => Response.json({ enabled }),
  "/backup/status": () => Response.json(backupFresh),
  "/audit/chain": () => Response.json(chainOk),
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

async function render(size?: "card" | "full") {
  await act(async () => {
    root.render(<AdminStatusView size={size} />)
    await settle()
  })
}

async function click(element: Element | null | undefined) {
  expect(element).toBeTruthy()
  await act(async () => {
    ;(element as HTMLElement).click()
    await settle()
  })
}

/** A button by its accessible name. */
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) =>
    (b.getAttribute("aria-label") ?? b.textContent ?? "").includes(label)
  )
const status = () =>
  container.querySelector('[data-slot="stack-message"]')?.textContent
const ALL_RUNNING = "Core Running, Gate Running, AI model Running, App Running"
const alert = () => container.querySelector('[role="alert"]')?.textContent
const callsTo = (fetchMock: ReturnType<typeof gate>, path: string) =>
  fetchMock.mock.calls.filter(([url]) => url === `/api/gate${path}`)

const partRows = () => [
  ...container.querySelectorAll('[aria-label="Parts of eido"] li'),
]

test("shows the four parts, with controls only for Core and the AI model", async () => {
  gate(healthy())
  await render()
  expect(partRows().map((r) => r.textContent)).toEqual([
    "CoreRunningRestartTurn off",
    "GateRunning",
    "AI modelRunningRestartTurn off",
    "AppRunning",
  ])
  expect(button("Turn on")).toBeUndefined()
})

test("one part is turned off by itself", async () => {
  const table = healthy()
  const fetchMock = gate(table)
  table["/admin/stack/stop"] = () => Response.json(job(running))
  await render()
  await click(button("Turn off AI model"))
  expect(admin.tapped).toHaveBeenCalledWith(
    {
      action: "Turn off AI model",
      fields: [
        [
          "Effect",
          "No answers from the model on your Mac until you turn it on",
        ],
      ],
    },
    expect.any(Function)
  )
  expect(callsTo(fetchMock, "/admin/stack/stop")[0]?.[1]?.body).toBe(
    JSON.stringify({ names: ["llama"] })
  )
})

test("a part that cannot run says why and has no switch", async () => {
  gate(healthy(llamaOnly))
  await render()
  expect(partRows()[2]?.textContent).toBe(
    "AI modelUnavailable. llama-server exited with code 1"
  )
})

test("Restart is an elevated call that posts both names and then follows the job", async () => {
  const table = healthy()
  const fetchMock = gate(table)
  table["/admin/stack/restart"] = () =>
    Response.json(job(starting), { status: 202 })
  await render()
  await click(button("Restart both"))
  expect(admin.elevated).toHaveBeenCalledWith(
    "Restart Core and AI model",
    expect.any(Function)
  )
  const [, init] = callsTo(fetchMock, "/admin/stack/restart")[0] ?? []
  expect(init?.method).toBe("POST")
  expect(init?.body).toBe(JSON.stringify({ names: ["core", "llama"] }))
  expect(status()).toBe("Starting Core and AI model…")
  expect(button("Turn both off")).toBeUndefined()
})

test("the controls are disabled and the live region says what is happening while the call runs", async () => {
  gate(healthy())
  let finish: (value: unknown) => void = () => undefined
  admin.elevated.mockImplementation(
    () => new Promise((resolve) => (finish = resolve))
  )
  await render()
  await click(button("Restart both"))
  expect(status()).toBe("Restarting Core and AI model…")
  expect(button("Turn both off")?.disabled).toBe(true)
  await act(async () => {
    finish({ kind: "cancelled" })
    await settle()
  })
  expect(status()).toBe(ALL_RUNNING)
  expect(button("Turn both off")?.disabled).toBe(false)
})

test("closing the prompt changes nothing and says nothing", async () => {
  gate(healthy())
  admin.tapped.mockResolvedValue({ kind: "cancelled" })
  await render()
  await click(button("Turn both off"))
  expect(alert()).toBeUndefined()
  expect(status()).toBe(ALL_RUNNING)
})

test("both off offers one way to turn both on, which posts to /admin/stack/start", async () => {
  const table = healthy(stopped)
  const fetchMock = gate(table)
  table["/admin/stack/start"] = () =>
    Response.json(job(starting), { status: 202 })
  await render()
  expect(status()).toBe("eido cannot answer or sync until these are on.")
  expect(button("Turn both off")).toBeUndefined()
  expect(button("Restart both")).toBeUndefined()
  await click(button("Turn both on"))
  expect(callsTo(fetchMock, "/admin/stack/start")).toHaveLength(1)
  expect(status()).toBe("Starting Core and AI model…")
})

test("a refused job shows its reason and keeps the controls", async () => {
  const table = healthy()
  gate(table)
  table["/admin/stack/stop"] = () => apiError(503, "busy")
  await render()
  await click(button("Turn both off"))
  expect(alert()).toBe("Something else is starting or stopping.")
  expect(button("Turn both off")?.disabled).toBe(false)
})

test("an unrecognised refusal falls back to the verb", async () => {
  const table = healthy()
  gate(table)
  table["/admin/stack/stop"] = () => apiError(502, "supervisor_failed")
  await render()
  await click(button("Turn both off"))
  expect(alert()).toBe("Could not stop Core and AI model.")
})

test("a job answer that does not match the schema is reported, not shown as success", async () => {
  const table = healthy()
  gate(table)
  table["/admin/stack/stop"] = () => Response.json({ nope: true })
  await render()
  await click(button("Turn both off"))
  expect(alert()).toBe("Could not stop Core and AI model.")
})

test("turning both off says what stops before the tap, and asks for no passkey", async () => {
  gate(healthy())
  admin.tapped.mockResolvedValue({ kind: "cancelled" })
  await render()
  await click(button("Turn both off"))
  expect(admin.tapped).toHaveBeenCalledWith(
    {
      action: "Turn off Core and AI model",
      fields: [
        [
          "Effect",
          "No answers, no sync and nothing new for you until you turn it on",
        ],
      ],
    },
    expect.any(Function)
  )
  expect(admin.elevated).not.toHaveBeenCalled()
})

test("losing the gate during a job shows the unreachable state", async () => {
  gate(healthy())
  admin.tapped.mockResolvedValue({ kind: "unreachable" })
  await render()
  await click(button("Turn both off"))
  expect(alert()).toContain(
    "No answer from your Mac. Check that Tailscale is connected."
  )
})

test("while the supervisor reports a job running, the processes are read again until it settles", async () => {
  vi.useFakeTimers()
  const table = healthy(starting)
  const fetchMock = gate(table)
  await act(async () => {
    root.render(<AdminStatusView />)
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(status()).toBe("Starting Core and AI model…")
  table["/admin/stack"] = () => Response.json(stackAvailable(running))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000)
  })
  expect(status()).toBe(ALL_RUNNING)
  expect(callsTo(fetchMock, "/admin/stack")).toHaveLength(2)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000)
  })
  expect(callsTo(fetchMock, "/admin/stack")).toHaveLength(2)
})

test("supervisor down hides the controls and the checks and shows no part", async () => {
  const fetchMock = gate({
    "/admin/stack": () => Response.json(stackUnavailable),
  })
  await render()
  expect(container.querySelector("code")?.textContent).toBe("pnpm stack:status")
  expect(partRows()).toHaveLength(0)
  expect(button("Turn")).toBeUndefined()
  expect(container.textContent).not.toContain("Checks")
  expect(callsTo(fetchMock, "/admin/doctor")).toHaveLength(0)
})

test("Retry reads the gate again after an error", async () => {
  const table: Table = { "/admin/stack": () => apiError(500, "internal") }
  const fetchMock = gate(table)
  await render()
  expect(alert()).toContain("eido's state could not be read.")
  Object.assign(table, healthy())
  await click(button("Retry"))
  expect(callsTo(fetchMock, "/admin/stack")).toHaveLength(2)
  expect(status()).toBe(ALL_RUNNING)
})

test("an ended session sends the owner to sign in and shows no content", async () => {
  gate({ "/admin/stack": () => apiError(401, "unauthenticated") })
  await render()
  expect(admin.sessionEnded).toHaveBeenCalledTimes(1)
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "Checking how eido is…"
  )
})

test("Start at login shows its state and turning it off is a tap", async () => {
  const table = healthy(running, true)
  const fetchMock = gate(table)
  table["/admin/login-item"] = () => Response.json({ enabled: true })
  await render()
  const toggle = container.querySelector('[role="switch"]')
  expect(toggle?.getAttribute("aria-checked")).toBe("true")
  table["/admin/login-item"] = () => Response.json({ enabled: false })
  await click(toggle)
  expect(admin.tapped).toHaveBeenCalledWith(
    {
      action: "Stop starting eido at login",
      fields: [["Effect", "After a restart you start eido yourself"]],
    },
    expect.any(Function)
  )
  expect(admin.elevated).not.toHaveBeenCalled()
  const post = callsTo(fetchMock, "/admin/login-item").find(
    ([, init]) => init?.method === "POST"
  )
  expect(post?.[1]?.body).toBe(JSON.stringify({ enabled: false }))
  expect(
    container.querySelector('[role="switch"]')?.getAttribute("aria-checked")
  ).toBe("false")
})

test("turning Start at login on asks for the matching elevated action", async () => {
  const table = healthy(running, false)
  gate(table)
  await render()
  table["/admin/login-item"] = () => Response.json({ enabled: true })
  await click(container.querySelector('[role="switch"]'))
  expect(admin.elevated).toHaveBeenCalledWith(
    "Start eido at login",
    expect.any(Function)
  )
})

test("a refused login item change keeps the switch and says so", async () => {
  const table = healthy(running, true)
  gate(table)
  await render()
  table["/admin/login-item"] = () => apiError(502, "supervisor_failed")
  await click(container.querySelector('[role="switch"]'))
  expect(alert()).toBe("Could not change Start at login.")
  expect(
    container.querySelector('[role="switch"]')?.getAttribute("aria-checked")
  ).toBe("true")
})

test("losing the gate while changing the login item shows the unreachable state", async () => {
  gate(healthy())
  admin.tapped.mockResolvedValue({ kind: "unreachable" })
  await render()
  await click(container.querySelector('[role="switch"]'))
  expect(alert()).toContain(
    "No answer from your Mac. Check that Tailscale is connected."
  )
})

test("on a platform without a login item the row links the issue and has no switch", async () => {
  const table = healthy()
  gate(table)
  table["/admin/login-item"] = () => apiError(501, "unsupported_platform")
  await render()
  expect(container.querySelector('[role="switch"]')).toBeNull()
  expect(container.textContent).toContain("Not on Windows yet, issue 455")
  expect(container.querySelector("a")?.getAttribute("href")).toBe(
    "https://github.com/mgwedd/eido/issues/455"
  )
})

test("a login item that cannot be read says so without a switch", async () => {
  const table = healthy()
  gate(table)
  table["/admin/login-item"] = () => apiError(502, "supervisor_failed")
  await render()
  expect(container.querySelector('[role="switch"]')).toBeNull()
  expect(container.textContent).toContain("Could not read this setting.")
})

test("checks list failures and warnings with their fixes, and fold the OK ones", async () => {
  gate(healthy())
  await render()
  expect(container.textContent).toContain("3 OK · 2 warnings · 1 failed")
  const issues = [
    ...container.querySelectorAll('[aria-label="Needs a look"] li'),
  ]
  expect(issues.map((li) => li.textContent)).toEqual([
    "Failed: llama is not answering on its port.Start llama: press Restart.",
    "Warning: The keychain is locked.Unlock the keychain on the Mac.",
    "Warning: MagicDNS is off.",
  ])
  expect(container.querySelector('[aria-label="OK"]')).toBeNull()
  const fold = button("3 more OK")
  expect(fold?.getAttribute("aria-expanded")).toBe("false")
  await click(fold)
  expect(fold?.getAttribute("aria-expanded")).toBe("true")
  expect(
    [...container.querySelectorAll('[aria-label="OK"] li')].map(
      (li) => li.textContent
    )
  ).toEqual([
    "OK: Node 22 found.",
    "OK: Sealed tokens readable.",
    "OK: Ports are free.",
  ])
})

test("with nothing to fix the OK checks are listed, with no fold", async () => {
  const table = healthy()
  gate(table)
  table["/admin/doctor"] = () => Response.json(doctorAllOk)
  await render()
  expect(button("more OK")).toBeUndefined()
  expect(container.querySelectorAll('[aria-label="OK"] li')).toHaveLength(2)
})

test("a doctor read that fails says so in the Checks card", async () => {
  const table = healthy()
  gate(table)
  table["/admin/doctor"] = () => apiError(502, "supervisor_failed")
  await render()
  expect(container.textContent).toContain("Could not read the checks.")
})

test("a waiting update shows with its command, and every check that shares an id is listed", async () => {
  const consoleError = vi.spyOn(console, "error")
  const table = healthy()
  table["/admin/doctor"] = () =>
    Response.json({
      checks: [updateWaits, portInUse("3000 (web)"), portInUse("8791 (gate)")],
    })
  gate(table)
  await render()
  const issues = [
    ...container.querySelectorAll('[aria-label="Needs a look"] li'),
  ].map((row) => row.textContent)
  expect(issues).toEqual([
    "Failed: 3000 (web) is in use.",
    "Failed: 8791 (gate) is in use.",
    "Warning: Pulled but not running yet.pnpm stack:update",
  ])
  // React reports two rows with one key.
  expect(consoleError).not.toHaveBeenCalled()
  consoleError.mockRestore()
})

const slot = (name: string) =>
  container.querySelector(`[data-slot="${name}"]`)?.textContent

test("the last backup shows its time, and says when it is too old or never ran", async () => {
  const table = healthy()
  gate(table)
  await render()
  expect(
    container
      .querySelector('[data-slot="backup"] time')
      ?.getAttribute("datetime")
  ).toBe(backupFresh.lastSuccess)
  expect(slot("backup")).not.toContain("too old")
  table["/backup/status"] = () => Response.json(backupStale)
  await click(button("Check now"))
  expect(slot("backup")).toContain(", too old")
  table["/backup/status"] = () => Response.json(backupNeverRun)
  await click(button("Check now"))
  expect(slot("backup")).toBe("No backup yet")
})

test("Check now reads the record again and shows a break", async () => {
  const table = healthy()
  gate(table)
  await render()
  expect(slot("record")).toBe("Complete, 42 steps")
  table["/audit/chain"] = () => Response.json(chainBroken)
  await click(button("Check now"))
  expect(slot("record")).toBe("Broken at step 7")
  expect(alert()).toBe("A row does not link to the one before it.")
})

test("a session that ended while the record was read sends the owner to sign in", async () => {
  gate({
    ...healthy(),
    "/audit/chain": () => apiError(401, "unauthenticated"),
  })
  await render()
  expect(admin.sessionEnded).toHaveBeenCalledTimes(1)
})

test("the card names its state in the title and shows two checks, then opens full size", async () => {
  const open = vi.fn()
  const title = vi.fn()
  gate(healthy())
  await act(async () => {
    root.render(
      <OpenThingProvider value={open}>
        <ThingTitleProvider value={title}>
          <AdminStatusView size="card" />
        </ThingTitleProvider>
      </OpenThingProvider>
    )
    await settle()
  })
  expect(title).toHaveBeenLastCalledWith("eido needs a look")
  expect(container.textContent).toContain("llama is not answering")
  expect(container.textContent).toContain("The keychain is locked.")
  expect(container.textContent).not.toContain("MagicDNS is off.")
  expect(button("Restart")).toBeUndefined()
  await click(button("1 more, all checks and version"))
  expect(open).toHaveBeenCalledWith("health", {}, { full: true })
})

test("the running commit shows, and the developer panel only where the build has it", async () => {
  vi.stubEnv("NEXT_PUBLIC_APP_VERSION", "9.9.9")
  vi.stubEnv("NEXT_PUBLIC_BUILD_ID", "deadbeef0001")
  const open = vi.fn()
  gate(healthy())
  const show = async (devPanel: boolean) => {
    await act(async () => {
      root.render(
        <OpenThingProvider value={open}>
          <ServerFactsProvider
            value={{ devPanel, runningCommit: "0123456789abcdef0123" }}
          >
            <AdminStatusView />
          </ServerFactsProvider>
        </OpenThingProvider>
      )
      await settle()
    })
  }
  await show(false)
  expect(container.textContent).toContain("9.9.9")
  expect(container.textContent).toContain("0123456789ab")
  expect(container.textContent).not.toContain("deadbeef0001")
  expect(container.textContent).not.toContain("Logs and diagnostics")
  await show(true)
  await click(button("Open"))
  expect(open).toHaveBeenCalledWith("dev", {}, { full: true })
  vi.unstubAllEnvs()
})
