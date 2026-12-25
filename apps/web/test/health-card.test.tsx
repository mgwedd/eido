// @vitest-environment happy-dom
import { act } from "react"
import { beforeEach, describe, expect, test, vi } from "vitest"
import type { GateAdminStack, StackJobStatus } from "@eido/schemas"
import HealthCard from "@/components/health/health-card"
import {
  OpenThingProvider,
  ThingTitleProvider,
} from "@/components/things/context"
import { ServerFactsProvider } from "@/components/things/server-facts"
import {
  json,
  offline,
  refusal,
  stubGate,
  cardPerTest,
  type Table,
} from "./card-harness"
import {
  backupFresh,
  backupNeverRun,
  backupStale,
  chainBroken,
  chainOk,
} from "./fixtures/settings"
import { problem, setup } from "./fixtures/setup"

const router = vi.hoisted(() => ({ push: vi.fn() }))
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => router,
}))
/** Every prompt is confirmed at once, unless a test says otherwise. */
const admin = vi.hoisted(() => ({
  elevatedUntil: null,
  elevated: vi.fn(),
  tapped: vi.fn(),
}))
vi.mock("@/components/admin-step-up", () => ({
  useAdmin: () => admin,
  AdminProvider: ({ children }: { children: React.ReactNode }) => children,
}))
beforeEach(() => {
  for (const confirm of [admin.elevated, admin.tapped]) {
    confirm.mockReset()
    confirm.mockImplementation((_what: unknown, run: () => unknown) => run())
  }
})

const card = cardPerTest()

type Part = StackJobStatus["processes"][number]
const parts = (
  core: Partial<Part> = {},
  llama: Partial<Part> = {}
): GateAdminStack => ({
  supervisor: "available",
  jobs: {
    processes: [
      { name: "llama", state: "running", controllable: true, ...llama },
      { name: "core", state: "running", controllable: true, ...core },
      { name: "gate", state: "running", controllable: false },
      { name: "web", state: "running", controllable: false },
    ],
    tasks: [],
  },
})
const well: Table = {
  "/setup": json(setup()),
  "/admin/stack": json(parts()),
  "/admin/login-item": json({ enabled: true }),
  "/backup/status": json(backupFresh),
  "/audit/chain": json(chainOk),
}

const open = async (table: Table, size: "card" | "full" = "card") => {
  const gate = stubGate(table)
  await card.render(<HealthCard params={{}} size={size} />)
  return gate
}
const rows = (label: string) =>
  card.all(`[aria-label="${label}"] > li`).map((li) => li.textContent)

test("the blocking problem comes first and open; the rest wait closed", async () => {
  await open({
    ...well,
    "/setup": json(
      setup({
        problems: [
          problem(),
          problem({
            check: "disk",
            title: "Example disk",
            level: "stop",
            says: "The disk is full.",
            means: "eido cannot write.",
            fix: undefined,
          }),
          problem({ check: "news", level: "note", says: "Something is new." }),
        ],
      })
    ),
  })
  expect(card.region("health")).toBe("Two things need you")
  expect(rows("Needs you")).toEqual([
    "Example diskThe disk is full.eido cannot write.",
    "Example mailThe bridge is not running.",
  ])
  expect(rows("Worth knowing")).toEqual(["Example mailSomething is new."])
  await card.press("Example mailThe bridge is not running.")
  expect(card.text()).toContain("pnpm example bridge install")
})

test("Look again asks for everything again and says when", async () => {
  const table = { ...well }
  const gate = await open(table)
  table["/setup"] = json(setup({ problems: [problem()] }))
  const look = card
    .all("button")
    .find((b) => b.textContent?.includes("Look again"))
  expect(look?.textContent).toMatch(/^Look again Looked at \d/)
  look?.click()
  await card.render(<HealthCard params={{}} size="card" />)
  expect(card.region("health")).toBe("One thing needs you")
  expect(gate.reads("/setup")).toBe(2)
  expect(gate.reads("/admin/stack")).toBe(2)
})

test("a repair that worked is noticed by itself, and listed", async () => {
  vi.useFakeTimers()
  const table: Table = {
    ...well,
    "/setup": json(
      setup({
        problems: [
          problem({
            fix: { kind: "repair", label: "Start it", repair: "start-core" },
          }),
        ],
      })
    ),
    "/setup/repairs": json({}, 202),
  }
  await open(table, "full")
  const button = card.button("Start it with passkey")
  act(() => button?.focus())
  await card.press("Start it with passkey")
  expect(document.activeElement).toBe(button)
  table["/setup"] = json(
    setup({
      repaired: [{ says: "Started it again.", at: "2026-12-24T09:00:00.000Z" }],
    })
  )
  await card.pass(4_000)
  expect(card.region("health")).toBe("Everything works")
  expect(card.text()).toContain("Already fixed")
  expect(card.text()).toContain("Started it again.")
  // The button went with the problem; the keyboard stays in the card.
  expect(document.activeElement).toBe(card.all("h3")[0])
})

const PARTS = "Parts of eido"
const both: Partial<Part> = { state: "stopped" }

test("parts are named by what they do; only two can be turned off, and restarted at full size", async () => {
  await open(well)
  await card.press("All parts are running")
  expect(rows(PARTS)).toEqual([
    "Approvals and sign-inRunning",
    "This appRunning",
    "Mail, calendar and filesRunningTurn off",
    "AI on this MacRunningTurn off",
  ])
  await card.render(<HealthCard params={{}} size="full" />)
  expect(rows(PARTS)[3]).toBe("AI on this MacRunningRestartTurn off")
})

test("restart asks for the passkey, acts on that part alone and follows it until it runs", async () => {
  vi.useFakeTimers()
  const table: Table = {
    ...well,
    "/admin/stack/restart": () => {
      table["/admin/stack"] = json(parts({ state: "starting" }))
      return Response.json(
        { processes: [], tasks: [] } satisfies StackJobStatus,
        { status: 202 }
      )
    },
  }
  const gate = await open(table, "full")
  await card.press("Restart Mail, calendar and files")
  expect(admin.elevated).toHaveBeenCalledWith(
    "Restart Mail, calendar and files",
    expect.any(Function)
  )
  expect(gate.posted("/admin/stack/restart")).toEqual([{ names: ["core"] }])
  expect(card.text()).toContain("Mail, calendar and files is starting")
  expect(card.button("Turn off AI on this Mac")?.disabled).toBe(true)
  table["/admin/stack"] = json(parts())
  await card.pass(2_000)
  expect(card.text()).toContain("All parts are running")
  expect(card.button("Turn off AI on this Mac")?.disabled).toBe(false)
})

test("turning both off says what stops first, and takes a tap and no passkey", async () => {
  const gate = await open(
    {
      ...well,
      "/admin/stack/stop": json({ processes: [], tasks: [] }, 202),
    },
    "full"
  )
  await card.press("Turn both off")
  expect(admin.tapped).toHaveBeenCalledWith(
    {
      action: "Turn off 2 parts",
      fields: [
        [
          "Effect",
          "No answers, no sync and nothing new for you until you turn it on",
        ],
      ],
    },
    expect.any(Function)
  )
  expect(admin.elevated).not.toHaveBeenCalled()
  expect(gate.posted("/admin/stack/stop")).toEqual([
    { names: ["core", "llama"] },
  ])
})

test("with both off, one button turns both on", async () => {
  const gate = await open({
    ...well,
    "/admin/stack": json(parts(both, both)),
    "/admin/stack/start": json({ processes: [], tasks: [] }, 202),
  })
  expect(card.region("parts")).toBe(
    "eido cannot answer or sync until these are on."
  )
  await card.press("Turn both on")
  expect(gate.posted("/admin/stack/start")).toEqual([
    { names: ["core", "llama"] },
  ])
})

test("closing the prompt changes nothing and says nothing", async () => {
  const gate = await open(well, "full")
  admin.tapped.mockResolvedValue({ kind: "cancelled" })
  await card.press("Turn both off")
  expect(card.alert()).toBeUndefined()
  expect(card.button("Turn both off")?.disabled).toBe(false)
  expect(gate.reads("/admin/stack")).toBe(1)
})

test("a stopped part opens the list, says why, and offers to turn it on; a refusal is told", async () => {
  await open({
    ...well,
    "/admin/stack": json(parts({ state: "stopped", message: "exited 137" })),
    "/admin/stack/start": () => refusal(503, "busy", "another job is running"),
  })
  expect(card.text()).toContain("Mail, calendar and files is off")
  expect(rows(PARTS)[2]).toBe(
    "Mail, calendar and filesOff. The last try did not work.Turn on"
  )
  await card.press("Turn on Mail, calendar and files")
  expect(card.alert()).toBe("Something else is starting or stopping.")
})

test("a model that was never set up does not open the list: nothing there can be pressed for it", async () => {
  await open({
    ...well,
    "/admin/stack": json(
      parts(
        {},
        {
          state: "unavailable",
          message: "com.example is not installed; run a script",
        }
      )
    ),
  })
  expect(rows(PARTS)).toEqual([])
  await card.press("AI on this Mac is not set up")
  expect(rows(PARTS)[3]).toBe("AI on this MacNot set up")
  // It did not stop, so nothing here is red.
  expect(card.all('[data-mark="stopped"]')).toEqual([])
})

test("how the backup stands is told once: in its own row unless it is among the problems", async () => {
  await open({
    ...well,
    "/setup": json(
      setup({
        problems: [
          problem({
            feature: "backup",
            title: "Backup",
            level: "note",
            says: "Nothing backs up eido.",
          }),
        ],
      })
    ),
  })
  expect(card.text()).toContain("Nothing backs up eido.")
  expect(card.all('[data-slot="backup"]')).toEqual([])
})

test("several parts away are counted", async () => {
  await open({
    ...well,
    "/admin/stack": json(parts({ state: "stopped" }, { state: "unavailable" })),
  })
  expect(card.text()).toContain("2 parts are not running")
})

test("without the part that runs eido, nothing is called fine, and Terminal is the way", async () => {
  await open({
    "/setup": json(setup({ mac: "not-answering" })),
    "/admin/stack": json({
      supervisor: "unavailable",
    } satisfies GateAdminStack),
  })
  expect(card.region("health")).toBe("Only half of eido is answering")
  expect(card.all("code").map((c) => c.textContent)).toEqual([
    "pnpm stack:doctor",
  ])
  expect(rows(PARTS)).toEqual([])
})

test("when nothing answers, Try again asks both", async () => {
  const table: Table = { "/setup": offline, "/admin/stack": offline }
  await open(table)
  expect(card.alert()).toBe("eido is not answering on the Mac.")
  Object.assign(table, well)
  await card.press("Try again")
  expect(card.region("health")).toBe("Everything works")
  expect(card.text()).toContain("All parts are running")
})

describe("start at login", () => {
  const toggle = () => card.box().querySelector<HTMLElement>("[role=switch]")
  const press = async () => {
    toggle()?.click()
    await card.render(<HealthCard params={{}} size="full" />)
  }

  test("turning it off is a tap that says what it means; turning it on takes the passkey", async () => {
    const table: Table = { ...well }
    const gate = await open(table, "full")
    expect(toggle()?.getAttribute("aria-checked")).toBe("true")
    table["/admin/login-item"] = json({ enabled: false })
    await press()
    expect(admin.tapped).toHaveBeenCalledWith(
      {
        action: "Stop starting eido at login",
        fields: [["Effect", "After a restart you start eido yourself"]],
      },
      expect.any(Function)
    )
    expect(toggle()?.getAttribute("aria-checked")).toBe("false")
    await press()
    expect(admin.elevated).toHaveBeenCalledWith(
      "Start eido at login",
      expect.any(Function)
    )
    expect(gate.posted("/admin/login-item")).toEqual([
      { enabled: false },
      { enabled: true },
    ])
  })

  test("a refused change keeps the switch and says so", async () => {
    const table: Table = { ...well }
    await open(table, "full")
    table["/admin/login-item"] = () => refusal(502, "supervisor_failed")
    await press()
    expect(card.alert()).toBe("Could not change Start at login.")
    expect(toggle()?.getAttribute("aria-checked")).toBe("true")
  })

  test.each([
    [501, "unsupported_platform", "Not on Windows yet, issue 455"],
    [502, "supervisor_failed", "Could not read this setting."],
  ])("without a setting there is no switch: %s", async (status, code, says) => {
    await open(
      { ...well, "/admin/login-item": () => refusal(status, code) },
      "full"
    )
    expect(toggle()).toBeNull()
    expect(card.text()).toContain(says)
  })
})

describe("the backup and the record", () => {
  const slot = (name: string) =>
    card.box().querySelector(`[data-slot="${name}"]`)?.textContent

  test("the last backup shows its time, and says when it is too old or never ran", async () => {
    const table: Table = { ...well }
    await open(table)
    expect(
      card
        .box()
        .querySelector('[data-slot="backup"] time')
        ?.getAttribute("datetime")
    ).toBe(backupFresh.lastSuccess)
    table["/backup/status"] = json(backupStale)
    await card.press("Check now")
    expect(slot("backup")).toContain(", too old")
    table["/backup/status"] = json(backupNeverRun)
    await card.press("Check now")
    expect(slot("backup")).toBe("No backup yet")
  })

  test("Check now reads the record again and shows a break, or that it could not", async () => {
    const table: Table = { ...well }
    await open(table)
    expect(slot("record")).toBe("Complete, 42 steps")
    table["/audit/chain"] = json(chainBroken)
    await card.press("Check now")
    expect(slot("record")).toBe("Broken at step 7")
    expect(card.alert()).toBe("A row does not link to the one before it.")
    table["/audit/chain"] = offline
    await card.press("Check now")
    expect(slot("record")).toBe("Can't reach the gate to check")
  })
})

test("the title says how eido is, and the rest opens at full size", async () => {
  const openThing = vi.fn()
  const title = vi.fn()
  stubGate({ ...well, "/setup": json(setup({ problems: [problem()] })) })
  await card.render(
    <OpenThingProvider value={openThing}>
      <ThingTitleProvider value={title}>
        <HealthCard params={{}} size="card" />
      </ThingTitleProvider>
    </OpenThingProvider>
  )
  expect(title).toHaveBeenLastCalledWith(
    "eido works, with one thing to look at"
  )
  expect(card.text()).not.toContain("This version")
  await card.press("Start at login and version")
  expect(openThing).toHaveBeenCalledWith("health", {}, { full: true })
})

test("the running commit shows with the way to updates, and the developer panel only where the build has it", async () => {
  vi.stubEnv("NEXT_PUBLIC_APP_VERSION", "9.9.9")
  vi.stubEnv("NEXT_PUBLIC_BUILD_ID", "deadbeef0001")
  const openThing = vi.fn()
  stubGate(well)
  const show = (devPanel: boolean) =>
    card.render(
      <OpenThingProvider value={openThing}>
        <ServerFactsProvider
          value={{ devPanel, runningCommit: "0123456789abcdef0123" }}
        >
          <HealthCard params={{}} size="full" />
        </ServerFactsProvider>
      </OpenThingProvider>
    )
  await show(false)
  expect(card.text()).toContain("Version 9.9.9")
  expect(card.text()).toContain("0123456789ab")
  expect(card.text()).not.toContain("deadbeef0001")
  expect(card.text()).not.toContain("Logs and diagnostics")
  await card.press("Updates")
  expect(openThing).toHaveBeenLastCalledWith("update")
  await show(true)
  await card.press("Open")
  expect(openThing).toHaveBeenLastCalledWith("dev", {}, { full: true })
  vi.unstubAllEnvs()
})
