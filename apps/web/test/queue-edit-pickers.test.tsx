// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, test, vi } from "vitest"
import { QueueEditForm } from "../components/queue-edit-sheet"
import { buildEditedIntent } from "../lib/queue/edit"
import {
  APPLE_TARGETS,
  EMAIL_PAYLOAD,
  EVENT_PAYLOAD,
  FILE_FOLDERS,
  GMAIL_ACCOUNT,
  MOVE_PAYLOAD,
  PROTON_ACCOUNT,
  REMINDER_PAYLOAD,
} from "./fixtures/edit-choices"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
const submitted: Record<string, string>[] = []
const requested: string[] = []

function serve(routes: Record<string, unknown>) {
  requested.length = 0
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      requested.push(url)
      const body = routes[url]
      return Promise.resolve(
        body === undefined
          ? new Response(null, { status: 404 })
          : new Response(JSON.stringify(body), { status: 200 })
      )
    })
  )
}

async function render(payload: string) {
  submitted.length = 0
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  await act(async () => {
    root.render(
      <QueueEditForm
        intentId="intent-a"
        kind="email.send"
        payload={payload}
        strength="passkey"
        busy={false}
        refusal={null}
        onSubmit={(values) => submitted.push(values)}
        onCancel={() => undefined}
      />
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  vi.unstubAllGlobals()
  document.body.innerHTML = ""
})

const select = (text: string) => {
  const label = [...document.querySelectorAll("label")].find((l) =>
    l.textContent?.startsWith(text)
  )
  return document.getElementById(
    label?.getAttribute("for") ?? "missing"
  ) as HTMLSelectElement | null
}
const optionTexts = (element: HTMLSelectElement | null) =>
  [...(element?.options ?? [])].map((o) => o.textContent)
const loaded = (text: string) => () => select(text)?.disabled === false
const pick = (element: HTMLSelectElement | null, value: string) =>
  act(() => {
    if (element) element.value = value
    element?.dispatchEvent(new Event("change", { bubbles: true }))
  })
const submit = () =>
  act(() => {
    ;[...document.querySelectorAll("button")]
      .find((b) => b.textContent?.startsWith("Approve"))
      ?.click()
  })

describe("Calendar picker", () => {
  test(
    "lists the calendars with the intent's current one selected",
    async () => {
      serve({ "/api/core/apple/targets": APPLE_TARGETS })
      await render(EVENT_PAYLOAD)
      await waitUntil(loaded("Calendar"), "calendars did not load")
      expect(optionTexts(select("Calendar"))).toEqual(["Home", "Work"])
      expect(select("Calendar")?.value).toBe("cal-home")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "submits the picked calendar id",
    async () => {
      serve({ "/api/core/apple/targets": APPLE_TARGETS })
      await render(EVENT_PAYLOAD)
      await waitUntil(loaded("Calendar"), "calendars did not load")
      pick(select("Calendar"), "cal-work")
      submit()
      expect(
        buildEditedIntent(EVENT_PAYLOAD, submitted[0] ?? {})
      ).toMatchObject({ args: { calendarId: "cal-work", title: "Dentist" } })
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test("is disabled, holding the current value, until the calendars load", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {}))
    )
    await render(EVENT_PAYLOAD)
    expect(select("Calendar")?.disabled).toBe(true)
    expect(select("Calendar")?.value).toBe("cal-home")
  })
})

describe("List picker", () => {
  test(
    "lists the reminder lists, not the calendars, with the current one selected",
    async () => {
      serve({ "/api/core/apple/targets": APPLE_TARGETS })
      await render(REMINDER_PAYLOAD)
      await waitUntil(loaded("List"), "lists did not load")
      expect(optionTexts(select("List"))).toEqual(["Errands", "Reading"])
      expect(select("List")?.value).toBe("list-errands")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "submits the picked list id",
    async () => {
      serve({ "/api/core/apple/targets": APPLE_TARGETS })
      await render(REMINDER_PAYLOAD)
      await waitUntil(loaded("List"), "lists did not load")
      pick(select("List"), "list-reading")
      submit()
      expect(
        buildEditedIntent(REMINDER_PAYLOAD, submitted[0] ?? {})
      ).toMatchObject({ args: { listId: "list-reading" } })
    },
    WAITING_TEST_TIMEOUT_MS
  )
})

describe("Folder picker", () => {
  test(
    "lists the root's folders after the top level, with the current folder selected",
    async () => {
      serve({ "/api/core/files/folders?root=notes": FILE_FOLDERS })
      await render(MOVE_PAYLOAD)
      await waitUntil(loaded("Folder"), "folders did not load")
      expect(optionTexts(select("Folder"))).toEqual([
        "Top level",
        "archive",
        "archive/2026",
        "projects",
      ])
      expect(select("Folder")?.value).toBe("projects")
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "submits a move into the picked folder, keeping the file name",
    async () => {
      serve({ "/api/core/files/folders?root=notes": FILE_FOLDERS })
      await render(MOVE_PAYLOAD)
      await waitUntil(loaded("Folder"), "folders did not load")
      pick(select("Folder"), "archive/2026")
      submit()
      expect(buildEditedIntent(MOVE_PAYLOAD, submitted[0] ?? {})).toMatchObject(
        {
          args: {
            root: "notes",
            path: "inbox/a.txt",
            toPath: "archive/2026/a.txt",
          },
        }
      )
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "Top level moves the file to the root",
    async () => {
      serve({ "/api/core/files/folders?root=notes": FILE_FOLDERS })
      await render(MOVE_PAYLOAD)
      await waitUntil(loaded("Folder"), "folders did not load")
      pick(select("Folder"), "")
      submit()
      expect(buildEditedIntent(MOVE_PAYLOAD, submitted[0] ?? {})).toMatchObject(
        {
          args: { toPath: "a.txt" },
        }
      )
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "says when the listing was cut short",
    async () => {
      serve({
        "/api/core/files/folders?root=notes": {
          ...FILE_FOLDERS,
          truncated: true,
        },
      })
      await render(MOVE_PAYLOAD)
      await waitUntil(loaded("Folder"), "folders did not load")
      expect(document.body.textContent).toContain(
        "Some folders are not listed."
      )
    },
    WAITING_TEST_TIMEOUT_MS
  )
})

describe("From picker", () => {
  const settings = {
    "/api/gate/connector-settings": {
      connectors: [GMAIL_ACCOUNT, PROTON_ACCOUNT],
    },
  }

  test(
    "opens on the account the email is from, with nothing to sign",
    async () => {
      serve(settings)
      await render(EMAIL_PAYLOAD)
      await waitUntil(loaded("From"), "accounts did not load")
      expect(optionTexts(select("From"))).toEqual([
        "owner@example.invalid (Gmail)",
        "owner@proton.example.invalid (Proton Mail)",
      ])
      expect(select("From")?.selectedIndex).toBe(0)
      submit()
      expect(submitted).toEqual([])
    },
    WAITING_TEST_TIMEOUT_MS
  )

  test(
    "submits the picked account as its connector and address",
    async () => {
      serve(settings)
      await render(EMAIL_PAYLOAD)
      await waitUntil(loaded("From"), "accounts did not load")
      pick(select("From"), "proton-mail:owner@proton.example.invalid")
      submit()
      expect(buildEditedIntent(EMAIL_PAYLOAD, submitted[0] ?? {})).toEqual({
        kind: "email.send",
        connector: "proton-mail",
        from: "owner@proton.example.invalid",
        args: { to: ["a@example.invalid"], subject: "Quote", body: "Hello" },
      })
    },
    WAITING_TEST_TIMEOUT_MS
  )
})

describe("a form with no picker", () => {
  test("makes no request for a kind without Calendar, List, Folder or From", async () => {
    serve({})
    await render(
      JSON.stringify({
        kind: "email.send",
        args: { to: ["x@example.invalid"], subject: "s", body: "b" },
      })
    )
    expect(requested).toEqual([])
  })
})

describe("how Eido counts a domain", () => {
  test("offers Business or Personal for it, and submits the one picked", async () => {
    serve({})
    const payload = JSON.stringify({
      ...(JSON.parse(EMAIL_PAYLOAD) as object),
      recipientDomains: [
        { domain: "example.invalid", kind: "business" },
        { domain: "gmail.com", kind: "provider" },
      ],
    })
    await render(payload)
    expect(select("gmail.com")).toBeFalsy()
    expect(optionTexts(select("example.invalid"))).toEqual([
      "Business",
      "Personal",
    ])
    expect(select("example.invalid")?.value).toBe("business")
    pick(select("example.invalid"), "personal")
    submit()
    expect(buildEditedIntent(payload, submitted[0] ?? {})).toMatchObject({
      recipientDomains: [{ domain: "example.invalid", kind: "personal" }],
    })
  })
})
