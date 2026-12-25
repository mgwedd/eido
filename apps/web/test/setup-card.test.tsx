// @vitest-environment happy-dom
import { act } from "react"
import { expect, test, vi } from "vitest"
import type { GateSetup } from "@eido/schemas"
import SetupCard from "@/components/setup/setup-card"
import { defaultsPutOff } from "@/hooks/use-access-review"
import {
  json,
  offline,
  refusal,
  stubGate,
  cardPerTest,
  type Table,
} from "./card-harness"
import { stubPasskey } from "./admin-webauthn"
import {
  changed,
  feature,
  form,
  fresh,
  problem,
  settled,
  setup,
  step,
  terminal,
  type Action,
} from "./fixtures/setup"

vi.mock("next/navigation", () => ({ usePathname: () => "/" }))

const card = cardPerTest()
const none = {}

/** One open step with this action. */
const only = (action: Action, ticks = false): GateSetup =>
  setup({
    features: [feature("mail", "off", [step("one", { action, ticks })])],
    forYou: ["mail/one"],
  })
const settledStep = (value: GateSetup): GateSetup => ({
  ...value,
  features: value.features.map((one) => ({
    ...one,
    state: "on",
    steps: one.steps.map((s) => ({ ...s, state: "done" })),
  })),
  forYou: [],
})

const open = async (table: Table, params: Record<string, string> = none) => {
  const gate = stubGate(table)
  await card.render(<SetupCard params={params} size="card" />)
  return gate
}
const heading = () => card.all("h3").map((h) => h.textContent)

test("a new install opens on the first step eido needs, with what it allows in sight", async () => {
  await open({ "/setup": json(fresh) })
  expect(heading()).toEqual(["Do phone"])
  expect(
    card.all('[aria-label="What this allows"] li').map((li) => li.textContent)
  ).toEqual(["Your phone can approve things."])
  // Counted over everything that needs this person, not over one feature.
  expect(card.text()).toContain("Step 1 of 4")
})

test("after an update it opens on what changed, and Done writes the new version down", async () => {
  const table: Table = { "/setup": json(changed), "/setup/records": json({}) }
  const gate = await open(table)
  expect(card.text()).toContain("Claude can now also draft replies.")
  table["/setup"] = json(settledStep(changed))
  await card.press("Done")
  expect(gate.posted("/setup/records")).toEqual([
    { step: "mail/connect", version: 2, state: "done" },
  ])
  expect(heading()).toEqual(["Setup is done"])
  expect(card.region("setup")).toBe("Done. Nothing left here.")
})

test("Later is kept on the Mac and the next step comes; Back returns to it", async () => {
  const gate = await open({
    "/setup": json(fresh),
    "/setup/records": json({}),
  })
  await card.press("Later")
  expect(gate.posted("/setup/records")).toEqual([
    { step: "basics/phone", version: 1, state: "skipped" },
  ])
  expect(heading()).toEqual(["Do start"])
  // What to do stands there; what it is waits behind the tip.
  expect(card.text()).toContain("Allow it twice.")
  expect(card.text()).not.toContain("It comes back by itself")
  await card.press("Back")
  expect(heading()).toEqual(["Do phone"])
  await card.press("Back")
  expect(heading()).toEqual(["Four steps left"])
  // What eido does not need waits behind one press while something is left.
  expect(card.button("Set up Example calendar, Off")).toBeUndefined()
  await card.press("1 more thing eido can do")
  expect(card.button("Set up Example calendar, Off")).toBeDefined()
  card.button("Continue")?.focus()
  await card.press("Continue")
  expect(heading()).toEqual(["Do phone"])
  // The button that had the focus is gone; the new step's title has it.
  expect(document.activeElement).toBe(card.all("h3")[0])
})

test("a Later the Mac did not take keeps the step and says so", async () => {
  await open({ "/setup": json(fresh), "/setup/records": offline })
  await card.press("Later")
  expect(heading()).toEqual(["Do phone"])
  expect(card.alert()).toBe("eido did not answer. Nothing changed.")
})

test("only a step nothing can prove has a Done button", async () => {
  await open({ "/setup": json(only(form, true)) })
  expect(card.button("Done")).toBeDefined()
  await open({ "/setup": json(fresh) })
  await card.render(<SetupCard key="again" params={none} size="card" />)
  expect(card.button("Done")).toBeUndefined()
})

test("a command is copied, and its step makes way when the check passes, while the page is in sight", async () => {
  vi.useFakeTimers()
  const writeText = vi.fn(() => Promise.resolve())
  vi.stubGlobal("navigator", { clipboard: { writeText } })
  const table: Table = { "/setup": json(fresh) }
  const gate = await open(table)
  expect(card.text()).toContain("eido notices when this is done.")
  await card.press("Copy the command")
  expect(writeText).toHaveBeenCalledWith("pnpm example bridge install")
  expect(card.region("copy")).toBe("Copied.")

  const sight = vi.spyOn(document, "visibilityState", "get")
  sight.mockReturnValue("hidden")
  act(() => void document.dispatchEvent(new Event("visibilitychange")))
  await card.pass(60_000)
  expect(gate.reads("/setup")).toBe(1)

  table["/setup"] = json({
    ...fresh,
    features: fresh.features.map((one) =>
      one.id === "basics"
        ? { ...one, steps: one.steps.map((s) => ({ ...s, state: "done" })) }
        : one
    ),
    forYou: ["mail/connect", "mail/name"],
  } satisfies GateSetup)
  // Coming back looks at once.
  sight.mockReturnValue("visible")
  act(() => void document.dispatchEvent(new Event("visibilitychange")))
  await card.pass(1)
  expect(heading()).toEqual(["Do connect"])
  expect(card.region("setup")).toBe("Done. Next: Do connect.")
})

test("a browser that does not copy says to select the command", async () => {
  vi.stubGlobal("navigator", {
    clipboard: { writeText: () => Promise.reject(new Error("denied")) },
  })
  await open({ "/setup": json(fresh) })
  await card.press("Copy the command")
  expect(card.region("copy")).toBe(
    "This browser did not copy it. Select the command instead."
  )
})

test("a Mac setting names the pane and the row as macOS does", async () => {
  await open({
    "/setup": json(
      only({
        kind: "mac",
        label: "Let eido read reminders",
        pane: "reminders",
        where: "Example Helper",
      })
    ),
  })
  expect(card.text()).toContain(
    "System Settings on the Mac › Privacy & Security › RemindersExample Helper"
  )
})

test("open leads to that card, with what it needs", async () => {
  await open({
    "/setup": json(
      only({
        kind: "open",
        label: "Enter the password",
        thing: "connections",
        params: [{ name: "connector", value: "example-mail" }],
      })
    ),
  })
  expect(card.link("Enter the password")?.getAttribute("href")).toBe(
    "/?open=connections&connector=example-mail"
  )
})

test("a link opens a web page, and nothing but a web page", async () => {
  const link = { kind: "link", label: "Get it" } as const
  await open({
    "/setup": json(only({ ...link, url: "https://example.com/app" })),
  })
  const [page] = card.all("a[target=_blank]")
  expect(page?.getAttribute("href")).toBe("https://example.com/app")
  stubGate({ "/setup": json(only({ ...link, url: "javascript:alert(1)" })) })
  await card.render(<SetupCard key="b" params={none} size="card" />)
  expect(card.all("a")).toEqual([])
})

const elevation = {
  "/auth/step-up/options": json({
    challenge: "C".repeat(43),
    rpId: "eido.example.ts.net",
    expiresAt: "2099-01-01T00:00:00.000Z",
  }),
}

test("the form marks empty fields, moves there, and asks nothing of the Mac", async () => {
  const gate = await open({ "/setup": json(only(form)) })
  const input = card.type("Username", "someone")
  await card.press("Save with passkey")
  expect(input?.getAttribute("aria-invalid")).toBe("false")
  const port = card
    .box()
    .querySelector<HTMLInputElement>('[aria-invalid="true"]')
  expect(port?.name).toBe("EIDO_BRIDGE_IMAP_PORT")
  expect(port?.placeholder).toBe("1143")
  expect(document.activeElement).toBe(port)
  const problemId = port?.getAttribute("aria-describedby") ?? ""
  expect(document.getElementById(problemId)?.textContent).toBe("Fill this in.")
  expect(gate.posted("/setup/settings")).toEqual([])
})

test("the form asks for one passkey, sends the values, and says what happens next", async () => {
  const passkey = stubPasskey(() => Promise.reject(new Error("closed")))
  let elevated = false
  const table: Table = {
    "/setup": json(only(form)),
    ...elevation,
    "/setup/settings": () =>
      elevated
        ? Response.json({}, { status: 202 })
        : refusal(403, "step_up_required"),
  }
  const gate = await open(table)
  card.type("Username", " someone ")
  card.type("IMAP port", "1143")
  await card.press("Save with passkey")
  expect(card.alert()).toBe("The passkey prompt was cancelled.")
  expect(passkey).toHaveBeenCalledTimes(1)

  elevated = true
  await card.press("Save with passkey")
  expect(gate.posted("/setup/settings").at(-1)).toEqual({
    set: [
      { key: "EIDO_BRIDGE_USERNAME", value: "someone" },
      { key: "EIDO_BRIDGE_IMAP_PORT", value: "1143" },
    ],
  })
  expect(card.region("setting")).toBe("Saved. eido is restarting that part.")
})

test("what the Mac refuses stands under its field, without the setting's name", async () => {
  await open({
    "/setup": json(only(form)),
    "/setup/settings": () =>
      refusal(
        400,
        "invalid_request",
        "EIDO_BRIDGE_IMAP_PORT must be a port number"
      ),
  })
  card.type("Username", "someone")
  card.type("IMAP port", "mail")
  await card.press("Save with passkey")
  expect(card.alert()).toBe("IMAP port must be a port number.")
  expect(card.text()).not.toContain("EIDO_")
})

test("a restart after saving is not shown as a fault until it is one", async () => {
  vi.useFakeTimers()
  const table: Table = {
    "/setup": json(only(form)),
    "/setup/settings": json({}, 202),
  }
  await open(table)
  card.type("Username", "someone")
  card.type("IMAP port", "1143")
  table["/setup"] = offline
  await card.press("Save with passkey")
  await card.pass(30_000)
  expect(card.alert()).toBeUndefined()
  expect(card.region("setting")).toBe("Saved. eido is restarting that part.")
  await card.pass(20_000)
  expect(card.alert()).toBe(
    "eido has not answered for a while. This shows the last it said."
  )
  table["/setup"] = json(settledStep(only(form)))
  await card.pass(20_000)
  expect(card.alert()).toBeUndefined()
  expect(heading()).toEqual(["Setup is done"])
})

test("a fixed setting is one button", async () => {
  const gate = await open({
    "/setup": json(
      only({
        kind: "setting",
        label: "Turn on",
        settings: [{ key: "EIDO_EXAMPLE", value: "1" }],
      })
    ),
    "/setup/settings": json({}, 202),
  })
  expect(card.all("input")).toEqual([])
  await card.press("Turn on with passkey")
  expect(gate.posted("/setup/settings")).toEqual([
    { set: [{ key: "EIDO_EXAMPLE", value: "1" }] },
  ])
})

test("a repair is one tap; a refused one says why and can be tried again", async () => {
  const table: Table = {
    "/setup": json(
      only({ kind: "repair", label: "Start it", repair: "start-core" })
    ),
    "/setup/repairs": () => refusal(503, "busy", "another repair is running"),
  }
  const gate = await open(table)
  await card.press("Start it with passkey")
  expect(card.alert()).toBe("Not done: another repair is running.")
  table["/setup/repairs"] = json({}, 202)
  await card.press("Start it with passkey")
  expect(gate.posted("/setup/repairs")).toEqual([
    { repair: "start-core" },
    { repair: "start-core" },
  ])
  expect(card.region("repair")).toBe("On it.")
  expect(gate.reads("/setup")).toBe(2)
})

test("a repair asks for a passkey first, and does nothing without it", async () => {
  const passkey = stubPasskey(() => Promise.reject(new Error("closed")))
  const gate = await open({
    "/setup": json(
      only({ kind: "repair", label: "Restart it", repair: "restart-core" })
    ),
    ...elevation,
    "/setup/repairs": () => refusal(403, "step_up_required"),
  })
  await card.press("Restart it with passkey")
  expect(passkey).toHaveBeenCalledTimes(1)
  expect(card.alert()).toBe("The passkey prompt was cancelled.")
  expect(card.region("repair")).toBe("")
  expect(gate.posted("/setup/repairs")).toHaveLength(1)
})

test("making room on the Mac says where, not what to switch on", async () => {
  await open({
    "/setup": json(
      only({
        kind: "mac",
        label: "Make room on the Mac",
        pane: "storage",
        where: "Storage",
      })
    ),
  })
  expect(card.text()).toContain(
    "System Settings on the Mac › General › Storage"
  )
  expect(card.text().match(/Storage/g)).toHaveLength(1)
})

test("when setup is done the list offers what is part on or off, and folds what is on", async () => {
  await open({
    "/setup": json({
      ...settled,
      problems: [problem({ feature: "basics" })],
    }),
  })
  expect(heading()).toEqual(["Setup is done"])
  expect(
    card.all('[aria-label="Not done yet"] li').map((li) => li.textContent)
  ).toEqual(["Example mail1 of 2"])
  expect(card.button("Set up Example calendar, Off")).toBeUndefined()
  await card.press("1 more thing eido can do")
  expect(card.button("Set up Example calendar, Off")).toBeDefined()
  expect(card.box().querySelector('[aria-label="On"]')).toBeNull()
  await card.press("1 on")
  expect(card.box().querySelector('[aria-label="On"]')?.textContent).toContain(
    "Example basics"
  )
  const [health] = card.all("a")
  expect(health?.textContent).toBe("One thing needs a look")
  expect(health?.getAttribute("href")).toBe("/?open=health")

  await card.press("Set up Example mail, 1 of 2")
  expect(heading()).toEqual(["Do connect"])
})

test.each([
  ["Done", true],
  ["Later", false],
])(
  "after the last step, pressed %s, the list says above it whether that was done",
  async (button, told) => {
    await open({
      "/setup": json(only(terminal, true)),
      "/setup/records": json({}),
    })
    await card.press(button)
    expect(heading()).not.toEqual(["Do one"])
    expect(card.text().includes("Done: Do one")).toBe(told)
  }
)

test("a mark waits for the person only where a step does", async () => {
  const left = step("later", { state: "skipped" })
  const done = step("done", { state: "done" })
  await open({
    "/setup": json(
      setup({
        features: [
          feature("now", "off", [step("todo")], { needed: true }),
          feature("put-off", "part", [done, left]),
          feature("begun", "part", [done, step("todo")]),
        ],
        forYou: ["now/todo"],
      })
    ),
  })
  await card.press("Back")
  expect(
    card
      .all('[aria-label="Not done yet"] [data-mark]')
      .map((mark) => mark.getAttribute("data-mark"))
  ).toEqual(["waits", "past", "past"])
})

test("new defaults left for later here are not asked for again on the day", async () => {
  localStorage.clear()
  const ask = setup({
    settled: true,
    features: [
      feature("access", "off", [step("defaults")], { needed: true }),
      feature("mail", "part", [step("connect")]),
    ],
    forYou: ["access/defaults", "mail/connect"],
  })
  const table: Table = { "/setup": json(ask), "/setup/records": offline }
  await open(table)
  await card.press("Later")
  expect(defaultsPutOff()).toBe(false)
  table["/setup/records"] = json({})
  await card.press("Later")
  expect(defaultsPutOff()).toBe(true)
  localStorage.clear()
  expect(heading()).toEqual(["Do connect"])
  await card.press("Later")
  expect(defaultsPutOff()).toBe(false)
})

test("full size shows everything at once", async () => {
  stubGate({ "/setup": json(settled) })
  await card.render(<SetupCard params={none} size="full" />)
  expect(card.box().querySelector('[aria-label="On"]')?.textContent).toContain(
    "Example basics"
  )
})

test("a link to one feature opens there; a done step brought back has Next", async () => {
  vi.useFakeTimers()
  const table: Table = { "/setup": json(fresh), "/setup/records": json({}) }
  await open(table, { feature: "mail" })
  expect(heading()).toEqual(["Do connect"])
  await card.press("Later")
  await card.press("Back")
  table["/setup"] = json({
    ...fresh,
    features: fresh.features.map((one) => ({
      ...one,
      steps: one.steps.map((s) =>
        s.id === "connect" ? { ...s, state: "done" } : s
      ),
    })),
  } satisfies GateSetup)
  await card.pass(4_000)
  expect(heading()).toEqual(["Do connect"])
  expect(card.button("Later")).toBeUndefined()
  await card.press("Next")
  expect(heading()).toEqual(["Do name"])
})

test("signed out, it leads to sign in and stops asking", async () => {
  vi.useFakeTimers()
  const gate = await open({
    "/setup": () => refusal(401, "unauthenticated"),
  })
  expect(card.alert()).toBe("You are signed out.")
  expect(card.link("Sign in")?.getAttribute("href")).toBe(
    "/unlock?next=%2F&expired=1"
  )
  await card.pass(120_000)
  expect(gate.reads("/setup")).toBe(1)
})

test("when nothing answers it names the command, keeps asking, and opens when it does", async () => {
  vi.useFakeTimers()
  const table: Table = {
    "/setup": () => new Response("bad gateway", { status: 502 }),
  }
  await open(table)
  expect(card.alert()).toBe("eido is not answering on the Mac.")
  expect(card.all("code").map((c) => c.textContent)).toEqual([
    "pnpm stack:doctor",
  ])
  table["/setup"] = json(fresh)
  await card.pass(4_000)
  expect(heading()).toEqual(["Do phone"])
})

test("a pane that is one switch is named once", async () => {
  await open({
    "/setup": json(
      only({
        kind: "mac",
        label: "Open FileVault settings",
        pane: "filevault",
        where: "FileVault",
      })
    ),
  })
  expect(card.text().match(/FileVault/g)).toHaveLength(2)
})

test("a step that proves itself while Later is on its way does not cost the next one", async () => {
  vi.useFakeTimers()
  let answer: (response: Response) => void = () => undefined
  const table: Table = {
    "/setup": json(fresh),
    "/setup/records": () => new Promise((resolve) => (answer = resolve)),
  }
  await open(table)
  await card.press("Later")
  table["/setup"] = json({
    ...fresh,
    features: fresh.features.map((one) => ({
      ...one,
      steps: one.steps.map((s) =>
        s.id === "phone" ? { ...s, state: "done" } : s
      ),
    })),
    forYou: fresh.forYou.filter((key) => key !== "basics/phone"),
  } satisfies GateSetup)
  await card.pass(4_000)
  expect(heading()).toEqual(["Do start"])
  answer(Response.json({}))
  await card.pass(1_000)
  expect(heading()).toEqual(["Do start"])
})

test("an answer that never comes counts as none, and is asked for again", async () => {
  vi.useFakeTimers()
  const table: Table = {
    "/setup": () => new Promise<Response>(() => undefined),
  }
  await open(table)
  await card.pass(19_000)
  expect(card.region("setup")).toBeUndefined()
  expect(card.alert()).toBeUndefined()
  await card.pass(1_000)
  expect(card.alert()).toBe("eido is not answering on the Mac.")
  table["/setup"] = json(fresh)
  await card.pass(4_000)
  expect(heading()).toEqual(["Do phone"])
})

test("what was left for later is never called done, and can be taken up again", async () => {
  await open({
    "/setup": json(
      setup({
        features: [
          feature(
            "basics",
            "on",
            [
              step("phone", { state: "done" }),
              step("key", { state: "skipped" }),
            ],
            { needed: true }
          ),
        ],
      })
    ),
  })
  expect(heading()).toEqual(["One step left for later"])
  await card.press("Continue")
  expect(heading()).toEqual(["Do key"])
})

test("Later keeps its place whether or not the step has a Done button", async () => {
  await open({
    "/setup": json(only(form, true)),
    "/setup/records": json({}),
  })
  const buttons = () =>
    card
      .all("button")
      .map((b) => b.textContent)
      .filter((name) => ["Back", "Later", "Done"].includes(name ?? ""))
  expect(buttons()).toEqual(["Back", "Later", "Done"])
  stubGate({ "/setup": json(fresh) })
  await card.render(<SetupCard key="b" params={none} size="card" />)
  expect(buttons()).toEqual(["Back", "Later"])
})

test("a step that finishes by itself hands the keyboard on, but never takes it from the chat", async () => {
  vi.useFakeTimers()
  const outside = document.createElement("input")
  document.body.append(outside)
  const next = {
    ...fresh,
    features: fresh.features.map((one) => ({
      ...one,
      steps: one.steps.map((s) =>
        s.id === "phone" ? { ...s, state: "done" as const } : s
      ),
    })),
  } satisfies GateSetup
  const table: Table = { "/setup": json(fresh) }
  await open(table)
  card.button("Copy the command")?.focus()
  table["/setup"] = json(next)
  await card.pass(4_000)
  expect(heading()).toEqual(["Do start"])
  expect(document.activeElement).toBe(card.all("h3")[0])

  table["/setup"] = json(fresh)
  await card.render(<SetupCard key="b" params={none} size="card" />)
  card.button("Copy the command")?.focus()
  outside.focus()
  table["/setup"] = json(next)
  await card.pass(4_000)
  expect(heading()).toEqual(["Do start"])
  expect(document.activeElement).toBe(outside)
  outside.remove()
})

test("a repair that did not help says so, and where to look next", async () => {
  vi.useFakeTimers()
  await open({
    "/setup": json(
      only({ kind: "repair", label: "Restart it", repair: "restart-core" })
    ),
    "/setup/repairs": json({}, 202),
  })
  await card.press("Restart it with passkey")
  expect(card.region("repair")).toBe("On it.")
  expect(card.all("code")).toEqual([])
  await card.pass(2 * 60_000)
  expect(card.region("repair")).toBe("That did not put it right.")
  expect(card.all("code").map((c) => c.textContent)).toEqual([
    "pnpm stack:doctor",
  ])
})

test("a setting the Mac put back is told where it was typed", async () => {
  const back = problem({
    check: "mac.settings",
    code: "put-back",
    level: "note",
    says: "eido put the old one back.",
    means: "Check what you typed.",
  })
  await open({ "/setup": json({ ...only(form), problems: [back] }) })
  expect(card.alert()).toBe("eido put the old one back. Check what you typed.")
})

test("a value the Mac refuses gives its field the keyboard", async () => {
  await open({
    "/setup": json(only(form)),
    "/setup/settings": () =>
      refusal(400, "invalid_request", "EIDO_BRIDGE_IMAP_PORT must be a port"),
  })
  card.type("Username", "someone")
  card.type("IMAP port", "mail")
  await card.press("Save with passkey")
  expect(document.activeElement?.getAttribute("name")).toBe(
    "EIDO_BRIDGE_IMAP_PORT"
  )
})

test.each([
  ["pnpm stack:doctor", true],
  ["d=1; pnpm --silent stack:setup && open -a Example", true],
  ["brew install example", false],
])("%s says where it is typed", async (command, inFolder) => {
  await open({
    "/setup": json(only({ kind: "terminal", label: "Run it", command })),
  })
  expect(card.text().includes("in eido's folder")).toBe(inFolder)
})
