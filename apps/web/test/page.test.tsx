import { renderToStaticMarkup } from "react-dom/server"
import { expect, test, vi } from "vitest"
import Page from "../app/(shell)/page"

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }))

test("home page is the Today page", () => {
  const html = renderToStaticMarkup(<Page />)
  expect(html).toContain("<h1")
  expect(html).toContain("Today")
})
