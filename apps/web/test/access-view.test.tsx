// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import nextConfig from "../next.config"
import { AccessView } from "../components/access/access-view"
import { ACCESS_HASH, accessRules, accessView } from "./fixtures/access"
import { json, stubOwnerGate } from "./owner-gate"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
  }: {
    href: string
    children: React.ReactNode
  }) => <a href={href}>{children}</a>,
}))

let container: HTMLElement
let root: Root
beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
async function show(params: Record<string, string> = {}) {
  act(() => root.render(<AccessView params={params} />))
  await settle()
}
async function press(name: string) {
  const button = [...container.querySelectorAll("button")].find(
    (one) => one.textContent === name
  )
  if (button === undefined) throw new Error(`no button ${name}`)
  act(() => button.click())
  await settle()
  await settle()
}

test("closing goes to the gate in one request, over the rules on screen", async () => {
  const closed = accessView({ hash: "c".repeat(64) })
  const calls = stubOwnerGate({
    "/access": json(200, accessView()),
    "/access/close": json(200, closed),
  })
  await show()
  await press("Close access")
  await press("Close now")
  expect(container.textContent).toContain("Done. It took effect at once.")
  const [close] = calls.filter((call) => call.path === "/access/close")
  expect(close?.body).toEqual({
    replaces: ACCESS_HASH,
    rules: accessRules({
      lines: [
        ...accessRules().lines,
        {
          party: "claude",
          thing: "area:email",
          see: 0,
          hide: [
            "numbers",
            "sensitive",
            "contact",
            "amounts",
            "people",
            "when",
          ],
          act: 0,
        },
      ],
    }),
  })
})

test("a session that ended offers the way back here, and a draft stays on screen", async () => {
  window.history.replaceState({}, "", "/settings/access?thing=area:docs")
  const signIn = () =>
    [...container.querySelectorAll("a")]
      .find((link) => link.textContent === "Sign in")
      ?.getAttribute("href")
  const back =
    "/unlock?next=%2Fsettings%2Faccess%3Fthing%3Darea%3Adocs&expired=1"
  stubOwnerGate({ "/access": json(401, {}) })
  await show()
  expect(signIn()).toBe(back)

  stubOwnerGate({
    "/access": json(200, accessView()),
    "/access/close": json(401, {}),
  })
  act(() => root.render(<AccessView key="again" params={{}} />))
  await settle()
  await press("Close access")
  await press("Close now")
  expect(
    container.querySelector("[aria-label=Changes]")?.textContent
  ).toContain("Your session ended. Nothing changed.")
  expect(signIn()).toBe(back)
  expect(container.textContent).toContain("Less for Claude in")
})

test("Retry reads the rules again", async () => {
  stubOwnerGate({ "/access": json(500, {}) })
  await show()
  stubOwnerGate({ "/access": json(200, accessView()) })
  await press("Retry")
  expect(
    container.querySelector('[aria-label="Selected line"] h2')?.textContent
  ).toBe("Email → Claude")
})

test("the page the editor replaces sends an old link here", async () => {
  expect(await nextConfig.redirects?.()).toEqual([
    {
      source: "/settings/assistant",
      destination: "/settings/access",
      permanent: false,
    },
  ])
})
