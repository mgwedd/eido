import { ASSISTANT_SURFACES } from "@eido/schemas"
import type { AssistantSurface } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { accessState } from "../access/layers"
import { intentStatus, pendingIntents, transition } from "../intents"
import {
  auditRows,
  MAIL_OPS,
  manifest,
  setup,
  signedAccess,
  THINGS_OPS,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { EMAIL_PER_HOUR } from "./email"
import { GROUP_BEGIN_MS, GROUP_MOST } from "./group"
import { CALL_LIMIT, CALL_WINDOW_MS, createAssistantServer } from "./mcp"
import { contextOf, openRules } from "./rules.test-support"
import { offeredTools, RUN_WAIT_MS } from "./tools"
import type { AssistantContext } from "./types"

// `propose_group` through the server a client talks to: the point of a group is that each of its
// calls is held to exactly what a call by itself is held to.

const START = Date.parse("2026-12-21T10:00:00.000Z")

let current: Setup | undefined
beforeEach(() => {
  // Building an email needs the event loop itself, so only the clock is a fake.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  vi.setSystemTime(START)
})
afterEach(() => {
  vi.useRealTimers()
  current?.cleanup()
  current = undefined
})

type Made = {
  s: Setup
  extra: Partial<AssistantContext>
  call: (name: string, args: unknown) => Promise<Record<string, unknown>>
  /** Refuses the context, as a gate whose signed settings cannot be checked does. */
  lock: (locked: boolean) => void
}

function made(
  act: 1 | 2 = 1,
  surfaces: readonly AssistantSurface[] = ASSISTANT_SURFACES
): Made {
  current = setup([manifest("things", THINGS_OPS), manifest("gmail", MAIL_OPS)])
  const s = current
  openRules(s.db, act)
  const extra: Partial<AssistantContext> = {}
  let locked = false
  const server = createAssistantServer({
    offers: () =>
      offeredTools(s.db, surfaces, {
        party: "claude",
        access: () => accessState(s.db),
      }),
    context: () => {
      if (locked) throw new Error("synthetic denial")
      return contextOf(s, extra)
    },
  })
  return {
    s,
    extra,
    lock: (value) => {
      locked = value
    },
    call: async (name, args) => {
      const reply = await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      })
      return { ...reply }
    },
  }
}

const todo = (title: string, key: string, more: object = {}) => ({
  tool: "propose_things_todo",
  arguments: { title, ...more },
  request_key: key,
})
const email = (to: string, key: string) => ({
  tool: "propose_email",
  arguments: { to: [to], subject: "Hello", body: `Hello ${to}` },
  request_key: key,
})
const todos = (count: number, prefix: string) =>
  Array.from({ length: count }, (_, i) =>
    todo(`${prefix} ${String(i)}`, `${prefix}-key-${String(i)}`)
  )

type Result = {
  request_key: string
  ok: boolean
  message?: string
  proposalId?: string
  state?: string
  repeated?: boolean
  next?: string
}

/** The results of a group that was taken; throws on one that was refused whole. */
async function group(m: Made, proposals: unknown): Promise<Result[]> {
  const { result } = await m.call("propose_group", { proposals })
  const { structuredContent } = result as {
    structuredContent?: { results: Result[] }
  }
  if (structuredContent === undefined) throw new Error(JSON.stringify(result))
  return structuredContent.results
}

/** What a group, or a single call, that was refused says. */
async function refusal(
  m: Made,
  args: unknown,
  name = "propose_group"
): Promise<string> {
  const { result } = await m.call(name, args)
  const { isError, content } = result as {
    isError?: boolean
    content: { text: string }[]
  }
  if (isError !== true) throw new Error("it was taken")
  return content[0]?.text ?? ""
}

/** Lets the event loop turn until this holds, with the clock where it is. */
async function until(holds: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !holds(); i += 1)
    await new Promise((resolve) => setImmediate(resolve))
  expect(holds()).toBe(true)
}

const waiting = (m: Made) => pendingIntents(m.s.db).length
const calls = (m: Made) =>
  auditRows(m.s.db)
    .filter((row) => row.action.startsWith("assistant.tool_call."))
    .map((row) => [row.action, row.target])

describe("propose_group", { timeout: 30_000 }, () => {
  it("makes each proposal by itself: a refused one stops none of the others", async () => {
    const m = made()
    const results = await group(m, [
      todo("Buy stamps", "key-stamps"),
      todo("Book flights", "key-flights", { when: "soon" }),
      { ...todo("", "key-missing"), tool: "propose_things_complete" },
      todo("Fix the fence", "key-fence"),
    ])
    expect(results).toMatchObject([
      { request_key: "key-stamps", ok: true, state: "pending" },
      {
        request_key: "key-flights",
        ok: false,
        message: "when must be today, tomorrow, someday or YYYY-MM-DD",
      },
      {
        request_key: "key-missing",
        ok: false,
        message: "unexpected argument title",
      },
      { request_key: "key-fence", ok: true, state: "pending" },
    ])
    expect(new Set(results.map((r) => r.proposalId)).size).toBe(3)
    expect(waiting(m)).toBe(2)
    // One row for each, as for a call by itself, and none for the group.
    expect(calls(m)).toEqual([
      ["assistant.tool_call.ok", "propose_things_todo"],
      ["assistant.tool_call.invalid_arguments", "propose_things_todo"],
      ["assistant.tool_call.invalid_arguments", "propose_things_complete"],
      ["assistant.tool_call.ok", "propose_things_todo"],
    ])
  })

  it("answers a group sent again with the same proposals and makes none", async () => {
    const m = made()
    const sent = [todo("Buy stamps", "key-stamps"), todo("Call", "key-call-1")]
    const first = await group(m, sent)
    const again = await group(m, sent)
    expect(again.map((r) => r.proposalId)).toEqual(
      first.map((r) => r.proposalId)
    )
    expect(again.map((r) => r.repeated)).toEqual([true, true])
    expect(waiting(m)).toBe(2)
  })

  it("knows a key that a single call used, for the same change only", async () => {
    const m = made()
    const { request_key, arguments: args } = todo("Buy stamps", "key-stamps")
    await m.call("propose_things_todo", { ...args, request_key })
    const results = await group(m, [
      todo("Buy stamps", "key-stamps"),
      todo("Call the plumber", "key-plumber"),
    ])
    expect(results).toMatchObject([{ ok: true, repeated: true }, { ok: true }])
    const other = await group(m, [todo("Buy bread", "key-stamps")])
    expect(other[0]).toMatchObject({ ok: false })
    expect(other[0]?.message).toContain("already names a different proposal")
    expect(waiting(m)).toBe(2)
  })

  it.each([
    [
      "the same key twice",
      [todo("Buy stamps", "key-same"), todo("Buy bread", "key-same")],
      "two proposals have the same request_key",
    ],
    ["more than ten", todos(GROUP_MOST + 1, "many"), "a list of 1 to 10"],
    ["none", [], "a list of 1 to 10"],
    ["no list", { 0: todo("Buy stamps", "key-stamps") }, "a list of 1 to 10"],
    [
      "an entry that is no object",
      ["propose_things_todo"],
      "must be an object",
    ],
    [
      "an entry without a key",
      [{ tool: "propose_things_todo", arguments: { title: "Buy stamps" } }],
      "request_key is required",
    ],
    ["a key too short to be one", [todo("Buy stamps", "k")], "request_key"],
    [
      "a key among the arguments",
      [todo("Buy stamps", "key-outer", { request_key: "key-inner" })],
      "beside arguments",
    ],
    [
      "arguments that are no object",
      [{ ...todo("Buy stamps", "key-stamps"), arguments: "title" }],
      "arguments must be an object",
    ],
    [
      "a field nobody asked for",
      [{ ...todo("Buy stamps", "key-stamps"), approve: true }],
      "unexpected argument approve",
    ],
    [
      "more than 64 KiB",
      todos(4, "long").map((entry) => ({
        ...entry,
        arguments: { title: "Long", notes: "é".repeat(8_200) },
      })),
      "64 KiB",
    ],
  ])("refuses a group with %s whole", async (_, proposals, says) => {
    const m = made()
    expect(await refusal(m, { proposals })).toContain(says)
    expect(waiting(m)).toBe(0)
    expect(calls(m)).toEqual([
      ["assistant.tool_call.invalid_arguments", "propose_group"],
    ])
  })

  it("takes no request_key for itself", async () => {
    const m = made()
    const args = { proposals: todos(1, "own"), request_key: "key-group" }
    expect(await refusal(m, args)).toBe("unexpected argument request_key")
  })

  it("is offered while a tool that proposes is, on any surface, and says so", async () => {
    const m = made(1, ["email"])
    const names = () =>
      offeredTools(m.s.db, ["email"], {
        party: "claude",
        access: () => accessState(m.s.db),
      }).map(({ tool }) => tool.name)
    expect(names()).toEqual(["propose_email", "email_replies", "propose_group"])
    signedAccess(m.s.db, {})
    expect(names()).toEqual([])
    expect(await m.call("propose_group", { proposals: [] })).toMatchObject({
      error: { message: "Unknown tool: propose_group" },
    })
  })
})

describe("what a group opens", { timeout: 30_000 }, () => {
  it("answers a tool the owner closed as one that does not exist, for that one only", async () => {
    const m = made()
    signedAccess(m.s.db, {
      lines: [
        { party: "claude", thing: "area:todos", see: 100, hide: [], act: 1 },
      ],
    })
    const results = await group(m, [
      email("ada@example.com", "key-email"),
      { ...todo("x", "key-nothing"), tool: "propose_nothing" },
      todo("Buy stamps", "key-stamps"),
    ])
    expect(results).toEqual([
      {
        request_key: "key-email",
        ok: false,
        message: "Unknown tool: propose_email",
      },
      {
        request_key: "key-nothing",
        ok: false,
        message: "Unknown tool: propose_nothing",
      },
      expect.objectContaining({ ok: true, state: "pending" }),
    ])
    expect(calls(m)).toEqual([
      ["assistant.tool_call.ok", "propose_things_todo"],
    ])
  })

  it("runs no tool that reads, and no group in a group", async () => {
    const m = made()
    const read = vi.fn(() => ({ status: 200, body: { items: [] } }))
    m.extra.dataPlane = read
    const results = await group(m, [
      { tool: "things_list", arguments: {}, request_key: "key-list" },
      {
        tool: "propose_group",
        arguments: { proposals: [todo("Buy stamps", "key-inner")] },
        request_key: "key-outer",
      },
      todo("Book flights", "key-flights"),
    ])
    expect(results.map((r) => [r.ok, r.message])).toEqual([
      [false, "a group takes only the tools that propose a change"],
      [false, "a group takes only the tools that propose a change"],
      [true, undefined],
    ])
    expect(read).not.toHaveBeenCalled()
    expect(waiting(m)).toBe(1)
  })

  it("holds what the owner closes while it runs for the calls after that", async () => {
    const m = made(2)
    m.extra.execute = () => {
      signedAccess(m.s.db, {})
      return Promise.resolve()
    }
    const answered = group(m, todos(2, "closing"))
    await vi.advanceTimersByTimeAsync(0)
    expect((await answered).map((r) => r.message)).toEqual([
      undefined,
      "Unknown tool: propose_things_todo",
    ])
  })

  it("does not run what the owner opens while it runs, since nothing was counted for it", async () => {
    const m = made(2)
    signedAccess(m.s.db, {
      lines: [
        { party: "claude", thing: "area:todos", see: 100, hide: [], act: 2 },
      ],
    })
    m.extra.execute = () => {
      openRules(m.s.db, 2)
      return Promise.resolve()
    }
    const answered = group(m, [
      todo("Buy stamps", "key-stamps"),
      email("ada@example.com", "key-email"),
    ])
    await vi.advanceTimersByTimeAsync(0)
    expect((await answered)[1]?.message).toBe("Unknown tool: propose_email")
  })

  it("fails what comes after the gate locks, call by call, and says nothing of why", async () => {
    const m = made(2)
    m.extra.execute = () => {
      m.lock(true)
      return Promise.resolve()
    }
    const answered = group(m, todos(2, "locking"))
    await vi.advanceTimersByTimeAsync(0)
    expect(await answered).toMatchObject([
      { ok: true },
      { ok: false, message: "eido could not answer that call" },
    ])
  })

  it("gives no answer for a call whose audit row cannot be written", async () => {
    const m = made()
    m.s.db.exec(
      `CREATE TRIGGER no_rows BEFORE INSERT ON audit_log
       WHEN NEW.action = 'assistant.tool_call.ok'
       BEGIN SELECT RAISE(ABORT, 'synthetic'); END`
    )
    const sent = todos(1, "unwritten")
    expect(await group(m, sent)).toEqual([
      {
        request_key: "unwritten-key-0",
        ok: false,
        message: "eido could not answer that call",
      },
    ])
    m.s.db.exec("DROP TRIGGER no_rows")
    // The proposal is there, and its key still finds it.
    expect((await group(m, sent))[0]).toMatchObject({
      ok: true,
      repeated: true,
    })
    expect(waiting(m)).toBe(1)
  })
})

describe("the limits of a group", { timeout: 30_000 }, () => {
  /** Uses up this many of the calls a minute, on a tool with no limit of its own. */
  const use = async (m: Made, count: number) => {
    for (let i = 0; i < count; i += 1) await m.call("approvals_waiting", {})
  }

  it("runs nothing when it does not fit whole, and all of it when it just does", async () => {
    const m = made()
    await use(m, CALL_LIMIT - 3)
    vi.setSystemTime(START + 45_000)
    const says = await refusal(m, { proposals: todos(4, "four") })
    expect(says).toBe(
      "Too many calls; retry after 15 seconds. Nothing in this group was tried; send the very same group again then"
    )
    expect(waiting(m)).toBe(0)
    expect(calls(m).at(-1)).toEqual([
      "assistant.tool_call.rate_limited",
      "propose_group",
    ])
    expect((await group(m, todos(3, "three"))).every((r) => r.ok)).toBe(true)
    expect(waiting(m)).toBe(3)
    expect(await refusal(m, {}, "approvals_waiting")).toContain(
      "Too many calls"
    )
    vi.setSystemTime(START + CALL_WINDOW_MS)
    expect((await group(m, todos(4, "four"))).every((r) => r.ok)).toBe(true)
  })

  it("gives back what a call with bad arguments took, and counts no call it does not know", async () => {
    const m = made()
    await use(m, CALL_LIMIT - 2)
    await group(m, [
      todo("Book flights", "key-flights", { when: "soon" }),
      todo("Buy stamps", "key-stamps"),
      { ...todo("x", "key-nothing"), tool: "propose_nothing" },
    ])
    // One of the two is used: the first was given back.
    await use(m, 1)
    expect(await refusal(m, {}, "approvals_waiting")).toContain(
      "Too many calls"
    )
  })

  it("counts a group with nothing in it that proposes as a call, and writes its row", async () => {
    const m = made()
    await use(m, CALL_LIMIT - 1)
    const rows = () =>
      auditRows(m.s.db).filter(({ target }) => target === "propose_group")
    const nothing = {
      proposals: [
        { ...todo("x", "key-nothing"), tool: "propose_nothing" },
        { tool: "things_list", arguments: {}, request_key: "key-list" },
      ],
    }
    expect(await refusal(m, nothing)).toContain(
      "none of these is a tool offered to you that proposes a change"
    )
    expect(rows().map(({ action }) => action)).toEqual([
      "assistant.tool_call.invalid_arguments",
    ])
    expect(await refusal(m, nothing)).toContain("Too many calls")
  })

  it("does not give back into a window that began after the call was counted", async () => {
    const m = made(2)
    m.extra.execute = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5_000))
      // A single call opens the next window while the group still runs.
      await m.call("approvals_waiting", {})
    }
    await use(m, 1)
    vi.setSystemTime(START + CALL_WINDOW_MS - 2_000)
    const answered = group(m, [
      todo("Buy stamps", "key-stamps"),
      todo("Book flights", "key-flights", { when: "soon" }),
    ])
    await vi.advanceTimersByTimeAsync(5_000)
    expect((await answered).map((r) => r.ok)).toEqual([true, false])
    await use(m, CALL_LIMIT - 1)
    expect(await refusal(m, {}, "approvals_waiting")).toContain(
      "Too many calls"
    )
  })

  it("holds a tool's own hour for the whole group, and a repeat costs none of it", async () => {
    const m = made()
    m.extra.mailSenders = () => Promise.resolve([])
    const emails = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, i) =>
        email(`${prefix}${String(i)}@example.com`, `${prefix}-key-${String(i)}`)
      )
    await group(m, emails(EMAIL_PER_HOUR - 2, "first"))
    const says = await refusal(m, {
      proposals: [todo("Buy stamps", "key-stamps"), ...emails(3, "then")],
    })
    expect(says).toContain("Too many propose_email calls; retry after 3600")
    expect(waiting(m)).toBe(0)
    await group(m, [todo("Buy stamps", "key-stamps"), ...emails(2, "then")])
    expect(waiting(m)).toBe(1)
    // The hour is full, and a proposal that is already made is still answered.
    m.extra.mailSenders = undefined
    expect(await refusal(m, { proposals: emails(1, "late") })).toContain(
      "Too many propose_email calls"
    )
  })

  it("gives a tool its call back when another call made the same proposal first", async () => {
    const m = made(2)
    signedAccess(m.s.db, {
      lines: [
        { party: "claude", thing: "area:todos", see: 100, hide: [], act: 2 },
        { party: "claude", thing: "area:email", see: 100, hide: [], act: 1 },
      ],
    })
    m.extra.mailSenders = () =>
      Promise.resolve([{ connector: "gmail", address: "o@example.com" }])
    const { request_key, arguments: args } = email("ada@example.com", "key-ada")
    m.extra.execute = async () => {
      await m.call("propose_email", {
        ...args,
        request_key: `${request_key}-1`,
      })
    }
    const results = await group(m, [
      todo("Buy stamps", "key-stamps"),
      email("ada@example.com", `${request_key}-1`),
    ])
    expect(results[1]).toMatchObject({ ok: true, repeated: true })
    // One email was made, so nine more fit in the hour and no tenth.
    const rest = Array.from({ length: EMAIL_PER_HOUR }, (_, i) =>
      email(`p${String(i)}@example.com`, `rest-key-${String(i)}`)
    )
    expect(await refusal(m, { proposals: rest })).toContain("Too many")
    expect(await group(m, rest.slice(1))).toHaveLength(9)
  })

  it("answers repeated emails when the hour is full", async () => {
    const m = made()
    m.extra.mailSenders = () =>
      Promise.resolve([{ connector: "gmail", address: "o@example.com" }])
    const sent = Array.from({ length: EMAIL_PER_HOUR }, (_, i) =>
      email(`p${String(i)}@example.com`, `mail-key-${String(i)}`)
    )
    const first = await group(m, sent)
    expect(first.every((r) => r.ok && r.state === "pending")).toBe(true)
    const again = await group(m, sent)
    expect(again.map((r) => [r.proposalId, r.repeated])).toEqual(
      first.map((r) => [r.proposalId, true])
    )
    expect(
      await refusal(m, { proposals: [email("q@example.com", "mail-key-q")] })
    ).toContain("Too many propose_email calls")
  })

  it("makes one email at a time, and answers busy while a call by itself makes one", async () => {
    const m = made()
    const ready: (() => void)[] = []
    m.extra.mailSenders = () =>
      new Promise((resolve) =>
        ready.push(() => {
          resolve([{ connector: "gmail", address: "o@example.com" }])
        })
      )
    const { arguments: args } = email("solo@example.com", "")
    const single = m.call("propose_email", { ...args, request_key: "key-solo" })
    const busy = await group(m, [email("ada@example.com", "key-ada-1")])
    expect(busy[0]?.message).toContain("eido is busy with 1 other")
    ready.shift()?.()
    await single
    const two = group(m, [
      email("ada@example.com", "key-ada-1"),
      email("bo@example.com", "key-bo-12"),
    ])
    await until(() => ready.length === 1)
    ready.shift()?.()
    await until(() => ready.length === 1)
    ready.shift()?.()
    expect((await two).map((r) => r.state)).toEqual(["pending", "pending"])
    // Busy cost nothing: with one alone and two in the group, seven are left of the hour.
    m.extra.mailSenders = () => Promise.resolve([])
    const rest = Array.from({ length: EMAIL_PER_HOUR - 3 }, (_, i) =>
      email(`r${String(i)}@example.com`, `rest-key-${String(i)}`)
    )
    expect(await group(m, rest)).toHaveLength(7)
    expect(
      await refusal(m, { proposals: [email("z@example.com", "key-zed-1")] })
    ).toContain("Too many propose_email calls")
  })
})

describe(
  "a group whose proposals run without asking",
  { timeout: 30_000 },
  () => {
    /** Runs that take this long each, in order; undefined never ends. */
    const taking = (m: Made, ...times: (number | undefined)[]) => {
      m.extra.execute = (id) => {
        const time = times.shift()
        return time === undefined
          ? new Promise(() => undefined)
          : new Promise((resolve) => {
              setTimeout(() => {
                transition(m.s.db, id, "executed", "executor")
                resolve(undefined)
              }, time)
            })
      }
    }

    it("says for each whether it waits or ran", async () => {
      const m = made(2)
      openRules(m.s.db, 2)
      signedAccess(m.s.db, {
        lines: [
          { party: "claude", thing: "area:todos", see: 100, hide: [], act: 2 },
          { party: "claude", thing: "area:email", see: 100, hide: [], act: 1 },
        ],
      })
      m.extra.mailSenders = () =>
        Promise.resolve([{ connector: "gmail", address: "o@example.com" }])
      taking(m, 1_000)
      const answered = group(m, [
        email("ada@example.com", "key-email"),
        todo("Buy stamps", "key-stamps"),
      ])
      await until(() =>
        auditRows(m.s.db).some((row) => row.action === "assistant.tool_call.ok")
      )
      await vi.advanceTimersByTimeAsync(1_000)
      const results = await answered
      expect(results.map((r) => r.state)).toEqual(["pending", "executed"])
      expect(results[0]?.next).toContain("waits for the owner")
      expect(results[1]?.next).toContain("Done without asking")
    })

    it("shares one wait between them all, and still starts the last", async () => {
      const m = made(2)
      taking(m, RUN_WAIT_MS - 1_000, 5_000, 5_000)
      let results: Result[] | undefined
      void group(m, todos(3, "slow")).then((value) => (results = value))
      await vi.advanceTimersByTimeAsync(RUN_WAIT_MS - 1)
      expect(results).toBeUndefined()
      await vi.advanceTimersByTimeAsync(10)
      expect(results?.map((r) => [r.ok, r.state])).toEqual([
        [true, "executed"],
        [true, "approved"],
        [true, "approved"],
      ])
      expect(results?.[2]?.next).toContain("Check proposal_status")
      // Both go on in eido.
      await vi.advanceTimersByTimeAsync(5_000)
      expect(
        results?.map((r) => intentStatus(m.s.db, r.proposalId ?? "")?.state)
      ).toEqual(["executed", "executed", "executed"])
    })

    it("begins no call that would not be answered in time, and takes it when it is sent again", async () => {
      const m = made(2)
      m.extra.execute = () => Promise.resolve()
      // Each to-do is read before it is changed, and Things takes its time.
      m.extra.dataPlane = async ({ path }) => {
        if (path === "/things/projects")
          return { status: 200, body: { projects: [] } }
        await new Promise((resolve) => setTimeout(resolve, 10_000))
        return {
          status: 200,
          body: {
            id: path.split("/").at(-1),
            name: "Buy stamps",
            status: "open",
            notes: "",
            tags: [],
            area: null,
            project: null,
            dueDate: null,
            activationDate: null,
            modificationDate: null,
            creationDate: null,
          },
        }
      }
      const sent = ["a", "b", "c", "d"].map((id) => ({
        tool: "propose_things_complete",
        arguments: { id },
        request_key: `complete-${id}`,
      }))
      const first = group(m, sent)
      await vi.advanceTimersByTimeAsync(30_000)
      const results = await first
      expect(results.map((r) => r.ok)).toEqual([true, true, true, false])
      expect(results[3]?.message).toContain("ran out of time before this one")
      expect(calls(m)).toHaveLength(3)
      const second = group(m, sent)
      await vi.advanceTimersByTimeAsync(10_000)
      expect((await second).map((r) => [r.ok, r.repeated])).toEqual([
        [true, true],
        [true, true],
        [true, true],
        [true, undefined],
      ])
      // What is left after the last call began, for a read of 30 s, is within the relay's 60 s.
      expect(GROUP_BEGIN_MS).toBeLessThan(30_000)
      expect(RUN_WAIT_MS).toBeLessThanOrEqual(GROUP_BEGIN_MS)
    })
  }
)
