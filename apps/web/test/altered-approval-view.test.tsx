// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { InCard } from "./in-card"
import type { GateAlteredApproval } from "@eido/schemas"
import { AlteredApproval } from "../components/altered-approval"
import { OpenThingProvider } from "../components/things/context"
import { REFRESH_MESSAGE } from "../hooks/use-refresh-on-return"
import {
  ALTERED_ID,
  NEXT_ID,
  altered,
  emailPayload,
} from "./fixtures/altered-approval"
import { bothGroups, sortPayload } from "./fixtures/inbox"
import { canonical } from "./inbox-stub"
import { describeStates } from "./render-states"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

const signApproval = vi.hoisted(() => vi.fn())
vi.mock(
  "../lib/approval/sign",
  async (importOriginal: () => Promise<object>) => ({
    ...(await importOriginal()),
    signApproval,
  })
)

const GET = `GET /api/gate/executions/${ALTERED_ID}/altered`
const RESEND = `POST /api/gate/executions/${ALTERED_ID}/altered/resend`
const DISCARD = `POST /api/gate/executions/${ALTERED_ID}/altered/discard`

const prepared = (payload = emailPayload("$412.80")) => ({
  intentId: NEXT_ID,
  kind: "email.send",
  party: "claude",
  origin: "reactive",
  state: "pending",
  payload,
  payloadHash: createHash("sha256").update(payload).digest("hex"),
  nonce: "n".repeat(43),
  documentIds: [],
})

type Answer = { status?: number; body: unknown } | "unreachable"

/** Answers each request with the next of its answers, the last one again and again. */
function gate(answers: Record<string, Answer[]>): string[] {
  const calls: string[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${url}`
      calls.push(key)
      const queue = answers[key] ?? []
      const answer = queue.length > 1 ? queue.shift() : queue[0]
      return answer === undefined || answer === "unreachable"
        ? Promise.reject(new TypeError("network"))
        : Promise.resolve(
            Response.json(answer.body, { status: answer.status ?? 200 })
          )
    })
  )
  return calls
}

const ready = (patch: Partial<GateAlteredApproval> = {}): Answer => ({
  body: altered(patch),
})
const refusal = (code: string, status = 409): Answer => ({
  status,
  body: { code, message: "refused" },
})

let root: Root | undefined
let container: HTMLElement
const onSettled = vi.fn()
const open = vi.fn()

afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  signApproval.mockReset()
  onSettled.mockReset()
  open.mockReset()
})

async function render(until: string): Promise<void> {
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  act(() =>
    root?.render(
      <OpenThingProvider value={open}>
        <InCard>
          <AlteredApproval intentId={ALTERED_ID} onSettled={onSettled} />
        </InCard>
      </OpenThingProvider>
    )
  )
  await shows(until)
}

const page = () => container.textContent ?? ""
const shows = (text: string) =>
  waitUntil(() => page().includes(text), `the card never says "${text}"`)
const button = (name: string): HTMLButtonElement => {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent.trim() === name
  )
  if (found === undefined) throw new Error(`no button "${name}"`)
  return found
}
const press = (name: string) => act(() => button(name).click())
const buttons = () =>
  [...container.querySelectorAll("button")].map((b) => b.textContent.trim())
const marks = () =>
  [...container.querySelectorAll("mark")].map((mark) => mark.textContent)

/** The passkey is named on the button that asks for it. */
const SEND = "Send what I approved with passkey"

const slow = { timeout: WAITING_TEST_TIMEOUT_MS }

describe("a change altered after it was approved", slow, () => {
  test("shows both versions with the changed words marked, stopped, and the two choices", async () => {
    gate({ [GET]: [ready()] })
    await render("It changed after you approved it")
    expect(marks()).toEqual(["$412.80", "$912.80"])
    expect(page()).toContain("You approved this · ")
    expect(page()).toContain("Then it said this")
    expect(page()).toContain("Nothing was sent.")
    expect(container.querySelector('[data-mark="stopped"]')?.textContent).toBe(
      "eidooffice@marina.example.invalid"
    )
    expect(buttons()).toEqual([SEND, "Discard"])
  })

  test("what is folded in the part that did not change is said beside the button", async () => {
    const to = Array.from(
      { length: 9 },
      (_, n) => `person-${String(n)}@example.invalid`
    )
    const payload = (body: string) =>
      JSON.stringify({
        args: { body, subject: "Slip 22", to },
        connector: "gmail",
        kind: "email.send",
      })
    gate({
      [GET]: [
        ready({
          approved: { payload: payload("Yes to $412.80"), cut: false },
          became: { payload: payload("Yes to\u200b $912.80"), cut: false },
        }),
      ],
    })
    await render("It changed after you approved it")
    const beside = container.querySelector("[data-slot=not-shown]")
    expect(beside?.textContent).toBe("Not shown above: To, 4 more")
    expect(beside?.nextElementSibling?.textContent).toContain(SEND)
    expect(page()).not.toContain("person-8@example.invalid,")
    press("Show all")
    expect(container.querySelector("[data-slot=not-shown]")).toBeNull()
    expect(container.querySelectorAll("dd li")).toHaveLength(9)
    // A character nobody can see is what changed, so it is made visible.
    expect(page()).toContain("\ufffd")
  })

  test("draws markup in an altered text as text", async () => {
    gate({
      [GET]: [
        ready({
          became: {
            payload: emailPayload('<img src=x onerror="alert(1)">'),
            cut: false,
          },
        }),
      ],
    })
    await render("Then it said this")
    expect(container.querySelector("img")).toBeNull()
    expect(page()).toContain('<img src=x onerror="alert(1)">')
  })

  test("sends what was approved with the passkey, over the proposal the gate made from it", async () => {
    const calls = gate({ [GET]: [ready()], [RESEND]: [{ body: prepared() }] })
    signApproval.mockResolvedValue({
      ok: true,
      value: { intentId: NEXT_ID, state: "approved", execution: "executed" },
    })
    await render(SEND)
    press(SEND)
    await shows("Sent as you approved it.")
    expect(calls).toEqual([GET, RESEND])
    expect(signApproval).toHaveBeenCalledTimes(1)
    expect(signApproval.mock.calls[0]?.[0]).toMatchObject({
      intentId: NEXT_ID,
      payload: emailPayload("$412.80"),
    })
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(buttons()).toEqual([])
  })

  test("signs nothing when the gate's proposal is not the text on screen", async () => {
    gate({
      [GET]: [ready()],
      [RESEND]: [{ body: prepared(emailPayload("$912.80")) }],
    })
    await render(SEND)
    press(SEND)
    await shows("It is not what you approved. Nothing was signed.")
    expect(signApproval).not.toHaveBeenCalled()
    expect(onSettled).not.toHaveBeenCalled()
  })

  test("goes to its own card when the gate says something beside it that was not on screen", async () => {
    gate({
      [GET]: [ready()],
      [RESEND]: [
        {
          body: {
            ...prepared(),
            about: {
              version: 1,
              notes: [{ text: "Someone it goes to is new.", warns: true }],
            },
          },
        },
      ],
    })
    await render(SEND)
    press(SEND)
    await waitUntil(() => open.mock.calls.length > 0, "nothing opened")
    expect(open).toHaveBeenCalledWith("waiting", { intent: NEXT_ID })
    expect(signApproval).not.toHaveBeenCalled()
  })

  test("keeps both choices after a cancelled passkey prompt", async () => {
    const calls = gate({ [GET]: [ready()], [RESEND]: [{ body: prepared() }] })
    signApproval.mockResolvedValue({
      ok: false,
      error: { code: "cancelled", message: "cancelled" },
    })
    await render(SEND)
    press(SEND)
    await shows("Not approved. It still waits for you.")
    expect(button(SEND).disabled).toBe(false)
    expect(onSettled).not.toHaveBeenCalled()
    press(SEND)
    await waitUntil(
      () => signApproval.mock.calls.length === 2 && !button("Discard").disabled,
      "it did not ask again"
    )
    expect(calls).toEqual([GET, RESEND, RESEND])
  })

  test("finds out what happened when the answer to the approval is lost", async () => {
    gate({
      [GET]: [
        ready(),
        ready({ resend: "resent", next: { id: NEXT_ID, state: "executed" } }),
      ],
      [RESEND]: [{ body: prepared() }],
    })
    signApproval.mockResolvedValue({
      ok: false,
      error: { code: "network", message: "The gate could not be reached." },
    })
    await render(SEND)
    press(SEND)
    await shows("Sent as you approved it.")
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  test("shows the gate's new reason when it can no longer be sent", async () => {
    gate({
      [GET]: [ready(), ready({ resend: "already_again" })],
      [RESEND]: [refusal("already_decided")],
    })
    await render(SEND)
    press(SEND)
    await shows("It was asked for again since.")
    expect(page()).toContain("It changed meanwhile. Nothing was sent.")
    expect(buttons()).toEqual(["Discard"])
    expect(signApproval).not.toHaveBeenCalled()
  })

  test("keeps the choices when the gate cannot be reached at all", async () => {
    gate({ [GET]: [ready(), "unreachable"], [RESEND]: ["unreachable"] })
    await render(SEND)
    press(SEND)
    await shows("Can't reach eido. Nothing was sent.")
    expect(buttons()).toEqual([SEND, "Discard"])
  })

  test("discards it", async () => {
    const calls = gate({
      [GET]: [ready()],
      [DISCARD]: [{ body: { id: ALTERED_ID, discarded: true } }],
    })
    await render("Discard")
    press("Discard")
    await shows("Discarded. Nothing was sent.")
    expect(calls).toEqual([GET, DISCARD])
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  test("says that it is settled when a discard finds it gone", async () => {
    gate({
      [GET]: [ready(), refusal("already_decided")],
      [DISCARD]: [refusal("already_decided")],
    })
    await render("Discard")
    press("Discard")
    await shows("This one is settled.")
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  test.each([
    [
      "text that tried to give orders",
      { injection: { reasons: ["hidden-characters"] } },
    ],
    [
      "a warning of the gate's",
      {
        party: "claude",
        rationale: "The text may hold a password.",
        rationaleFrom: "gate",
        warnings: ["The text may hold a password."],
      },
    ],
    [
      "a note on a draft",
      { rationale: "It may hold a password or a code, so eido asks." },
    ],
  ])(
    "signs nothing under %s that is not on screen, and opens the card that shows it",
    async (_, said) => {
      gate({
        [GET]: [ready()],
        [RESEND]: [{ body: { ...prepared(), ...said } }],
      })
      await render(SEND)
      press(SEND)
      await waitUntil(() => open.mock.calls.length > 0, "nothing opened")
      expect(open).toHaveBeenCalledWith("waiting", { intent: NEXT_ID })
      expect(signApproval).not.toHaveBeenCalled()
    }
  )

  test("a long text the owner approved is folded and named beside the button, never in a box that scrolls", async () => {
    const lines = Array.from({ length: 30 }, (_, n) => `Line ${String(n)}.`)
    const payload = (subject: string, last = "Yours") =>
      JSON.stringify({
        args: {
          body: [...lines, last].join("\n"),
          subject,
          to: ["office@marina.example.invalid"],
        },
        connector: "gmail",
        kind: "email.send",
      })
    const versions = (before: string, after: string) => ({
      approved: { payload: before, cut: false },
      became: { payload: after, cut: false },
    })
    gate({
      [GET]: [ready(versions(payload("Slip 22"), payload("Slip 23")))],
    })
    await render("It changed after you approved it")
    const beside = () =>
      container.querySelector("[data-slot=not-shown]")?.textContent
    expect(beside()).toBe("Not shown above: Message, 23 more lines")
    expect(marks()).toEqual(["22", "23"])
    press("Show all")
    expect(beside()).toBeUndefined()
    expect(page()).toContain("Yours")
    const approved = container.querySelector(
      '[role="group"]:not([tabindex="0"])'
    )
    expect(approved?.textContent).toContain("Line 29.")
  })

  test("what changed in a long text is not folded away", async () => {
    const payload = (price: string) =>
      JSON.stringify({
        args: {
          body: `${"One more line.\n".repeat(30)}It costs ${price}`,
          subject: "Slip 22",
          to: ["office@marina.example.invalid"],
        },
        connector: "gmail",
        kind: "email.send",
      })
    gate({
      [GET]: [
        ready({
          approved: { payload: payload("$412.80"), cut: false },
          became: { payload: payload("$912.80"), cut: false },
        }),
      ],
    })
    await render("It changed after you approved it")
    expect(marks()).toEqual(["$412.80", "$912.80"])
    expect(container.querySelector("[data-slot=not-shown]")).toBeNull()
    press("Show less")
    expect(marks()).toEqual(["$912.80"])
    expect(container.querySelector("[data-slot=not-shown]")).not.toBeNull()
  })

  test("keeps the focus in the card once there is nothing left to choose", async () => {
    gate({
      [GET]: [ready()],
      [DISCARD]: [{ body: { id: ALTERED_ID, discarded: true } }],
    })
    await render("Discard")
    act(() => button("Discard").focus())
    press("Discard")
    await shows("Discarded. Nothing was sent.")
    await waitUntil(
      () => document.activeElement === container.querySelector("[data-card]"),
      "the focus left the card"
    )
  })

  test("sends one that is too long to show whole to where it can be read whole", async () => {
    const payload = emailPayload("$412.80")
    gate({
      [GET]: [
        ready({ approved: { payload: payload.slice(0, 60), cut: true } }),
      ],
      [RESEND]: [{ body: prepared(payload) }],
    })
    await render("Discard")
    press("Review it again")
    await waitUntil(() => open.mock.calls.length > 0, "nothing opened")
    expect(open).toHaveBeenCalledWith("waiting", { intent: NEXT_ID })
    expect(signApproval).not.toHaveBeenCalled()
  })

  test("sends one that clears an inbox to where its senders are read first", async () => {
    const payload = canonical(sortPayload(bothGroups, "gmail"))
    const calls = gate({
      [GET]: [
        ready({
          // The row's own kind was altered too.
          kind: "email.archive",
          approved: { payload, cut: false },
          became: {
            payload: sortPayload(bothGroups, "proton-mail"),
            cut: false,
          },
        }),
      ],
      [RESEND]: [{ body: { ...prepared(payload), kind: "email.sort" } }],
    })
    await render("Discard")
    press("Review it again")
    await waitUntil(() => open.mock.calls.length === 1, "nothing was opened")
    expect(open).toHaveBeenCalledWith("waiting", { intent: NEXT_ID })
    expect(calls).toContain(RESEND)
    expect(signApproval).not.toHaveBeenCalled()
  })

  test("reads it again when the owner comes back", async () => {
    const worker = new EventTarget()
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: worker,
    })
    onTestFinished(() => {
      Reflect.deleteProperty(navigator, "serviceWorker")
    })
    gate({ [GET]: [ready(), refusal("already_decided")] })
    await render("Discard")
    await waitUntil(() => {
      worker.dispatchEvent(
        new MessageEvent("message", { data: REFRESH_MESSAGE })
      )
      return page().includes("This one is settled.")
    }, "it did not read again")
  })

  test("tries again after an error", async () => {
    gate({ [GET]: [{ status: 500, body: {} }, ready()] })
    await render("Couldn't load what changed.")
    press("Retry")
    await shows("It changed after you approved it")
  })

  test.each([
    ["the read", { [GET]: [{ status: 401, body: {} }] }, undefined],
    [
      "a choice",
      { [GET]: [ready()], [RESEND]: [refusal("unauthenticated", 401)] },
      SEND,
    ],
    [
      "the read after a failed choice",
      {
        [GET]: [ready(), { status: 401, body: {} }],
        [RESEND]: [refusal("unavailable", 503)],
      },
      SEND,
    ],
  ] as [string, Record<string, Answer[]>, string | undefined][])(
    "goes to sign in when the session ended at %s",
    async (_name, answers, choice) => {
      const replace = vi
        .spyOn(window.location, "replace")
        .mockImplementation(() => undefined)
      gate(answers)
      await render(choice ?? "Loading what changed")
      if (choice !== undefined) press(choice)
      await waitUntil(() => replace.mock.calls.length > 0, "it did not leave")
      expect(replace.mock.calls[0]?.[0]).toMatch(/^\/unlock\?next=/)
      replace.mockRestore()
    }
  )
})

const row = (answer: Answer | undefined) => () => {
  if (answer === undefined)
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {}))
    )
  else gate({ [GET]: [answer] })
  return <AlteredApproval intentId={ALTERED_ID} onSettled={onSettled} />
}
const until =
  (text: string) =>
  (element: HTMLElement): Promise<void> =>
    waitUntil(() => element.textContent.includes(text), `never says "${text}"`)

describeStates("AlteredApproval states", [
  {
    state: "loading",
    render: row(undefined),
    role: "status",
    message: "Loading what changed",
  },
  {
    state: "settled",
    render: row(refusal("already_decided")),
    settle: until("settled"),
    role: "status",
    message: "This one is settled.",
  },
  {
    state: "sent again already",
    render: row(
      ready({ resend: "resent", next: { id: NEXT_ID, state: "executed" } })
    ),
    settle: until("Sent"),
    role: "status",
    message: "Sent as you approved it.",
  },
  {
    state: "gate unreachable",
    render: row("unreachable"),
    settle: until("reach"),
    role: "alert",
    message: "Can't reach eido.",
  },
  {
    state: "error",
    render: row({ status: 500, body: {} }),
    settle: until("Couldn't load"),
    role: "alert",
    message: "Couldn't load what changed.",
  },
])
