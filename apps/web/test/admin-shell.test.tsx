// @vitest-environment happy-dom
/* eslint-disable @typescript-eslint/require-await -- fetch stubs return promises */
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AdminError, AdminUnreachable } from "../components/admin-shell"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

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
})

describe("AdminUnreachable and AdminError", () => {
  it("announce the message alone and Retry calls back", async () => {
    const retry = vi.fn()
    await act(async () => {
      root.render(
        <>
          <AdminUnreachable onRetry={retry} />
          <AdminError
            message="Could not read the models from the gate."
            onRetry={retry}
          />
        </>
      )
    })
    expect(
      [...container.querySelectorAll('[role="alert"]')].map(
        (a) => a.textContent
      )
    ).toEqual([
      "Can't reach the gate on the host.",
      "Could not read the models from the gate.",
    ])
    for (const button of container.querySelectorAll("button")) button.click()
    expect(retry).toHaveBeenCalledTimes(2)
  })
})
