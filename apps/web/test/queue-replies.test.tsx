// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { EmailRepliesChoice, GatePrepareApproval } from "@eido/schemas"
import { readReviewed } from "../components/queue-batch-parts"
import { QueueView } from "../components/queue-view"
import { canonicalize } from "../lib/approval/canonical"
import { stood } from "./stood"
import { WAITING_TEST_TIMEOUT_MS } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
vi.setConfig({ testTimeout: WAITING_TEST_TIMEOUT_MS })

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
  }: {
    href: string
    children: React.ReactNode
  }) => <a href={href}>{children}</a>,
}))

const signApproval = vi.hoisted(() => vi.fn())
vi.mock(
  "../lib/approval/sign",
  async (importOriginal: () => Promise<object>) => ({
    ...(await importOriginal()),
    signApproval,
  })
)

// Setting on the approval card how much of the replies to an email is heard, and approving it.

const ASKED: EmailRepliesChoice = {
  see: 45,
  hide: ["numbers", "sensitive", "contact", "amounts"],
  days: 30,
}
const email = (replies?: EmailRepliesChoice, body = "Shall we meet?") => ({
  kind: "email.send",
  connector: "gmail",
  ...(replies === undefined ? {} : { replies }),
  args: { to: ["ada@example.com"], subject: "The plot", body },
})
/** The payload as the gate stores and signs it. */
const stored = (intent: unknown): string =>
  new TextDecoder().decode(canonicalize(intent))
const prepared = (
  id: string,
  intent: unknown,
  over: Partial<GatePrepareApproval> = {}
) => {
  const payload = stored(intent)
  return {
    intentId: id,
    kind: "email.send",
    party: "claude",
    origin: "reactive",
    state: "pending",
    payload,
    payloadHash: createHash("sha256").update(payload).digest("hex"),
    nonce: "n".repeat(43),
    documentIds: [],
    confirm: "passkey",
    ...over,
  }
}

let container: HTMLElement
let root: Root
let edits: unknown[]

beforeEach(() => {
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  edits = []
  signApproval.mockReset()
  signApproval.mockResolvedValue({ ok: true, value: {} })
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

async function settle() {
  for (let step = 0; step < 8; step += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
    })
}

async function open(
  card: ReturnType<typeof prepared>,
  refusal?: { code: string; message: string }
) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith("/approvals"))
        return Promise.resolve(
          Response.json({
            intents: [
              {
                id: "intent-a",
                kind: "email.send",
                tier: "approval",
                state: "pending",
                origin: "reactive",
                createdAt: "2026-12-24T10:00:00.000Z",
              },
            ],
          })
        )
      if (url.endsWith("/nonce")) return Promise.resolve(Response.json(card))
      if (url.endsWith("/history"))
        return Promise.resolve(Response.json({ intentId: "x", entries: [] }))
      if (url.endsWith("/edit") && typeof init?.body === "string") {
        if (refusal !== undefined)
          return Promise.resolve(Response.json(refusal, { status: 400 }))
        const { intent } = JSON.parse(init.body) as { intent: unknown }
        edits.push(intent)
        return Promise.resolve(Response.json(prepared("intent-b", intent)))
      }
      return Promise.resolve(new Response(null, { status: 500 }))
    })
  )
  act(() => root.render(<QueueView initialId="intent-a" />))
  await settle()
  await stood()
}

const text = () => container.textContent ?? ""
const button = (name: string) => {
  const found = [...container.querySelectorAll("button")].find(
    (one) => one.textContent?.startsWith(name) === true
  )
  if (found === undefined) throw new Error(`no button ${name}: ${text()}`)
  return found
}
const press = async (name: string) => {
  act(() => button(name).click())
  await settle()
}
const slider = () => {
  const found = container.querySelector<HTMLInputElement>('input[type="range"]')
  if (found === null) throw new Error("no slider")
  return found
}
const key = (name: string) =>
  act(() => {
    slider().dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true })
    )
  })

test("shows what is asked, and signs it as it stands", async () => {
  const card = prepared("intent-a", email(ASKED))
  await open(card)
  expect(slider().getAttribute("aria-valuetext")).toBe("A short summary")
  expect(text()).toContain(
    "Claude gets a short summary of the replies, for 30 days after it is sent, with account numbers, sensitive subjects, contact details and amounts hidden."
  )
  await press("Send with passkey")
  expect(edits).toEqual([])
  expect(signApproval).toHaveBeenCalledWith(
    expect.objectContaining({ intentId: "intent-a", payload: card.payload })
  )
})

test("what the owner sets is saved into the email first, and that is signed", async () => {
  await open(prepared("intent-a", email(ASKED)))
  key("End")
  await press("Amounts")
  expect(text()).toContain(
    "Claude gets every word of the replies, for 30 days after it is sent, with account numbers, sensitive subjects and contact details hidden."
  )
  await press("Send with passkey")
  const changed = email({
    see: 100,
    hide: ["numbers", "sensitive", "contact"],
    days: 30,
  })
  expect(edits).toEqual([changed])
  expect(signApproval).toHaveBeenCalledOnce()
  expect(signApproval).toHaveBeenCalledWith(
    expect.objectContaining({
      intentId: "intent-b",
      payload: stored(changed),
    })
  )
})

test("nothing is as good a choice as any", async () => {
  await open(prepared("intent-a", email(ASKED)))
  key("Home")
  expect(text()).toContain("Claude gets nothing from the replies.")
  expect(text()).not.toContain("Hides")
  await press("Send with passkey")
  expect(edits).toMatchObject([{ replies: { see: 0, days: 30 } }])
})

test("set back to what was asked, it is signed as it was", async () => {
  await open(prepared("intent-a", email(ASKED)))
  await press("Amounts")
  await press("Amounts")
  await press("Send with passkey")
  expect(edits).toEqual([])
  expect(signApproval).toHaveBeenCalledOnce()
})

test("an edit of the text keeps what was set on the card", async () => {
  await open(prepared("intent-a", email(ASKED)))
  key("Home")
  await press("Edit")
  // The form is signed too, and covers the card, so it says what the card would.
  const form = document.querySelector('[data-slot="sheet-content"]')
  expect(form?.textContent).toContain("Claude gets nothing from the replies.")
  const body = document.querySelector<HTMLTextAreaElement>("textarea")
  if (body === null) throw new Error("no form")
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set?.call(body, "See you there.")
    body.dispatchEvent(new Event("input", { bubbles: true }))
  })
  act(() => body.form?.requestSubmit())
  await settle()
  expect(edits).toEqual([email({ ...ASKED, see: 0 }, "See you there.")])
})

test("says why where the gate does not take the choice, and signs nothing", async () => {
  await open(prepared("intent-a", email(ASKED)), {
    code: "invalid_request",
    message: "replies are heard for 30 days",
  })
  key("End")
  await press("Send with passkey")
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "eido could not accept this edit. replies are heard for 30 days"
  )
  expect(signApproval).not.toHaveBeenCalled()
})

test("says what the rules leave of any choice, as it is set", async () => {
  await open(
    prepared("intent-a", email(ASKED), {
      repliesMost: { see: 60, hide: ["people"] },
    })
  )
  expect(text()).toContain(
    "Your rules allow less. Claude gets a short summary of the replies, for 30 days after it is sent, with account numbers, sensitive subjects, contact details, amounts and names hidden."
  )
  key("End")
  expect(text()).toContain("Your rules allow less. Claude gets a summary of")
  key("Home")
  expect(text()).not.toContain("allow less")
})

test("the hash is not named while what was set is not in it", async () => {
  const card = prepared("intent-a", email(ASKED))
  await open(card)
  await press("You asked")
  expect(text()).toContain(card.payloadHash.slice(0, 4))
  key("Home")
  expect(text()).toContain("History")
  expect(text()).not.toContain(card.payloadHash.slice(0, 4))
})

test("several together show the choice of each", () => {
  const read = readReviewed(
    prepared("intent-a", email(ASKED), {
      repliesMost: { see: 5, hide: [] },
    }) as GatePrepareApproval,
    new Date(),
    new Map()
  )
  expect(read?.view.fields.at(-1)).toMatchObject({
    label: "Replies",
    value: expect.stringContaining(
      "Claude gets a short summary of the replies"
    ) as string,
    remark:
      "Your rules allow less. Claude gets only a count of the replies, for 30 days after it is sent.",
  })
})

test("an email that asks for nothing has no such control", async () => {
  await open(prepared("intent-a", email()))
  expect(container.querySelector('input[type="range"]')).toBeNull()
  expect(text()).not.toContain("Replies")
})
