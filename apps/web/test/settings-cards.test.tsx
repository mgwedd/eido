// @vitest-environment happy-dom
import { act, type ComponentType } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { GateInferenceRoutes } from "@eido/schemas"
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
import { fromRoutes } from "../lib/admin/inference"
import { holdRoutesDraft } from "../lib/admin/routes-draft"
import { modelList, stackWith } from "./fixtures/admin-model"
import {
  capabilities,
  emptyRoutes,
  routes,
  withKey,
} from "./fixtures/inference"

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
    "/inference/routes": () => Response.json(routes),
    "/inference/capabilities": () => Response.json(capabilities),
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
  holdRoutesDraft(emptyRoutes, null)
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

const outsideMark = () =>
  [...container.querySelectorAll("[data-mark]")]
    .at(-1)
    ?.getAttribute("data-mark")

describe("outside providers in the model card", () => {
  const extraction: GateInferenceRoutes = {
    buckets: [
      {
        name: "Extraction",
        kinds: ["extraction.fields"],
        provider: { vendor: "openai", model: "model-1" },
      },
    ],
  }

  test("a vendor with a key says who, and for how much", async () => {
    await show(ModelCard)
    expect(container.textContent).toContain("Anthropic, for 2 kinds of work")
    expect(outsideMark()).toBe("so")
  })

  test("one kind is one kind", async () => {
    answers["/inference/routes"] = () => Response.json(extraction)
    answers["/inference/capabilities"] = () =>
      Response.json(withKey("openai", true))
    await show(ModelCard)
    expect(container.textContent).toContain("OpenAI, for 1 kind of work")
  })

  test("a vendor without a key is a stop, not a use", async () => {
    answers["/inference/routes"] = () => Response.json(extraction)
    await show(ModelCard)
    expect(container.textContent).toContain("OpenAI has no key")
    expect(outsideMark()).toBe("stopped")
  })

  test("no vendor means everything stays here", async () => {
    answers["/inference/routes"] = () => Response.json(emptyRoutes)
    await show(ModelCard)
    expect(container.textContent).toContain("Off. Everything runs on your Mac")
    expect(outsideMark()).toBe("past")
  })

  test("routes edited but not signed wait for the owner", async () => {
    const draft = fromRoutes(routes)
    holdRoutesDraft(routes, draft.slice(1))
    await show(ModelCard)
    expect(container.textContent).toContain("Your changes are not saved yet")
    expect(outsideMark()).toBe("waits")
  })

  test("Change opens the routes full size; the other button opens who gets what", async () => {
    await show(ModelCard)
    await press("Change outside providers")
    expect(open).toHaveBeenLastCalledWith("model", {}, { full: true })
    await press("See what each one gets")
    // A rule, so that new defaults waiting for an answer do not come up in its place.
    expect(open).toHaveBeenLastCalledWith("access", {
      thing: "area:email",
      party: "claude",
    })
  })

  test("a failed read says so and Retry reads again", async () => {
    answers["/inference/routes"] = () => new Response("{}", { status: 500 })
    await show(ModelCard)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The outside providers could not be read."
    )
    answers["/inference/routes"] = () => Response.json(routes)
    await press("Retry")
    expect(container.textContent).toContain("Anthropic, for")
  })

  test("a session that ended sends the owner to sign in", async () => {
    answers["/inference/routes"] = () => new Response("{}", { status: 401 })
    await show(ModelCard)
    expect(router.push).toHaveBeenCalledWith(expect.stringContaining("/unlock"))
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
