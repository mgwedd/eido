import { afterEach, describe, expect, test, vi } from "vitest"
import type { GatePrepareApproval } from "@eido/schemas"
import { loadSort, signSort } from "../lib/inbox/api"
import { bothGroups, sortPayload, sortStatus } from "./fixtures/inbox"

const mocks = vi.hoisted(() => ({
  prepareBatch: vi.fn(),
  signBatch: vi.fn(),
  signApproval: vi.fn(),
}))
vi.mock("@/lib/approval/batch", () => ({
  prepareBatch: mocks.prepareBatch,
  signBatch: mocks.signBatch,
}))
vi.mock("@/lib/approval/sign", () => ({ signApproval: mocks.signApproval }))

afterEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset()
  vi.unstubAllGlobals()
})

const prepared = (
  intentId: string,
  payload = sortPayload(bothGroups)
): GatePrepareApproval => ({
  intentId,
  kind: "email.sort",
  origin: "reactive",
  state: "pending",
  payload,
  payloadHash: "a".repeat(64),
  nonce: "n".repeat(43),
  documentIds: [],
})

const items = (...list: GatePrepareApproval[]) =>
  mocks.prepareBatch.mockResolvedValue({ ok: true, items: list })
const error = (code: string) => ({ ok: false, error: { code, message: "" } })
const yes = (): boolean => true

const approved = (...executions: string[]) => ({
  status: "approved",
  result: { items: executions.map((execution) => ({ execution })) },
})

describe("signSort", () => {
  test.each([
    [undefined, "signed"],
    ["executed", "signed"],
    ["refused", "refused"],
  ])("one approval whose run is %s is %s", async (execution, status) => {
    items(prepared("a"))
    mocks.signApproval.mockResolvedValue({ ok: true, value: { execution } })
    expect(await signSort(["a"], yes)).toEqual({ status })
  })

  test.each([
    ["unauthenticated", "signed_out"],
    ["already_decided", "decided"],
    ["not_found", "decided"],
    ["payload_changed", "mismatch"],
    ["network", "offline"],
    ["invalid_response", "offline"],
    ["forbidden", "refused"],
  ])(
    "%s before the prompt is %s, and nothing is signed",
    async (code, status) => {
      mocks.prepareBatch.mockResolvedValue({ ...error(code), intentId: "a" })
      expect(await signSort(["a", "b"], yes)).toEqual({ status })
      expect(mocks.signApproval).not.toHaveBeenCalled()
      expect(mocks.signBatch).not.toHaveBeenCalled()
    }
  )

  test.each([
    ["an approval that is no email.sort", '{"kind":"email.send"}', yes],
    ["one the card does not show", undefined, (): boolean => false],
  ])("%s is never put to the passkey", async (_, payload, check) => {
    items(prepared("a", payload))
    expect(await signSort(["a"], check)).toEqual({ status: "mismatch" })
    expect(mocks.signApproval).not.toHaveBeenCalled()
  })

  test.each([
    ["cancelled", "cancelled"],
    ["unauthenticated", "signed_out"],
    ["already_decided", "decided"],
    ["payload_changed", "mismatch"],
    ["network", "unconfirmed"],
    ["invalid_response", "unconfirmed"],
    ["verification_failed", "refused"],
  ])("one approval: %s is %s", async (code, status) => {
    items(prepared("a"))
    mocks.signApproval.mockResolvedValue(error(code))
    expect(await signSort(["a"], yes)).toEqual({ status })
    expect(mocks.signBatch).not.toHaveBeenCalled()
  })

  test.each([
    [approved("running", "running"), "signed"],
    [approved("running", "refused"), "refused"],
    [{ status: "cancelled" }, "cancelled"],
    [{ status: "unauthenticated" }, "signed_out"],
    [{ status: "payload_changed", intentId: "a" }, "mismatch"],
    [{ status: "refused", reason: "not_pending" }, "decided"],
    [{ status: "refused", reason: "signature" }, "refused"],
    [{ status: "unconfirmed" }, "unconfirmed"],
  ])("two approvals: %j is %s", async (outcome, status) => {
    const both = [prepared("a"), prepared("b")]
    items(...both)
    mocks.signBatch.mockResolvedValue(outcome)
    expect(await signSort(["a", "b"], yes)).toEqual({ status })
    expect(mocks.signBatch).toHaveBeenCalledWith(both)
    expect(mocks.signApproval).not.toHaveBeenCalled()
  })
})

describe("loadSort", () => {
  const answer = (response: Response) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(response))
    )

  test("takes the status of the batch it asked for", async () => {
    answer(Response.json(sortStatus("a")))
    expect(await loadSort("a")).toEqual({ ok: true, value: sortStatus("a") })
  })

  test.each([
    ["another batch's status", Response.json(sortStatus("b"))],
    ["a body that is no status", Response.json({ state: "done" })],
    ["a body that is not JSON", new Response("<html>")],
  ])("%s is unreadable", async (_, response) => {
    answer(response)
    expect(await loadSort("a")).toEqual({ ok: false, reason: "unreadable" })
  })
})
