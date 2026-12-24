// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { ActivityView } from "../components/activity-view"
import { AdminProvider } from "../components/admin-step-up"
import { ConnectionsView } from "../components/connections-view"
import {
  ExecOutcomeSection,
  useNotRun,
} from "../components/exec-outcome-section"
import { autoRow, chainOk, intentRow } from "./fixtures/activity"
import { drive, gmail } from "./fixtures/connectors"
import { failedRow } from "./fixtures/exec-outcome"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const noop = () => undefined
/** The section with the list it reads. */
function Listed({
  onSettled,
  ...props
}: Omit<Parameters<typeof ExecOutcomeSection>[0], "state"> & {
  onSettled: () => void
}) {
  return <ExecOutcomeSection state={useNotRun(onSettled)} {...props} />
}

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined }),
  usePathname: () => "/",
}))

let container: HTMLElement
let root: Root
/** What each path answers now; a path that is not here is a network failure. */
let answers: Record<string, unknown>

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const path = url.split("?")[0] ?? ""
      return path in answers
        ? Promise.resolve(Response.json(answers[path]))
        : Promise.reject(new TypeError("network"))
    })
  )
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const settled = (action: () => void) =>
  act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

let clock = Date.now()
const comeBack = () =>
  settled(() => {
    clock += 60_000
    vi.spyOn(Date, "now").mockReturnValue(clock)
    window.dispatchEvent(new Event("focus"))
  })

const AUDIT = "/api/gate/audit"
const CONNECTORS = "/api/gate/connector-settings"
const NOT_RUN = "/api/gate/executions/not-run"

test("Activity lists what happened while the owner was away, and loads after an outage", async () => {
  answers = { "/api/gate/audit/chain": chainOk }
  const rows = () => container.querySelectorAll("li[data-kind]").length
  await settled(() => root.render(<ActivityView />))
  expect(rows()).toBe(0)
  answers[AUDIT] = { entries: [autoRow] }
  await comeBack()
  expect(rows()).toBe(1)
  answers[AUDIT] = { entries: [intentRow, autoRow] }
  await comeBack()
  expect(rows()).toBe(2)
  delete answers[AUDIT]
  await comeBack()
  expect(rows()).toBe(2)
})

test("Connections shows a repair made elsewhere, and keeps what it shows when the gate is away", async () => {
  answers = { [CONNECTORS]: { connectors: [{ ...gmail, enabled: false }] } }
  const gmailSays = () =>
    container.querySelector('section[aria-label="Gmail"]')?.textContent
  await settled(() =>
    root.render(
      <AdminProvider>
        <ConnectionsView params={{ connector: "gmail" }} size="card" />
      </AdminProvider>
    )
  )
  expect(gmailSays()).toContain("Gmail is paused")
  answers = { [CONNECTORS]: { connectors: [gmail, drive] } }
  await comeBack()
  expect(gmailSays()).toContain("Gmail is working")
  answers = {}
  await comeBack()
  expect(gmailSays()).toContain("Gmail is working")
})

test("a write that failed meanwhile appears under Did not run", async () => {
  answers = { [NOT_RUN]: { items: [] } }
  await settled(() => root.render(<Listed onSettled={noop} />))
  expect(container.querySelectorAll("li[data-outcome]")).toHaveLength(0)
  answers = { [NOT_RUN]: { items: [failedRow] } }
  await comeBack()
  expect(container.querySelectorAll("li[data-outcome]")).toHaveLength(1)
})
