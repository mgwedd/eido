// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { GatePrepareApproval } from "@eido/schemas"
import { QueueView } from "../components/queue-view"
import {
  approveTogether,
  findStop,
  prepareAgain,
} from "../lib/queue/batch-stop"
import type { PendingIntent } from "../lib/today"
import { FakeCredential, stubPasskey } from "./admin-webauthn"
import { press, ready } from "./batch-gate-stub"
import { json, stubOwnerGate, type GateCall } from "./owner-gate"
import { waitUntil } from "./wait-until"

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

/** A gate with to-dos waiting, whose words a test can change under the page. */
function gate(titles: Record<string, string>, enrolled = true) {
  const waiting = new Map(Object.entries(titles))
  const editedFrom = new Map<string, string>()
  const alone = new Set<string>()
  const kindOf = (id: string) =>
    id.startsWith("event")
      ? ("calendar.create" as const)
      : ("things.add_todo" as const)
  const payload = (id: string) =>
    JSON.stringify({ args: { title: waiting.get(id) }, kind: kindOf(id) })
  const hash = (id: string) =>
    createHash("sha256").update(payload(id)).digest("hex")
  const intents = (): PendingIntent[] =>
    [...waiting.keys()].map((id, index) => ({
      id,
      kind: kindOf(id),
      tier: "approval",
      state: "pending",
      origin: "reactive",
      createdAt: `2026-10-17T10:0${String(index)}:00.000Z`,
      title: waiting.get(id) ?? "",
      confirm: kindOf(id) === "things.add_todo" ? "tap" : "passkey",
      batchEligible: true,
      ...(alone.has(id) ? { alone: true as const } : {}),
      ...(editedFrom.has(id) ? { editedFrom: editedFrom.get(id) ?? "" } : {}),
    }))
  const prepared = (id: string): GatePrepareApproval => ({
    intentId: id,
    kind: kindOf(id),
    party: "eido",
    origin: "reactive",
    state: "pending",
    payload: payload(id),
    payloadHash: hash(id),
    nonce: "a".repeat(43),
    documentIds: [],
    confirm: kindOf(id) === "things.add_todo" ? "tap" : "passkey",
  })
  const refused = (reason: string, intentId: string) =>
    json(409, {
      code: "batch_refused",
      reason,
      intentId,
      message: "nothing was approved",
    })
  const prepares = Object.fromEntries(
    ["a", "b", "c", "b2", "event-1", "event-2"].map((id) => [
      `/approvals/${id}/nonce`,
      () =>
        waiting.has(id)
          ? json(200, prepared(id))
          : json(409, { code: "already_decided", message: "decided" }),
    ])
  )
  /** What a signed batch is answered, first to last; approved once these are used up. */
  const decisions: Response[] = []
  const calls = stubOwnerGate({
    ...prepares,
    "/passkey/status": () =>
      json(200, { enrolled, revoked: false, sessionExpiresAt: null }),
    "/approvals": () => json(200, { intents: intents() }),
    "/intents/tap": ({ body }: GateCall) => {
      const { items } = body as {
        items: { intentId: string; payloadHash: string }[]
      }
      for (const { intentId, payloadHash } of items) {
        if (!waiting.has(intentId)) return refused("not_pending", intentId)
        if (hash(intentId) !== payloadHash) return refused("changed", intentId)
      }
      return json(200, {
        state: "approved",
        nudge: false,
        items: items.map(({ intentId }) => ({
          intentId,
          execution: "executed",
        })),
      })
    },
    "/approvals/batch/decision": ({ body }: GateCall) => {
      const { items } = body as { items: { intentId: string }[] }
      const answer = decisions.shift()
      return answer === undefined
        ? json(200, {
            state: "approved",
            nudge: false,
            items: items.map(({ intentId }) => ({
              intentId,
              execution: "executed",
            })),
          })
        : answer
    },
    "/executions/undo": ({ body }: GateCall) =>
      json(200, {
        items: (body as { ids: string[] }).ids.map((id) => ({
          id,
          outcome: "undone",
        })),
      }),
  })
  return {
    calls,
    decisions,
    prepared,
    /** The owner edits one on another device: a new change takes its place. */
    edit: (id: string, as: string, title: string) => {
      waiting.delete(id)
      waiting.set(as, title)
      editedFrom.set(as, id)
    },
    decide: (id: string) => waiting.delete(id),
    aloneFrom: (id: string) => alone.add(id),
    tapped: () =>
      calls
        .filter(({ path }) => path === "/intents/tap")
        .map(({ body }) =>
          (body as { items: { intentId: string }[] }).items.map(
            ({ intentId }) => intentId
          )
        ),
  }
}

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
})

const until = (text: string) =>
  waitUntil(() => ready(container, text), `"${text}" never became ready`)
async function step(action: () => void) {
  await act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
const text = () => container.textContent ?? ""
const alert = () => container.querySelector("[role=alert]")?.textContent

const GARDEN = { a: "Buy soil", b: "Garden plan", c: "Mend the shed roof" }

async function reviewAll(count: number) {
  act(() => root.render(<QueueView />))
  await until("Approve several")
  await step(() => press(container, "Approve several"))
  await step(() => press(container, "Select all"))
  await step(() => press(container, `Review ${String(count)}`))
  await until(`Approve ${String(count)}`)
}

test("a second press on Review approves nothing before it can be read", async () => {
  const on = gate(GARDEN)
  act(() => root.render(<QueueView />))
  await until("Approve several")
  await step(() => press(container, "Approve several"))
  await step(() => press(container, "Select all"))
  await step(() => press(container, "Review 3"))
  await waitUntil(() => text().includes("Approve 3"), "never reviewed")
  expect(ready(container, "Approve 3")).toBe(false)
  await until("Approve 3")
  expect(on.tapped()).toEqual([])
})

describe("one change in a batch changed meanwhile", () => {
  test("is named, and the others go without it in one press", async () => {
    const on = gate(GARDEN)
    await reviewAll(3)
    on.edit("b", "b2", "Garden plan for spring")
    await step(() => press(container, "Approve 3"))
    await until("Approve the other 2")
    expect(alert()).toBe("Garden plan changed, so nothing was approved yet.")
    expect(document.activeElement?.textContent).toContain("Garden plan changed")
    await step(() => press(container, "Approve the other 2"))
    await until("Back to the list")
    expect(on.tapped()).toEqual([
      ["a", "b", "c"],
      ["a", "c"],
    ])
    expect(text()).toContain("Approved 2. Still waiting: Garden plan.")
  })

  test("can be looked at as it is now, with the others still chosen", async () => {
    const on = gate(GARDEN)
    await reviewAll(3)
    on.edit("b", "b2", "Garden plan for spring")
    await step(() => press(container, "Approve 3"))
    await until("Look at it")
    await step(() => press(container, "Look at it"))
    await until("Approve 3")
    expect(text()).toContain("Garden plan for spring")
    expect(text()).toContain("Changed. This is how it is now.")
    expect(document.activeElement?.closest("article")?.textContent).toContain(
      "Garden plan for spring"
    )
    await step(() => press(container, "Approve 3"))
    await until("Back to the list")
    expect(on.tapped().at(-1)).toEqual(["a", "b2", "c"])
  })

  test("does not take the focus from what the owner went on to", async () => {
    const on = gate(GARDEN)
    await reviewAll(3)
    on.decide("b")
    const box = document.body.appendChild(document.createElement("textarea"))
    press(container, "Approve 3")
    box.focus()
    await until("Approve the other 2")
    expect(document.activeElement).toBe(box)
    box.remove()
  })

  test("Back keeps the choice, with the new one in place of the old", async () => {
    const on = gate(GARDEN)
    await reviewAll(3)
    on.edit("b", "b2", "Garden plan for spring")
    await step(() => press(container, "Approve 3"))
    await until("Back")
    await step(() => press(container, "Back"))
    expect(ready(container, "Review 3")).toBe(true)
  })

  test("one already decided offers nothing to look at", async () => {
    const on = gate(GARDEN)
    await reviewAll(3)
    on.decide("b")
    await step(() => press(container, "Approve 3"))
    await until("Approve the other 2")
    expect(alert()).toBe(
      "Garden plan is no longer waiting, so nothing was approved yet."
    )
    expect(ready(container, "Look at it")).toBe(false)
    await step(() => press(container, "Approve the other 2"))
    await until("Back to the list")
    expect(text()).not.toContain("Still waiting")
  })

  test("the last one left goes by itself", async () => {
    const on = gate({ a: "Buy soil", b: "Garden plan" })
    await reviewAll(2)
    on.decide("b")
    await step(() => press(container, "Approve 2"))
    await until("Approve the other one")
    await step(() => press(container, "Approve the other one"))
    await until("Back to the list")
    expect(on.tapped().at(-1)).toEqual(["a"])
  })
})

describe("the results", () => {
  test("undo all of what was just approved, with one press", async () => {
    const on = gate(GARDEN)
    await reviewAll(3)
    await step(() => press(container, "Approve 3"))
    await waitUntil(() => text().includes("Undo all 3"), "nothing to undo")
    // It stands where the owner just pressed, so the rest of a double press leaves it alone.
    expect(ready(container, "Undo all 3")).toBe(false)
    await until("Undo all 3")
    await step(() => press(container, "Undo all 3"))
    await waitUntil(() => text().includes("3 undone."), "nothing was undone")
    expect(on.calls.at(-1)).toMatchObject({
      path: "/executions/undo",
      body: { ids: ["a", "b", "c"] },
    })
    expect(ready(container, "Undo")).toBe(false)
  })
})

test("a device without a passkey approves several that take a tap, and no others", async () => {
  gate({ ...GARDEN, "event-1": "Plant sale" }, false)
  act(() => root.render(<QueueView />))
  await until("Approve several")
  await step(() => press(container, "Approve several"))
  await waitUntil(
    () => text().includes("Needs a passkey, and this device has none"),
    "the event was never held back"
  )
  await step(() => press(container, "Select all"))
  expect(ready(container, "Review 3")).toBe(true)
})

describe("what stopped a batch", () => {
  test("that now has to go alone is not offered to look at among the others", async () => {
    const on = gate(GARDEN)
    on.edit("b", "b2", "Garden plan for spring")
    on.aloneFrom("b2")
    expect((await findStop(["a", "b"], "b", "gone")).stop).toEqual({
      id: "b",
      why: "alone",
    })
    expect((await findStop(["a", "c"], "a", "alone")).stop).toEqual({
      id: "a",
      why: "alone",
    })
  })

  test("is found when the gate did not name it", async () => {
    const on = gate(GARDEN)
    on.decide("c")
    expect((await findStop(["a", "c"], undefined, "gone")).stop?.id).toBe("c")
    expect((await findStop(["a", "b"], undefined, "gone")).stop).toBeUndefined()
  })

  test("is said from the refusal alone when the queue cannot be read", async () => {
    stubOwnerGate({ "/approvals": json(503, {}) })
    expect(await findStop(["a"], "a", "reopened")).toEqual({
      stop: { id: "a", why: "reopened", look: "a" },
    })
    expect(await findStop(["a"], "a", "gone")).toEqual({
      stop: { id: "a", why: "gone" },
    })
    expect(await findStop(["a"], undefined, "gone")).toEqual({})
  })
})

describe("asking for the passkey again", () => {
  test("prepares the same words again, or names the one that has others", async () => {
    const on = gate({ "event-1": "Plant sale", "event-2": "Plot visit" })
    const seen = [on.prepared("event-1"), on.prepared("event-2")]
    expect(await prepareAgain(seen)).toMatchObject({ ok: true })
    const other = [seen[0], { ...seen[1], payloadHash: "0".repeat(64) }]
    expect(await prepareAgain(other as GatePrepareApproval[])).toEqual({
      ok: false,
      stoppedBy: "event-2",
      why: "changed",
    })
    on.decide("event-1")
    expect(await prepareAgain(seen)).toEqual({
      ok: false,
      stoppedBy: "event-1",
      why: "gone",
    })
  })

  test("says when there is no connection or no session", async () => {
    const on = gate({ "event-1": "Plant sale" })
    const seen = [on.prepared("event-1")]
    stubOwnerGate({
      "/approvals/event-1/nonce": json(401, {
        code: "unauthenticated",
        message: "sign in",
      }),
    })
    expect(await prepareAgain(seen)).toEqual({
      ok: false,
      code: "unauthenticated",
    })
  })

  test("one that is left is signed by itself", async () => {
    const on = gate({ "event-1": "Plant sale" })
    const one = on.prepared("event-1")
    vi.stubGlobal("navigator", {
      credentials: { get: () => Promise.reject(new Error("dismissed")) },
    })
    expect(await approveTogether([one])).toEqual({ status: "cancelled" })
    expect(await approveTogether([{ ...one, payload: "{}" }])).toEqual({
      status: "payload_changed",
      intentId: "event-1",
    })
  })
})

test("the button is the one the gate asks for, not the one its kind usually takes", async () => {
  const on = gate({ a: "Buy soil" })
  stubOwnerGate({
    "/passkey/status": json(200, {
      enrolled: true,
      revoked: false,
      sessionExpiresAt: null,
    }),
    "/approvals": json(200, {
      intents: [
        {
          id: "a",
          kind: "things.add_todo",
          tier: "approval",
          state: "pending",
          origin: "reactive",
          createdAt: "2026-10-17T10:00:00.000Z",
          confirm: "passkey",
          editedFrom: "old",
        },
      ],
    }),
    "/approvals/a/nonce": json(200, {
      ...on.prepared("a"),
      confirm: "passkey",
    }),
  })
  act(() => root.render(<QueueView />))
  await until("Add to-do with")
  expect(text()).not.toContain("Takes effect at once")
})

describe("several that take the passkey", () => {
  const EVENTS = { "event-1": "Plant sale", "event-2": "Plot visit" }
  const press2 = "Approve 2 with"
  const signature = () =>
    json(403, {
      code: "batch_refused",
      reason: "signature",
      message: "nothing was approved",
    })
  async function signed(on: ReturnType<typeof gate>) {
    stubPasskey(() => Promise.resolve(new FakeCredential()))
    await reviewAll(2)
    await step(() => press(container, press2))
    await waitUntil(
      () => container.querySelector("[role=alert]") !== null,
      "nothing was said"
    )
    return on
  }

  test("a refused passkey says so, and the next press asks with fresh codes", async () => {
    const on = gate(EVENTS)
    on.decisions.push(signature())
    await signed(on)
    expect(alert()).toBe("Your passkey wasn’t accepted. Nothing was approved.")
    const prepares = () =>
      on.calls.filter(({ path }) => path.endsWith("/nonce")).length
    const before = prepares()
    await step(() => press(container, press2))
    await until("Back to the list")
    expect(prepares()).toBe(before + 2)
    // Nothing of these is undone with one tap.
    expect(ready(container, "Undo")).toBe(false)
  })

  test("one that changed before the second press is named, before the passkey is asked for", async () => {
    const on = gate(EVENTS)
    on.decisions.push(signature())
    await signed(on)
    on.edit("event-2", "b2", "Plot visit at noon")
    on.decide("b2")
    await step(() => press(container, press2))
    await until("Approve the other one with")
    expect(alert()).toBe(
      "Plot visit is no longer waiting, so nothing was approved yet."
    )
    expect(
      on.calls.filter(({ path }) => path === "/approvals/batch/decision")
    ).toHaveLength(1)
  })

  test("a lost answer is not called a refusal, and leads back to the queue", async () => {
    const on = gate(EVENTS)
    on.decisions.push(json(503, {}))
    await signed(on)
    expect(alert()).toContain("these may or may not be approved")
    expect(document.activeElement?.textContent).toContain("may or may not")
    await step(() => press(container, "Back to the list"))
    await until("Approve several")
  })
})

test("choosing keeps what was chosen when one of them is gone before the review", async () => {
  const on = gate(GARDEN)
  act(() => root.render(<QueueView />))
  await until("Approve several")
  await step(() => press(container, "Approve several"))
  await step(() => press(container, "Select all"))
  on.decide("b")
  await step(() => press(container, "Review 3"))
  await waitUntil(() => alert() !== undefined, "nothing was said")
  expect(alert()).toBe(
    "Garden plan is no longer waiting, so nothing was approved yet."
  )
  expect(ready(container, "Review 3")).toBe(true)
})

test("one that is decided while it is looked at says so", async () => {
  const on = gate(GARDEN)
  await reviewAll(3)
  on.edit("b", "b2", "Garden plan for spring")
  await step(() => press(container, "Approve 3"))
  await until("Look at it")
  on.decide("b2")
  await step(() => press(container, "Look at it"))
  await until("Approve the other 2")
  expect(alert()).toBe(
    "Garden plan is no longer waiting, so nothing was approved yet."
  )
  expect(ready(container, "Look at it")).toBe(false)
})
