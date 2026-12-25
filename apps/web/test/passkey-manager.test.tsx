// @vitest-environment happy-dom
import { act, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type {
  GateEnrolmentCodePrepared,
  GatePasskeyRevokePrepared,
} from "@eido/schemas"
import { PasskeyManager } from "../components/passkey-manager"
import { prepareControl, submitControl } from "../lib/admin/control"
import type { Passkey } from "../lib/settings"
import {
  activePasskey,
  currentPasskey,
  deviceKey,
  revokedPasskey,
} from "./fixtures/settings"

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

const revokePrepared = (fingerprint: string): GatePasskeyRevokePrepared => ({
  id: "ctl-1",
  purpose: "policy.set",
  target: "credential",
  payload: `{"action":"passkey.revoke","fingerprint":"${fingerprint}"}`,
  payloadHash: "e".repeat(64),
  nonce: "n".repeat(43),
  challenge: "c".repeat(43),
})

let container: HTMLElement
let root: Root

beforeEach(() => {
  // The Sign prompt is confirmed at once: signed runs what it is given.
  admin.signed.mockImplementation((_change: unknown, send: () => unknown) =>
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

test("revoke prepares, signs and posts exactly the chosen key, then shows the gate's list", async () => {
  prepare.mockResolvedValue({
    kind: "ok",
    status: 200,
    value: revokePrepared(activePasskey.fingerprint),
  })
  submit.mockResolvedValue({
    kind: "ok",
    status: 200,
    value: {
      passkeys: [
        { ...activePasskey, revokedAt: "2026-10-20T09:00:00.000Z" },
        currentPasskey,
      ],
    },
  })
  render([activePasskey, currentPasskey])
  await click("Revoke passkey aaaaaaaa")

  expect(prepare).toHaveBeenCalledWith(
    {
      preparePath: "/passkeys/revoke/prepare",
      prepareBody: { fingerprint: activePasskey.fingerprint },
      target: "credential",
      payload: {
        action: "passkey.revoke",
        fingerprint: activePasskey.fingerprint,
      },
    },
    expect.any(Function)
  )
  expect(admin.signed.mock.calls[0]?.[0]).toEqual({
    action: "Revoke passkey",
    fields: [
      ["Key", "passkey aaaaaaaa"],
      ["Effect", "It can no longer sign in or approve"],
    ],
    payloadHash: "e".repeat(64),
  })
  // signed ran its send, so submitControl was called once.
  const [, path, , extra] = submit.mock.calls[0]!
  expect(path).toBe("/passkeys/revoke")
  expect(extra?.()).toEqual({ fingerprint: activePasskey.fingerprint })

  const rows = [...container.querySelectorAll("li")]
  expect(rows[0]?.textContent).toContain("Revoked")
  // The current key is now the last passkey: the gate keeps it for the Mac.
  expect(revokeLabels()).toEqual([])
  expect(admin.sessionEnded).not.toHaveBeenCalled()
})

test("revoking this device's key warns that it signs you out, and the session ends", async () => {
  prepare.mockResolvedValue({
    kind: "ok",
    status: 200,
    value: revokePrepared(currentPasskey.fingerprint),
  })
  submit.mockResolvedValue({
    kind: "ok",
    status: 200,
    value: { passkeys: [activePasskey] },
  })
  render([activePasskey, currentPasskey])
  await click("Revoke passkey c2c2c2c2")
  expect(admin.signed.mock.calls[0]?.[0]).toMatchObject({
    fields: [
      ["Key", "passkey c2c2c2c2"],
      ["Effect", "Signs you out on this device"],
    ],
  })
  expect(admin.sessionEnded).toHaveBeenCalledTimes(1)
})

test("a cancelled signature changes nothing and shows no error", async () => {
  prepare.mockResolvedValue({
    kind: "ok",
    status: 200,
    value: revokePrepared(activePasskey.fingerprint),
  })
  admin.signed.mockResolvedValue({ kind: "cancelled" })
  render([activePasskey, currentPasskey])
  await click("Revoke passkey aaaaaaaa")
  expect(submit).not.toHaveBeenCalled()
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(revokeLabels()).toEqual([
    "Revoke passkey aaaaaaaa",
    "Revoke passkey c2c2c2c2",
  ])
})

test("a 401 on prepare sends the owner to sign in again", async () => {
  prepare.mockResolvedValue({ kind: "expired" })
  render([activePasskey, currentPasskey])
  await click("Revoke passkey aaaaaaaa")
  expect(admin.sessionEnded).toHaveBeenCalledTimes(1)
  expect(admin.signed).not.toHaveBeenCalled()
})

test("a prepared change that does not match is not signed", async () => {
  prepare.mockResolvedValue({ kind: "mismatch" })
  render([activePasskey, currentPasskey])
  await click("Revoke passkey aaaaaaaa")
  expect(admin.signed).not.toHaveBeenCalled()
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Not revoked: eido's answer could not be read."
  )
})

test("Revoke is disabled while a signature is pending", async () => {
  prepare.mockReturnValue(new Promise(() => undefined))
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
  render([activePasskey, deviceKey])
  await click("Add a device")
  expect(submit.mock.calls[0]?.[1]).toBe("/admin/enrolment-codes")
  expect(
    container.querySelector('[aria-label="Enrollment code"]')?.textContent
  ).toContain("4F7K-9QX2-MB3D-H8RT")
  await click("Done")
  expect(container.querySelector('[aria-label="Enrollment code"]')).toBeNull()
  expect(button("Add a device")).toBeDefined()
  // A key that goes ends the unused code, so a code on the screen goes too.
  await click("Add a device")
  expect(
    container.querySelector('[aria-label="Enrollment code"]')
  ).not.toBeNull()
  prepare.mockResolvedValue({
    kind: "ok",
    status: 200,
    value: revokePrepared(deviceKey.fingerprint),
  })
  submit.mockResolvedValue({
    kind: "ok",
    status: 200,
    value: {
      passkeys: [
        activePasskey,
        { ...deviceKey, revokedAt: "2026-10-20T09:00:00.000Z" },
      ],
    },
  })
  await click("Revoke device key d3d3d3d3")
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
    "No code: your passkey was not accepted."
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
