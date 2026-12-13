import { afterEach, describe, expect, test, vi } from "vitest"
import type { GateThingsAreaItem, GateThingsProjectItem } from "@eido/schemas"
import { proposeIntents } from "./propose"
import type { ProposalRequest } from "./propose"
import { harness, seedNewsletters, type Harness } from "./propose.test-support"
import {
  MAX_THINGS_LISTS,
  pinThingsList,
  thingsListOptions,
} from "./things-list"
import type { ThingsListReader } from "./things-list"

const reply = (intents: unknown[]): string =>
  JSON.stringify({ result: "intents", intents })
const choice = (answer: string): string => JSON.stringify({ choice: answer })

const project = (
  id: string,
  name: string,
  status: GateThingsProjectItem["status"] = "open"
): GateThingsProjectItem => ({
  id,
  name,
  area: null,
  status,
  headings: [],
  todoCount: 0,
})
const AREAS: GateThingsAreaItem[] = [{ id: "area-home", name: "Home" }]
const PROJECTS = [
  project("proj-site", "Website relaunch"),
  project("proj-done", "Old launch", "completed"),
]

function reader(
  areas: GateThingsAreaItem[] = AREAS,
  projects: GateThingsProjectItem[] = PROJECTS
): ThingsListReader & {
  listAreas: ReturnType<typeof vi.fn>
  listProjects: ReturnType<typeof vi.fn>
} {
  return {
    listAreas: vi.fn(() => Promise.resolve(areas)),
    listProjects: vi.fn(() => Promise.resolve(projects)),
  }
}

const TODO = { kind: "things.add_todo", args: { title: "Write launch notes" } }
const TEXT = "Add a todo to write the launch notes"

let h: Harness | undefined
afterEach(async () => {
  await h?.close()
  h = undefined
})

async function setup(
  replies: string[],
  things: ThingsListReader | undefined,
  extra: Partial<ProposalRequest> = {}
): Promise<{ h: Harness; request: ProposalRequest }> {
  h = await harness({ replies })
  if (things !== undefined) h.deps.things = things
  return {
    h,
    request: { id: "req-1", text: TEXT, seed: seedNewsletters(h.db), ...extra },
  }
}

const sent = (current: Harness): unknown[] =>
  current.gate.proposals.map((proposal) => proposal.intent)
const asked = (current: Harness): string =>
  current.completions()[1]?.messages.at(-1)?.content ?? ""

describe("a new Things to-do and the list it goes in", () => {
  test("goes in the project the local model suggests", async () => {
    const { h, request } = await setup([reply([TODO]), choice("3")], reader())
    const result = await proposeIntents(request, h.deps)
    expect(result.status).toBe("proposed")
    expect(sent(h)).toEqual([
      { ...TODO, args: { ...TODO.args, project: "proj-site" } },
    ])
  })

  test("goes in the area the local model suggests", async () => {
    const { h, request } = await setup([reply([TODO]), choice("2")], reader())
    await proposeIntents(request, h.deps)
    expect(sent(h)).toEqual([
      { ...TODO, args: { ...TODO.args, area: "area-home" } },
    ])
  })

  test("asks the model with the owner's words, the to-do, the Inbox, the areas and the open projects", async () => {
    const { h, request } = await setup([reply([TODO]), choice("1")], reader())
    await proposeIntents(request, h.deps)
    const content = asked(h)
    expect(content).toContain(TEXT)
    expect(content).toContain("to-do: Write launch notes")
    expect(content).toContain("1. Inbox\n2. Home (area)\n3. Website relaunch")
    expect(content).not.toContain("Old launch")
  })

  test("stays in the Inbox when the model picks it, dropping a project the reply named", async () => {
    const named = {
      ...TODO,
      args: { ...TODO.args, project: "proj-invented" },
    }
    const { h, request } = await setup([reply([named]), choice("1")], reader())
    await proposeIntents(request, h.deps)
    expect(sent(h)).toEqual([TODO])
  })

  test("asks the owner when the model is unsure, and sends nothing to the gate", async () => {
    const { h, request } = await setup(
      [reply([TODO]), choice("unsure")],
      reader()
    )
    const result = await proposeIntents(request, h.deps)
    expect(result).toMatchObject({
      status: "needs_choice",
      intents: [],
      choice: {
        target: "things_list",
        options: [
          { value: "inbox", label: "Inbox" },
          { value: "area:area-home", label: "Home (area)" },
          { value: "project:proj-site", label: "Website relaunch" },
        ],
      },
    })
    expect(sent(h)).toEqual([])
  })

  test("the owner's pick is used without asking the model", async () => {
    const { h, request } = await setup([reply([TODO])], reader(), {
      thingsList: "project:proj-site",
    })
    await proposeIntents(request, h.deps)
    expect(sent(h)).toEqual([
      { ...TODO, args: { ...TODO.args, project: "proj-site" } },
    ])
    expect(h.completions()).toHaveLength(1)
  })

  test("a pick Things does not list asks again and sends nothing", async () => {
    const { h, request } = await setup([reply([TODO])], reader(), {
      thingsList: "project:proj-done",
    })
    const result = await proposeIntents(request, h.deps)
    expect(result.status).toBe("needs_choice")
    expect(result.choice?.target).toBe("things_list")
    expect(sent(h)).toEqual([])
  })

  test("with no projects or areas the to-do goes in the Inbox without a question", async () => {
    const things = reader([], [])
    const { h, request } = await setup([reply([TODO])], things)
    const result = await proposeIntents(request, h.deps)
    expect(result.status).toBe("proposed")
    expect(sent(h)).toEqual([TODO])
    expect(h.completions()).toHaveLength(1)
    expect(things.listProjects).toHaveBeenCalledOnce()
  })

  test("a request with no to-do does not read Things", async () => {
    const things = reader()
    const { h, request } = await setup([reply([])], things)
    await proposeIntents(request, h.deps)
    expect(things.listProjects).not.toHaveBeenCalled()
    expect(things.listAreas).not.toHaveBeenCalled()
  })

  test("without the Things reader a named project is dropped and the to-do goes in the Inbox", async () => {
    const named = { ...TODO, args: { ...TODO.args, area: "area-invented" } }
    const { h, request } = await setup([reply([named])], undefined)
    await proposeIntents(request, h.deps)
    expect(sent(h)).toEqual([TODO])
  })
})

describe("thingsListOptions", () => {
  test("a Things read that fails offers only the Inbox", async () => {
    const failing: ThingsListReader = {
      listAreas: () => Promise.reject(new Error("things_unavailable")),
      listProjects: () => Promise.resolve([]),
    }
    expect((await thingsListOptions(failing)).map((l) => l.option)).toEqual([
      { value: "inbox", label: "Inbox" },
    ])
  })

  test("offers at most the cap, Inbox first, and labels a blank name Untitled", async () => {
    const many = Array.from({ length: 60 }, (_, index) =>
      project(`p${String(index)}`, index === 0 ? "  " : `P ${String(index)}`)
    )
    const options = (await thingsListOptions(reader([], many))).map(
      (l) => l.option
    )
    expect(options).toHaveLength(MAX_THINGS_LISTS)
    expect(options[0]).toEqual({ value: "inbox", label: "Inbox" })
    expect(options[1]).toEqual({ value: "project:p0", label: "Untitled" })
    expect(options.at(-1)).toEqual({ value: "project:p48", label: "P 48" })
  })
})

describe("pinThingsList", () => {
  test("leaves an intent that is not a new to-do as it is", () => {
    const cancel = { kind: "things.cancel_todo", args: { id: "t1" } } as const
    expect(pinThingsList(cancel, { kind: "project", id: "proj-site" })).toBe(
      cancel
    )
  })
})
