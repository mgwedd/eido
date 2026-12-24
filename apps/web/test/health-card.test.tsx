// @vitest-environment happy-dom
import { expect, test, vi } from "vitest"
import type { GateAdminStack, StackJobStatus } from "@eido/schemas"
import HealthCard from "@/components/health/health-card"
import {
  json,
  offline,
  refusal,
  stubGate,
  cardPerTest,
  type Table,
} from "./card-harness"
import { problem, setup } from "./fixtures/setup"

vi.mock("next/navigation", () => ({ usePathname: () => "/" }))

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
  expect(look?.textContent).toMatch(/^Look againLooked at \d/)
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
  await card.press("Start it")
  table["/setup"] = json(
    setup({
      repaired: [{ says: "Started it again.", at: "2026-12-24T09:00:00.000Z" }],
    })
  )
  await card.pass(4_000)
  expect(card.region("health")).toBe("Everything works")
  expect(card.text()).toContain("Fixed by itself")
  expect(card.text()).toContain("Started it again.")
})

test("parts are named by what they do; only two can be stopped", async () => {
  await open(well)
  await card.press("All parts are running")
  expect(rows("Parts")).toEqual([
    "Approvals and sign-inRunning",
    "This appRunning",
    "Mail, calendar and filesRunningRestartStop",
    "AI on this MacRunningRestartStop",
  ])
})

test("restart acts on that part alone and follows it until it runs", async () => {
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
  expect(gate.posted("/admin/stack/restart")).toEqual([{ names: ["core"] }])
  expect(card.text()).toContain("Mail, calendar and files is starting")
  expect(card.button("Stop AI on this Mac")?.disabled).toBe(true)
  table["/admin/stack"] = json(parts())
  await card.pass(2_000)
  expect(card.text()).toContain("All parts are running")
  expect(card.button("Stop AI on this Mac")?.disabled).toBe(false)
})

test("a stopped part opens the list, says why, and offers Start; a refusal is told", async () => {
  await open({
    ...well,
    "/admin/stack": json(
      parts({ state: "stopped", message: "It ran out of memory." })
    ),
    "/admin/stack/start": () => refusal(503, "busy", "another job is running"),
  })
  expect(card.text()).toContain("Mail, calendar and files is stopped")
  expect(rows("Parts")[2]).toBe(
    "Mail, calendar and filesStoppedStartIt ran out of memory."
  )
  await card.press("Start Mail, calendar and files")
  expect(card.alert()).toBe("Not done: another job is running.")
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
  expect(rows("Parts")).toEqual([])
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
