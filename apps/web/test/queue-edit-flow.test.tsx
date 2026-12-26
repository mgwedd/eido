// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, test, vi } from "vitest"
import { QueueView } from "../components/queue-view"
import { stood } from "./stood"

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

const signApproval = vi.hoisted(() => vi.fn())
vi.mock(
  "../lib/approval/sign",
  async (importOriginal: () => Promise<object>) => ({
    ...(await importOriginal()),
    signApproval,
  })
)

const PAYLOAD = JSON.stringify({
  args: {
    body: "Hello there",
    subject: "Quote",
    to: ["x@example.invalid"],
  },
  kind: "email.send",
})
const HASH = createHash("sha256").update(PAYLOAD).digest("hex")
const intent = {
  id: "intent-a",
  kind: "email.send",
  tier: "approval",
  state: "pending",
  origin: "reactive",
  createdAt: "2026-10-17T10:00:00.000Z",
}
const EDITED_PAYLOAD = JSON.stringify({
  args: { body: "Hello there", subject: "Quote 2", to: ["x@example.invalid"] },
  kind: "email.send",
})
const editedPrepared = {
  intentId: "intent-b",
  kind: "email.send",
  party: "eido",
  origin: "reactive",
  state: "pending",
  payload: EDITED_PAYLOAD,
  payloadHash: createHash("sha256").update(EDITED_PAYLOAD).digest("hex"),
  nonce: "m".repeat(43),
  documentIds: [],
}

type Edit = { status: number; body: unknown } | "unreachable"
const LOOKALIKE =
  "Someone it goes to has a domain that looks like another one you know."
/** What the gate adds to the card it prepares. */
let stubbed: object = {}
const requests: { url: string; body: unknown }[] = []
const roots: Root[] = []

function stubGate(edit: Edit) {
  requests.length = 0
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      requests.push({
        url: `${init?.method ?? "GET"} ${url}`,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      })
      if (url.endsWith("/approvals"))
        return Promise.resolve(
          Response.json({
            intents: requests.some((r) => r.url.endsWith("/edit"))
              ? [{ ...intent, id: "intent-b" }]
              : [intent],
          })
        )
      if (url.endsWith("/nonce"))
        return Promise.resolve(
          Response.json({
            intentId: url.split("/").at(-2),
            kind: "email.send",
            party: "eido",
            origin: "reactive",
            state: "pending",
            payload: url.includes("intent-b") ? EDITED_PAYLOAD : PAYLOAD,
            payloadHash: url.includes("intent-b")
              ? editedPrepared.payloadHash
              : HASH,
            nonce: "n".repeat(43),
            documentIds: [],
            ...stubbed,
          })
        )
      if (url.endsWith("/history"))
        return Promise.resolve(Response.json({ intentId: "x", entries: [] }))
      if (url.endsWith("/edit"))
        return edit === "unreachable"
          ? Promise.reject(new TypeError("network"))
          : Promise.resolve(Response.json(edit.body, { status: edit.status }))
      return Promise.resolve(new Response(null, { status: 500 }))
    })
  )
}

async function settle() {
  for (let step = 0; step < 10; step += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
}

async function render(edit: Edit) {
  stubGate(edit)
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => {
    root.render(<QueueView />)
  })
  await settle()
}

/** On the card, where a click on it leaves the focus, unless a field is named. */
async function press(key: string, target?: HTMLElement) {
  if (
    target === undefined &&
    document.querySelector('[role="dialog"]') === null
  )
    act(() => document.querySelector<HTMLElement>("article")?.focus())
  act(() => {
    ;(target ?? document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
    )
  })
  await settle()
}

const button = (label: string) =>
  [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith(label)
  )
const editButton = () =>
  document.querySelector<HTMLButtonElement>(
    'article button[aria-keyshortcuts="e"]'
  )
/** The sheet's own approve button; the card behind it has one too. */
const submitButton = () =>
  document.querySelector<HTMLButtonElement>(
    '[role="dialog"] button[type="submit"]'
  )
const dialog = () => document.querySelector('[role="dialog"]')

async function type(label: string, value: string) {
  const field = [...document.querySelectorAll("label")].find((l) =>
    l.textContent?.startsWith(label)
  )
  const input = document.getElementById(
    field?.getAttribute("for") ?? "missing"
  ) as HTMLInputElement | HTMLTextAreaElement
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await settle()
}

async function submit() {
  act(() => {
    submitButton()?.click()
  })
  await settle()
}

const OK: Edit = { status: 200, body: editedPrepared }

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  vi.unstubAllGlobals()
  signApproval.mockReset()
  stubbed = {}
  document.body.innerHTML = ""
})

const fieldValue = (label: string) => {
  const field = [...document.querySelectorAll("label")].find((l) =>
    l.textContent?.startsWith(label)
  )
  return (
    document.getElementById(field?.getAttribute("for") ?? "") as
      HTMLInputElement | HTMLTextAreaElement | null
  )?.value
}

const RENAME = { newName: "lease.pdf", path: "scan.pdf", root: "Papers" }
const DRAFT = { body: "Text", subject: "Hi", to: ["a@example.invalid"] }

describe("Edit before approving", () => {
  test("Edit opens the editor with the card's values", async () => {
    await render(OK)
    expect(editButton()?.textContent).toBe("Edit")
    expect(editButton()?.getAttribute("aria-expanded")).toBe("false")
    act(() => {
      editButton()?.click()
    })
    await settle()
    expect(editButton()?.getAttribute("aria-expanded")).toBe("true")
    expect(dialog()?.querySelector("h2")?.textContent).toBe(
      "Edit before approving"
    )
    expect(fieldValue("To")).toBe("x@example.invalid")
    expect(fieldValue("Subject")).toBe("Quote")
    expect(fieldValue("Message")).toBe("Hello there")
  })

  test.each([
    [
      "Each guest gets the whole event by email.",
      false,
      "Edit saved. Read it again before you approve.",
    ],
    [
      "examp1e.com looks like example.com, which you know.",
      true,
      "Edit saved. It has a warning now, so it still waits.",
    ],
  ])(
    "an edit the gate says %j of is read again before it is signed",
    async (note, warns, said) => {
      await render({
        status: 200,
        body: {
          ...editedPrepared,
          about: { version: 1, notes: [{ text: note, warns }] },
        },
      })
      act(() => {
        editButton()?.click()
      })
      await settle()
      await type("Subject", "Quote 2")
      await submit()
      expect(signApproval).not.toHaveBeenCalled()
      expect(dialog()).toBeNull()
      expect(document.body.textContent).toContain(said)
    }
  )

  test("a kind with no designed form has no Edit button", async () => {
    const trash = JSON.stringify({
      args: { messageIds: ["m-1"] },
      kind: "email.trash",
    })
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.endsWith("/approvals"))
          return Promise.resolve(
            Response.json({ intents: [{ ...intent, kind: "email.trash" }] })
          )
        if (url.endsWith("/nonce"))
          return Promise.resolve(
            Response.json({
              ...editedPrepared,
              intentId: "intent-a",
              kind: "email.trash",
              payload: trash,
              payloadHash: createHash("sha256").update(trash).digest("hex"),
              about: { version: 1, emails: [{ id: "m-1", subject: "Hi" }] },
            })
          )
        if (url.endsWith("/history"))
          return Promise.resolve(Response.json({ intentId: "x", entries: [] }))
        return Promise.resolve(new Response(null, { status: 500 }))
      })
    )
    const container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    roots.push(root)
    act(() => {
      root.render(<QueueView />)
    })
    await settle()
    expect(button("Move to trash")?.hasAttribute("disabled")).toBe(false)
    expect(editButton()).toBeNull()
    await press("e")
    expect(dialog()).toBeNull()
  })

  test.each([
    // An edited file name takes the passkey, and a draft in the owner's own mail does not.
    ["file.rename", RENAME, true, "passkey"],
    ["file.rename", RENAME, false, null],
    ["email.draft", DRAFT, false, "tap"],
  ] as const)(
    "%s %j, edited with a passkey here (%s), is approved by %s",
    async (kind, args, enrolled, strength) => {
      const payload = JSON.stringify({ args, kind })
      const answers: Record<string, unknown> = {
        approvals: { intents: [{ ...intent, kind }] },
        status: { enrolled, revoked: false, sessionExpiresAt: null },
        nonce: {
          ...editedPrepared,
          intentId: "intent-a",
          kind,
          payload,
          payloadHash: createHash("sha256").update(payload).digest("hex"),
        },
      }
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          const answer = answers[url.split("/").at(-1) ?? ""]
          return Promise.resolve(
            answer === undefined
              ? new Response(null, { status: 500 })
              : Response.json(answer)
          )
        })
      )
      const root = createRoot(
        document.body.appendChild(document.createElement("div"))
      )
      roots.push(root)
      act(() => root.render(<QueueView />))
      await settle()
      // The change as it is takes a tap, so it can be approved either way.
      expect(
        document
          .querySelector("article [data-strength]")
          ?.getAttribute("data-strength")
      ).toBe("tap")
      await press("e")
      expect(editButton()?.disabled).toBe(strength === null)
      expect(submitButton()?.dataset["strength"] ?? null).toBe(strength)
      if (kind === "email.draft")
        for (const place of ["article", "form"])
          expect(document.querySelector(place)?.textContent).toContain(
            "Takes effect at once. The draft stays until you delete it in your mail."
          )
    }
  )

  test("a changed field is marked and Cancel discards the change", async () => {
    await render(OK)
    await press("e")
    await type("Subject", "Quote 2")
    const subject = [...document.querySelectorAll("label")].find((l) =>
      l.textContent?.startsWith("Subject")
    )
    expect(
      document
        .getElementById(subject?.getAttribute("for") ?? "")
        ?.getAttribute("data-changed")
    ).toBe("true")
    act(() => {
      button("Cancel")?.click()
    })
    await settle()
    expect(dialog()).toBeNull()
    expect(requests.some((r) => r.url.endsWith("/edit"))).toBe(false)
    await press("e")
    expect(fieldValue("Subject")).toBe("Quote")
  })

  test("e opens the editor", async () => {
    await render(OK)
    await press("e")
    expect(dialog()).not.toBeNull()
  })

  test("e typed in a field does nothing", async () => {
    await render(OK)
    const field = document.createElement("input")
    document.body.append(field)
    await press("e", field)
    expect(dialog()).toBeNull()
  })

  test("e does nothing while the editor is open", async () => {
    await render(OK)
    await press("e")
    await press("r")
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
    expect(dialog()?.textContent).not.toContain("Why?")
  })

  test("names the action by the card's own verb", async () => {
    await render(OK)
    const onCard = document.querySelector(
      'article button[aria-keyshortcuts="a"]'
    )?.textContent
    await press("e")
    expect(onCard).toBe("Send with passkey")
    expect(submitButton()?.textContent).toBe(onCard)
  })

  test("signs no edit the gate has a new warning about, and shows the warning", async () => {
    const warned = {
      ...editedPrepared,
      rationale: `Proposed. ${LOOKALIKE}`,
      rationaleFrom: "gate",
      warnings: [LOOKALIKE],
    }
    await render({ status: 200, body: warned })
    await press("e")
    await type("Subject", "Quote 2")
    await submit()
    expect(signApproval).not.toHaveBeenCalled()
    expect(dialog()).toBeNull()
    expect(document.body.textContent).toContain(
      "Edit saved. It has a warning now, so it still waits."
    )
    expect(document.activeElement?.id).toBe("card-intent-b")
    // The warning is read before the next press counts.
    await press("a")
    expect(signApproval).not.toHaveBeenCalled()
    await stood()
    signApproval.mockResolvedValue({
      ok: false,
      error: { code: "cancelled", message: "x" },
    })
    await press("a")
    expect(signApproval).toHaveBeenCalledTimes(1)
  })

  test("signs an edit that keeps the warning the card showed, which stands in the sheet too", async () => {
    signApproval.mockResolvedValue({
      ok: true,
      value: { intentId: "intent-b", state: "approved" },
    })
    const warned = {
      rationale: `Proposed. ${LOOKALIKE}`,
      rationaleFrom: "gate",
      warnings: [LOOKALIKE],
    }
    stubbed = warned
    await render({ status: 200, body: { ...editedPrepared, ...warned } })
    await press("e")
    expect(dialog()?.querySelector("[data-slot=warning]")?.textContent).toBe(
      `Warning: ${LOOKALIKE}`
    )
    await type("Subject", "Quote 2")
    await submit()
    expect(signApproval).toHaveBeenCalledTimes(1)
  })

  test("signs no edit that brings a second warning beside the one the card showed", async () => {
    const secret = "The text may hold a password."
    stubbed = {
      rationale: `Proposed. ${LOOKALIKE}`,
      rationaleFrom: "gate",
      warnings: [LOOKALIKE],
    }
    await render({
      status: 200,
      body: {
        ...editedPrepared,
        rationale: `Proposed. ${LOOKALIKE} ${secret}`,
        rationaleFrom: "gate",
        warnings: [LOOKALIKE, secret],
      },
    })
    await press("e")
    await type("Subject", "Quote 2")
    await submit()
    expect(signApproval).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain("It has a warning now")
  })

  test("Approve stays off until a value changes", async () => {
    await render(OK)
    await press("e")
    expect(submitButton()?.hasAttribute("disabled")).toBe(true)
    await type("Subject", "Quote 2")
    expect(submitButton()?.hasAttribute("disabled")).toBe(false)
  })

  test("sends the whole edited intent to the gate, then signs the intent it returns", async () => {
    signApproval.mockResolvedValue({
      ok: true,
      value: { intentId: "intent-b", state: "approved" },
    })
    await render(OK)
    await press("e")
    await type("Subject", "Quote 2")
    await submit()
    const edit = requests.find((r) => r.url.endsWith("/edit"))
    expect(edit?.url).toBe("POST /api/gate/approvals/intent-a/edit")
    expect(edit?.body).toEqual({
      intent: {
        kind: "email.send",
        args: {
          body: "Hello there",
          subject: "Quote 2",
          to: ["x@example.invalid"],
        },
      },
    })
    expect(signApproval).toHaveBeenCalledTimes(1)
    expect(signApproval.mock.calls[0]?.[0]).toMatchObject({
      intentId: "intent-b",
      payloadHash: editedPrepared.payloadHash,
    })
    expect(document.querySelector("[data-decided]")?.textContent).toMatch(
      /^Email to x@example\.invalidApproved, \d/
    )
    expect(document.activeElement?.textContent).toContain("Nothing is waiting")
  })

  test("a tier change is refused with the design's message and nothing is signed", async () => {
    await render({
      status: 409,
      body: { code: "tier_changed", message: "the edit would change the tier" },
    })
    await press("e")
    await type("To", "someone@other.invalid")
    await submit()
    expect(signApproval).not.toHaveBeenCalled()
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      "This edit needs another kind of approval, so it was not saved. Turn it down and ask again."
    )
    expect(fieldValue("To")).toBe("someone@other.invalid")
    expect(submitButton()?.hasAttribute("disabled")).toBe(false)
  })

  test("a forbidden edit says so and locks the form", async () => {
    await render({
      status: 403,
      body: { code: "forbidden", message: "policy forbids the edited intent" },
    })
    await press("e")
    await type("Subject", "Quote 2")
    await submit()
    expect(signApproval).not.toHaveBeenCalled()
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      "You can’t edit this one."
    )
    expect(submitButton()?.hasAttribute("disabled")).toBe(true)
    expect(
      [...(dialog()?.querySelectorAll("input, textarea") ?? [])].every((f) =>
        f.hasAttribute("disabled")
      )
    ).toBe(true)
  })

  test("an edit the gate cannot accept shows its reason under the message", async () => {
    await render({
      status: 422,
      body: {
        code: "invalid_request",
        message: "args.to: must be an address",
      },
    })
    await press("e")
    await type("To", "nobody")
    await submit()
    expect(signApproval).not.toHaveBeenCalled()
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      "eido could not accept this edit. args.to: must be an address"
    )
  })

  test("an unreachable gate keeps the changes, and Retry sends the same values again", async () => {
    await render("unreachable")
    await press("e")
    await type("Subject", "Quote 2")
    await submit()
    expect(signApproval).not.toHaveBeenCalled()
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      "No connection to your Mac. Your edit is kept."
    )
    expect(fieldValue("Subject")).toBe("Quote 2")
    act(() => {
      button("Retry")?.click()
    })
    await settle()
    const edits = requests.filter((r) => r.url.endsWith("/edit"))
    expect(edits).toHaveLength(2)
    expect(edits[1]?.body).toEqual(edits[0]?.body)
    expect(edits[1]?.body).toMatchObject({
      intent: { args: { subject: "Quote 2" } },
    })
  })

  test("a cancelled passkey prompt moves to the saved edit instead of the stale card", async () => {
    signApproval.mockResolvedValue({
      ok: false,
      error: { code: "cancelled", message: "x" },
    })
    await render(OK)
    await press("e")
    await type("Subject", "Quote 2")
    await submit()
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      "Edit saved. The passkey prompt did not complete, so it still waits."
    )
    expect(document.querySelector("article")?.id).toBe("card-intent-b")
    expect(document.activeElement?.id).toBe("card-intent-b")
  })

  test("an intent decided elsewhere meanwhile closes the editor and leaves the card", async () => {
    await render({
      status: 409,
      body: {
        code: "already_decided",
        message: "the intent is no longer pending",
      },
    })
    await press("e")
    await type("Subject", "Quote 2")
    await submit()
    expect(signApproval).not.toHaveBeenCalled()
    expect(dialog()).toBeNull()
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      "Already decided"
    )
  })

  test("a passkey failure that is not a cancel shows the gate's reason on the saved edit", async () => {
    signApproval.mockResolvedValue({
      ok: false,
      error: { code: "network", message: "No connection to your Mac." },
    })
    await render(OK)
    await press("e")
    await type("Subject", "Quote 2")
    await submit()
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      "No connection to your Mac."
    )
    expect(document.activeElement?.id).toBe("card-intent-b")
  })

  test("after a successful edit-and-approve with remaining cards, focus moves to the next one", async () => {
    signApproval.mockResolvedValue({
      ok: true,
      value: { intentId: "intent-b", state: "approved" },
    })
    const secondIntent = {
      ...intent,
      id: "intent-c",
      kind: "calendar.event",
    }
    requests.length = 0
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        requests.push({
          url: `${init?.method ?? "GET"} ${url}`,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
        })
        if (url.endsWith("/approvals"))
          return Promise.resolve(
            Response.json({
              intents: [intent, secondIntent],
            })
          )
        if (url.endsWith("/nonce"))
          return Promise.resolve(
            Response.json({
              intentId: url.split("/").at(-2),
              kind: url.includes("intent-c") ? "calendar.event" : "email.send",
              party: "eido",
              origin: "reactive",
              state: "pending",
              payload: PAYLOAD,
              payloadHash: HASH,
              nonce: "n".repeat(43),
              documentIds: [],
            })
          )
        if (url.endsWith("/history"))
          return Promise.resolve(Response.json({ intentId: "x", entries: [] }))
        if (url.endsWith("/edit"))
          return Promise.resolve(Response.json(editedPrepared))
        return Promise.resolve(new Response(null, { status: 500 }))
      })
    )
    const container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    roots.push(root)
    act(() => {
      root.render(<QueueView />)
    })
    await settle()

    await press("e")
    await type("Subject", "Quote 2")
    await submit()

    expect(document.querySelector("[data-decided]")?.textContent).toMatch(
      /Approved, \d/
    )
    expect(document.activeElement?.id).toBe("card-intent-c")
  })
})
