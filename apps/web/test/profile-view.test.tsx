// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { OpenThingProvider } from "../components/things/context"
import { ProfileView } from "../components/profile-view"
import { connector } from "./fixtures/connections"
import {
  calendarToRental,
  gmailAccount,
  gmailToPersonal,
  owner,
  personal,
  rental,
  SEND_FROM,
} from "./fixtures/profile"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const urlOf = (input: Parameters<typeof fetch>[0]) =>
  typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url
const bodyOf = (init?: RequestInit): unknown =>
  typeof init?.body === "string"
    ? (JSON.parse(init.body) as unknown)
    : undefined

let container: HTMLElement
let root: Root
let calls: { method: string; path: string; body: unknown }[]
let overrides: Record<string, () => Response>

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  calls = []
  overrides = {}
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input).replace("/api/core", "")
      const method = init?.method ?? "GET"
      calls.push({
        method,
        path,
        body: bodyOf(init),
      })
      const key = `${method} ${path}`
      const override = overrides[key]
      if (override) return Promise.resolve(override())
      const served: Record<string, unknown> = {
        "GET /profile": { profile: owner },
        "GET /entities": { entities: [personal, rental] },
        "GET /entity-assignments": {
          assignments: [gmailToPersonal, calendarToRental],
        },
        "GET /default-entity": { entityId: null },
        "GET /connectors/accounts": { accounts: [gmailAccount] },
        "GET /api/gate/connector-settings": {
          connectors: [
            connector("gmail", { accountEmail: SEND_FROM }),
            connector("proton-mail"),
            connector("drive"),
          ],
        },
        "PATCH /profile": { profile: owner },
      }
      const body = served[key]
      return Promise.resolve(
        body === undefined
          ? Response.json(
              { error: { code: "internal", message: "x" } },
              { status: 500 }
            )
          : Response.json(body)
      )
    })
  )
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ""
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const settle = () =>
  act(async () => {
    await new Promise<void>((r) => setTimeout(r, 0))
  })

async function render(size?: "card" | "full") {
  await act(async () => {
    root.render(<ProfileView size={size} />)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const buttons = () => [...document.body.querySelectorAll("button")]
const byLabel = (label: string) =>
  buttons().find(
    (b) => b.getAttribute("aria-label") === label || b.textContent === label
  )

async function click(label: string) {
  const el = byLabel(label)
  expect(el, `no button "${label}"`).toBeDefined()
  await act(async () => {
    el?.click()
    await new Promise((r) => setTimeout(r, 0))
  })
}

function type(id: string, value: string) {
  const field = document.body.querySelector<
    HTMLInputElement | HTMLTextAreaElement
  >(`#${id}`)
  expect(field, `no field #${id}`).not.toBeNull()
  const proto =
    field instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(field, value)
    field?.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

const writes = () => calls.filter((c) => c.method !== "GET")
const failing = (status = 500) =>
  Response.json({ error: { code: "internal", message: "x" } }, { status })

test("shows the stored profile, entities and the assistant address", async () => {
  await render()
  const text = container.textContent ?? ""
  expect(text).toContain("Sam Example")
  expect(text).toContain("rentals@mail.example.invalid")
  expect(text).toContain("Europe/Zurich")
  expect(text).toContain("Rental")
  expect(text).toContain(SEND_FROM)
})

test("the assistant address has no control", async () => {
  await render()
  const row = [...container.querySelectorAll("li")].find((li) =>
    li.textContent?.includes(SEND_FROM)
  )
  expect(row?.textContent).toBe(`${SEND_FROM}Sends your email with Gmail`)
  expect(row?.querySelectorAll("input, textarea, button, a")).toHaveLength(0)
  expect(container.textContent).toContain(
    "Proton MailSends your email with Proton Mail"
  )
})

test("a mail connection with a newer setup waiting leads to it", async () => {
  overrides["GET /api/gate/connector-settings"] = () =>
    Response.json({
      connectors: [
        connector("gmail", {
          update: { manifestHash: "a".repeat(64), added: ["x"], removed: [] },
        }),
      ],
    })
  await render()
  const row = [...container.querySelectorAll("li")].find((li) =>
    li.textContent?.includes("Gmail waits for you before it can send")
  )
  expect(row?.querySelector("a")?.getAttribute("href")).toBe(
    "/?open=connections"
  )
})

test.each([
  [
    "none is connected",
    () => Response.json({ connectors: [connector("drive")] }),
    "No account sends your email",
  ],
  [
    "the gate does not answer",
    () => failing(),
    "Could not check what sends your email",
  ],
])("when %s it says so and leads to Connections", async (_, answer, line) => {
  overrides["GET /api/gate/connector-settings"] = answer
  await render()
  const row = [...container.querySelectorAll("li")].find((li) =>
    li.textContent?.includes(line)
  )
  expect(row?.querySelector("a")?.getAttribute("href")).toBe(
    "/?open=connections"
  )
})

test("the page asks for no credential and has no working-hours control", async () => {
  await render()
  expect(document.body.querySelector('input[type="password"]')).toBeNull()
  expect(container.textContent?.toLowerCase()).not.toContain("working hours")
})

const signOutLink = () =>
  [...container.querySelectorAll("a")].find((a) => a.textContent === "Sign out")

function clickSignOut(): MouseEvent {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true })
  act(() => {
    signOutLink()?.dispatchEvent(event)
  })
  return event
}

test("Sign out is a link to /auth/logout", async () => {
  await render()
  expect(signOutLink()?.getAttribute("href")).toBe("/auth/logout")
})

test("Sign out ends the gate session in passkey mode, not just the web cookie", async () => {
  const location = { href: "http://localhost:3000/profile" }
  vi.stubGlobal("location", location)
  await render()
  const event = clickSignOut()
  expect(event.defaultPrevented).toBe(true)
  await vi.waitFor(() => expect(location.href).toBe("/unlock"))
  expect(calls.filter((c) => c.path === "/api/gate/auth/logout")).toEqual([
    { method: "POST", path: "/api/gate/auth/logout", body: {} },
  ])
})

test("Sign out ends both sessions when Auth0 is enabled", async () => {
  vi.stubEnv("NEXT_PUBLIC_AUTH0_ENABLED", "true")
  const location = { href: "http://localhost:3000/profile" }
  vi.stubGlobal("location", location)
  await render()
  expect(clickSignOut().defaultPrevented).toBe(true)
  await vi.waitFor(() => expect(location.href).toBe("/auth/logout"))
  expect(calls.filter((c) => c.path === "/api/gate/auth/logout")).toHaveLength(
    1
  )
})

test("a malformed email shows the message on the field and sends nothing", async () => {
  await render()
  await click("Add email")
  type("profile-address", "not-an-address")
  await click("Save")
  expect(document.body.textContent).toContain("Enter a full email address.")
  expect(calls.filter((c) => c.method === "PATCH")).toEqual([])
})

test("a valid email is saved with PATCH /profile, appended to the stored addresses", async () => {
  await render()
  await click("Add email")
  type("profile-address", "new@mail.example.invalid")
  await click("Save")
  const patch = calls.find((c) => c.method === "PATCH" && c.path === "/profile")
  expect(patch?.body).toMatchObject({
    addresses: [
      ...owner.addresses,
      { address: "new@mail.example.invalid", label: "" },
    ],
  })
})

test("an entity whose tag another entity uses is rejected on the tag field", async () => {
  overrides["POST /entities"] = () =>
    Response.json(
      { error: { code: "duplicate_tag", message: "tag exists" } },
      { status: 409 }
    )
  await render()
  await click("Add business")
  type("entity-name", "Garage")
  type("entity-tag", "Rental")
  await click("Save")
  expect(document.body.textContent).toContain("Another business uses this tag.")
})

test("an over-length tag is rejected before any request", async () => {
  await render()
  await click("Add business")
  type("entity-name", "Garage")
  type("entity-tag", "x".repeat(25))
  await click("Save")
  expect(document.body.textContent).toContain(
    "Use 1 to 24 characters, no brackets."
  )
  expect(calls.filter((c) => c.method === "POST")).toEqual([])
})

test("removing a referenced entity says what references it and keeps it", async () => {
  overrides[`DELETE /entities/${personal.id}`] = () =>
    Response.json(
      {
        error: {
          code: "entity_in_use",
          message: "in use",
          referencedBy: ["entity_assignments"],
        },
      },
      { status: 409 }
    )
  await render()
  await click("Edit Personal")
  await click("Remove business")
  expect(document.body.textContent).toContain(
    "Not removed. Still used by assigned accounts."
  )
  expect(byLabel("Remove business")).toBeDefined()
})

test("saving an entity form with a new account assigns it", async () => {
  overrides["GET /connectors/accounts"] = () =>
    Response.json({
      accounts: [
        gmailAccount,
        { connector: "drive", accountRef: "d@x.invalid", label: "Drive" },
      ],
    })
  overrides["PUT /entity-assignments"] = () =>
    Response.json({
      connector: "drive",
      accountRef: "d@x.invalid",
      entityId: rental.id,
    })
  await render()
  await click("Edit Rental")
  const label = [...document.body.querySelectorAll("label")].find((l) =>
    (l.textContent ?? "").includes("d@x.invalid")
  )
  expect(label, "no checkbox for the drive account").toBeDefined()
  await act(async () => {
    label?.click()
    await new Promise((r) => setTimeout(r, 0))
  })
  expect(
    label?.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")
  ).toBe("true")
  await click("Save")
  await settle()
  const put = calls.find((c) => c.method === "PUT")
  expect(put?.body).toEqual({
    connector: "drive",
    accountRef: "d@x.invalid",
    entityId: rental.id,
  })
})

test("editing you sends the name, timezone and sign-off", async () => {
  await render()
  await click("Edit you")
  type("profile-display-name", "  Sam Q. Example ")
  type("profile-signature", "Regards")
  await click("Save")
  expect(writes()).toEqual([
    {
      method: "PATCH",
      path: "/profile",
      body: {
        displayName: "Sam Q. Example",
        timezone: owner.timezone,
        signature: "Regards",
      },
    },
  ])
})

test("an empty name is refused on the field and nothing is sent", async () => {
  await render()
  await click("Edit you")
  type("profile-display-name", "   ")
  await click("Save")
  expect(document.body.textContent).toContain("Enter a name.")
  expect(writes()).toEqual([])
})

test("a failed profile save says so and keeps the dialog open", async () => {
  overrides["PATCH /profile"] = () => failing()
  await render()
  await click("Edit you")
  type("profile-display-name", "Sam B")
  await click("Save")
  expect(
    [...document.body.querySelectorAll('[role="alert"]')].map(
      (a) => a.textContent
    )
  ).toEqual(["Not saved. Try again."])
  expect(byLabel("Save")).toBeDefined()
})

test("a field error from core lands on that field", async () => {
  overrides["PATCH /profile"] = () =>
    Response.json(
      {
        error: {
          code: "invalid",
          message: "invalid",
          fields: [{ field: "displayName", message: "bad" }],
        },
      },
      { status: 422 }
    )
  await render()
  await click("Edit you")
  await click("Save")
  expect(document.body.textContent).toContain("Enter a name.")
})

test("Cancel closes the dialog without a write", async () => {
  await render()
  await click("Edit you")
  await click("Cancel")
  expect(byLabel("Save")).toBeUndefined()
  expect(writes()).toEqual([])
})

test("a first run asks for name and timezone only, then creates the profile", async () => {
  overrides["GET /profile"] = () => Response.json({})
  await render()
  expect(container.textContent).toContain("Add your name and time zone.")
  expect(container.textContent).not.toContain("Your email addresses")
  await click("Set up your profile")
  expect(document.body.textContent).toContain("Set up your profile")
  expect(document.body.querySelector("#profile-signature")).toBeNull()
  type("profile-display-name", "Sam New")
  await click("Save")
  expect(writes()).toHaveLength(1)
  expect(writes()[0]?.body).toMatchObject({
    displayName: "Sam New",
    signature: "",
  })
})

test("editing an address replaces only that address", async () => {
  await render()
  await click(`Edit ${owner.addresses[1]?.address}`)
  const input =
    document.body.querySelector<HTMLInputElement>("#profile-address")
  expect(input?.value).toBe("rentals@mail.example.invalid")
  type("profile-address", "lettings@mail.example.invalid")
  await click("Save")
  expect(writes()[0]?.body).toEqual({
    addresses: [
      owner.addresses[0],
      { address: "lettings@mail.example.invalid", label: "" },
    ],
  })
})

test("an address already listed is refused", async () => {
  await render()
  await click("Add email")
  type("profile-address", "SAM@mail.example.invalid")
  await click("Save")
  expect(document.body.textContent).toContain("This address is already listed.")
  expect(writes()).toEqual([])
})

test("removing an address sends the list without it", async () => {
  await render()
  await click(`Remove ${owner.addresses[1]?.address}`)
  expect(writes()[0]?.body).toEqual({ addresses: [owner.addresses[0]] })
})

test("a failed address removal says so", async () => {
  overrides["PATCH /profile"] = () => failing()
  await render()
  await click(`Remove ${owner.addresses[1]?.address}`)
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Not saved. Try again."
  )
})

test("an unreachable store shows an alert and Retry loads again", async () => {
  overrides["GET /entities"] = () => failing()
  await render()
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Could not reach the data store."
  )
  delete overrides["GET /entities"]
  const before = calls.length
  await click("Retry")
  expect(calls.length).toBeGreaterThan(before)
})

test("adding an entity sends its type, name and tag", async () => {
  overrides["POST /entities"] = () =>
    Response.json(
      { ...rental, id: "33333333-3333-4333-8333-333333333333" },
      { status: 201 }
    )
  await render()
  await click("Add business")
  type("entity-name", " Garage ")
  type("entity-tag", "Garage")
  await click("Save")
  expect(writes()).toEqual([
    {
      method: "POST",
      path: "/entities",
      body: { kind: "personal", name: "Garage", tag: "Garage" },
    },
  ])
})

test("renaming an entity patches only that entity", async () => {
  overrides[`PATCH /entities/${rental.id}`] = () => Response.json(rental)
  await render()
  await click("Edit Rental")
  type("entity-name", "Rental flat")
  await click("Save")
  expect(writes()).toEqual([
    {
      method: "PATCH",
      path: `/entities/${rental.id}`,
      body: { name: "Rental flat", tag: "Rental" },
    },
  ])
})

test("removing an unreferenced entity deletes it and closes the dialog", async () => {
  overrides[`DELETE /entities/${rental.id}`] = () =>
    new Response(null, { status: 204 })
  await render()
  await click("Edit Rental")
  await click("Remove business")
  expect(writes().map((w) => `${w.method} ${w.path}`)).toEqual([
    `DELETE /entities/${rental.id}`,
  ])
  expect(byLabel("Remove business")).toBeUndefined()
})

test("a failed removal that is not a reference says to retry", async () => {
  overrides[`DELETE /entities/${rental.id}`] = () => failing()
  await render()
  await click("Edit Rental")
  await click("Remove business")
  expect(document.body.textContent).toContain("Not removed. Try again.")
})

test("an account on another entity is disabled and says which", async () => {
  overrides["GET /connectors/accounts"] = () =>
    Response.json({
      accounts: [
        gmailAccount,
        {
          connector: "proton-calendar",
          accountRef: calendarToRental.accountRef,
          label: "Proton Calendar",
        },
      ],
    })
  await render()
  await click("Edit Personal")
  const labels = [...document.body.querySelectorAll("label")]
  const other = labels.find((l) =>
    (l.textContent ?? "").includes(calendarToRental.accountRef)
  )
  expect(other?.textContent).toContain("Assigned to Rental")
  expect(
    other?.querySelector('[role="checkbox"]')?.hasAttribute("data-disabled")
  ).toBe(true)
})

test("clearing an assigned account unassigns it", async () => {
  overrides[
    "DELETE /entity-assignments?connector=gmail&accountRef=sam%40mail.example.invalid"
  ] = () => new Response(null, { status: 204 })
  await render()
  await click("Edit Personal")
  const label = [...document.body.querySelectorAll("label")].find((l) =>
    (l.textContent ?? "").includes(gmailAccount.accountRef)
  )
  await act(async () => {
    label?.click()
    await new Promise((r) => setTimeout(r, 0))
  })
  await click("Save")
  expect(writes().map((w) => `${w.method} ${w.path}`)).toEqual([
    "DELETE /entity-assignments?connector=gmail&accountRef=sam%40mail.example.invalid",
  ])
})

test("unreadable accounts are said so in the entity dialog", async () => {
  overrides["GET /connectors/accounts"] = () => failing(503)
  await render()
  await click("Edit Personal")
  expect(document.body.textContent).toContain(
    "Connected accounts could not be read."
  )
})

test("no connected accounts is said so in the entity dialog", async () => {
  overrides["GET /connectors/accounts"] = () => Response.json({ accounts: [] })
  overrides["GET /entity-assignments"] = () =>
    Response.json({ assignments: [] })
  await render()
  await click("Edit Personal")
  expect(document.body.textContent).toContain("No connected accounts.")
})

async function chooseDefault(name: string) {
  const trigger = document.body.querySelector<HTMLElement>(
    '[data-slot="default-entity"] [role="combobox"]'
  )
  expect(trigger, "no default entity select").not.toBeNull()
  await act(async () => {
    trigger?.click()
    await new Promise((r) => setTimeout(r, 0))
  })
  const option = [
    ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((o) => o.textContent === name)
  expect(option, `no option "${name}"`).toBeDefined()
  await act(async () => {
    option?.click()
    await new Promise((r) => setTimeout(r, 0))
    await new Promise((r) => setTimeout(r, 0))
  })
}

const shownDefault = () =>
  container.querySelector(
    '[data-slot="default-entity"] [data-slot="select-value"]'
  )?.textContent

test("choosing a default entity saves it and the page shows it after the refresh", async () => {
  overrides["PUT /default-entity"] = () =>
    Response.json({ entityId: rental.id })
  await render()
  expect(shownDefault()).toBe("None")
  overrides["GET /default-entity"] = () =>
    Response.json({ entityId: rental.id })
  await chooseDefault("Rental")
  expect(writes()).toEqual([
    { method: "PUT", path: "/default-entity", body: { entityId: rental.id } },
  ])
  expect(shownDefault()).toBe("Rental")
})

test("choosing None clears the default", async () => {
  overrides["GET /default-entity"] = () =>
    Response.json({ entityId: personal.id })
  overrides["PUT /default-entity"] = () => Response.json({ entityId: null })
  await render()
  expect(shownDefault()).toBe("Personal")
  overrides["GET /default-entity"] = () => Response.json({ entityId: null })
  await chooseDefault("None")
  expect(writes()).toEqual([
    { method: "PUT", path: "/default-entity", body: { entityId: null } },
  ])
  expect(shownDefault()).toBe("None")
})

test("a refused save shows an error and keeps the old default", async () => {
  overrides["PUT /default-entity"] = () => failing()
  await render()
  await chooseDefault("Rental")
  expect(
    container.querySelector('[data-slot="default-entity-error"]')?.textContent
  ).toBe("Not saved. Try again.")
  expect(shownDefault()).toBe("None")
})

test("an unreadable default is marked unavailable and offers no select", async () => {
  overrides["GET /default-entity"] = () => failing()
  await render()
  expect(container.querySelector('[data-slot="default-entity"]')).toBeNull()
  expect(container.textContent).toContain("Unavailable")
})

test("the card shows who you are and opens the rest full size", async () => {
  const open = vi.fn()
  await act(async () => {
    root.render(
      <OpenThingProvider value={open}>
        <ProfileView size="card" />
      </OpenThingProvider>
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  const rows = [...container.querySelectorAll("li")].map((li) => li.textContent)
  expect(rows).toContain("NameSam Example")
  expect(rows).toContain("Time zoneEurope/Zurich")
  expect(rows).toContain("Emailsam@mail.example.invalid and 1 more")
  expect(signOutLink()).toBeDefined()
  await click("Addresses and businesses")
  expect(open).toHaveBeenCalledWith("you", {}, { full: true })
})

test("the card edits you and picks the default business at once", async () => {
  await render("card")
  await click("Edit you")
  type("profile-display-name", "Sam B")
  await click("Save")
  expect(writes()[0]?.body).toMatchObject({ displayName: "Sam B" })
  expect(
    container.querySelector('[data-slot="default-entity"] [role="combobox"]')
  ).not.toBeNull()
})

test("the card of an owner with no profile, address or business offers to set one up", async () => {
  overrides["GET /profile"] = () => Response.json({})
  overrides["GET /entities"] = () => Response.json({ entities: [] })
  overrides["GET /entity-assignments"] = () =>
    Response.json({ assignments: [] })
  await render("card")
  expect(container.querySelectorAll("li")).toHaveLength(0)
  expect(container.textContent).toContain("Add your name and time zone.")
  expect(byLabel("Set up your profile")).toBeDefined()
})

test("sign out is there even when the profile cannot be read", async () => {
  overrides["GET /entities"] = () => failing()
  await render("card")
  expect(signOutLink()?.getAttribute("href")).toBe("/auth/logout")
})
