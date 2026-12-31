import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { GatePrepareApproval } from "@eido/schemas"
import { loadSort, loadSortSenders, signSort } from "../lib/inbox/api"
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

/** What the gate answers when it is asked for a batch; the usual status without one. */
const lists = new Map<string, () => Response>()
const show = vi.fn()
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const id = url.slice("/api/gate/mail/sort/".length)
      return Promise.resolve(lists.get(id)?.() ?? Response.json(sortStatus(id)))
    })
  )
})
afterEach(() => {
  lists.clear()
  show.mockReset()
  for (const mock of Object.values(mocks)) mock.mockReset()
  vi.unstubAllGlobals()
})

const prepared = (
  intentId: string,
  payload = sortPayload(bothGroups)
): GatePrepareApproval => ({
  intentId,
  kind: "email.sort",
  party: "eido",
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
    expect(await signSort(["a"], yes, show)).toEqual({ status })
  })

  test.each([
    ["unauthenticated", "signed_out"],
    ["already_decided", "decided"],
    ["lapsed", "decided"],
    ["not_found", "decided"],
    ["payload_changed", "mismatch"],
    ["network", "offline"],
    ["invalid_response", "offline"],
    ["forbidden", "refused"],
  ])(
    "%s before the prompt is %s, and nothing is signed",
    async (code, status) => {
      mocks.prepareBatch.mockResolvedValue({ ...error(code), intentId: "a" })
      expect(await signSort(["a", "b"], yes, show)).toEqual({ status })
      expect(mocks.signApproval).not.toHaveBeenCalled()
      expect(mocks.signBatch).not.toHaveBeenCalled()
    }
  )

  test.each([
    ["an approval that is no email.sort", '{"kind":"email.send"}', yes],
    ["one the card does not show", undefined, (): boolean => false],
  ])("%s is never put to the passkey", async (_, payload, check) => {
    items(prepared("a", payload))
    expect(await signSort(["a"], check, show)).toEqual({ status: "mismatch" })
    expect(mocks.signApproval).not.toHaveBeenCalled()
  })

  test.each([
    ["cancelled", "cancelled"],
    ["unauthenticated", "signed_out"],
    ["already_decided", "decided"],
    ["lapsed", "decided"],
    ["payload_changed", "mismatch"],
    ["network", "unconfirmed"],
    ["invalid_response", "unconfirmed"],
    ["verification_failed", "refused"],
  ])("one approval: %s is %s", async (code, status) => {
    items(prepared("a"))
    mocks.signApproval.mockResolvedValue(error(code))
    expect(await signSort(["a"], yes, show)).toEqual({ status })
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
    expect(await signSort(["a", "b"], yes, show)).toEqual({ status })
    expect(mocks.signBatch).toHaveBeenCalledWith(both)
    expect(mocks.signApproval).not.toHaveBeenCalled()
  })
})

describe("before the prompt", () => {
  test("the approvals are shown with what the gate read from their lists", async () => {
    items(prepared("a"), prepared("b"))
    mocks.signBatch.mockImplementation(() => {
      expect(show).toHaveBeenCalledTimes(1)
      return Promise.resolve({ status: "cancelled" })
    })
    expect(await signSort(["a", "b"], yes, show)).toEqual({
      status: "cancelled",
    })
    expect(show).toHaveBeenCalledWith(
      ["a", "b"].map((intentId) => ({
        intentId,
        connector: "proton-mail",
        count: 4_812,
        groups: bothGroups,
      })),
      [sortStatus("a"), sortStatus("b")]
    )
  })

  test.each([
    ["a warning", { warnings: ["Reads like a request from someone else."] }],
    ["a note from the gate", { rationale: "Its senders were changed." }],
    ["flagged text", { injection: { reasons: ["fence-tag" as const] } }],
  ])("one with %s is signed where that shows, not here", async (_, over) => {
    items(prepared("a"), { ...prepared("b"), ...over })
    expect(await signSort(["a", "b"], yes, show)).toEqual({ status: "warned" })
    expect(show).not.toHaveBeenCalled()
    expect(mocks.signBatch).not.toHaveBeenCalled()
  })

  const [first, second] = bothGroups
  if (first === undefined || second === undefined) throw new Error("no groups")
  test.each([
    ["another account's", sortStatus("b", { connector: "gmail" })],
    ["its groups in another order", sortStatus("b", {}, [second, first])],
    ["one group less", sortStatus("b", {}, [first])],
    [
      "another number",
      sortStatus("b", {}, [first, { ...second, count: second.count + 1 }]),
    ],
    [
      "another name",
      sortStatus("b", {}, [first, { ...second, name: "Bills" }]),
    ],
    [
      "another change",
      sortStatus("b", {}, [
        first,
        { ...second, change: { to: "stay", read: true } },
      ]),
    ],
  ])("a list that is %s is a mismatch", async (_, status) => {
    items(prepared("a"), prepared("b"))
    lists.set("b", () => Response.json(status))
    expect(await signSort(["a", "b"], yes, show)).toEqual({
      status: "mismatch",
    })
    expect(show).not.toHaveBeenCalled()
    expect(mocks.signBatch).not.toHaveBeenCalled()
  })

  test("without the senders nothing is signed, and the approvals come back", async () => {
    items(prepared("a"), prepared("b"))
    const nobody = sortStatus("b")
    for (const group of nobody.groups) {
      group.senders = []
      group.senderCount = 0
    }
    for (const answer of [
      () => new Response(null, { status: 502 }),
      // The gate no longer has the list.
      () => Response.json(nobody),
    ]) {
      lists.set("b", answer)
      expect(await signSort(["a", "b"], yes, show)).toMatchObject({
        status: "unlisted",
        approvals: [{ intentId: "a" }, { intentId: "b" }],
      })
    }
    expect(show).not.toHaveBeenCalled()
    expect(mocks.signBatch).not.toHaveBeenCalled()
    lists.set("b", () => new Response(null, { status: 401 }))
    expect(await signSort(["a", "b"], yes, show)).toEqual({
      status: "signed_out",
    })
  })
})

test("a page of senders is asked for by the group's place and an offset", async () => {
  const page = { senders: [{ address: "", count: 3 }], next: 200 }
  const fetched = vi.fn(() => Promise.resolve(Response.json(page)))
  vi.stubGlobal("fetch", fetched)
  expect(await loadSortSenders("a/b", 1, 100)).toEqual({
    ok: true,
    value: page,
  })
  expect(fetched).toHaveBeenCalledWith(
    "/api/gate/mail/sort/a%2Fb/senders?group=1&offset=100",
    expect.objectContaining({ method: "GET" })
  )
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
