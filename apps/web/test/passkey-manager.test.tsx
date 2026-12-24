// @vitest-environment happy-dom
import { act, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { GateEnrolmentCodePrepared } from "@eido/schemas"
import { PasskeyManager } from "../components/passkey-manager"
import { prepareControl, submitControl } from "../lib/admin/control"
import type { Passkey } from "../lib/settings"
import {
  activePasskey,
  currentPasskey,
  deviceKey,
  revokedPasskey,
} from "./fixtures/settings"

const admin = vi.hoisted(() => ({
  signed: vi.fn(),
  tapped: vi.fn(),
  sessionEnded: vi.fn(),
}))
vi.mock("../components/admin-step-up", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAdmin: () => ({
    elevatedUntil: null,
    elevated: vi.fn(),
    signed: admin.signed,
    tapped: admin.tapped,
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

let container: HTMLElement
let root: Root

beforeEach(() => {
  // The prompt is confirmed at once: both run what they are given.
  for (const confirm of [admin.signed, admin.tapped])
    confirm.mockImplementation((_change: unknown, send: () => unknown) =>
      send()
    )
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  prepare.mockReset()
  submit.mockReset()
  admin.signed.mockReset()
  admin.tapped.mockReset()
  vi.unstubAllGlobals()
  admin.sessionEnded.mockReset()
})

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

function Held({ first }: { first: Passkey[] }) {
  const [passkeys, setPasskeys] = useState(first)
  return <PasskeyManager passkeys={passkeys} onPasskeys={setPasskeys} />
}

function render(passkeys: Passkey[]) {
  act(() => {
    root.render(<Held first={passkeys} />)
  })
}

const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === label
  )

async function click(label: string) {
  const target = button(label)
  if (target === undefined) throw new Error(`no button ${label}`)
  act(() => target.click())
  await settle()
}

const revokeLabels = () =>
  [...container.querySelectorAll("button")]
    .map((b) => b.getAttribute("aria-label"))
    .filter((label) => label?.startsWith("Revoke"))

/** Answers POST /passkeys/revoke and keeps what was sent. */
function stubRevoke(answer: () => Promise<Response>) {
  const sent: unknown[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      expect(url).toBe("/api/gate/passkeys/revoke")
      sent.push(JSON.parse(typeof init?.body === "string" ? init.body : ""))
      return answer()
    })
  )
  return sent
}

test("revoke posts exactly the chosen key on a tap, then shows the gate's list", async () => {
  const sent = stubRevoke(() =>
    Promise.resolve(
      Response.json({
        passkeys: [
          { ...activePasskey, revokedAt: "2026-10-20T09:00:00.000Z" },
          currentPasskey,
        ],
      })
    )
  )
  render([activePasskey, currentPasskey])
  await click("Revoke passkey aaaaaaaa")

  expect(sent).toEqual([{ fingerprint: activePasskey.fingerprint }])
  expect(admin.tapped.mock.calls[0]?.[0]).toEqual({
    action: "Revoke passkey",
    fields: [
      ["Key", "passkey aaaaaaaa"],
      ["Effect", "It can no longer sign in or approve"],
    ],
  })
  expect(prepare).not.toHaveBeenCalled()
  expect(admin.signed).not.toHaveBeenCalled()

  const rows = [...container.querySelectorAll("li")]
  expect(rows[0]?.textContent).toContain("Revoked")
  // The current key is now the last passkey: the gate keeps it for the Mac.
  expect(revokeLabels()).toEqual([])
  expect(admin.sessionEnded).not.toHaveBeenCalled()
})

test("revoking this device's key warns that it signs you out, and the session ends", async () => {
  stubRevoke(() =>
    Promise.resolve(Response.json({ passkeys: [activePasskey] }))
  )
  render([activePasskey, currentPasskey])
  await click("Revoke passkey c2c2c2c2")
  expect(admin.tapped.mock.calls[0]?.[0]).toMatchObject({
    fields: [
      ["Key", "passkey c2c2c2c2"],
      ["Effect", "Signs you out on this device"],
    ],
  })
  expect(admin.sessionEnded).toHaveBeenCalledTimes(1)
})

test("closing the card changes nothing and shows no error", async () => {
  const sent = stubRevoke(() => Promise.reject(new Error("not sent")))
  admin.tapped.mockResolvedValue({ kind: "cancelled" })
  render([activePasskey, currentPasskey])
  await click("Revoke passkey aaaaaaaa")
  expect(sent).toEqual([])
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(revokeLabels()).toEqual([
    "Revoke passkey aaaaaaaa",
    "Revoke passkey c2c2c2c2",
  ])
})

test("an answer that is no list of passkeys is said to be one, and nothing is shown as revoked", async () => {
  stubRevoke(() => Promise.resolve(Response.json({ odd: true })))
  render([activePasskey, currentPasskey])
  await click("Revoke passkey aaaaaaaa")
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Not revoked: the gate did not answer as expected. Nothing changed."
  )
})

test("Revoke is disabled while one is being revoked", async () => {
  stubRevoke(() => new Promise(() => undefined))
  render([activePasskey, currentPasskey])
  await click("Revoke passkey aaaaaaaa")
  expect(button("Revoke passkey c2c2c2c2")?.disabled).toBe(true)
})

test("device keys are marked and revocable; they do not keep the last passkey revocable", () => {
  render([activePasskey, deviceKey, revokedPasskey])
  const device = [...container.querySelectorAll("li")][1]
  expect(device?.textContent).toContain("iPhone app")
  expect(revokeLabels()).toEqual(["Revoke device key d3d3d3d3"])
})

test("Add a device issues an enrolment code under a signed ceremony", async () => {
  const issued: GateEnrolmentCodePrepared = {
    id: "ctl-2",
    purpose: "policy.set",
    target: "enrolment_code",
    payload: '{"action":"enrolment_code.issue"}',
    payloadHash: "a".repeat(64),
    nonce: "n".repeat(43),
    challenge: "c".repeat(43),
  }
  prepare.mockResolvedValue({ kind: "ok", status: 200, value: issued })
  submit.mockResolvedValue({
    kind: "ok",
    status: 200,
    value: {
      code: "4F7K-9QX2-MB3D-H8RT",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    },
  })
  render([activePasskey])
  await click("Add a device")
  expect(submit.mock.calls[0]?.[1]).toBe("/admin/enrolment-codes")
  expect(
    container.querySelector('[aria-label="Enrollment code"]')?.textContent
  ).toContain("4F7K-9QX2-MB3D-H8RT")
  await click("Done")
  expect(container.querySelector('[aria-label="Enrollment code"]')).toBeNull()
  expect(button("Add a device")).toBeDefined()
})

test("a refused enrolment code says so", async () => {
  prepare.mockResolvedValue({
    kind: "refused",
    status: 403,
    code: "forbidden",
  })
  render([activePasskey])
  await click("Add a device")
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Not issued: the passkey signature was refused."
  )
})

test("Add a device is not offered without a passkey to sign with", () => {
  render([deviceKey, revokedPasskey])
  expect(button("Add a device")).toBeUndefined()
})

test("each key says what it is, when it came or went, and its short name", () => {
  render([activePasskey, currentPasskey, revokedPasskey])
  const rows = [...container.querySelectorAll("li")]
  expect(
    rows.map((row) => [
      row.querySelector("time")?.getAttribute("datetime"),
      row.querySelector("time")?.previousSibling?.textContent,
      row.querySelector(".font-mono")?.textContent,
    ])
  ).toEqual([
    [activePasskey.createdAt, "Added ", "aaaaaaaa"],
    [currentPasskey.createdAt, "Added ", "c2c2c2c2"],
    [revokedPasskey.revokedAt, "Revoked ", "b1b1b1b1"],
  ])
  expect(rows[1]?.textContent).toContain("This device")
})

test("no key enrolled says so", () => {
  render([])
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "No passkey is enrolled."
  )
})
