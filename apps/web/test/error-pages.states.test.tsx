// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import ErrorPage from "@/app/error"
import GlobalError from "@/app/global-error"
import NotFound, { metadata as notFoundMetadata } from "@/app/not-found"
import { describeStates } from "./render-states"

vi.mock("@eido/ui/globals.css", () => ({}))

const failure = Object.assign(new Error("db password is hunter2"), {
  digest: "d1g3st",
})

describeStates("Error page states", [
  {
    state: "a page failed to render",
    render: () => <ErrorPage error={failure} reset={() => {}} />,
    role: "alert",
    message: "This page failed to load.",
  },
])

describeStates("Not found states", [
  {
    state: "no page at the address",
    render: () => <NotFound />,
    role: "status",
    message: "There is no page at this address.",
  },
])

describe("error pages", () => {
  it("shows the digest as a reference and never the error's own text", () => {
    const html = renderToStaticMarkup(
      <ErrorPage error={failure} reset={() => {}} />
    )
    expect(html).toContain("d1g3st")
    expect(html).not.toContain("hunter2")
  })

  it("omits the reference when the error has no digest", () => {
    const html = renderToStaticMarkup(
      <ErrorPage error={new Error("x")} reset={() => {}} />
    )
    expect(html).not.toContain("Reference")
  })

  it("Try again calls reset", () => {
    const reset = vi.fn()
    const container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    act(() => {
      root.render(<ErrorPage error={failure} reset={reset} />)
    })
    const retry = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Try again"
    )
    act(() => {
      retry?.click()
    })
    expect(reset).toHaveBeenCalledTimes(1)
    act(() => root.unmount())
    container.remove()
  })

  it("both pages link home with a full navigation", () => {
    const notFound = renderToStaticMarkup(<NotFound />)
    const failed = renderToStaticMarkup(
      <ErrorPage error={failure} reset={() => {}} />
    )
    expect(notFound).toContain('<a href="/"')
    expect(failed).toContain('<a href="/"')
  })

  it("the global error page renders the failure in its own document", () => {
    const html = renderToStaticMarkup(
      <GlobalError error={failure} reset={() => {}} />
    )
    expect(html.startsWith('<html lang="en"')).toBe(true)
    expect(html).toContain("This page failed to load.")
    expect(html).toContain("d1g3st")
  })

  it("not-found has a page title", () => {
    expect(notFoundMetadata.title).toBe("Not found")
  })
})
