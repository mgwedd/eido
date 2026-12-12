// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AdminDevView, DevBody } from "../components/admin-dev-view"
import {
  coreLog,
  gateLog,
  populated,
  server,
  TRACE,
  webLog,
} from "./fixtures/dev-panel"
import { waitUntil, WAITING_TEST_TIMEOUT_MS } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
let calls: string[]
let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  })

function answer(url: string): Response {
  switch (url) {
    case "/dev/diagnostics":
      return json(server({ gate: gateLog, core: coreLog, web: webLog }))
    case "/healthz":
      return new Response("ok")
    case "/api/gate/passkey/status":
      return json({ enrolled: true, revoked: false, sessionExpiresAt: null })
    case "/api/gate/audit/control":
      return json({ enforced: false })
    case "/api/core/connectors/health":
      return json({
        connectors: [
          {
            name: "simplefin",
            health: "open",
            consecutiveFailures: 4,
            unavailable: "session_unavailable",
            lastError: "egress refused: connector_disabled",
            nextAttemptAt: "2026-12-01T10:05:00.000Z",
          },
        ],
      })
    default:
      return new Response(null, { status: 404 })
  }
}

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  calls = []
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string) => {
      calls.push(input)
      return Promise.resolve(answer(input))
    })
  )
  writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve())
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const button = (name: string) => {
  const found = [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name
  )
  if (found === undefined) throw new Error(`no button ${name}`)
  return found
}
const click = async (element: HTMLElement) => {
  await act(async () => {
    element.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
const diagnosticsReads = () =>
  calls.filter((c) => c === "/dev/diagnostics").length
const logTexts = () =>
  [...container.querySelectorAll('[aria-label="Log lines"] li')].map((li) =>
    li.getAttribute("data-level")
  )

async function mount() {
  await act(async () => {
    root.render(<AdminDevView />)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await waitUntil(
    () => container.querySelector('[aria-label="Log lines"]') !== null,
    "the panel did not load"
  )
}

describe("AdminDevView", () => {
  it(
    "shows the connector's refusal code with its hint, the web version and the settings by name",
    async () => {
      vi.stubEnv("NEXT_PUBLIC_APP_VERSION", "0.0.1")
      vi.stubEnv("NEXT_PUBLIC_BUILD_ID", "abc1234")
      await mount()
      const text = container.textContent ?? ""
      expect(text).toContain("0.0.1 (abc1234)")
      expect(text).toContain("connector_disabled")
      expect(text).toContain("4 failures")
      expect(text).toContain("session unavailable")
      expect(text).toContain("next try 2026-12-01T10:05:00.000Z")
      expect(text).toContain(
        "The connector is not pinned in the gate. Connect it on /connectors; the gate pins its reviewed manifest when it does."
      )
      expect(text).toContain("EIDO_GATE_DATA_DIR set")
      expect(text).toContain("EIDO_TAILNET_HOST unset")
      expect(text).toContain("core.log ok")
      expect(text).toContain("passkeyenrolled, no session")
      expect(text).toContain("gate controlnot enforced")
      const error = container.querySelector('[data-level="error"]')
      expect(error?.className).toContain("border-destructive")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  it(
    "filters the log by service and level",
    async () => {
      await mount()
      expect(logTexts()).toEqual(["warn", "info", "info", "error"])
      await click(button("web"))
      expect(logTexts()).toEqual(["warn", "info", "info"])
      await click(button("core"))
      expect(logTexts()).toEqual(["warn", "info"])
      await click(button("info"))
      expect(logTexts()).toEqual(["warn"])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  it(
    "reads again on Refresh now and every interval until paused",
    async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
      await mount()
      expect(diagnosticsReads()).toBe(1)
      await click(button("Refresh now"))
      await waitUntil(
        () => diagnosticsReads() === 2,
        "Refresh now did not read again"
      )
      await act(async () => {
        vi.advanceTimersByTime(10_000)
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      await waitUntil(
        () => diagnosticsReads() === 3,
        "the interval did not read again"
      )
      await click(button("Pause"))
      expect(container.textContent).toContain("Paused")
      await act(async () => {
        vi.advanceTimersByTime(30_000)
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(diagnosticsReads()).toBe(3)
      await click(button("Resume"))
      expect(container.textContent).toContain("Refreshing every 10 s")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  it(
    "copies the report and says whether it worked",
    async () => {
      await mount()
      await click(button("Copy report"))
      expect(writeText).toHaveBeenCalledTimes(1)
      const report = String(writeText.mock.calls[0]?.[0])
      expect(report).toContain(
        "simplefin: open, 4 failures egress refused: connector_disabled"
      )
      expect(
        container.querySelector('[data-region="notice"]')?.textContent
      ).toBe("Report copied.")
      writeText.mockImplementationOnce(() =>
        Promise.reject(new Error("denied"))
      )
      await click(button("Copy report"))
      expect(
        container.querySelector('[data-region="notice"]')?.textContent
      ).toBe("Could not copy the report.")
    },
    WAITING_TEST_TIMEOUT_MS
  )
})

const notice = () =>
  container.querySelector('[data-region="notice"]')?.textContent

describe("Copy logs and Copy trace", () => {
  it(
    "copies the last 30 s of every log as redacted JSONL, or the window chosen",
    async () => {
      await mount()
      // The core record is 30 s old, the gate warning 29.5 s and the listening record 32 s.
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(new Date("2026-12-01T10:00:32.500Z"))
      await click(button("Copy logs"))
      expect(writeText).toHaveBeenLastCalledWith(
        '{"ts":"2026-12-01T10:00:02.500Z","level":"info","component":"core","event":"request.start","trace":"a1b2c3d4e5f60718","route":"/sync/simplefin"}\n' +
          '{"ts":"2026-12-01T10:00:03.000Z","level":"warn","component":"gate","event":"egress.refused","trace":"a1b2c3d4e5f60718","route":"/egress/simplefin","status":403,"reason":"connector_unknown"}\n'
      )
      expect(notice()).toBe("Copied 2 records.")
      await click(button("2 min"))
      await click(button("Copy logs"))
      expect(String(writeText.mock.calls.at(-1)?.[0]).split("\n")[0]).toBe(
        '{"ts":"2026-12-01T10:00:01.000Z","level":"info","component":"gate","event":"listening","listener":"phone"}'
      )
      expect(notice()).toBe("Copied 3 records.")
      writeText.mockImplementationOnce(() =>
        Promise.reject(new Error("denied"))
      )
      await click(button("Copy logs"))
      expect(notice()).toBe("Could not copy the logs.")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  it(
    "copies every record of a row's trace, from every log",
    async () => {
      await mount()
      const copy = container.querySelector<HTMLButtonElement>(
        '[aria-label="Log lines"] li[data-level="warn"] button'
      )
      expect(copy?.textContent?.trim()).toBe("Copy trace")
      expect(container.textContent).toContain(`trace ${TRACE.slice(0, 8)}`)
      if (copy === null) throw new Error("no Copy trace button")
      await click(copy)
      expect(writeText).toHaveBeenLastCalledWith(
        '{"ts":"2026-12-01T10:00:02.500Z","level":"info","component":"core","event":"request.start","trace":"a1b2c3d4e5f60718","route":"/sync/simplefin"}\n' +
          '{"ts":"2026-12-01T10:00:03.000Z","level":"warn","component":"gate","event":"egress.refused","trace":"a1b2c3d4e5f60718","route":"/egress/simplefin","status":403,"reason":"connector_unknown"}\n'
      )
      expect(notice()).toBe("Copied 2 records of the trace.")
      writeText.mockImplementationOnce(() =>
        Promise.reject(new Error("denied"))
      )
      await click(copy)
      expect(notice()).toBe("Could not copy the trace.")
    },
    WAITING_TEST_TIMEOUT_MS
  )
})

describe("DevBody", () => {
  const render = (data: typeof populated) => {
    act(() => {
      root.render(
        <DevBody
          state={{ status: "ready", data }}
          filters={{
            services: ["gate", "core", "web", "supervisor"],
            levels: ["error", "warn", "info", "debug"],
          }}
          paused={false}
          notice=""
          onFilters={() => {}}
          onTogglePause={() => {}}
          onRefresh={() => {}}
          onCopy={() => {}}
        />
      )
    })
  }

  it("says when core gave no connector health, none, or a refusal", () => {
    render({
      ...populated,
      core: { kind: "refused", latencyMs: 2, status: 502 },
    })
    expect(container.textContent).toContain(
      "Core did not answer with connector health."
    )
    expect(container.textContent).toContain("refused 502")
    render({ ...populated, core: { kind: "invalid", latencyMs: 2 } })
    expect(container.textContent).toContain("answer did not match its schema")
    render({ ...populated, core: { kind: "ok", latencyMs: 2, connectors: [] } })
    expect(container.textContent).toContain("No connectors.")
  })

  it("says when the server gave no settings, and marks a down web", () => {
    render({ ...populated, server: null, web: { state: "down", latencyMs: 1 } })
    expect(container.textContent).toContain(
      "The web server did not answer with its settings."
    )
    expect(
      container.querySelector('[data-region="summary"]')?.textContent
    ).toBe("Not answering: web.")
  })

  it("disables Copy report until data is read", () => {
    act(() => {
      root.render(
        <DevBody
          state={{ status: "loading" }}
          filters={{ services: [], levels: [] }}
          paused
          notice=""
          onFilters={() => {}}
          onTogglePause={() => {}}
          onRefresh={() => {}}
          onCopy={() => {}}
        />
      )
    })
    expect(button("Copy report").disabled).toBe(true)
  })
})
