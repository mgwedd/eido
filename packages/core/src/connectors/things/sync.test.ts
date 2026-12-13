import { describe, expect, test } from "vitest"
import type { ThingsClient } from "@eido/gate"
import type { GateThingsTodoItem } from "@eido/schemas"
import { openDataDb } from "../../ledger/db"
import { listOpenTodos } from "../../context/todos"
import { listObligations } from "../../ledger/store"
import { syncThingsTodos, THINGS_CONNECTOR, THINGS_MIME } from "./sync"
import type { IngestEntities } from "../ingest-entity"
import { EntityRequiredError } from "../ingest-entity"

describe("Things sync", () => {
  function setupTestDb() {
    const db = openDataDb(":memory:")
    // Insert an entity for testing
    db.prepare(
      `INSERT INTO entities (id, kind, name, tag, created_at)
       VALUES ('entity-work', 'company', 'Work Entity', 'work', datetime('now')),
              ('entity-default', 'personal', 'Default Entity', 'default', datetime('now'))`
    ).run()
    return db
  }

  const sampleTodo: GateThingsTodoItem = {
    id: "todo-abc-123",
    name: "File tax return",
    status: "open",
    notes: "Review W-2 and deductions",
    tags: ["Finance", "Taxes"],
    area: "FinanceArea",
    project: null,
    dueDate: "2026-04-15",
    activationDate: "2026-04-01",
    modificationDate: "2026-04-01T10:00:00Z",
    creationDate: "2026-04-01T09:00:00Z",
  }

  test("AC 9: ingests to-dos with deep link and entity; deadline creates obligation", async () => {
    const db = setupTestDb()
    const client: ThingsClient = {
      listTodos: () => Promise.resolve([sampleTodo]),
      getItem: () => Promise.resolve(sampleTodo),
      listByDeadline: () => Promise.resolve([sampleTodo]),
      listProjects: () => Promise.resolve([]),
      listAreas: () => Promise.resolve([]),
      listTags: () => Promise.resolve([]),
    }

    const entities: IngestEntities = {
      entityForAccount: (_conn, area) => {
        if (area === "FinanceArea") {
          return Promise.resolve({
            id: "entity-work",
            kind: "company",
            name: "Work Entity",
            tag: "work",
            createdAt: "2026-01-01T00:00:00Z",
          })
        }
        return Promise.resolve(null)
      },
      getDefaultEntityId: () => Promise.resolve("entity-default"),
    }

    const result = await syncThingsTodos({
      db,
      client,
      entities,
    })

    expect(result).toEqual({
      itemsFetched: 1,
      itemsIngested: 1,
      obligationsCreated: 1,
    })

    // Verify document was stored with correct sourceRef and entity
    const docRow = db
      .prepare(
        "SELECT sha256, source, source_ref, mime, entity_id FROM documents WHERE source = ?"
      )
      .get(THINGS_CONNECTOR) as {
      sha256: string
      source: string
      source_ref: string
      mime: string
      entity_id: string
    }

    expect(docRow).toBeDefined()
    expect(docRow.source_ref).toBe("things:///show?id=todo-abc-123")
    expect(docRow.mime).toBe(THINGS_MIME)
    expect(docRow.entity_id).toBe("entity-work")

    // Verify obligation was created linked to this document
    const obligations = listObligations(db, { entityId: "entity-work" })
    expect(obligations).toHaveLength(1)
    expect(obligations[0]).toMatchObject({
      docId: docRow.sha256,
      entity: { id: "entity-work" },
      action: "File tax return",
      dueAt: "2026-04-15",
      status: "open",
      party: "FinanceArea",
    })
  })

  describe("lists", () => {
    const entities: IngestEntities = {
      entityForAccount: () => Promise.resolve(null),
      getDefaultEntityId: () => Promise.resolve("entity-default"),
    }
    const inboxTodo: GateThingsTodoItem = {
      ...sampleTodo,
      id: "todo-inbox-1",
      name: "Call the dentist",
      dueDate: null,
    }
    const clientForLists = (
      byList: Partial<Record<string, GateThingsTodoItem[]>>,
      asked: string[] = []
    ): ThingsClient => ({
      listTodos: (list) => {
        asked.push(list)
        const items = byList[list]
        return items
          ? Promise.resolve(items)
          : Promise.reject(new Error(`no list ${list}`))
      },
      getItem: () => Promise.resolve(sampleTodo),
      listByDeadline: () => Promise.resolve([]),
      listProjects: () => Promise.resolve([]),
      listAreas: () => Promise.resolve([]),
      listTags: () => Promise.resolve([]),
    })
    const allLists = {
      Inbox: [inboxTodo],
      Today: [sampleTodo],
      Anytime: [sampleTodo],
      Upcoming: [],
      Someday: [],
    }

    test("reads each named list, never the empty name the gate rejects", async () => {
      const asked: string[] = []
      await syncThingsTodos({
        db: setupTestDb(),
        client: clientForLists(allLists, asked),
        entities,
      })
      expect(asked).toEqual([
        "Inbox",
        "Today",
        "Anytime",
        "Upcoming",
        "Someday",
      ])
    })

    test("a to-do that is in two lists is fetched and ingested once", async () => {
      const result = await syncThingsTodos({
        db: setupTestDb(),
        client: clientForLists(allLists),
        entities,
      })
      expect(result).toMatchObject({ itemsFetched: 2, itemsIngested: 2 })
    })

    test("a list that fails fails the run and ingests nothing", async () => {
      const db = setupTestDb()
      await expect(
        syncThingsTodos({
          db,
          client: clientForLists({ ...allLists, Someday: undefined }),
          entities,
        })
      ).rejects.toThrow("no list Someday")
      expect(db.prepare("SELECT count(*) AS n FROM documents").get()).toEqual({
        n: 0,
      })
    })
  })

  test("diffs on item id + modification date: second run with no changes ingests 0", async () => {
    const db = setupTestDb()
    const client: ThingsClient = {
      listTodos: () => Promise.resolve([sampleTodo]),
      getItem: () => Promise.resolve(sampleTodo),
      listByDeadline: () => Promise.resolve([sampleTodo]),
      listProjects: () => Promise.resolve([]),
      listAreas: () => Promise.resolve([]),
      listTags: () => Promise.resolve([]),
    }
    const entities: IngestEntities = {
      entityForAccount: () => Promise.resolve(null),
      getDefaultEntityId: () => Promise.resolve("entity-default"),
    }

    const first = await syncThingsTodos({ db, client, entities })
    expect(first.itemsIngested).toBe(1)

    // Re-run with identical item
    const second = await syncThingsTodos({ db, client, entities })
    expect(second.itemsFetched).toBe(1)
    expect(second.itemsIngested).toBe(0)
    expect(second.obligationsCreated).toBe(0)

    // Modify item's modification date
    const updatedTodo: GateThingsTodoItem = {
      ...sampleTodo,
      modificationDate: "2026-04-02T12:00:00Z",
      status: "completed",
    }
    const modifiedClient: ThingsClient = {
      ...client,
      listTodos: () => Promise.resolve([updatedTodo]),
    }

    const third = await syncThingsTodos({
      db,
      client: modifiedClient,
      entities,
    })
    expect(third.itemsIngested).toBe(1)
    // The completion closes the obligation the first version opened; it adds none.
    expect(third.obligationsCreated).toBe(0)
    const obligations = listObligations(db, { entityId: "entity-default" })
    expect(obligations.map((o) => o.status)).toEqual(["done"])
  })

  test("to-do without deadline does not create obligation", async () => {
    const db = setupTestDb()
    const noDeadlineTodo: GateThingsTodoItem = {
      ...sampleTodo,
      id: "no-deadline",
      dueDate: null,
    }
    const client: ThingsClient = {
      listTodos: () => Promise.resolve([noDeadlineTodo]),
      getItem: () => Promise.resolve(noDeadlineTodo),
      listByDeadline: () => Promise.resolve([]),
      listProjects: () => Promise.resolve([]),
      listAreas: () => Promise.resolve([]),
      listTags: () => Promise.resolve([]),
    }
    const entities: IngestEntities = {
      entityForAccount: () => Promise.resolve(null),
      getDefaultEntityId: () => Promise.resolve("entity-default"),
    }

    const res = await syncThingsTodos({ db, client, entities })
    expect(res.itemsIngested).toBe(1)
    expect(res.obligationsCreated).toBe(0)

    const obligations = listObligations(db)
    expect(obligations).toHaveLength(0)
  })

  test("throws EntityRequiredError when area has no entity and default entity is null", async () => {
    const db = setupTestDb()
    const client: ThingsClient = {
      listTodos: () => Promise.resolve([sampleTodo]),
      getItem: () => Promise.resolve(sampleTodo),
      listByDeadline: () => Promise.resolve([]),
      listProjects: () => Promise.resolve([]),
      listAreas: () => Promise.resolve([]),
      listTags: () => Promise.resolve([]),
    }
    const entities: IngestEntities = {
      entityForAccount: () => Promise.resolve(null),
      getDefaultEntityId: () => Promise.resolve(null),
    }

    await expect(syncThingsTodos({ db, client, entities })).rejects.toThrow(
      EntityRequiredError
    )
  })

  test("handles corrupted cursor JSON safely", async () => {
    const db = setupTestDb()
    db.prepare(
      `INSERT INTO cursors (connector, stream, cursor, updated_at)
       VALUES ('things', 'todos', 'not-valid-json', datetime('now'))`
    ).run()

    const client: ThingsClient = {
      listTodos: () => Promise.resolve([sampleTodo]),
      getItem: () => Promise.resolve(sampleTodo),
      listByDeadline: () => Promise.resolve([]),
      listProjects: () => Promise.resolve([]),
      listAreas: () => Promise.resolve([]),
      listTags: () => Promise.resolve([]),
    }
    const entities: IngestEntities = {
      entityForAccount: () => Promise.resolve(null),
      getDefaultEntityId: () => Promise.resolve("entity-default"),
    }

    const result = await syncThingsTodos({ db, client, entities })
    expect(result.itemsIngested).toBe(1)
  })

  test("handles item with empty notes, null dates, null area, canceled status, and empty name", async () => {
    const db = setupTestDb()
    const minimalTodo: GateThingsTodoItem = {
      id: "todo-minimal",
      name: "",
      status: "canceled",
      notes: "",
      tags: [],
      area: null,
      project: null,
      dueDate: "2026-05-01",
      activationDate: null,
      modificationDate: null,
      creationDate: null,
    }

    const client: ThingsClient = {
      listTodos: () => Promise.resolve([minimalTodo]),
      getItem: () => Promise.resolve(minimalTodo),
      listByDeadline: () => Promise.resolve([]),
      listProjects: () => Promise.resolve([]),
      listAreas: () => Promise.resolve([]),
      listTags: () => Promise.resolve([]),
    }
    const entities: IngestEntities = {
      entityForAccount: () => Promise.resolve(null),
      getDefaultEntityId: () => Promise.resolve("entity-default"),
    }

    const res = await syncThingsTodos({ db, client, entities })
    expect(res.itemsIngested).toBe(1)
    expect(res.obligationsCreated).toBe(1)

    const obligations = listObligations(db, { entityId: "entity-default" })
    expect(obligations[0]).toMatchObject({
      action: "Things to-do",
      status: "dismissed",
      party: null,
    })
  })

  describe("open to-do facts (#744)", () => {
    const entities: IngestEntities = {
      entityForAccount: () => Promise.resolve(null),
      getDefaultEntityId: () => Promise.resolve("entity-default"),
    }
    const clientFor = (item: GateThingsTodoItem): ThingsClient => ({
      listTodos: () => Promise.resolve([item]),
      getItem: () => Promise.resolve(item),
      listByDeadline: () => Promise.resolve([]),
      listProjects: () => Promise.resolve([]),
      listAreas: () => Promise.resolve([]),
      listTags: () => Promise.resolve([]),
    })

    test("a synced open to-do is listed with its id and due date; once completed it is not", async () => {
      const db = setupTestDb()
      await syncThingsTodos({ db, client: clientFor(sampleTodo), entities })
      expect(listOpenTodos(db, "file the tax return").todos).toEqual([
        {
          id: "todo-abc-123",
          title: "File tax return",
          status: "open",
          due: "2026-04-15",
        },
      ])
      await syncThingsTodos({
        db,
        client: clientFor({
          ...sampleTodo,
          status: "completed",
          modificationDate: "2026-04-02T12:00:00Z",
        }),
        entities,
      })
      expect(listOpenTodos(db, "file the tax return").todos).toEqual([])
    })

    test("a to-do indexed before the facts table existed gets its facts on the next sync", async () => {
      const db = setupTestDb()
      const client = clientFor(sampleTodo)
      await syncThingsTodos({ db, client, entities })
      db.exec("DROP TRIGGER things_todo_facts_no_delete")
      db.exec("DELETE FROM things_todo_facts")
      expect(listOpenTodos(db, "tax return").todos).toEqual([])
      const again = await syncThingsTodos({ db, client, entities })
      expect(again.itemsIngested).toBe(0)
      expect(listOpenTodos(db, "tax return").todos).toHaveLength(1)
    })
  })

  describe("a changed to-do keeps one open obligation (#963)", () => {
    const entities: IngestEntities = {
      entityForAccount: () => Promise.resolve(null),
      getDefaultEntityId: () => Promise.resolve("entity-default"),
    }
    const clientFor = (item: GateThingsTodoItem): ThingsClient => ({
      listTodos: () => Promise.resolve([item]),
      getItem: () => Promise.resolve(item),
      listByDeadline: () => Promise.resolve([]),
      listProjects: () => Promise.resolve([]),
      listAreas: () => Promise.resolve([]),
      listTags: () => Promise.resolve([]),
    })
    const sync = (
      db: ReturnType<typeof setupTestDb>,
      item: GateThingsTodoItem
    ) => syncThingsTodos({ db, client: clientFor(item), entities })
    const summary = (db: ReturnType<typeof setupTestDb>) =>
      listObligations(db).map((o) => ({
        action: o.action,
        dueAt: o.dueAt,
        status: o.status,
      }))

    test("an edit leaves the edited version open and dismisses the earlier one", async () => {
      const db = setupTestDb()
      await sync(db, sampleTodo)
      await sync(db, {
        ...sampleTodo,
        name: "File tax return early",
        dueDate: "2026-04-10",
        modificationDate: "2026-04-02T08:00:00Z",
      })
      expect(summary(db)).toEqual([
        {
          action: "File tax return early",
          dueAt: "2026-04-10",
          status: "open",
        },
        { action: "File tax return", dueAt: "2026-04-15", status: "dismissed" },
      ])
    })

    test("a second edit leaves one open obligation, not two", async () => {
      const db = setupTestDb()
      await sync(db, sampleTodo)
      await sync(db, {
        ...sampleTodo,
        dueDate: "2026-04-16",
        modificationDate: "2026-04-02T08:00:00Z",
      })
      await sync(db, {
        ...sampleTodo,
        dueDate: "2026-04-17",
        modificationDate: "2026-04-03T08:00:00Z",
      })
      expect(
        listObligations(db, { status: "open" }).map((o) => o.dueAt)
      ).toEqual(["2026-04-17"])
    })

    test("completing a to-do closes its obligation as done and adds none", async () => {
      const db = setupTestDb()
      await sync(db, sampleTodo)
      const result = await sync(db, {
        ...sampleTodo,
        status: "completed",
        modificationDate: "2026-04-02T12:00:00Z",
      })
      expect(result.obligationsCreated).toBe(0)
      expect(summary(db)).toEqual([
        { action: "File tax return", dueAt: "2026-04-15", status: "done" },
      ])
    })

    test("canceling a to-do dismisses its obligation", async () => {
      const db = setupTestDb()
      await sync(db, sampleTodo)
      await sync(db, {
        ...sampleTodo,
        status: "canceled",
        modificationDate: "2026-04-02T12:00:00Z",
      })
      expect(summary(db).map((o) => o.status)).toEqual(["dismissed"])
    })

    test("removing the due date closes the obligation and opens none", async () => {
      const db = setupTestDb()
      await sync(db, sampleTodo)
      await sync(db, {
        ...sampleTodo,
        dueDate: null,
        modificationDate: "2026-04-02T12:00:00Z",
      })
      expect(listObligations(db, { status: "open" })).toEqual([])
      expect(summary(db)).toHaveLength(1)
    })

    test("reopening a completed to-do opens one obligation again", async () => {
      const db = setupTestDb()
      await sync(db, sampleTodo)
      await sync(db, {
        ...sampleTodo,
        status: "completed",
        modificationDate: "2026-04-02T12:00:00Z",
      })
      await sync(db, {
        ...sampleTodo,
        modificationDate: "2026-04-03T12:00:00Z",
      })
      expect(summary(db).map((o) => o.status)).toEqual(["done", "open"])
    })

    test("an edit does not touch another to-do's obligation", async () => {
      const db = setupTestDb()
      const other: GateThingsTodoItem = {
        ...sampleTodo,
        id: "todo-other",
        name: "Renew passport",
      }
      await syncThingsTodos({
        db,
        client: {
          ...clientFor(sampleTodo),
          listTodos: () => Promise.resolve([sampleTodo, other]),
        },
        entities,
      })
      await sync(db, {
        ...sampleTodo,
        status: "completed",
        modificationDate: "2026-04-02T12:00:00Z",
      })
      expect(
        listObligations(db, { status: "open" }).map((o) => o.action)
      ).toEqual(["Renew passport"])
    })

    test("a to-do the user already dismissed stays dismissed when it completes", async () => {
      const db = setupTestDb()
      await sync(db, sampleTodo)
      db.prepare("UPDATE obligations SET status = 'dismissed'").run()
      await sync(db, {
        ...sampleTodo,
        status: "completed",
        modificationDate: "2026-04-02T12:00:00Z",
      })
      expect(summary(db).map((o) => o.status)).toEqual(["dismissed"])
    })
  })
})
