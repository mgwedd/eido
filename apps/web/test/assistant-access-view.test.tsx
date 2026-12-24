// @vitest-environment happy-dom
import type { GateAssistantAccessView } from "@eido/schemas"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  AssistantAccessScreen,
  AssistantAccessView,
} from "../components/assistant-access-view"
import { draftFromView } from "../lib/assistant-access"
import {
  accessView,
  emailView,
  signedEmailRules,
  signedEmailView,
} from "./fixtures/assistant-access"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root

beforeEach(() => {
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
  vi.unstubAllGlobals()
})

const noop = () => {}
const NOTE = "Its connector is off, so Claude does not see this tool yet."

test("marks a tool whose eido connector is off, and only that tool", () => {
  const view = {
    ...accessView,
    tools: accessView.tools.map((tool) =>
      tool.name === "things_list"
        ? { ...tool, connectorOff: true as const }
        : tool
    ),
  }
  act(() => {
    root.render(
      <AssistantAccessScreen
        load={{ status: "ready", view }}
        draft={draftFromView(view)}
        onToggle={noop}
        onApproval={noop}
        onEmailRules={noop}
        onSave={noop}
        onRetry={noop}
      />
    )
  })
  const text = container.textContent ?? ""
  expect(text.split(NOTE)).toHaveLength(2)
  const row = [...container.querySelectorAll("li")].find((item) =>
    item.textContent?.includes("Things list")
  )
  expect(row?.textContent).toContain(NOTE)
})

test("offers running without asking only where the gate allows it, and reports the choice", () => {
  const view = {
    ...accessView,
    tools: [
      ...accessView.tools.map((tool) =>
        tool.name === "propose_things_todo"
          ? { ...tool, autoAllowed: true as const, approval: "auto" as const }
          : tool
      ),
      {
        name: "propose_reminder",
        title: "Propose a reminder",
        description: "Proposes a new reminder for the owner to approve.",
        group: "proposals" as const,
        sensitivity: "low" as const,
        readOnly: false,
        defaultEnabled: true,
        enabled: true,
        approval: "each" as const,
      },
    ],
  }
  const chosen: [string, string][] = []
  act(() => {
    root.render(
      <AssistantAccessScreen
        load={{ status: "ready", view }}
        draft={draftFromView(view)}
        onToggle={noop}
        onApproval={(name, approval) => chosen.push([name, approval])}
        onEmailRules={noop}
        onSave={noop}
        onRetry={noop}
      />
    )
  })
  const select = (title: string) => {
    const found = container.querySelector<HTMLSelectElement>(
      `select[aria-label="How ${title} is approved"]`
    )
    if (found === null) throw new Error(`no select for ${title}`)
    return found
  }
  const labels = (element: HTMLSelectElement) =>
    [...element.options].map((option) => option.textContent)
  const things = select("Propose a Things to-do")
  expect(labels(things)).toEqual([
    "Ask for my passkey each time",
    "Follow my permission tiers",
    "Run without asking",
  ])
  expect(things.value).toBe("auto")
  expect(labels(select("Propose a reminder"))).toEqual([
    "Ask for my passkey each time",
    "Follow my permission tiers",
  ])
  act(() => {
    things.value = "each"
    things.dispatchEvent(new Event("change", { bubbles: true }))
  })
  act(() => {
    things.value = "auto"
    things.dispatchEvent(new Event("change", { bubbles: true }))
  })
  expect(chosen).toContainEqual(["propose_things_todo", "auto"])
})

describe("the email rules", () => {
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

  /** Opens the page on `view`; the gate refuses every table with `refusal`, and each is recorded. */
  async function open(
    view: GateAssistantAccessView,
    refusal = "invalid assistant access: refused here"
  ) {
    const tables: unknown[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        if (typeof init?.body !== "string")
          return Promise.resolve(Response.json(view))
        tables.push(JSON.parse(init.body))
        return Promise.resolve(
          Response.json(
            { code: "invalid_request", message: refusal },
            { status: 400 }
          )
        )
      })
    )
    act(() => root.render(<AssistantAccessView />))
    await settle()
    return tables
  }

  const labelled = (text: string) => {
    const label = [...container.querySelectorAll("label")].find(
      (item) => item.textContent === text
    )
    return label === undefined
      ? null
      : document.getElementById(label.htmlFor || "missing")
  }
  const field = (text: string) => {
    const found = labelled(text)
    if (
      found instanceof HTMLInputElement ||
      found instanceof HTMLTextAreaElement ||
      found instanceof HTMLSelectElement
    )
      return found
    throw new Error(`no field labelled ${text}`)
  }
  const mode = () =>
    container.querySelector<HTMLSelectElement>(
      'select[aria-label="How Propose an email is approved"]'
    )
  const emailSwitch = () =>
    container.querySelector<HTMLElement>(
      '[role="switch"][aria-labelledby="access-propose_email"]'
    )
  const save = () =>
    [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Sign and save"
    )
  const click = (element: HTMLElement | null | undefined) =>
    act(() => element?.click())
  const enter = (
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    value: string
  ) =>
    act(() => {
      Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(element) as object,
        "value"
      )?.set?.call(element, value)
      element.dispatchEvent(
        new Event(element instanceof HTMLSelectElement ? "change" : "input", {
          bubbles: true,
        })
      )
    })
  const texts = (element: HTMLSelectElement | null) =>
    [...(element?.options ?? [])].map((option) => option.textContent)

  test("turning the email tool on shows the suggested rules, ready to sign", async () => {
    const tables = await open(emailView)
    expect(mode()).toBeNull()
    expect(labelled("Business addresses")).toBeNull()
    click(emailSwitch())
    expect(texts(mode())).toEqual([
      "Ask for my passkey each time",
      "Follow my email rules",
    ])
    expect(mode()?.value).toBe("rules")
    expect(container.textContent).toContain(
      "Every person an email goes to has to pass these rules, and personal addresses (Gmail, iCloud, Outlook and the like) always wait for you unless you list them below."
    )
    const business = field("Business addresses")
    expect(texts(business as HTMLSelectElement)).toEqual([
      "Send if I've approved a new email to that address before",
      "Send to any address at a business I've confirmed",
      "Always ask",
    ])
    expect(business.value).toBe("known_address")
    expect(field("Most emails a day without asking").value).toBe("10")
    click(save())
    await settle()
    expect(tables).toMatchObject([
      {
        email: {
          business: "known_address",
          holdSensitive: true,
          perDay: 10,
          allow: [],
          ask: [],
        },
      },
    ])
    expect(JSON.stringify(tables[0])).toContain(
      '{"name":"propose_email","enabled":true,"approval":"rules"}'
    )
  })

  test("signs what the owner typed, tidied", async () => {
    const tables = await open(signedEmailView)
    expect(save()?.disabled).toBe(true)
    enter(field("Business addresses"), "known_address")
    expect(save()?.disabled).toBe(false)
    click(
      labelled(
        "Ask when it looks to be about money, contracts, taxes, legal matters or health, or has a link"
      )
    )
    enter(field("Most emails a day without asking"), "3")
    enter(field("Always OK"), "Ops@Example.invalid\n\nops@example.invalid ")
    enter(field("Always ask"), "")
    click(save())
    await settle()
    expect(tables).toMatchObject([
      {
        email: {
          business: "known_address",
          holdSensitive: true,
          perDay: 3,
          allow: ["ops@example.invalid"],
          ask: [],
        },
      },
    ])
  })

  test("warns only while any address at a business may be sent to", async () => {
    const warning =
      "This lets an email go to anyone at a business you've confirmed, so it's the least safe choice."
    await open(signedEmailView)
    expect(container.textContent).not.toContain(warning)
    const business = field("Business addresses")
    enter(business, "any")
    const described = business.getAttribute("aria-describedby") ?? "missing"
    expect(document.getElementById(described)?.textContent).toBe(warning)
    enter(business, "known_address")
    expect(container.textContent).not.toContain(warning)
  })

  test("asking each time hides the rules and turning the tool off keeps them", async () => {
    const tables = await open(signedEmailView)
    enter(mode()!, "each")
    expect(labelled("Always OK")).toBeNull()
    click(emailSwitch())
    expect(mode()).toBeNull()
    click(save())
    await settle()
    expect(tables).toMatchObject([{ email: signedEmailRules }])
  })

  test("shows why the gate refused a personal domain, and keeps what was typed", async () => {
    await open(
      signedEmailView,
      "invalid assistant access: allow cannot hold gmail.com: anyone can have an address there, so list the address"
    )
    enter(field("Always OK"), "gmail.com")
    click(save())
    await settle()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Always OK cannot hold gmail.com: anyone can have an address there, so list the address."
    )
    expect(field("Always OK").value).toBe("gmail.com")
  })

  test("says what is wrong with the daily number before asking the gate", async () => {
    const tables = await open(signedEmailView)
    enter(field("Most emails a day without asking"), "51")
    click(save())
    await settle()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Most emails a day needs a whole number from 0 to 50."
    )
    expect(tables).toEqual([])
  })
})
