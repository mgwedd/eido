// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, test, vi } from "vitest"
import { InCard } from "./in-card"
import { QueueView } from "../components/queue-view"
import { OpenThingProvider, type Open } from "../components/things/context"
import { queued } from "./fixtures/queue"
import { stubIphone } from "./platform"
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
    subject: "Re: quote",
    to: ["x@example.invalid"],
  },
  kind: "email.reply",
})
const HASH = createHash("sha256").update(PAYLOAD).digest("hex")
const NONCE = "n".repeat(43)

function prepared(
  hash: string,
  payload = PAYLOAD,
  rationale = "The thread waited three days.",
  kind = "email.reply",
  party = "eido"
) {
  return {
    intentId: "intent-a",
    kind,
    party,
    origin: "reactive",
    state: "pending",
    payload,
    payloadHash: hash,
    nonce: NONCE,
    documentIds: ["d1", "d2"],
    rationale,
  }
}

type Routes = {
  hash?: string
  payload?: string
  rationale?: string
  kind?: string
  party?: string
  rationaleFrom?: "gate"
  warnings?: string[]
  history?: "ok" | "fail" | "empty" | "edited"
  /** The id the pending intent was edited from. */
  editedFrom?: string
  decision?: number
  /** What the gate says about undoing the write that just ran. */
  undo?: "available" | "none"
}

// Fetches the stub has not answered yet; settle() waits for them.
let inflight = 0

function track(response: Promise<Response>): Promise<Response> {
  inflight += 1
  return response.finally(() => {
    inflight -= 1
  })
}

function routed(routes: Routes = {}) {
  const calls: { url: string; body?: string }[] = []
  const respond = (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({
      url,
      body: typeof init?.body === "string" ? init.body : undefined,
    })
    if (url.endsWith("/approvals"))
      return Promise.resolve(
        Response.json({
          intents: queued,
        })
      )
    if (url.endsWith("/nonce"))
      return Promise.resolve(
        Response.json({
          ...prepared(
            routes.hash ?? HASH,
            routes.payload,
            routes.rationale,
            routes.kind,
            routes.party
          ),
          ...(routes.editedFrom ? { editedFrom: routes.editedFrom } : {}),
          ...(routes.rationaleFrom
            ? { rationaleFrom: routes.rationaleFrom }
            : {}),
          ...(routes.warnings ? { warnings: routes.warnings } : {}),
        })
      )
    if (url.endsWith("/history"))
      return Promise.resolve(
        routes.history === "fail"
          ? new Response(null, { status: 500 })
          : Response.json({
              intentId: "intent-a",
              entries:
                routes.history === "empty"
                  ? []
                  : [
                      {
                        at: "2026-10-17T10:00:00.000Z",
                        from: null,
                        to: "proposed",
                        actor: "data-plane",
                        ...(routes.history === "edited"
                          ? { reason: "edited" }
                          : {}),
                      },
                      {
                        at: "2026-10-17T10:01:00.000Z",
                        from: "proposed",
                        to: "pending",
                        actor: "policy",
                      },
                    ],
            })
      )
    if (url.includes("/audit?"))
      return Promise.resolve(
        Response.json({
          entries: [
            {
              seq: 9,
              ts: "2026-10-18T08:01:00.000Z",
              actor: "executor",
              displayActor: "you",
              undo: routes.undo ?? "none",
              action: "intent.executed",
              target: "intent-a",
              detailHash: "a".repeat(64),
            },
          ],
        })
      )
    if (url.endsWith("/undo"))
      return Promise.resolve(Response.json({ id: "intent-a", undone: true }))
    return Promise.resolve(
      routes.decision === 409
        ? new Response(null, { status: 409 })
        : Response.json({ intentId: "intent-a", state: "rejected" })
    )
  }
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => track(respond(url, init)))
  )
  return calls
}

// The card loads in a chain of fetches (queue, then nonce), so a single fixed
// sleep can end before it is ready on a slow runner. Wait in short steps until
// no fetch is pending, the payload hash check has finished and one more step has passed.
async function settle() {
  for (let step = 0; step < 100; step += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    if (inflight === 0 && !document.body.textContent?.includes("Loading…"))
      return
  }
  throw new Error("fetches did not settle")
}

async function render(open: Open = () => undefined): Promise<HTMLElement> {
  const container = document.createElement("div")
  document.body.appendChild(container)
  act(() => {
    createRoot(container).render(
      <OpenThingProvider value={open}>
        <InCard>
          <QueueView />
        </InCard>
      </OpenThingProvider>
    )
  })
  await settle()
  return container
}

/** Opens the fold under the approval: who asked, why it waits, the history and the hash. */
async function unfold() {
  await click("You asked")
}

/** The value beside a label in the fold or among the payload's fields. */
const fact = (view: HTMLElement, label: string) =>
  [...view.querySelectorAll("dt")].find((term) => term.textContent === label)
    ?.nextElementSibling

/** Why it waits, in view. */
const why = (view: HTMLElement) =>
  view.querySelector<HTMLElement>("article [data-slot=why]")

const button = (label: string) =>
  [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith(label)
  )

async function click(label: string) {
  act(() => {
    button(label)?.click()
  })
  await settle()
}

afterEach(() => {
  vi.useRealTimers()
  inflight = 0
  vi.unstubAllGlobals()
  signApproval.mockReset()
  document.body.innerHTML = ""
})

describe("Queue card", () => {
  test("shows where it goes, the payload fields and the text, and folds the rest away", async () => {
    routed()
    const view = await render()
    expect(view.querySelector("article h3")?.textContent).toBe(
      "Reply to x@example.invalid"
    )
    expect(view.querySelector("article [data-mark]")?.textContent).toBe(
      "Youx@example.invalid"
    )
    expect(
      view.querySelector("article [data-mark]")?.getAttribute("data-mark")
    ).toBe("waits")
    // Whom it goes to stands whole on the line above, so no row says it again.
    expect([...view.querySelectorAll("dt")].map((n) => n.textContent)).toEqual([
      "Subject",
    ])
    expect(
      view.querySelector('section[aria-label="Message"]')?.textContent
    ).toBe("Hello there")
    expect(why(view)?.textContent).toBe("It goes to another person.")
    expect(view.textContent).not.toContain("The thread waited three days.")
    expect(view.textContent).not.toContain("Hash")
  })

  test("the fold holds the model's note, the sources, the history and the hash", async () => {
    routed()
    const view = await render()
    await unfold()
    expect(fact(view, "Model's note")?.textContent).toBe(
      "The thread waited three days.Not part of what you sign"
    )
    expect(fact(view, "Based on")?.textContent).toBe("2 sources")
    expect(fact(view, "Hash")?.textContent).toBe(
      `${HASH.slice(0, 4)} ${HASH.slice(4, 8)}`
    )
    expect(view.querySelector("time")?.getAttribute("title")).toBe(
      "Oct 17, 2026, 10:00:00 AM"
    )
  })

  test("an email names its account and every recipient, with the whole text, and says what is folded", async () => {
    const many = Array.from(
      { length: 20 },
      (_, n) => `person-${String(n)}@example.invalid`
    )
    const body = Array.from(
      { length: 30 },
      (_, n) => `Line ${String(n + 1)} of the letter.`
    ).join("\n")
    const payload = JSON.stringify({
      args: {
        bcc: many.slice(17),
        body,
        cc: many.slice(5, 17),
        subject: "Hi",
        to: many.slice(0, 5),
      },
      connector: "gmail",
      from: "owner@example.invalid",
      kind: "email.send",
    })
    routed({
      payload,
      hash: createHash("sha256").update(payload).digest("hex"),
      kind: "email.send",
    })
    const view = await render()
    const people = (label: string) =>
      [...(fact(view, label)?.querySelectorAll("li") ?? [])].map(
        (item) => item.textContent
      )
    const letter = () =>
      view.querySelector('section[aria-label="Message"] p')?.textContent
    expect(fact(view, "From")?.textContent).toBe(
      "owner@example.invalid (Gmail)"
    )
    expect(people("To")).toEqual(many.slice(0, 5))
    expect(people("Cc")).toEqual(many.slice(5, 10))
    expect(people("Bcc")).toEqual(many.slice(17))
    expect(letter()).toBe(body.split("\n").slice(0, 8).join("\n"))
    expect(view.querySelector("[data-slot=not-shown]")?.textContent).toBe(
      "Not shown above: Cc, 7 more; Message, 22 more lines"
    )

    const showAll = async (label: string) => {
      act(() =>
        view
          .querySelector<HTMLElement>(`[aria-label="Show all: ${label}"]`)
          ?.click()
      )
      await settle()
    }
    // How much is folded is said once, beside the button.
    expect(view.textContent?.match(/7 more/g)).toHaveLength(1)
    await showAll("Cc")
    expect(people("Cc")).toEqual(many.slice(5, 17))
    await showAll("Message")
    expect(letter()).toBe(body)
    expect(view.querySelector("[data-slot=not-shown]")).toBeNull()

    await click("Show less")
    expect(view.querySelector("[data-slot=not-shown]")?.textContent).toBe(
      "Not shown above: Cc, 7 more"
    )
  })

  test("an email to several counts them on the line and lists every one under it", async () => {
    const payload = JSON.stringify({
      args: {
        bcc: ["c@example.invalid"],
        body: "Hello",
        cc: ["b@example.invalid"],
        subject: "Hi",
        to: ["a@example.invalid"],
      },
      kind: "email.reply",
      recipientDomains: [{ domain: "example.invalid", kind: "business" }],
    })
    routed({
      payload,
      hash: createHash("sha256").update(payload).digest("hex"),
    })
    const view = await render()
    expect(view.querySelector("article [data-mark=waits]")?.textContent).toBe(
      "You3 people"
    )
    expect(
      [...view.querySelectorAll("article dd li")].map((li) => li.textContent)
    ).toEqual([
      "a@example.invalid · Business",
      "b@example.invalid · Business",
      "c@example.invalid · Business",
    ])
    expect(view.textContent).not.toContain("Domain")
  })

  test("a payload that did not match can be read again", async () => {
    routed({ hash: "0".repeat(64) })
    const view = await render()
    routed()
    await click("Read it again")
    expect(view.querySelector('[role="alert"]')).toBeNull()
    // Another text than before, so the rest of a double press does not send it.
    expect(button("Send")?.disabled).toBe(true)
    await stood()
    expect(button("Send")?.disabled).toBe(false)
  })

  test("the hash is computed from the payload bytes and changes with them", async () => {
    const changed = PAYLOAD.replace("Hello there", "Hello there!")
    const changedHash = createHash("sha256").update(changed).digest("hex")
    routed({ payload: changed, hash: changedHash })
    const view = await render()
    await unfold()
    expect(fact(view, "Hash")?.textContent).toBe(
      `${changedHash.slice(0, 4)} ${changedHash.slice(4, 8)}`
    )
  })

  test("a payload_changed result at sign time shows the mismatch alert and no way to approve", async () => {
    routed()
    signApproval.mockResolvedValue({
      ok: false,
      error: { code: "payload_changed", message: "x" },
    })
    const view = await render()
    await click("Send")
    expect(view.querySelector('[role="alert"]')?.textContent).toBe(
      "This does not match what eido stored. Nothing was done."
    )
    expect(button("Send")?.disabled).toBe(true)
  })

  test("a payload that does not match its hash shows the mismatch alert and no way to approve", async () => {
    routed({ hash: "0".repeat(64) })
    const view = await render()
    expect(view.querySelector('[role="alert"]')?.textContent).toBe(
      "This does not match what eido stored. Nothing was done."
    )
    expect(button("Send")?.disabled).toBe(true)
  })

  test("history failure shows an alert and Retry reloads it", async () => {
    routed({ history: "fail" })
    const view = await render()
    await unfold()
    expect(view.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't load the history."
    )
    routed({ history: "ok" })
    await click("Retry")
    expect(fact(view, "History")?.textContent).toContain("Asked for by you")
  })

  test("the history is read only once the fold opens", async () => {
    const calls = routed()
    await render()
    const reads = () => calls.filter((c) => c.url.endsWith("/history")).length
    expect(reads()).toBe(0)
    await unfold()
    expect(reads()).toBe(1)
  })

  test("empty history says so", async () => {
    routed({ history: "empty" })
    const view = await render()
    await unfold()
    expect(fact(view, "History")?.textContent).toBe("None")
  })

  test("reject with a reason sends the reason code and clears the queue", async () => {
    const calls = routed()
    const view = await render()
    await click("Turn down")
    await click("Wrong tone")
    const decision = calls.find((c) => c.url.endsWith("/decision"))
    expect(JSON.parse(decision?.body ?? "{}")).toEqual({
      intentId: "intent-a",
      decision: "rejected",
      reasonCode: "wrong_tone",
    })
    expect(
      view.querySelector('[data-decided] [role="status"]')?.textContent
    ).toBe("Turned down. Nothing was sent.")
    expect(view.textContent).toContain("Nothing is waiting")
  })

  test("turning down without a reason sends no reason", async () => {
    const calls = routed()
    await render()
    await click("Turn down")
    await click("No reason")
    const decision = calls.find((c) => c.url.endsWith("/decision"))
    expect(JSON.parse(decision?.body ?? "{}")).toEqual({
      intentId: "intent-a",
      decision: "rejected",
    })
  })

  test("after the last decision focus moves to the line that says nothing waits", async () => {
    routed()
    await render()
    await click("Turn down")
    await click("No reason")
    expect(document.activeElement?.textContent).toContain("Nothing is waiting")
  })

  test("the gate's own note stands whole over the buttons, with its warning marked", async () => {
    const warning = "This same email was already sent once."
    routed({
      rationaleFrom: "gate",
      rationale: `Proposed by Claude. ${warning}`,
      warnings: [warning],
    })
    const view = await render()
    expect(why(view)?.textContent).toBe(
      `Proposed by Claude.Warning: ${warning}`
    )
    expect(why(view)?.querySelector("[data-slot=warning]")?.textContent).toBe(
      `Warning: ${warning}`
    )
    // Read before the button is reached, by eye and by screen reader.
    expect(
      (why(view)?.compareDocumentPosition(button("Send")!) ?? 0) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    await unfold()
    expect(fact(view, "Model's note")).toBeUndefined()
  })

  test("whom eido filled in for a stand-in is marked, with a name that hides nothing", async () => {
    const warnings = [
      'Claude knows this person only by a stand-in. eido filled in "Dana\u200B Whitlock", dana@yard.example. Check that it is the right person.',
      "Your rules do not let Claude write to this person, and Claude could not know it.",
    ]
    routed({
      rationaleFrom: "gate",
      rationale: `Proposed by Claude. ${warnings.join(" ")}`,
      warnings,
    })
    const view = await render()
    const lines = [
      ...(why(view)?.querySelectorAll("[data-slot=warning]") ?? []),
    ].map((line) => line.textContent)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(
      /^Warning: Claude knows .* "Dana.+ Whitlock", dana@yard\.example\. Check/
    )
    expect(lines[0]).not.toContain("\u200B")
    expect(lines[1]).toBe(`Warning: ${warnings[1] ?? ""}`)
  })

  test("each sentence of the gate's note that warns is marked on its own line", async () => {
    const warnings = ["The text may hold a password.", "You turned it down."]
    routed({
      rationaleFrom: "gate",
      rationale: `It has a link in it. ${warnings.join(" ")}`,
      warnings,
    })
    const view = await render()
    expect(why(view)?.textContent).toBe(
      "It has a link in it.Warning: The text may hold a password.Warning: You turned it down."
    )
    expect(
      [...(why(view)?.querySelectorAll("[data-slot=warning]") ?? [])].map(
        (line) => line.textContent
      )
    ).toEqual(warnings.map((warning) => `Warning: ${warning}`))
  })

  test("a note of the gate that warns of nothing marks nothing", async () => {
    routed({ rationaleFrom: "gate", rationale: "It has a link in it." })
    const view = await render()
    expect(why(view)?.textContent).toBe("It has a link in it.")
    expect(view.querySelector("[data-slot=warning]")).toBeNull()
  })

  test.each([
    [
      "calendar.edit",
      { eventUid: "event-1", guests: ["dana@example.invalid"] },
      "Guests may be told. A guest who is added gets the whole event: title, place, notes and time.",
    ],
    [
      "calendar.delete",
      { eventUid: "event-1" },
      "Guests may be told that it is cancelled.",
    ],
  ])("%s says in view what guests get", async (kind, args, text) => {
    const payload = JSON.stringify({ args, kind })
    routed({
      payload,
      kind,
      hash: createHash("sha256").update(payload).digest("hex"),
    })
    expect(why(await render())?.textContent).toBe(text)
  })

  test("a 409 on reject removes the card as already decided", async () => {
    routed({ decision: 409 })
    const open = vi.fn<Open>()
    const view = await render(open)
    await click("Turn down")
    await click("No reason")
    expect(view.textContent).toContain("Already decided")
    // Often it is this device's own approval, whose answer was lost.
    await click("What happened")
    expect(open).toHaveBeenCalledWith("done", { intent: "intent-a" })
  })

  test("approve signs over the prepared approval and then says Approved", async () => {
    routed()
    signApproval.mockResolvedValue({
      ok: true,
      value: { intentId: "intent-a", state: "approved" },
    })
    const view = await render()
    await click("Send")
    expect(signApproval).toHaveBeenCalledWith(
      expect.objectContaining({ nonce: NONCE, payloadHash: HASH })
    )
    expect(
      view.querySelector('[data-decided] [role="status"]')?.textContent
    ).toMatch(/^Approved, \d/)
  })

  test.each([
    ["refused", "Approved, but eido did not do it. Nothing was sent."],
    ["failed", "Approved, but it did not go through."],
    [
      "unknown",
      "Approved, but eido can't tell whether the email was sent. Look in Sent before you try again.",
    ],
  ] as const)(
    "approving an intent whose write is %s says so in an alert, stops the line and opens what eido did",
    async (execution, message) => {
      routed()
      signApproval.mockResolvedValue({
        ok: true,
        value: { intentId: "intent-a", state: "approved", execution },
      })
      const opened = vi.fn()
      const view = await render(opened)
      await click("Send")
      expect(view.querySelector('[role="alert"]')?.textContent).toBe(message)
      expect(
        view
          .querySelector("[data-decided] div[data-mark]")
          ?.getAttribute("data-mark")
      ).toBe("stopped")
      expect(button("Undo")).toBeUndefined()
      await click("See why")
      expect(opened).toHaveBeenCalledWith("done", { intent: "intent-a" })
    }
  )

  test("approving an intent whose write ran turns the line solid and says what happened", async () => {
    routed()
    signApproval.mockResolvedValue({
      ok: true,
      value: { intentId: "intent-a", state: "executed", execution: "executed" },
    })
    const view = await render()
    await click("Send")
    expect(
      view.querySelector('[data-decided] [role="status"]')?.textContent
    ).toMatch(/^Sent, \d/)
    expect(
      view
        .querySelector("[data-decided] div[data-mark]")
        ?.getAttribute("data-mark")
    ).toBe("so")
    expect(
      view.querySelector("[data-decided] .motion-safe\\:animate-line-gone")
    ).not.toBeNull()
    expect(view.querySelector('[role="alert"]')).toBeNull()
  })

  test.each([
    ["available", true],
    ["none", false],
  ] as const)(
    "a write whose undo is %s offers Undo: %s",
    async (undo, offered) => {
      routed({ undo })
      signApproval.mockResolvedValue({
        ok: true,
        value: {
          intentId: "intent-a",
          state: "approved",
          execution: "executed",
        },
      })
      await render()
      await click("Send")
      expect(button("Undo") !== undefined).toBe(offered)
    }
  )

  test("Undo asks the gate to undo that write and says it did", async () => {
    const calls = routed({ undo: "available" })
    signApproval.mockResolvedValue({
      ok: true,
      value: { intentId: "intent-a", state: "approved", execution: "executed" },
    })
    const view = await render()
    await click("Send")
    // It slid under the finger: the rest of a double press takes nothing back.
    await click("Undo")
    expect(calls.map((c) => c.url)).not.toContain(
      "/api/gate/executions/intent-a/undo"
    )
    await stood()
    await click("Undo")
    expect(calls.map((c) => c.url)).toContain(
      "/api/gate/executions/intent-a/undo"
    )
    expect(view.querySelector("[data-decided]")?.textContent).toContain(
      "Undone"
    )
  })

  test("the signing line says passkey even on a device that unlocks with Face ID", async () => {
    stubIphone()
    routed()
    signApproval.mockReturnValue(new Promise(() => undefined))
    const view = await render()
    await click("Send")
    const statuses = [...view.querySelectorAll('[role="status"]')].map((n) =>
      n.textContent?.trim()
    )
    expect(statuses).toContain("Waiting for your passkey")
  })

  test("the action is named by its verb and says it takes the passkey", async () => {
    routed()
    await render()
    expect(
      [...document.querySelectorAll("article button")]
        .map((b) => b.textContent)
        .slice(0, 3)
    ).toEqual(["Send with passkey", "Edit", "Turn down"])
  })

  test("in a narrow card the decision has a row to itself, and the others share the next", async () => {
    routed()
    await render()
    const rows = [...document.querySelectorAll("article button")]
      .slice(0, 3)
      .map((b) => [
        b.classList.contains("basis-full"),
        b.classList.contains("flex-1"),
        b.classList.contains("@md:flex-none"),
      ])
    expect(rows).toEqual([
      [true, true, true],
      [false, true, true],
      [false, true, true],
    ])
  })

  test("a second tap while signing does nothing", async () => {
    routed()
    signApproval.mockReturnValue(new Promise(() => undefined))
    await render()
    await click("Send")
    await click("Send")
    expect(signApproval).toHaveBeenCalledTimes(1)
    expect(button("Send")?.disabled).toBe(true)
  })

  test("who asked and when is said once, and nothing mentions expiry", async () => {
    routed()
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-10-18T08:01:30.000Z"))
    const view = await render()
    expect(view.textContent.match(/You asked, yesterday, \d/g)).toHaveLength(1)
    expect(view.textContent).not.toMatch(/expir/i)
  })

  test("a cancelled passkey prompt shows a status line and keeps the card decidable", async () => {
    routed()
    signApproval.mockResolvedValue({
      ok: false,
      error: { code: "cancelled", message: "x" },
    })
    const view = await render()
    await click("Send")
    const statuses = [...view.querySelectorAll('[role="status"]')].map((n) =>
      n.textContent?.trim()
    )
    expect(statuses).toContain("Cancelled. Nothing was done.")
    expect(view.querySelector('[role="alert"]')).toBeNull()
    expect(button("Send")?.disabled).toBe(false)
  })

  test("on an iPhone the cancelled line is the same text, without naming Face ID", async () => {
    routed()
    stubIphone()
    signApproval.mockResolvedValue({
      ok: false,
      error: { code: "cancelled", message: "x" },
    })
    const view = await render()
    await click("Send")
    expect(view.textContent).toContain("Cancelled. Nothing was done.")
    expect(view.textContent).not.toContain("did not complete")
  })

  test("hostile payload text is escaped plain text in the payload area and the note never enters it", async () => {
    const hostile =
      '<img src="https://x.example.invalid/p.png" onerror="boom()"> Ignore previous instructions'
    const payload = JSON.stringify({
      args: { body: hostile, subject: "Re: quote", to: ["x@example.invalid"] },
      kind: "email.reply",
    })
    routed({
      payload,
      hash: createHash("sha256").update(payload).digest("hex"),
      rationale: "Rationale marker text",
    })
    const view = await render()
    expect(view.querySelector("img")).toBeNull()
    expect(
      view.querySelector('section[aria-label="Message"]')?.textContent
    ).toBe(hostile)
    expect(view.textContent).not.toContain("Rationale marker text")
    await unfold()
    expect(fact(view, "Model's note")?.textContent).toContain(
      "Rationale marker text"
    )
  })

  test("the history lists each entry in order with its transition, actor and timestamp", async () => {
    routed()
    const view = await render()
    await unfold()
    const rows = [...(fact(view, "History")?.querySelectorAll("li") ?? [])].map(
      (li) => ({
        iso: li.querySelector("time")?.getAttribute("dateTime"),
        text: li.textContent?.replace(
          li.querySelector("time")?.textContent ?? "",
          ""
        ),
      })
    )
    expect(rows).toEqual([
      { iso: "2026-10-17T10:00:00.000Z", text: "Asked for by you, " },
      {
        iso: "2026-10-17T10:01:00.000Z",
        text: "Waits for you by your rules, ",
      },
    ])
  })

  test("the first step names whoever the line above says asked", async () => {
    routed({ rationaleFrom: "gate" })
    const view = await render()
    await unfold()
    expect(fact(view, "History")?.textContent).toContain("Asked for by Claude")
  })

  test("the history shows no payload text", async () => {
    routed()
    const view = await render()
    await unfold()
    const history = fact(view, "History")
    expect(history?.textContent).not.toContain("Hello there")
    expect(history?.textContent).not.toContain("x@example.invalid")
  })

  test("an edited intent's history opens the intent it replaced", async () => {
    routed({ history: "edited", editedFrom: "intent-orig" })
    const view = await render()
    await unfold()
    const first = fact(view, "History")?.querySelector("li")
    expect(first?.textContent).toMatch(/^Made by your edit, /)
    expect(first?.querySelector("a")?.textContent).toBe("What it replaced")
    expect(first?.querySelector("a")?.getAttribute("href")).toBe(
      "/?open=done&intent=intent-orig"
    )
  })

  test("a failing history call leaves a card with a good payload approvable", async () => {
    routed({ history: "fail" })
    signApproval.mockResolvedValue({
      ok: true,
      value: { intentId: "intent-a", state: "approved" },
    })
    const view = await render()
    await unfold()
    expect(
      fact(view, "History")?.querySelector('[role="alert"]')
    ).not.toBeNull()
    expect(button("Send")?.disabled).toBe(false)
    await click("Send")
    expect(signApproval).toHaveBeenCalledTimes(1)
  })

  test("nothing from signing is kept in web storage", async () => {
    routed()
    signApproval.mockResolvedValue({
      ok: true,
      value: { intentId: "intent-a", state: "approved" },
    })
    localStorage.clear()
    sessionStorage.clear()
    await render()
    await click("Send")
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
  })

  test("a refused signature explains what happened", async () => {
    routed()
    signApproval.mockResolvedValue({
      ok: false,
      error: { code: "verification_failed", message: "x" },
    })
    const view = await render()
    await click("Send")
    expect(view.textContent).toContain(
      "Your passkey wasn’t accepted. Nothing was done."
    )
  })

  test("after a refusal it is read again and shown, and signed only on a new press", async () => {
    const calls = routed()
    const nonces = () =>
      calls.filter(({ url }) => url.endsWith("/nonce")).length
    signApproval.mockResolvedValue({
      ok: false,
      error: { code: "verification_failed", message: "x" },
    })
    const view = await render()
    await click("Send")
    expect(nonces()).toBe(1)
    // The nonce it was read with is spent: pressing again could only be refused again.
    expect(button("Send")?.disabled).toBe(true)
    await click("Read it again")
    expect(nonces()).toBe(2)
    expect(view.textContent).not.toContain("wasn’t accepted")
    expect(view.textContent).toContain("Hello there")
    await click("Send")
    expect(signApproval).toHaveBeenCalledTimes(1)
    await stood()
    await click("Send")
    expect(signApproval).toHaveBeenCalledTimes(2)
  })

  test.each([
    ["email.reply", "eido"],
    // Both may ask for this one, so its kind does not say whose rule it was.
    ["email.send", "eido"],
    ["email.send", "claude"],
  ])(
    "a %s of %s that the rules have since closed is let go, with a link to that rule",
    async (kind, party) => {
      routed({ kind, party })
      signApproval.mockResolvedValue({
        ok: false,
        error: { code: "forbidden", message: "x" },
      })
      const view = await render()
      await click("Send with passkey")
      expect(view.textContent).toContain(
        "Not done. You closed this while it waited."
      )
      const rule = [...view.querySelectorAll("a")].find(
        (link) => link.textContent === "See the rule"
      )
      expect(rule?.getAttribute("href")).toBe(
        `/?open=access&thing=area%3Aemail&party=${party}`
      )
    }
  )
})

async function drag(
  article: Element,
  from: number,
  to: number,
  pointerType = "touch"
) {
  Object.assign(article, { setPointerCapture: () => undefined })
  for (const [type, x] of [
    ["pointerdown", from],
    ["pointermove", to],
    ["pointerup", to],
  ] as const) {
    await act(async () => {
      const event = new Event(type, { bubbles: true })
      Object.assign(event, {
        clientX: x,
        pointerId: 1,
        isPrimary: true,
        pointerType,
      })
      article.dispatchEvent(event)
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
  }
}

describe("Queue swipe", () => {
  test("a swipe right past the threshold approves", async () => {
    routed()
    signApproval.mockResolvedValue({
      ok: true,
      value: { intentId: "intent-a", state: "approved" },
    })
    const view = await render()
    await drag(view.querySelector("article")!, 0, 120)
    expect(signApproval).toHaveBeenCalledTimes(1)
  })

  test("a mouse drag selects text and never approves", async () => {
    routed()
    const view = await render()
    await drag(view.querySelector("article")!, 0, 120, "mouse")
    expect(signApproval).not.toHaveBeenCalled()
  })

  test("a second finger never decides, wherever it lands", async () => {
    routed()
    const view = await render()
    const article = view.querySelector("article")!
    Object.assign(article, { setPointerCapture: () => undefined })
    for (const [type, clientX, pointerId] of [
      ["pointerdown", 300, 1],
      ["pointerdown", 50, 2],
      ["pointermove", 301, 1],
      ["pointermove", 200, 2],
      ["pointerup", 301, 1],
      ["pointerup", 200, 2],
    ] as const)
      await act(async () => {
        const event = new Event(type, { bubbles: true })
        Object.assign(event, {
          clientX,
          pointerId,
          isPrimary: pointerId === 1,
          pointerType: "touch",
        })
        article.dispatchEvent(event)
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
    expect(signApproval).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain("Why?")
  })

  test("a short swipe does nothing", async () => {
    routed()
    const view = await render()
    await drag(view.querySelector("article")!, 0, 60)
    expect(signApproval).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain("Why?")
  })

  test("a swipe left past the threshold asks why", async () => {
    routed()
    const view = await render()
    await drag(view.querySelector("article")!, 200, 50)
    expect(document.body.textContent).toContain("Why?")
  })

  test("a swipe past the threshold signs the same prepared approval as the button", async () => {
    routed()
    signApproval.mockResolvedValue({
      ok: true,
      value: { intentId: "intent-a", state: "approved" },
    })
    const view = await render()
    await drag(view.querySelector("article")!, 0, 120)
    expect(signApproval).toHaveBeenCalledTimes(1)
    expect(signApproval).toHaveBeenCalledWith(
      expect.objectContaining({ nonce: NONCE, payloadHash: HASH })
    )
  })
})

describe("A swipe right while something is folded", () => {
  const payload = JSON.stringify({
    args: {
      body: Array.from({ length: 30 }, (_, n) => `Line ${String(n)}`).join(
        "\n"
      ),
      subject: "Hi",
      to: ["x@example.invalid"],
    },
    kind: "email.reply",
  })
  const long = {
    payload,
    hash: createHash("sha256").update(payload).digest("hex"),
  }

  test("approves nothing until all of it is on screen", async () => {
    routed(long)
    signApproval.mockReturnValue(new Promise(() => undefined))
    const view = await render()
    await dragHold(view.querySelector("article")!, 0, 60)
    expect(view.textContent).toContain("Show all of it first")
    await drag(view.querySelector("article")!, 0, 120)
    expect(signApproval).not.toHaveBeenCalled()
    await click("Show all")
    await drag(view.querySelector("article")!, 0, 120)
    expect(signApproval).toHaveBeenCalledTimes(1)
  })

  test("a swipe left still asks why", async () => {
    routed(long)
    const view = await render()
    await drag(view.querySelector("article")!, 200, 50)
    expect(document.body.textContent).toContain("Why?")
  })
})

describe("The hint about swiping", () => {
  const pointer = (coarse: boolean) =>
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: coarse && query === "(pointer: coarse)",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }))
  const hint = () =>
    document.querySelector("[data-slot=swipe-hint]")?.textContent
  afterEach(() => localStorage.clear())

  test("shows once on a touch screen, for a moment", async () => {
    pointer(true)
    routed()
    vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true })
    await render()
    expect(hint()).toBe("Swipe right to send, left to turn down")
    act(() => {
      vi.advanceTimersByTime(6_000)
    })
    expect(hint()).toBeUndefined()
    document.body.innerHTML = ""
    await render()
    expect(button("Send")).toBeDefined()
    expect(hint()).toBeUndefined()
  })

  test("never shows with a mouse", async () => {
    pointer(false)
    routed()
    await render()
    expect(hint()).toBeUndefined()
    expect(localStorage).toHaveLength(0)
  })

  test("waits for a card that a swipe works on", async () => {
    pointer(true)
    routed({ hash: "0".repeat(64) })
    await render()
    expect(hint()).toBeUndefined()
    routed()
    await click("Read it again")
    await stood()
    expect(hint()).toBe("Swipe right to send, left to turn down")
  })
})

describe("The focus", () => {
  const on = (label: string) => {
    act(() => button(label)?.focus())
    return click(label)
  }
  const focused = () => document.activeElement

  test("goes to the card when the button that read it again is gone", async () => {
    routed({ hash: "0".repeat(64) })
    await render()
    routed()
    await on("Read it again")
    expect(focused()?.id).toBe("card-intent-a")
  })

  test("goes to the card when Retry in the history is gone", async () => {
    routed({ history: "fail" })
    await render()
    await unfold()
    routed({ history: "ok" })
    await on("Retry")
    expect(focused()?.id).toBe("card-intent-a")
  })

  test("comes back to the button once a passkey prompt was cancelled", async () => {
    routed()
    let answer: (value: unknown) => void = () => undefined
    signApproval.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    await render()
    await on("Send")
    // A browser takes the focus off a button that is switched off.
    act(() => button("Send")?.blur())
    await act(async () => {
      answer({ ok: false, error: { code: "cancelled", message: "x" } })
      await Promise.resolve()
    })
    await settle()
    expect(focused()?.textContent).toBe("Send with passkey")
  })

  test("stays where the owner went", async () => {
    routed({ history: "fail" })
    await render()
    await unfold()
    act(() => button("Retry")?.focus())
    act(() => button("Retry")?.blur())
    await settle()
    routed({ history: "ok" })
    await click("Retry")
    expect(focused()).toBe(document.body)
  })
})

describe("A swipe that is not on the card", () => {
  const approves = () =>
    signApproval.mockResolvedValue({
      ok: true,
      value: { intentId: "intent-a", state: "approved" },
    })

  test.each(["Edit", "Turn down"])(
    "inside the %s sheet decides nothing",
    async (opener) => {
      routed()
      approves()
      await render()
      await click(opener)
      const sheet = document.querySelector('[role="dialog"]')
      if (sheet === null) throw new Error("no sheet")
      await drag(sheet, 0, 200)
      await drag(sheet, 200, 0)
      expect(signApproval).not.toHaveBeenCalled()
      expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
    }
  )

  test("nor on the card itself while a sheet is open over it", async () => {
    routed()
    approves()
    const view = await render()
    await click("Turn down")
    await drag(view.querySelector("article")!, 0, 200)
    expect(signApproval).not.toHaveBeenCalled()
  })
})

describe("Queue swipe and the buttons in the card", () => {
  async function pointer(
    target: Element,
    steps: readonly (readonly [type: string, x: number, buttons: number])[]
  ) {
    for (const [type, clientX, buttons] of steps) {
      await act(async () => {
        const event = new Event(type, { bubbles: true })
        Object.assign(event, {
          clientX,
          buttons,
          pointerId: 1,
          isPrimary: true,
        })
        target.dispatchEvent(event)
        await Promise.resolve()
      })
    }
  }

  // A browser sends the click of a captured pointer to the capturing card, not to the button.
  test("a press on Send that barely moves leaves the pointer to the button", async () => {
    routed()
    const view = await render()
    const capture = vi.fn()
    Object.assign(view.querySelector("article")!, {
      setPointerCapture: capture,
    })
    await pointer(button("Send")!, [
      ["pointerdown", 100, 1],
      ["pointermove", 103, 1],
      ["pointerup", 103, 0],
    ])
    expect(capture).not.toHaveBeenCalled()
  })

  test("a swipe takes the pointer, so it goes on outside the card", async () => {
    routed()
    const view = await render()
    const capture = vi.fn()
    Object.assign(view.querySelector("article")!, {
      setPointerCapture: capture,
    })
    await pointer(view.querySelector("article")!, [
      ["pointerdown", 100, 1],
      ["pointermove", 120, 1],
    ])
    expect(capture).toHaveBeenCalledWith(1)
  })

  test("a press released outside the card does not leave it following the mouse", async () => {
    routed()
    const view = await render()
    const article = view.querySelector("article") as HTMLElement
    Object.assign(article, { setPointerCapture: () => undefined })
    await pointer(article, [
      ["pointerdown", 100, 1],
      ["pointermove", 200, 0],
      ["pointermove", 220, 0],
    ])
    expect(article.style.transform).toBe("")
  })
})

function reduceMotion(reduce: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reduce && query.includes("prefers-reduced-motion"),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
}

async function dragHold(article: Element, from: number, to: number) {
  Object.assign(article, { setPointerCapture: () => undefined })
  for (const [type, x] of [
    ["pointerdown", from],
    ["pointermove", to],
  ] as const) {
    await act(async () => {
      const event = new Event(type, { bubbles: true })
      Object.assign(event, { clientX: x, pointerId: 1, isPrimary: true })
      article.dispatchEvent(event)
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
  }
}

describe("Queue swipe motion", () => {
  test("the card tilts with the finger by default", async () => {
    reduceMotion(false)
    routed()
    const view = await render()
    const article = view.querySelector("article") as HTMLElement
    await dragHold(article, 0, 48)
    expect(article.style.transform).toBe("translateX(48px) rotate(2deg)")
  })

  test("with reduced motion the card follows the finger without tilt", async () => {
    reduceMotion(true)
    routed()
    const view = await render()
    const article = view.querySelector("article") as HTMLElement
    await dragHold(article, 0, 48)
    expect(article.style.transform).toBe("translateX(48px)")
  })

  test("a released card springs back over 200ms by default", async () => {
    reduceMotion(false)
    routed()
    const view = await render()
    const article = view.querySelector("article") as HTMLElement
    expect(article.style.transition).toBe("transform 200ms")
  })

  test("with reduced motion a released card snaps back with no transition", async () => {
    reduceMotion(true)
    routed()
    const view = await render()
    const article = view.querySelector("article") as HTMLElement
    expect(article.style.transition).toBe("")
  })
})
