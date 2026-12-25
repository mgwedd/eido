// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, test, vi } from "vitest"
import type { GateApprovalAbout, GatePrepareApproval } from "@eido/schemas"
import { QueueView } from "../components/queue-view"
import {
  heldBecause,
  saysMore,
  warnsAnew,
  withoutNotes,
} from "../lib/approval/about"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

// What the gate says beside a payload, on the card of one approval. Everything is made up.

const signApproval = vi.hoisted(() => vi.fn())
vi.mock(
  "../lib/approval/sign",
  async (importOriginal: () => Promise<object>) => ({
    ...(await importOriginal()),
    signApproval,
  })
)

const NOW = {
  title: "[personal] Slip walk-through",
  start: "2027-01-07T16:30:00Z",
  end: "2027-01-07T17:30:00Z",
  allDay: false,
  location: "Home, 5 Elm St",
  description: "Dial-in PIN 4412",
  guests: ["ada@example.com"],
}
const EVE = "eve@example.invalid"

function preparedAs(
  kind: string,
  args: object,
  about?: GateApprovalAbout,
  more: Partial<GatePrepareApproval> = {}
): GatePrepareApproval {
  // Keys in order, as the gate stores and hashes them.
  const inOrder = Object.fromEntries(
    Object.entries(args).sort(([a], [b]) => (a < b ? -1 : 1))
  )
  const payload = JSON.stringify({ args: inOrder, kind })
  return {
    intentId: "intent-a",
    kind,
    party: "eido",
    origin: "reactive",
    state: "pending",
    payload,
    payloadHash: createHash("sha256").update(payload).digest("hex"),
    nonce: "n".repeat(43),
    documentIds: [],
    confirm: "passkey",
    ...(about === undefined ? {} : { about }),
    ...more,
  }
}

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  vi.unstubAllGlobals()
  signApproval.mockReset()
  document.body.innerHTML = ""
})

async function settle() {
  for (let step = 0; step < 10; step += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
}

/** The card of one approval, whose preparations answer in turn, the last again and again. */
async function show(...answers: GatePrepareApproval[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.endsWith("/approvals"))
        return Promise.resolve(
          Response.json({
            intents: [
              {
                id: "intent-a",
                kind: answers[0]?.kind,
                tier: "approval",
                state: "pending",
                origin: "reactive",
                createdAt: "2027-01-05T10:00:00.000Z",
              },
            ],
          })
        )
      if (url.endsWith("/nonce"))
        return Promise.resolve(
          Response.json(answers.length > 1 ? answers.shift() : answers[0])
        )
      return Promise.resolve(new Response(null, { status: 500 }))
    })
  )
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => root.render(<QueueView />))
  await settle()
}

const slot = (name: string) =>
  document.querySelector(`[data-slot=${name}]`)?.textContent ?? ""
const button = (label: string) => {
  const found = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith(label)
  )
  if (found === undefined) throw new Error(`no button ${label}`)
  return found
}

describe("what the gate says beside a payload", () => {
  test("a changed event is shown whole, with who is new, before it can go to them", async () => {
    const text = "Each guest gets the whole event by email."
    await show(
      preparedAs(
        "calendar.edit",
        { eventUid: "eido-cal-1", guests: ["ada@example.com", EVE] },
        {
          version: 1,
          event: {
            now: NOW,
            sent: { ...NOW, guests: ["ada@example.com", EVE] },
            joins: [EVE],
          },
          notes: [{ text, warns: false }],
        }
      )
    )
    const about = slot("approval-about")
    expect(about).toContain("As eido has it now, not part of what you sign")
    expect(about).toContain(`New guests${EVE}`)
    expect(about).toContain("Home, 5 Elm St")
    expect(about).toContain("Dial-in PIN 4412")
    expect(about).toContain("[personal] Slip walk-through")
    expect(slot("approval-notes")).toBe(text)
    expect(slot("why")).toBe("")
    expect(button("Change event").disabled).toBe(false)
  })

  test("the title guests get is shown where eido adds to it", async () => {
    await show(
      preparedAs(
        "calendar.create",
        { ...NOW, title: "Catch-up", entity: "personal" },
        {
          version: 1,
          event: { sent: { ...NOW, title: "[personal - clinic] Catch-up" } },
        }
      )
    )
    expect(slot("approval-about")).toContain(
      "Guests see[personal - clinic] Catch-up"
    )
  })

  test("text from outside is drawn as text, with what cannot be seen marked", async () => {
    await show(
      preparedAs(
        "email.trash",
        { messageIds: ["m1"] },
        {
          version: 1,
          emails: [
            { id: "m1", subject: "<img src=x>\u202e", from: "Ada\u200b" },
          ],
        }
      )
    )
    expect(document.querySelector("[data-slot=approval-about] img")).toBeNull()
    expect(slot("approval-about")).toContain("<img src=x>\ufffd")
    expect(slot("approval-about")).toContain("Ada\ufffd")
  })

  test("Approve stays off until the gate can say which email it is, and Turn down does not", async () => {
    const lost: GateApprovalAbout = {
      version: 1,
      missing: { text: "eido can't read this email right now.", waits: true },
    }
    const args = { messageIds: ["m1"] }
    await show(
      preparedAs("email.trash", args, lost),
      preparedAs("email.trash", args, {
        version: 1,
        emails: [{ id: "m1", subject: "Slip 22" }],
      })
    )
    expect(slot("approval-notes")).toContain(
      "eido can't read this email right now. Approve stays off."
    )
    expect(button("Move to trash").disabled).toBe(true)
    expect(button("Turn down").disabled).toBe(false)
    act(() => {
      document.querySelector<HTMLElement>("article")?.focus()
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "a", bubbles: true })
      )
    })
    await settle()
    expect(signApproval).not.toHaveBeenCalled()

    act(() => button("Try again").click())
    await settle()
    expect(slot("approval-about")).toContain("Slip 22")
    expect(button("Move to trash").disabled).toBe(false)
  })

  test("a reminder that has no name is said to have none and can still be completed", async () => {
    await show(
      preparedAs(
        "apple.reminder_complete",
        { id: "rem-1" },
        {
          version: 1,
          missing: { text: "eido can't find this reminder.", waits: false },
        }
      )
    )
    expect(slot("approval-notes")).toBe("eido can't find this reminder.")
    expect(button("Complete").disabled).toBe(false)
  })

  test("a warning comes first beside the button, and the fold does not say it again", async () => {
    const warning = "examp1e.com looks like example.com, which you know."
    const link = "It has a link in it."
    await show(
      preparedAs(
        "email.send",
        { to: ["billing@examp1e.com"], subject: "Fees", body: "Hi" },
        {
          version: 1,
          notes: [
            { text: link, warns: false },
            { text: warning, warns: true },
          ],
        },
        { rationale: `Proposed by Claude. ${link}`, rationaleFrom: "gate" }
      )
    )
    expect(slot("approval-notes")).toBe(warning + link)
    expect(
      withoutNotes(`Proposed by Claude. ${link}`, {
        version: 1,
        notes: [{ text: link, warns: false }],
      })
    ).toBe("Proposed by Claude.")
  })

  test("the gate's warning is marked once: in its note, or beside the button where it warns there", async () => {
    const warning = "This same email was already sent once."
    const card = (about?: GateApprovalAbout) =>
      preparedAs(
        "email.send",
        { to: ["ada@example.com"], subject: "Fees", body: "Hi" },
        about,
        {
          party: "claude",
          rationale: `Proposed by Claude. ${warning}`,
          rationaleFrom: "gate",
          warning,
        }
      )
    await show(card())
    expect(slot("warning")).toBe(`Warning: ${warning}`)
    expect(slot("why")).toBe(`Proposed by Claude.Warning: ${warning}`)
    document.body.innerHTML = ""

    await show(card({ version: 1, notes: [{ text: warning, warns: true }] }))
    expect(slot("approval-notes")).toBe(warning)
    expect(slot("why")).toBe("Proposed by Claude.")
    document.body.innerHTML = ""

    // Another warning beside the button marks none in the note, which still says all of it.
    const other = "examp1e.com looks like example.com, which you know."
    await show(card({ version: 1, notes: [{ text: other, warns: true }] }))
    expect(slot("approval-notes")).toBe(other)
    expect(slot("warning")).toBe("")
    expect(slot("why")).toBe(`Proposed by Claude. ${warning}`)
  })
})

describe("when Approve waits for the gate", () => {
  const event = { version: 1, event: { now: NOW } }
  test.each<[string, GateApprovalAbout | undefined, boolean]>([
    ["calendar.delete", event, false],
    ["calendar.delete", undefined, true],
    // What guests would be sent is missing.
    ["calendar.edit", event, true],
    ["calendar.edit", { version: 1, event: { now: NOW, sent: NOW } }, false],
    ["email.trash", { version: 1 }, true],
    // A shape this version does not know counts as none.
    ["calendar.delete", { ...event, version: 2 }, true],
    ["email.send", undefined, false],
  ])("%s with %j: %s", (kind, about, held) => {
    expect(
      heldBecause({ kind, ...(about === undefined ? {} : { about }) }) !==
        undefined
    ).toBe(held)
  })

  test("an edited change is read first only when the gate says something else of it", () => {
    const notes = [{ text: "It has a link in it.", warns: false }]
    const said = { kind: "email.send", about: { version: 1, notes } }
    expect(saysMore({ kind: "email.send" })).toBe(false)
    expect(saysMore(said)).toBe(true)
    expect(saysMore(said, structuredClone(said))).toBe(false)
    expect(saysMore({ kind: "calendar.delete" })).toBe(true)
    const warned = { kind: "email.send", warning: "It was sent before." }
    expect(saysMore(warned)).toBe(true)
    expect(saysMore(warned, { ...warned })).toBe(false)
    expect(warnsAnew(warned, { ...warned, warning: "Another one." })).toBe(true)
  })
})
