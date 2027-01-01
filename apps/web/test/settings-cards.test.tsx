// @vitest-environment happy-dom
import { act, type ComponentType } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import HealthCard from "../components/health/health-card"
import SetupCard from "../components/setup/setup-card"
import AccessCard from "../components/things/access"
import {
  OpenThingProvider,
  ThingTitleProvider,
  type ThingProps,
} from "../components/things/context"
import DevCard from "../components/things/dev"
import DevicesCard from "../components/things/devices"
import LookCard from "../components/things/look"
import ModelCard from "../components/things/model"
import RecoveryCard from "../components/things/recovery"
import { ServerFactsProvider } from "../components/things/server-facts"
import YouCard from "../components/things/you"
import UpdateCard from "../components/update/update-card"
import { accessView } from "./fixtures/access"
import { modelList, stackWith } from "./fixtures/admin-model"
import { capabilities } from "./fixtures/inference"

const router = vi.hoisted(() => ({ push: vi.fn() }))
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/",
}))

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
/** What each gate path answers now; a path that is not here never answers. */
let answers: Record<string, () => Response>
const open = vi.fn()
const title = vi.fn()

beforeEach(() => {
  answers = {
    "/auth/step-up": () => Response.json({ expiresAt: null }),
    "/admin/models": () => Response.json(modelList),
    "/admin/stack": () => Response.json(stackWith([])),
    "/access": () => Response.json(accessView()),
    "/inference/capabilities": () => Response.json(capabilities),
    "/api/core/ask/readers": () => Response.json({ apple: false }),
  }
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const answer = answers[url.replace("/api/gate", "")]
      return answer
        ? Promise.resolve(answer())
        : new Promise<Response>(() => undefined)
    })
  )
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ""
  vi.unstubAllGlobals()
  open.mockReset()
  title.mockReset()
  router.push.mockReset()
})

const settled = (action: () => void) =>
  act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

const show = (
  Card: ComponentType<ThingProps>,
  size: ThingProps["size"] = "card",
  devPanel = true
) =>
  settled(() =>
    root.render(
      <ServerFactsProvider value={{ devPanel }}>
        <OpenThingProvider value={open}>
          <ThingTitleProvider value={title}>
            <Card params={{}} size={size} />
          </ThingTitleProvider>
        </OpenThingProvider>
      </ServerFactsProvider>
    )
  )

const press = (label: string) =>
  settled(() =>
    [...container.querySelectorAll("button")]
      .find((b) => (b.getAttribute("aria-label") ?? b.textContent) === label)
      ?.click()
  )

describe.each([
  ["you", YouCard],
  ["model", ModelCard],
  ["devices", DevicesCard],
  ["look", LookCard],
  ["setup", SetupCard],
  ["update", UpdateCard],
  ["health", HealthCard],
  ["dev", DevCard],
  ["recovery", RecoveryCard],
  ["access", AccessCard],
] as const)("the %s card", (_, Card) => {
  test.each(["card", "full"] as const)(
    "at %s says it is loading, under no heading of its own and with no link to an old page",
    async (size) => {
      answers = {}
      await show(Card, size)
      expect(container.querySelector('[role="status"]')).not.toBeNull()
      expect(container.querySelectorAll("h1, h2")).toHaveLength(0)
      const links = [...container.querySelectorAll("a")].map((a) =>
        a.getAttribute("href")
      )
      expect(links.filter((href) => href !== "/auth/logout")).toEqual([])
    }
  )
})

test("the developer card is empty in a build without the panel", async () => {
  await show(DevCard, "full", false)
  expect(container.innerHTML).toBe("")
  expect(fetch).not.toHaveBeenCalled()
})

describe("the model card", () => {
  const others = () =>
    [...container.querySelectorAll('[aria-label="Other models"] li')].map(
      (row) => row.textContent
    )

  test("lists the same other models as a card and at full size", async () => {
    await show(ModelCard)
    const card = others()
    expect(card).toHaveLength(5)
    expect(card[0]).toBe("AnthropicNo rule lets it read anythingChange")
    act(() => root.render(null))
    await show(ModelCard, "full")
    expect(others()).toEqual(card)
  })

  test("leads to the rest of the models on the Mac, only from the card", async () => {
    await show(ModelCard)
    await press("All models on your Mac")
    expect(open).toHaveBeenLastCalledWith("model", {}, { full: true })
    act(() => root.render(null))
    await show(ModelCard, "full")
    expect(container.textContent).not.toContain("All models on your Mac")
  })
})

test("while changes are unlocked the card says for how long", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] })
  vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"))
  answers["/auth/step-up"] = () =>
    Response.json({ expiresAt: "2030-01-01T00:04:12.000Z" })
  await show(ModelCard)
  expect(container.textContent).toContain("Unlocked with your passkey, 4:12")
  act(() => {
    vi.advanceTimersByTime(12_000)
  })
  expect(container.textContent).toContain("Unlocked with your passkey, 4:00")
  vi.useRealTimers()
})

test("a model picked in one card shows in the other one on screen", async () => {
  answers["/auth/step-up"] = () =>
    Response.json({ expiresAt: "2099-01-01T00:00:00.000Z" })
  const next = { ...modelList, active: "qwen3.6-35b-a3b" }
  await settled(() =>
    root.render(
      <>
        <ModelCard params={{}} size="card" />
        <ModelCard params={{}} size="full" />
      </>
    )
  )
  answers["/admin/models/qwen3.6-35b-a3b/use"] = () => {
    answers["/admin/models"] = () => Response.json(next)
    return Response.json(next)
  }
  await press("Use Qwen3.6 35B A3B")
  await settled(() => undefined)
  expect(container.querySelector("select")?.value).toBe("qwen3.6-35b-a3b")
})
