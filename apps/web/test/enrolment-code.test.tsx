// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { GateEnrolmentCodePrepared } from "@eido/schemas"
import { PasskeyManager } from "../components/passkey-manager"
import { prepareControl, submitControl } from "../lib/admin/control"
import { activePasskey } from "./fixtures/settings"

const admin = vi.hoisted(() => ({ signed: vi.fn(), sessionEnded: vi.fn() }))
vi.mock("../components/admin-step-up", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAdmin: () => ({
    elevatedUntil: null,
    elevated: vi.fn(),
    signed: admin.signed,
    sessionEnded: admin.sessionEnded,
  }),
}))
vi.mock("../lib/admin/control", () => ({
  prepareControl: vi.fn(),
  submitControl: vi.fn(),
}))
const prepare = vi.mocked(prepareControl)
const submit = vi.mocked(submitControl)

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const prepared: GateEnrolmentCodePrepared = {
  id: "ctl-1",
  purpose: "policy.set",
  target: "enrolment_code",
  payload: '{"action":"enrolment_code.issue"}',
  payloadHash: "a".repeat(64),
  nonce: "n".repeat(43),
  challenge: "c".repeat(43),
}
const CODE = "4F7K-9QX2-MB3D-H8RT"
/** Local 10:42, whatever the machine's zone is. */
const expiry = (minutes = 0) =>
  new Date(2099, 10, 7, 10, 42 + minutes).toISOString()

let container: HTMLElement
let root: Root

beforeEach(() => {
  prepare.mockResolvedValue({ kind: "ok", status: 200, value: prepared })
  // The Sign prompt is confirmed at once: signed runs what it is given.
  admin.signed.mockImplementation((_change: unknown, send: () => unknown) =>
    send()
  )
  submit.mockResolvedValue({
    kind: "ok",
    status: 200,
    value: { code: CODE, expiresAt: expiry() },
  })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
  prepare.mockReset()
  submit.mockReset()
  admin.signed.mockReset()
  admin.sessionEnded.mockReset()
})

const AddDevice = () => (
  <PasskeyManager passkeys={[activePasskey]} onPasskeys={() => undefined} />
)
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
async function render() {
  act(() => {
    root.render(<AddDevice />)
  })
  await settle()
}
const button = (text: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === text)
const click = async (text: string) => {
  act(() => {
    button(text)?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  })
  await settle()
}
const alertText = () => container.querySelector('[role="alert"]')?.textContent

test("nothing is asked of the gate before the owner presses", async () => {
  await render()
  expect(button("Add a device")).toBeDefined()
  expect(prepare).not.toHaveBeenCalled()
})

test("prepares exactly the fixed payload, shows it for signing, then shows the code once", async () => {
  await render()
  await click("Add a device")
  expect(prepare).toHaveBeenCalledWith(
    {
      preparePath: "/admin/enrolment-codes/prepare",
      target: "enrolment_code",
      payload: { action: "enrolment_code.issue" },
    },
    expect.any(Function)
  )
  expect(admin.signed).toHaveBeenCalledWith(
    {
      action: "Get a code for a new device",
      fields: [["Lets", "One new device sign in and approve"]],
      payloadHash: "a".repeat(64),
    },
    expect.any(Function)
  )
  expect(submit).toHaveBeenCalledWith(
    prepared,
    "/admin/enrolment-codes",
    expect.any(Function)
  )
  const region = container.querySelector('[aria-label="Enrollment code"]')
  expect(region?.textContent).toBe(
    `${CODE}Shown once · expires 10:42 · enter it at /enroll on the new device`
  )
  expect(button("Add a device")).toBeUndefined()
})

test("shows Waiting for your passkey… while the change is signed", async () => {
  let finish: (value: Awaited<ReturnType<typeof submitControl>>) => void = () =>
    undefined
  submit.mockReturnValue(new Promise((resolve) => (finish = resolve)))
  await render()
  await click("Add a device")
  const waiting = button("Waiting for your passkey…")
  expect(waiting?.hasAttribute("disabled")).toBe(true)
  act(() => finish({ kind: "cancelled" }))
  await settle()
  expect(button("Waiting for your passkey…")).toBeUndefined()
})

test("Done hides the code and returns to the issue button", async () => {
  await render()
  await click("Add a device")
  await click("Done")
  expect(container.textContent).not.toContain(CODE)
  expect(button("Add a device")).toBeDefined()
})

test("the code is dropped when its expiry passes", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  vi.setSystemTime(new Date(2099, 10, 7, 10, 32))
  await act(async () => {
    root.render(<AddDevice />)
    await vi.advanceTimersByTimeAsync(0)
  })
  await act(async () => {
    button("Add a device")?.dispatchEvent(
      new MouseEvent("click", { bubbles: true })
    )
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(container.textContent).toContain(CODE)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(9 * 60_000)
  })
  expect(container.textContent).toContain(CODE)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(container.textContent).not.toContain(CODE)
  expect(alertText()).toBe("The code expired unused. Get a new one.")
  expect(button("Add a device")).toBeDefined()
})

test("a cancelled passkey is reported as refused and nothing is shown", async () => {
  submit.mockResolvedValue({ kind: "cancelled" })
  await render()
  await click("Add a device")
  expect(alertText()).toBe("No code: your passkey was not accepted.")
  expect(container.textContent).not.toContain(CODE)
})

test("a 403 from the gate is refused; another refusal is the could-not-issue error", async () => {
  submit.mockResolvedValue({
    kind: "refused",
    status: 403,
    code: "verification_failed",
  })
  await render()
  await click("Add a device")
  expect(alertText()).toBe("No code: your passkey was not accepted.")

  submit.mockResolvedValue({
    kind: "refused",
    status: 500,
    code: "unavailable",
  })
  await click("Add a device")
  expect(alertText()).toContain("No code: eido's answer could not be read.")
})

test("a signature that came too late asks for a new code", async () => {
  submit.mockResolvedValue({ kind: "refused", status: 409, code: "stale" })
  await render()
  await click("Add a device")
  expect(alertText()).toBe(
    "No code: that waited too long to be signed. Try again."
  )
  expect(container.textContent).not.toContain(CODE)
})

test("preparing refused with 403 is refused; a mismatch or an invalid answer is the error", async () => {
  prepare.mockResolvedValue({ kind: "refused", status: 403, code: "forbidden" })
  await render()
  await click("Add a device")
  expect(alertText()).toBe("No code: your passkey was not accepted.")

  prepare.mockResolvedValue({ kind: "mismatch" })
  await click("Add a device")
  expect(alertText()).toContain("could not be read")
  expect(admin.signed).not.toHaveBeenCalled()

  prepare.mockResolvedValue({ kind: "invalid" })
  await click("Add a device")
  expect(alertText()).toContain("could not be read")
})

test("after an error another press issues a code", async () => {
  prepare.mockResolvedValueOnce({ kind: "invalid" })
  await render()
  await click("Add a device")
  expect(alertText()).toContain("could not be read")
  await click("Add a device")
  expect(prepare).toHaveBeenCalledTimes(2)
  expect(container.textContent).toContain(CODE)
})

test("an unreachable gate says so, from preparing or from signing", async () => {
  prepare.mockResolvedValue({ kind: "unreachable" })
  await render()
  await click("Add a device")
  expect(alertText()).toBe("No code: no answer from your Mac.")

  prepare.mockResolvedValue({ kind: "ok", status: 200, value: prepared })
  submit.mockResolvedValue({ kind: "unreachable" })
  await click("Add a device")
  expect(alertText()).toBe("No code: no answer from your Mac.")
})

test("an ended session sends the owner to sign in and shows no message", async () => {
  prepare.mockResolvedValue({ kind: "expired" })
  await render()
  await click("Add a device")
  expect(admin.sessionEnded).toHaveBeenCalledTimes(1)
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(button("Add a device")).toBeDefined()
})

test("a session that ends while signing shows no message and the button is back", async () => {
  submit.mockResolvedValue({ kind: "expired" })
  await render()
  await click("Add a device")
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(button("Add a device")).toBeDefined()
})
