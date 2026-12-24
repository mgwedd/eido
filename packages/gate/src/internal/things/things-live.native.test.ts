/**
 * Live Things 3 checks. Skipped unless EIDO_LIVE_THINGS is set, on macOS with Things installed, so
 * they never run in CI or `pnpm verify`.
 *
 * Run them only against a SCRATCH Things database, never the owner's real one. They create, read
 * and delete items in whatever database the running Things app has open, and Things offers no way
 * for a test to tell a scratch database from a real one. Use a Mac account or a restored throwaway
 * database that holds no real data, with Things open and Eido's Automation access to it granted:
 *
 *   EIDO_LIVE_THINGS=1 pnpm --filter @eido/gate exec vitest run src/internal/things/things-live.native.test.ts
 *
 * Every item the cases create has a title starting "Eido-Live-Test <run id>" and is deleted when
 * its case ends; a final sweep deletes any item carrying the run id that a failed case left behind.
 *
 * The evening and checklist cases read the new item back from Things' SQLite file, because Things'
 * AppleScript dictionary exposes neither This evening nor checklist items. That needs the `sqlite3`
 * command (it ships with macOS) and read access to the file; `EIDO_LIVE_THINGS_DB` names it when it
 * is not under the default `ThingsData-*` folder of the Things group container.
 */
import { existsSync, readdirSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "vitest"
import { createThingsReads } from "./things-adapter"
import { createThingsTransport } from "./things-writers"
import { THINGS_CONNECTOR } from "./things-routes"
import type { Intent } from "@eido/schemas"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const exec = promisify(execFile)
const hasThings =
  process.platform === "darwin" &&
  existsSync("/Applications/Things3.app") &&
  Boolean(process.env["EIDO_LIVE_THINGS"])

describe.skipIf(!hasThings)("Live Things 3 Verification (AC 10)", () => {
  test("creates a synthetic area, lists it via adapter, and cleans it up", async () => {
    const reads = createThingsReads()
    // 1. Create synthetic area via osascript
    const createScript = `tell application "Things3"
      set newArea to make new area with properties {name:"Test-Eido-Synthetic-Area"}
      return id of newArea
    end tell`
    const { stdout: areaIdRaw } = await exec("osascript", ["-e", createScript])
    const areaId = areaIdRaw.trim()
    expect(areaId).toBeTruthy()

    try {
      // 2. Query through Things reads adapter
      const { areas } = await reads.listAreas()
      const found = areas.find((a) => a.id === areaId)
      expect(found).toBeDefined()
      expect(found?.name).toBe("Test-Eido-Synthetic-Area")

      // 3. Create a todo (which lands in Inbox per AC 3)
      const { runThingsScript } = await import("./runner")
      const result = await runThingsScript("add-todo", [
        "Synthetic Verification To-Do",
        "Test notes",
        "today",
        "",
        "TestTag",
      ])
      const todoId = result.trim()
      expect(todoId).toBeTruthy()

      // 4. Move it to the synthetic area via update-todo
      await runThingsScript("update-todo", [
        todoId,
        "__EIDO_KEEP__",
        "__EIDO_KEEP__",
        "__EIDO_KEEP__",
        "__EIDO_KEEP__",
        "__EIDO_KEEP__",
        "__EIDO_KEEP__",
        "__EIDO_KEEP__",
        "Test-Eido-Synthetic-Area",
      ])

      // 5. Read todo back and verify area is set
      const item = await reads.getItem(todoId)
      expect(item).not.toBeNull()
      expect(item?.name).toBe("Synthetic Verification To-Do")
      expect(item?.area).toBe("Test-Eido-Synthetic-Area")

      // Clean up todo
      await exec("osascript", [
        "-e",
        `tell application "Things3" to delete to do id "${todoId}"`,
      ])
      // 6. In the Trash it still has its id and reads open, but it is not a to-do any more
      expect(await reads.getItem(todoId)).toBeNull()
    } finally {
      // Clean up synthetic area by name and id
      await exec("osascript", [
        "-e",
        `tell application "Things3"
            try
              delete area "Test-Eido-Synthetic-Area"
            end try
          end tell`,
      ])
    }
  }, 30000)
})

const THINGS_ID = /^[A-Za-z0-9]{21,22}$/
const RUN_ID = randomUUID().slice(0, 8)
const TITLE_PREFIX = `Eido-Live-Test ${RUN_ID}`

/** The Things SQLite file: the override, else the one `ThingsData-*` folder of the group container. */
function thingsDbPath(): string {
  const override = process.env["EIDO_LIVE_THINGS_DB"]
  if (override) return override
  const container = join(
    homedir(),
    "Library/Group Containers/JLMPQHK86H.com.culturedcode.ThingsMac"
  )
  const folder = readdirSync(container).find((name) =>
    name.startsWith("ThingsData-")
  )
  if (folder === undefined) {
    throw new Error(
      `no ThingsData-* folder in ${container}; set EIDO_LIVE_THINGS_DB to the main.sqlite file`
    )
  }
  return join(
    container,
    folder,
    "Things Database.thingsdatabase",
    "main.sqlite"
  )
}

/** Rows of a read-only query, one string per line, columns joined by "|". */
async function queryThingsDb(sql: string): Promise<string[]> {
  const { stdout } = await exec("sqlite3", [
    "-readonly",
    "-separator",
    "|",
    thingsDbPath(),
    sql,
  ])
  return stdout.split("\n").filter((line) => line.length > 0)
}

/**
 * Things writes its database a moment after AppleScript returns, so poll until the query returns
 * what is expected. The last rows seen are returned so the assertion names what was found.
 */
async function rowsEventually(
  sql: string,
  expected: readonly string[]
): Promise<string[]> {
  let rows: string[] = []
  for (let attempt = 0; attempt < 20; attempt += 1) {
    rows = await queryThingsDb(sql)
    if (JSON.stringify(rows) === JSON.stringify(expected)) return rows
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return rows
}

function checkedId(id: string): string {
  // The id goes into SQL and AppleScript text below; only a Things-shaped id may.
  if (!THINGS_ID.test(id)) throw new Error("not a Things id")
  return id
}

async function writeThroughGate(
  kind: Intent["kind"],
  args: Record<string, unknown>
): Promise<string> {
  const result = await createThingsTransport()({
    connector: THINGS_CONNECTOR,
    operation: kind,
    url: `things:${kind}`,
    method: "POST",
    body: JSON.stringify({ kind, args }),
    idempotencyKey: `live-${RUN_ID}-${kind}-${randomUUID()}`,
    intentKind: kind,
  })
  if (result.upstreamRef === null) throw new Error("the write returned no id")
  return checkedId(result.upstreamRef)
}

async function tellThings(body: string): Promise<string> {
  const { stdout } = await exec("osascript", [
    "-e",
    `tell application "Things3"\n${body}\nend tell`,
  ])
  return stdout.trim()
}

describe.skipIf(!hasThings)(
  "Live Things 3: This evening, checklist and Someday (#1006)",
  () => {
    const reads = createThingsReads()

    afterAll(async () => {
      // A case that failed between the write and its own cleanup leaves an item with this run's id.
      await tellThings(
        `try
          delete (every to do whose name contains "${TITLE_PREFIX}")
        end try
        try
          delete (every project whose name contains "${TITLE_PREFIX}")
        end try`
      )
    }, 30_000)

    test("a to-do for This evening lands in Today's evening bucket", async () => {
      const title = `${TITLE_PREFIX} evening to-do`
      const id = await writeThroughGate("things.add_todo", {
        title,
        when: "evening",
      })
      try {
        const item = await reads.getItem(id)
        expect(item?.name).toBe(title)
        // TMTask.type 0 is a to-do; startBucket 1 is This evening.
        expect(
          await rowsEventually(
            `select startBucket from TMTask where uuid = '${id}' and type = 0 and trashed = 0`,
            ["1"]
          )
        ).toEqual(["1"])
      } finally {
        await tellThings(`delete to do id "${id}"`)
      }
    }, 60_000)

    test("a to-do with a checklist keeps every item, in order", async () => {
      const title = `${TITLE_PREFIX} checklist to-do`
      const items = [
        "Eido-Live-Test item one",
        "Eido-Live-Test item, two",
        "Eido-Live-Test item three",
      ]
      const id = await writeThroughGate("things.add_todo", {
        title,
        checklist: items,
      })
      try {
        const item = await reads.getItem(id)
        expect(item?.name).toBe(title)
        expect(
          await rowsEventually(
            `select title from TMChecklistItem where task = '${id}' order by "index"`,
            items
          )
        ).toEqual(items)
      } finally {
        await tellThings(`delete to do id "${id}"`)
      }
    }, 60_000)

    test("a project for This evening lands in the evening bucket", async () => {
      const title = `${TITLE_PREFIX} evening project`
      const id = await writeThroughGate("things.add_project", {
        title,
        when: "evening",
      })
      try {
        const item = await reads.getItem(id)
        expect(item?.name).toBe(title)
        // TMTask.type 1 is a project.
        expect(
          await rowsEventually(
            `select startBucket from TMTask where uuid = '${id}' and type = 1 and trashed = 0`,
            ["1"]
          )
        ).toEqual(["1"])
      } finally {
        await tellThings(`delete project id "${id}"`)
      }
    }, 60_000)

    test("a Someday to-do is in the Someday list", async () => {
      const title = `${TITLE_PREFIX} someday to-do`
      const id = await writeThroughGate("things.add_todo", {
        title,
        when: "someday",
      })
      try {
        const item = await reads.getItem(id)
        expect(item?.name).toBe(title)
        expect(
          await tellThings(
            `return (count of (to dos of list "Someday" whose id is "${id}")) as string`
          )
        ).toBe("1")
      } finally {
        await tellThings(`delete to do id "${id}"`)
      }
    }, 60_000)
  }
)

describe.skipIf(!hasThings)(
  "Live Things 3: a new to-do in a project or an area (#1269)",
  () => {
    const reads = createThingsReads()

    afterAll(async () => {
      await tellThings(
        `try
          delete (every to do whose name contains "${TITLE_PREFIX}")
        end try
        try
          delete (every project whose name contains "${TITLE_PREFIX}")
        end try
        try
          delete (every area whose name contains "${TITLE_PREFIX}")
        end try`
      )
    }, 30_000)

    test("a to-do with a project id is created in that project", async () => {
      const projectTitle = `${TITLE_PREFIX} target project`
      const projectId = await writeThroughGate("things.add_project", {
        title: projectTitle,
      })
      const title = `${TITLE_PREFIX} to-do in a project`
      try {
        const id = await writeThroughGate("things.add_todo", {
          title,
          project: projectId,
        })
        const item = await reads.getItem(id)
        expect(item?.name).toBe(title)
        expect(item !== null && "project" in item ? item.project : null).toBe(
          projectTitle
        )
      } finally {
        await tellThings(`delete project id "${projectId}"`)
      }
    }, 60_000)

    test("a to-do for This evening with an area id is created in that area", async () => {
      const areaName = `${TITLE_PREFIX} target area`
      const areaId = checkedId(
        await tellThings(
          `return id of (make new area with properties {name:"${areaName}"})`
        )
      )
      const title = `${TITLE_PREFIX} evening to-do in an area`
      try {
        const id = await writeThroughGate("things.add_todo", {
          title,
          when: "evening",
          area: areaId,
        })
        const item = await reads.getItem(id)
        expect(item?.name).toBe(title)
        expect(item?.area).toBe(areaName)
      } finally {
        await tellThings(`delete area id "${areaId}"`)
      }
    }, 60_000)

    test("an unknown project id fails before any to-do is created", async () => {
      const title = `${TITLE_PREFIX} to-do in a missing project`
      await expect(
        writeThroughGate("things.add_todo", {
          title,
          project: "AAAAAAAAAAAAAAAAAAAAAA",
        })
      ).rejects.toThrow()
      expect(
        await tellThings(
          `return (count of (every to do whose name is "${title}")) as string`
        )
      ).toBe("0")
    }, 60_000)
  }
)
