// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, test, vi } from "vitest"
import Page from "../app/page"
import { useServerFacts } from "../components/things/server-facts"
import { withAskThreads } from "./ask-threads-stub"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock("../components/things", async () => ({
  THING_CODE: {
    ...(await import("./fake-things")).THING_CODE,
    day: () =>
      Promise.resolve({
        default: function Facts() {
          return <p data-testid="facts">{JSON.stringify(useServerFacts())}</p>
        },
      }),
  },
}))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  window.sessionStorage.clear()
})

test.each([
  ["production", '{"runningCommit":"4f1c2ab","devPanel":false}'],
  ["development", '{"runningCommit":"4f1c2ab","devPanel":true}'],
])(
  "the page is the chat, and its cards know this process's commit and, in %s, whether it has the developer panel",
  async (env, facts) => {
    vi.stubEnv("NODE_ENV", env)
    vi.stubEnv("EIDO_RUNNING_COMMIT", "4f1c2ab")
    vi.stubGlobal(
      "fetch",
      withAskThreads(() => Promise.resolve(new Response(null, { status: 404 })))
    )
    const container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(Page())
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.querySelector("h1")?.textContent).toBe("eido")
    expect(container.querySelector('[data-testid="facts"]')?.textContent).toBe(
      facts
    )
    act(() => root.unmount())
    container.remove()
  }
)
