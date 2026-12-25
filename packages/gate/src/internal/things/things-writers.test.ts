import { describe, expect, test } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { outcomeUnknown } from "../session-bridge/client"
import {
  THINGS_OUTCOME_UNKNOWN,
  THINGS_WRITERS,
  createThingsTransport,
  thingsAddUrl,
} from "./things-writers"
import { FIELD_SEPARATOR, THINGS_WRITE_SCRIPTS, SCRIPTS_DIR } from "./runner"
import { ITEM_ID, withoutReads, withState } from "./fake-things.test-support"
import { sample } from "../test-fixtures"
import { THINGS_CONNECTOR } from "./things-routes"
import type { ThingsScriptRunner } from "./runner"
import type { WriteRequest } from "../executor"
import type { Intent } from "@eido/schemas"

describe("the Things write script list", () => {
  test("is exactly the scripts the writers run, so no write's overflow is read as a clean failure", async () => {
    const ran = new Set<string>()
    const done = { status: "completed" } as const
    const runner = withState((script) => {
      ran.add(script)
      return Promise.resolve(ITEM_ID)
    }, done)
    const transport = createThingsTransport(runner)
    for (const writer of THINGS_WRITERS) {
      await transport({
        connector: THINGS_CONNECTOR,
        operation: writer.kind,
        url: `things:${writer.kind}`,
        method: "POST",
        body: JSON.stringify(sample(writer.kind)),
        idempotencyKey: `idem-${writer.kind}`,
        intentKind: writer.kind,
      })
    }
    // The one write that is no intent: an Undo's restore.
    await transport({
      connector: THINGS_CONNECTOR,
      operation: "complete_todo",
      url: "things:complete_todo",
      method: "POST",
      body: JSON.stringify({
        op: "things.restore",
        for: "things.complete_todo",
        id: ITEM_ID,
        // Without the four cells that move with the clock.
        expected: (await runner("read-item-state", [ITEM_ID]))
          .trimEnd()
          .split(FIELD_SEPARATOR)
          .slice(4)
          .join(FIELD_SEPARATOR),
        status: "open",
      }),
      idempotencyKey: "idem:undo",
      intentKind: "things.complete_todo",
    })
    expect([...ran].sort()).toEqual([...THINGS_WRITE_SCRIPTS].sort())
  })
})

describe("the idempotency key of a Things write (#911)", () => {
  test("every writer hands its request's key to the runner with its script", async () => {
    const keys = new Map<string, string | undefined>()
    const read = withState(() => Promise.reject(new Error("no write")))
    const transport = createThingsTransport((script, argv, options) => {
      keys.set(script, options?.idempotencyKey)
      return script === "read-item-state"
        ? read(script, argv)
        : Promise.resolve(ITEM_ID)
    })
    for (const writer of THINGS_WRITERS) {
      await transport({
        connector: THINGS_CONNECTOR,
        operation: writer.kind,
        url: `things:${writer.kind}`,
        method: "POST",
        body: JSON.stringify(sample(writer.kind)),
        idempotencyKey: `key-for-${writer.kind}`,
        intentKind: writer.kind,
      })
    }
    // The read carries none: the bridge must not journal what an item holds.
    expect(keys.get("read-item-state")).toBeUndefined()
    keys.delete("read-item-state")
    expect(Object.fromEntries(keys)).toEqual({
      "add-todo": "key-for-things.add_todo",
      "update-todo": "key-for-things.update_todo",
      "schedule-todo": "key-for-things.schedule_todo",
      "complete-todo": "key-for-things.complete_todo",
      "cancel-todo": "key-for-things.cancel_todo",
      "add-project": "key-for-things.add_project",
    })
  })
})

describe("Things executor writers and transport", () => {
  test("AC 3: add_todo has cancel_todo inverse; other writers have null inverse", () => {
    const addTodoWriter = THINGS_WRITERS.find(
      (w) => w.kind === "things.add_todo"
    )
    expect(addTodoWriter).toBeDefined()
    expect(
      addTodoWriter?.inverse(
        { kind: "things.add_todo", args: { title: "Buy milk" } },
        { id: "todo-abc" }
      )
    ).toEqual({
      kind: "things.cancel_todo",
      args: { id: "todo-abc" },
    })

    expect(
      addTodoWriter?.inverse(
        { kind: "things.add_todo", args: { title: "Buy milk" } },
        null
      )
    ).toBeNull()

    expect(
      addTodoWriter?.inverse(
        { kind: "things.add_todo", args: { title: "Buy milk" } },
        { notId: 123 }
      )
    ).toBeNull()

    const updateWriter = THINGS_WRITERS.find(
      (w) => w.kind === "things.update_todo"
    )
    expect(
      updateWriter?.inverse(
        { kind: "things.update_todo", args: { id: "todo-abc" } },
        { id: "todo-abc" }
      )
    ).toBeNull()
  })

  test("transport runs add-todo with correct arguments and returns id", async () => {
    const recordedCalls: { script: string; argv?: readonly string[] }[] = []
    const fakeRunner: ThingsScriptRunner = (script, argv) => {
      recordedCalls.push({ script, argv })
      return Promise.resolve("Hf7rPQ6kxxKx5Y2gqaUJr7")
    }

    const transport = createThingsTransport(withoutReads(fakeRunner))
    const intent: Intent = {
      kind: "things.add_todo",
      args: {
        title: "Test Task",
        notes: "Detailed description",
        when: "today",
        deadline: "2026-11-30",
        tags: ["Urgent", "Work"],
      },
    }

    const request: WriteRequest = {
      connector: THINGS_CONNECTOR,
      operation: "add_todo",
      url: "things:things.add_todo",
      method: "POST",
      body: JSON.stringify(intent),
      idempotencyKey: "idem-1",
      intentKind: "things.add_todo",
    }

    const result = await transport(request)
    expect(result).toEqual({
      upstreamRef: "Hf7rPQ6kxxKx5Y2gqaUJr7",
      result: { id: "Hf7rPQ6kxxKx5Y2gqaUJr7" },
    })
    expect(recordedCalls).toHaveLength(1)
    expect(recordedCalls[0]).toEqual({
      script: "add-todo",
      argv: [
        "Test Task",
        "Detailed description",
        "today",
        "2026-11-30",
        "Urgent,Work",
        "",
        "",
        "",
      ],
    })
  })

  describe("add_todo into a project or an area (#1269)", () => {
    const PROJECT_ID = "Pr0jectIdAbCdEfGhIjKlM"
    const AREA_ID = "Ar3aIdAbCdEfGhIjKlMnOp"

    async function addTodo(args: Record<string, unknown>) {
      const calls: (readonly string[] | undefined)[] = []
      const transport = createThingsTransport(
        withoutReads((_script, argv) => {
          calls.push(argv)
          return Promise.resolve("Hf7rPQ6kxxKx5Y2gqaUJr7")
        })
      )
      const outcome = await transport({
        connector: THINGS_CONNECTOR,
        operation: "add_todo",
        url: "things:add_todo",
        method: "POST",
        body: JSON.stringify({ kind: "things.add_todo", args }),
        idempotencyKey: "idem-place",
        intentKind: "things.add_todo",
      }).then(
        (value) => value,
        (caught: unknown) => caught
      )
      return { calls, outcome }
    }

    test.each([
      ["a project id", { project: PROJECT_ID }, PROJECT_ID, ""],
      ["an area id", { area: AREA_ID }, "", AREA_ID],
      ["neither", {}, "", ""],
    ])("passes %s as argv 7 and 8", async (_name, placement, project, area) => {
      const { calls, outcome } = await addTodo({
        title: "File the report",
        ...placement,
      })
      expect(outcome).toEqual({
        upstreamRef: "Hf7rPQ6kxxKx5Y2gqaUJr7",
        result: { id: "Hf7rPQ6kxxKx5Y2gqaUJr7" },
      })
      expect(calls).toEqual([
        ["File the report", "", "", "", "", "", project, area],
      ])
    })

    test("keeps the Things URL for This evening and still passes the project", async () => {
      const { calls } = await addTodo({
        title: "Pack",
        when: "evening",
        project: PROJECT_ID,
      })
      expect(calls).toEqual([
        [
          "Pack",
          "",
          "evening",
          "",
          "",
          "things:///add?title=Pack&when=evening",
          PROJECT_ID,
          "",
        ],
      ])
    })

    test("refuses a project and an area together before the script runs", async () => {
      const { calls, outcome } = await addTodo({
        title: "Both",
        project: PROJECT_ID,
        area: AREA_ID,
      })
      expect(outcome).toHaveProperty(
        "message",
        "a to-do goes in a project or an area, not both"
      )
      expect(outcomeUnknown(outcome)).toBe(false)
      expect(calls).toEqual([])
    })

    test("refuses an empty project id as an invalid intent", async () => {
      const { calls, outcome } = await addTodo({ title: "x", project: "" })
      expect(outcome).toHaveProperty(
        "message",
        expect.stringContaining("invalid intent")
      )
      expect(calls).toEqual([])
    })

    test("the undo of a to-do placed in a project is still cancel_todo", () => {
      const writer = THINGS_WRITERS.find((w) => w.kind === "things.add_todo")
      expect(
        writer?.inverse(
          {
            kind: "things.add_todo",
            args: { title: "x", project: PROJECT_ID },
          },
          { id: "Hf7rPQ6kxxKx5Y2gqaUJr7" }
        )
      ).toEqual({
        kind: "things.cancel_todo",
        args: { id: "Hf7rPQ6kxxKx5Y2gqaUJr7" },
      })
    })
  })

  test("transport runs update, schedule, complete, cancel, add_project", async () => {
    const recordedCalls: { script: string; argv?: readonly string[] }[] = []
    const fakeRunner: ThingsScriptRunner = (script, argv) => {
      recordedCalls.push({ script, argv })
      return Promise.resolve("Ab3dEf6HjKm9PqRs2TuVwX")
    }

    const transport = createThingsTransport(withState(fakeRunner))

    // Complete
    await transport({
      connector: THINGS_CONNECTOR,
      operation: "complete_todo",
      url: "things:things.complete_todo",
      method: "POST",
      body: JSON.stringify({
        kind: "things.complete_todo",
        args: { id: "item-id-789" },
      }),
      idempotencyKey: "idem-2",
      intentKind: "things.complete_todo",
    })
    expect(recordedCalls[0]).toEqual({
      script: "complete-todo",
      argv: ["item-id-789"],
    })

    // Cancel
    await transport({
      connector: THINGS_CONNECTOR,
      operation: "cancel_todo",
      url: "things:things.cancel_todo",
      method: "POST",
      body: JSON.stringify({
        kind: "things.cancel_todo",
        args: { id: "item-id-789" },
      }),
      idempotencyKey: "idem-3",
      intentKind: "things.cancel_todo",
    })
    expect(recordedCalls[1]).toEqual({
      script: "cancel-todo",
      argv: ["item-id-789"],
    })

    // Update
    await transport({
      connector: THINGS_CONNECTOR,
      operation: "update_todo",
      url: "things:things.update_todo",
      method: "POST",
      body: JSON.stringify({
        kind: "things.update_todo",
        args: {
          id: "item-id-789",
          title: "New Title",
          notes: "New Notes",
          when: "tomorrow",
          deadline: "2026-12-01",
          tags: ["Tag1"],
          list: "Inbox",
          project: "proj-1",
          area: "area-1",
        },
      }),
      idempotencyKey: "idem-4",
      intentKind: "things.update_todo",
    })
    expect(recordedCalls[2]).toEqual({
      script: "update-todo",
      argv: [
        "item-id-789",
        "New Title",
        "New Notes",
        "tomorrow",
        "2026-12-01",
        "Tag1",
        "Inbox",
        "proj-1",
        "area-1",
      ],
    })

    // Schedule
    await transport({
      connector: THINGS_CONNECTOR,
      operation: "schedule_todo",
      url: "things:things.schedule_todo",
      method: "POST",
      body: JSON.stringify({
        kind: "things.schedule_todo",
        args: { id: "item-id-789", when: "today" },
      }),
      idempotencyKey: "idem-5",
      intentKind: "things.schedule_todo",
    })
    expect(recordedCalls[3]).toEqual({
      script: "schedule-todo",
      argv: ["item-id-789", "today"],
    })

    // Add project
    await transport({
      connector: THINGS_CONNECTOR,
      operation: "add_project",
      url: "things:things.add_project",
      method: "POST",
      body: JSON.stringify({
        kind: "things.add_project",
        args: {
          title: "New Project",
          notes: "Notes",
          when: "today",
          deadline: "2026-12-31",
          tags: ["ProjTag"],
          area: "area-1",
        },
      }),
      idempotencyKey: "idem-6",
      intentKind: "things.add_project",
    })
    expect(recordedCalls[4]).toEqual({
      script: "add-project",
      argv: [
        "New Project",
        "Notes",
        "today",
        "2026-12-31",
        "ProjTag",
        "area-1",
        "",
      ],
    })
  })

  test("transport refuses unsupported connector or invalid intent", async () => {
    const transport = createThingsTransport(() => Promise.resolve(""))
    await expect(
      transport({
        connector: "other-connector",
        operation: "op",
        url: "url",
        method: "POST",
        body: "{}",
        idempotencyKey: "k",
        intentKind: "things.add_todo",
      })
    ).rejects.toThrow("unsupported connector")

    await expect(
      transport({
        connector: THINGS_CONNECTOR,
        operation: "op",
        url: "url",
        method: "POST",
        body: JSON.stringify({ kind: "things.add_todo", args: { title: 123 } }),
        idempotencyKey: "k",
        intentKind: "things.add_todo",
      })
    ).rejects.toThrow("invalid intent")
  })

  test("writer buildRequest and intentFromRequest roundtrip", async () => {
    const expectedUrls: Record<string, string> = {
      "things.add_todo": "things:add_todo",
      "things.update_todo": "things:update_todo",
      "things.schedule_todo": "things:schedule_todo",
      "things.complete_todo": "things:complete_todo",
      "things.cancel_todo": "things:cancel_todo",
      "things.add_project": "things:add_project",
    }
    for (const writer of THINGS_WRITERS) {
      const intent = {
        kind: writer.kind,
        args: { title: "Test", id: "id-1" },
      } as unknown as Intent
      const req = await writer.buildRequest(intent)
      expect(req.method).toBe("POST")
      expect(req.url).toBe(expectedUrls[writer.kind])
      expect(writer.channel).toBe("things")
      expect(req.body).toBe(intent)
      expect(writer.intentFromRequest(req)).toBe(intent)
    }
  })

  test.each([
    ["an empty output", "  "],
    ["a hyphenated word", "todo-abc"],
    ["a 23-character id", "Hf7rPQ6kxxKx5Y2gqaUJr7a"],
    ["a 20-character id", "Hf7rPQ6kxxKx5Y2gqaUJ"],
    ["an id with a path in it", "Hf7rPQ6kxxKx5Y2/../r7"],
    ["an id followed by text", "Hf7rPQ6kxxKx5Y2gqaUJr7 extra"],
    ["the marker followed by text", `${THINGS_OUTCOME_UNKNOWN} later`],
  ])(
    "transport refuses %s as an unknown outcome and returns no reference",
    async (_name, output) => {
      const transport = createThingsTransport(() => Promise.resolve(output))
      const error = await transport({
        connector: THINGS_CONNECTOR,
        operation: "add_todo",
        url: "things:things.add_todo",
        method: "POST",
        body: JSON.stringify(sample("things.add_todo")),
        idempotencyKey: "k",
        intentKind: "things.add_todo",
      }).then(
        (value) => value,
        (caught: unknown) => caught
      )
      expect(outcomeUnknown(error)).toBe(true)
      // The message is fixed text: it never repeats what came back from outside the gate.
      expect(error).toHaveProperty(
        "message",
        "Things returned an id that is not in the Things id format"
      )
    }
  )

  test.each([
    ["things.update_todo", { id: "Ab3dEf6HjKm9PqRs2TuVwX" }],
    ["things.schedule_todo", { id: "Ab3dEf6HjKm9PqRs2TuVwX", when: "today" }],
    ["things.complete_todo", { id: "Ab3dEf6HjKm9PqRs2TuVwX" }],
    ["things.cancel_todo", { id: "Ab3dEf6HjKm9PqRs2TuVwX" }],
    ["things.add_project", { title: "Garden" }],
  ] as const)(
    "%s: a script that prints something that is not an id is an unknown outcome",
    async (kind, args) => {
      const error = await createThingsTransport(() =>
        Promise.resolve("not an id")
      )({
        connector: THINGS_CONNECTOR,
        operation: kind,
        url: `things:${kind}`,
        method: "POST",
        body: JSON.stringify({ kind, args }),
        idempotencyKey: "k",
        intentKind: kind,
      }).then(
        () => undefined,
        (caught: unknown) => caught
      )
      expect(outcomeUnknown(error)).toBe(true)
    }
  )

  test("transport handles minimal update_todo and add_project args", async () => {
    const calls: { script: string; argv?: readonly string[] }[] = []
    const transport = createThingsTransport(
      withoutReads((script, argv) => {
        calls.push({ script, argv })
        return Promise.resolve("Zy8xWv5UtSr2QpNm4LkJhG")
      })
    )

    await transport({
      connector: THINGS_CONNECTOR,
      operation: "update_todo",
      url: "things:things.update_todo",
      method: "POST",
      body: JSON.stringify({
        kind: "things.update_todo",
        args: { id: "min-id" },
      }),
      idempotencyKey: "k1",
      intentKind: "things.update_todo",
    })
    expect(calls[0]?.argv).toEqual([
      "min-id",
      "__EIDO_KEEP__",
      "__EIDO_KEEP__",
      "__EIDO_KEEP__",
      "__EIDO_KEEP__",
      "__EIDO_KEEP__",
      "__EIDO_KEEP__",
      "__EIDO_KEEP__",
      "__EIDO_KEEP__",
    ])

    await transport({
      connector: THINGS_CONNECTOR,
      operation: "add_project",
      url: "things:things.add_project",
      method: "POST",
      body: JSON.stringify({
        kind: "things.add_project",
        args: { title: "Simple Project" },
      }),
      idempotencyKey: "k2",
      intentKind: "things.add_project",
    })
    expect(calls[1]?.argv).toEqual(["Simple Project", "", "", "", "", "", ""])
  })
})

describe("Things evening, someday and checklist", () => {
  function run(kind: Intent["kind"], args: Record<string, unknown>) {
    const calls: { script: string; argv: readonly string[] }[] = []
    const transport = createThingsTransport(
      withoutReads((script, argv = []) => {
        calls.push({ script, argv })
        return Promise.resolve("Hf7rPQ6kxxKx5Y2gqaUJr7")
      })
    )
    const result = transport({
      connector: THINGS_CONNECTOR,
      operation: kind,
      url: `things:${kind}`,
      method: "POST",
      body: JSON.stringify({ kind, args }),
      idempotencyKey: "k",
      intentKind: kind,
    })
    return { calls, result }
  }

  test("add_todo for this evening passes the Things add URL with when=evening", async () => {
    const { calls, result } = run("things.add_todo", {
      title: "Water the plants",
      notes: "Balcony too",
      when: "evening",
    })
    await result
    expect(calls).toEqual([
      {
        script: "add-todo",
        argv: [
          "Water the plants",
          "Balcony too",
          "evening",
          "",
          "",
          "things:///add?title=Water%20the%20plants&when=evening",
          "",
          "",
        ],
      },
    ])
  })

  test("add_todo checklist items are percent-encoded and joined by an encoded newline", async () => {
    const { calls, result } = run("things.add_todo", {
      title: "Pack & go",
      checklist: ["passport", "chargers, cables", "a=b&c=d"],
    })
    await result
    expect(calls[0]?.argv[5]).toBe(
      "things:///add?title=Pack%20%26%20go&checklist-items=passport%0Achargers%2C%20cables%0Aa%3Db%26c%3Dd"
    )
    expect(calls[0]?.argv[2]).toBe("")
  })

  test("a newline inside one checklist item does not split it into two items", () => {
    expect(
      thingsAddUrl("add", {
        title: "T",
        evening: false,
        checklist: ["first\nsecond", "third"],
      })
    ).toBe("things:///add?title=T&checklist-items=first%20second%0Athird")
  })

  test("a title that tries to add URL parameters stays inside the title value", () => {
    expect(
      thingsAddUrl("add", {
        title: "x&when=today&auth-token=abc#frag",
        evening: true,
      })
    ).toBe(
      "things:///add?title=x%26when%3Dtoday%26auth-token%3Dabc%23frag&when=evening"
    )
  })

  test("add_todo with a checklist and a deadline passes both the URL and the deadline", async () => {
    const { calls, result } = run("things.add_todo", {
      title: "Trip",
      deadline: "2026-12-31",
      checklist: ["tickets"],
    })
    await result
    expect(calls[0]?.argv).toEqual([
      "Trip",
      "",
      "",
      "2026-12-31",
      "",
      "things:///add?title=Trip&checklist-items=tickets",
      "",
      "",
    ])
  })

  test("add_todo without evening or checklist passes an empty URL, so the script uses AppleScript make", async () => {
    const { calls, result } = run("things.add_todo", {
      title: "Plain",
      when: "someday",
    })
    await result
    expect(calls[0]?.argv).toEqual(["Plain", "", "someday", "", "", "", "", ""])
  })

  test.each([{}, { when: "evening" }, { checklist: ["a"] }, { title: " " }])(
    "add_todo with no words, %j, is refused before anything runs",
    async (args) => {
      const { calls, result } = run("things.add_todo", args)
      await expect(result).rejects.toMatchObject({ code: "invalid_request" })
      expect(calls).toEqual([])
    }
  )

  test.each([
    [{ text: "Water the plants" }, "Water the plants", ""],
    [
      { text: "Pack\n\ntent\nstove", notes: "By Friday" },
      "Pack",
      "tent\nstove\n\nBy Friday",
    ],
    [
      { title: "Pack", text: "tent and stove", notes: "By Friday" },
      "Pack",
      "tent and stove\n\nBy Friday",
    ],
  ])("add_todo with %j keeps every word of it", async (args, title, notes) => {
    const { calls, result } = run("things.add_todo", args)
    await result
    expect(calls[0]?.argv?.slice(0, 2)).toEqual([title, notes])
  })

  test("add_todo for this evening opens Things with its free text as the title", async () => {
    const { calls, result } = run("things.add_todo", {
      text: "Water the plants",
      when: "evening",
    })
    await result
    expect(calls[0]?.argv?.[5]).toBe(
      "things:///add?title=Water%20the%20plants&when=evening"
    )
  })

  test("add_project for this evening passes the add-project URL; someday passes an empty URL", async () => {
    const evening = run("things.add_project", {
      title: "Garden",
      when: "evening",
      area: "Home",
    })
    await evening.result
    expect(evening.calls[0]?.argv).toEqual([
      "Garden",
      "",
      "evening",
      "",
      "",
      "Home",
      "things:///add-project?title=Garden&when=evening",
    ])

    const someday = run("things.add_project", {
      title: "Garden",
      when: "someday",
    })
    await someday.result
    expect(someday.calls[0]?.argv).toEqual([
      "Garden",
      "",
      "someday",
      "",
      "",
      "",
      "",
    ])
  })

  test("update_todo and schedule_todo pass someday through", async () => {
    const update = run("things.update_todo", { id: "t1", when: "someday" })
    await update.result
    expect(update.calls[0]?.argv[3]).toBe("someday")

    const schedule = run("things.schedule_todo", { id: "t1", when: "someday" })
    await schedule.result
    expect(schedule.calls[0]).toEqual({
      script: "schedule-todo",
      argv: ["t1", "someday"],
    })
  })

  test("evening on an existing to-do fails the intent schema and never reaches the script", async () => {
    const update = run("things.update_todo", { id: "t1", when: "evening" })
    await expect(update.result).rejects.toThrow("invalid intent")
    expect(update.calls).toEqual([])

    const schedule = run("things.schedule_todo", { id: "t1", when: "evening" })
    await expect(schedule.result).rejects.toThrow("invalid intent")
    expect(schedule.calls).toEqual([])
  })
})

describe("Things creation after the URL was opened", () => {
  const send = (
    kind: Intent["kind"],
    args: Record<string, unknown>,
    out: string
  ) =>
    createThingsTransport(() => Promise.resolve(out))({
      connector: THINGS_CONNECTOR,
      operation: kind,
      url: `things:${kind}`,
      method: "POST",
      body: JSON.stringify({ kind, args }),
      idempotencyKey: "k",
      intentKind: kind,
    })

  test.each([
    ["things.add_todo", { title: "Water the plants", when: "evening" }],
    ["things.add_project", { title: "Garden", when: "evening" }],
  ] as const)(
    "%s: the script's marker is an unknown outcome",
    async (kind, args) => {
      const error = await send(kind, args, `${THINGS_OUTCOME_UNKNOWN}\n`).then(
        () => undefined,
        (caught: unknown) => caught
      )
      expect(outcomeUnknown(error)).toBe(true)
    }
  )

  test("a valid id is the reference and the result", async () => {
    await expect(
      send(
        "things.add_todo",
        { title: "Water", when: "evening" },
        "Hf7rPQ6kxxKx5Y2gqaUJr7\n"
      )
    ).resolves.toEqual({
      upstreamRef: "Hf7rPQ6kxxKx5Y2gqaUJr7",
      result: { id: "Hf7rPQ6kxxKx5Y2gqaUJr7" },
    })
  })

  test.each(["add-todo", "add-project"])(
    "%s.applescript prints the marker the gate reads, once the URL is opened",
    (script) => {
      const source = readFileSync(
        join(SCRIPTS_DIR, `${script}.applescript`),
        "utf8"
      )
      expect(source).toContain(`return "${THINGS_OUTCOME_UNKNOWN}"`)
      // The flag is set right before `open location` and read in the error handler, so a failure
      // before the open is still raised as an error.
      expect(source.indexOf("set opened to true")).toBeLessThan(
        source.indexOf("open location")
      )
      expect(source).toContain("if opened then return")
      expect(source).toMatch(/error errMsg number errNum/)
    }
  )
})
