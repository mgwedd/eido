import {
  ACCESS_AREAS,
  ASSISTANT_SURFACES,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
} from "@eido/schemas"
import type {
  AccessArea,
  AccessHide,
  GateAccessGroup,
  GateAssistantAskAnswer,
  GateAssistantReplyTracking,
  KnownPerson,
} from "@eido/schemas"
import { afterEach, describe, expect, it } from "vitest"
import { APPLE_CONNECTOR } from "../apple/apple-routes"
import type { Reply } from "../http"
import { fakePeople } from "../stand-ins/reader.test-support"
import { setup, signedAccess } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { askLocal } from "./answers"
import { createAssistantServer } from "./mcp"
import { wholeStandIns } from "./shown"
import {
  changesAnswer,
  contextOf,
  lookAnswer,
  reported,
  threadOf,
  workOf,
} from "./rules.test-support"
import type { CoreItem } from "./rules.test-support"
import { offeredTools } from "./tools"

// The people a rule hides, through the tools a reader calls (ADR 0025): the same stand-in for the
// same person everywhere, by address and never by name, and the owner's list by name.

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

const DANA = { address: "dana@yard.example", name: "Dana Whitlock" }
const ROWAN = { address: "rowan@yard.example", name: "Rowan Hale" }
type Table = ReturnType<typeof fakePeople>

type World = {
  hide?: AccessHide[]
  /** Areas where nobody is hidden. */
  open?: AccessArea[]
  groups?: GateAccessGroup[]
  /** Left out: the table cannot be read. */
  table?: Table | undefined
  items?: CoreItem[]
  /** Core says of every item that it holds the words of a search. */
  finds?: boolean
  threads?: GateAssistantReplyTracking["threads"]
  answer?: GateAssistantAskAnswer
  /** The titles of the open to-dos, each with the words of the notes and a tag. */
  todos?: [title: string, more?: string][]
  event?: string
}

function reviewed(name: string) {
  const checked = validateConnectorManifest(
    structuredClone(REVIEWED_MANIFESTS[name])
  )
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

/** A gate with every area open word for word but for what is hidden, and a call to one of its tools. */
function gate({
  hide = ["people", "contact"],
  open = [],
  groups = [],
  ...world
}: World) {
  current?.cleanup()
  const s = setup([reviewed("things"), reviewed(APPLE_CONNECTOR)])
  current = s
  signedAccess(s.db, {
    groups,
    lines: ACCESS_AREAS.map((area) => ({
      party: "claude",
      thing: `area:${area}`,
      see: 100,
      hide: open.includes(area) ? [] : hide,
    })),
  })
  const todos = (world.todos ?? []).map(([name, more = ""], i) => ({
    id: `t${String(i)}`,
    name,
    status: "open",
    notes: more,
    tags: more === "" ? [] : [more],
    area: more === "" ? null : more,
    project: more === "" ? null : more,
    dueDate: null,
    activationDate: null,
    modificationDate: null,
    creationDate: null,
  }))
  const named = world.event ?? ""
  const bodies: Readonly<Record<string, unknown>> = {
    "/things/lists/Inbox": { items: todos },
    ...Object.fromEntries(todos.map((one) => [`/things/items/${one.id}`, one])),
    "/things/areas": { areas: [{ id: "a1", name: named }] },
    "/things/tags": { tags: [named] },
    "/things/projects": {
      projects: [
        {
          id: "p1",
          name: named,
          area: named,
          status: "open",
          headings: [],
          todoCount: 1,
          notes: "",
          dueDate: null,
          activationDate: null,
          tags: [],
        },
      ],
    },
    "/apple/calendars": {
      calendars: [{ id: "c1", title: named, writable: true }],
    },
    "/apple/events": {
      events: [
        {
          id: "e1",
          calendarId: "c1",
          title: named,
          start: "2026-12-25T10:00:00.000Z",
          end: "2026-12-25T11:00:00.000Z",
          allDay: false,
          location: named,
          notes: null,
          hasAttendees: false,
          recurring: false,
          modifiedAt: "2026-12-24T09:00:00.000Z",
        },
      ],
    },
    "/apple/reminder-lists": {
      calendars: [{ id: "l1", title: named, writable: true }],
    },
    "/apple/reminders": {
      reminders: [
        {
          id: "r1",
          listId: "l1",
          title: named,
          notes: "",
          due: null,
          completed: false,
          completedAt: null,
          modifiedAt: "2026-12-24T09:00:00.000Z",
        },
      ],
    },
  }
  const context = contextOf(s, {
    now: () => Date.parse("2026-12-24T10:00:00.000Z"),
    ...(world.table === undefined ? {} : { people: world.table }),
    dataPlane: ({ path }): Reply =>
      bodies[path] === undefined
        ? { status: 404, body: { code: "not_found", message: "not found" } }
        : { status: 200, body: bodies[path] },
    work: workOf((job) =>
      Promise.resolve(
        job.kind === "ask"
          ? world.answer
          : job.kind === "reply_tracking"
            ? {
                owed: { count: 1, oldestDays: 1 },
                waiting: { count: 0, oldestDays: null },
                threads: world.threads ?? [],
              }
            : job.kind === "changes"
              ? changesAnswer(world.items ?? [], [], job)
              : world.finds === true && job.kind === "look"
                ? {
                    items: (world.items ?? []).map((item) => ({
                      ...reported(item),
                      words: 1,
                    })),
                    more: false,
                  }
                : lookAnswer(world.items ?? [], job)
      )
    ),
  })
  const server = createAssistantServer({
    offers: () => offeredTools(s.db, ASSISTANT_SURFACES, context),
    context: () => context,
  })
  return async (name: string, args: Record<string, unknown> = {}) =>
    JSON.stringify(
      await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      })
    )
}

/** The items of an answer, as the reader gets them. */
async function itemsOf(
  world: World,
  tool: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>[]> {
  const reply: unknown = JSON.parse(await gate(world)(tool, args))
  const { result } = reply as {
    result: { structuredContent: { items: Record<string, unknown>[] } }
  }
  return result.structuredContent.items
}

const looked = (world: World, args: Record<string, unknown> = {}) =>
  itemsOf(world, "look", { area: "email", ...args })

const letter = (
  id: string,
  from: KnownPerson,
  text: Partial<CoreItem["text"]> = {},
  others: KnownPerson[] = []
): CoreItem => ({
  fact: {
    id,
    addresses: [from.address ?? ""],
    others: others.map(({ address = "" }) => address),
    senderKinds: [],
    matches: { topics: [], unjudged: [] },
    sensitive: false,
    length: text.text?.length ?? 9,
  },
  text: {
    who: from.name ?? from.address ?? "",
    names: [from, ...others].flatMap(({ name }) => name ?? []),
    people: [
      ...[from].map(({ address = "", name }) => ({
        address,
        ...(name === undefined ? {} : { name }),
        who: true as const,
      })),
      ...others.map(({ address = "", name }) => ({
        address,
        ...(name === undefined ? {} : { name }),
      })),
    ],
    about: "The roof",
    text: "All done.",
    ...text,
  },
})

const list = (
  name: string,
  match: string,
  kind: "person" | "company" = "person"
): GateAccessGroup => ({
  id: name.toLowerCase().replaceAll(" ", "-"),
  kind,
  name,
  match: [match],
  about: "",
  areas: [],
  showName: true,
})
const dana = list("Dana Whitlock", "dana@yard.example")
const marina = list("Blue Heron Marina", "blueheron.example", "company")

describe("a hidden person", () => {
  it("has a stand-in of their own that they keep, in every item and every call", async () => {
    const table = fakePeople()
    const items = [
      letter("m1", DANA, { text: "Ask me, not Rowan Hale." }, [ROWAN]),
      letter("m2", ROWAN, { about: "It is about Dana" }, [DANA]),
    ]
    const first = await looked({ table, items })
    expect(first).toEqual([
      expect.objectContaining({
        who: "[Person KQR13]",
        text: "Ask me, not [Person KQR21].",
      }),
      expect.objectContaining({
        who: "[Person KQR21]",
        about: "It is about [Person KQR13]",
      }),
    ])
    expect(await looked({ table, items: [...items].reverse() })).toEqual(
      [...first].reverse()
    )
  })

  it("has the same one whatever they call themselves, and in reply tracking", async () => {
    const table = fakePeople()
    const [one, two] = await looked({
      table,
      items: [
        letter("m1", DANA),
        letter("m2", { address: "Dana@Yard.example", name: "D. W." }),
      ],
    })
    expect(one?.["who"]).toBe("[Person KQR13]")
    expect(two?.["who"]).toBe("[Person KQR13]")
    const replies = await gate({
      table,
      threads: [
        threadOf({
          counterparty: "Dana Whitlock",
          person: DANA,
          subject: "The roof, from Dana",
        }),
        threadOf({
          person: ROWAN,
        }),
        threadOf({
          counterparty: "Avery Quinn",
          subject: "For Avery",
        }),
      ],
    })("reply_tracking")
    expect(replies).toContain('"counterparty":"[Person KQR13]"')
    expect(replies).toContain('"subject":"The roof, from [Person KQR13]"')
    expect(replies).toContain('"counterparty":"[Person KQR21]"')
    // Nobody can say whose name this is, so nothing stands for it.
    expect(replies).toContain('"counterparty":"[hidden]"')
    expect(replies).not.toMatch(/Dana|Avery|yard\.example/u)
  })

  it("invariant: is never told apart by name: two people of one name have two, and a text that could mean both none", async () => {
    const other = { address: "dana@far.example", name: "Dana Whitlock" }
    const [item] = await looked({
      table: fakePeople(),
      items: [letter("m1", DANA, { text: "From Dana Whitlock." }, [other])],
    })
    expect(item).toMatchObject({
      who: "[Person KQR13]",
      text: "[hidden].",
    })
    expect(
      (
        await looked({
          table: fakePeople(),
          items: [
            letter("m1", DANA, { text: "It is from Dana, not Whitlock." }, [
              { address: "reyes@far.example", name: "Dana Reyes" },
            ]),
          ],
        })
      )[0]?.["text"]
    ).toBe("It is from [hidden], not [Person KQR13].")
  })

  it("invariant: is nobody for certain where a name on the item goes with no address", async () => {
    const item = letter("m1", DANA, { text: "It is from Dana." })
    item.text.names = ["Dana Whitlock", "Dana Reyes"]
    const [view] = await looked({ table: fakePeople(), items: [item] })
    expect(view?.["text"]).toBe("It is from [hidden].")
  })

  it("is one person on a mail that names them twice", async () => {
    const twice = { ...DANA, name: "Dana W." }
    const item = letter("m1", DANA, { text: "It is from Dana." }, [twice])
    const [view] = await looked({ table: fakePeople(), items: [item] })
    expect(view?.["text"]).toBe("It is from [Person KQR13].")
  })

  it("stands where their address or number was, only where people are hidden", async () => {
    const items = [letter("m1", DANA, { text: "Write to dana@yard.example." })]
    const table = fakePeople()
    expect((await looked({ table, items }))[0]?.["text"]).toBe(
      "Write to [Person KQR13]"
    )
    const [open] = await looked({ table, items, hide: ["contact"] })
    expect(open).toMatchObject({
      who: "Dana Whitlock",
      text: "Write to [hidden]",
    })
  })

  it("is each of the people in a group chat, by the number eido knows", async () => {
    const [a, b] = [
      { address: "+12025550142" },
      { address: "+12025550177" },
    ] as const
    const item: CoreItem = {
      fact: { ...letter("t1", a).fact, addresses: [], others: [] },
      text: {
        who: `${a.address}, ${b.address}`,
        names: [a.address, b.address],
        people: [
          { ...a, who: true },
          { ...b, who: true },
        ],
        text: `Owner: Lunch?\n${b.address}: yes, call me at 1 (202) 555-0177`,
      },
    }
    for (const hide of [
      ["people"],
      ["people", "contact"],
    ] satisfies AccessHide[][])
      expect(
        await looked(
          { table: fakePeople(), hide, items: [item] },
          { area: "texts" }
        ),
        hide.join()
      ).toEqual([
        {
          who: "[Person KQR13], [Person KQR21]",
          text: hide.includes("contact")
            ? "Owner: [hidden]?\n[Person KQR21]: yes, call me at [Person KQR21]"
            : "Owner: [hidden]?\n[Person KQR21]: yes, call me at 1 (202) 555-0177",
        },
      ])
  })

  it("is who a text is from, by the name in Contacts too", async () => {
    const ines = { address: "+12025550142", name: "Ines Vale" }
    const item: CoreItem = {
      fact: letter("t1", ines).fact,
      text: {
        who: ines.name,
        names: [ines.address, ines.name],
        people: [{ ...ines, who: true }],
        text: "Owner: lunch with ines?\nInes Vale: yes",
      },
    }
    const table = fakePeople()
    expect(await looked({ table, items: [item] }, { area: "texts" })).toEqual([
      {
        who: "[Person KQR13]",
        text: "Owner: lunch with [Person KQR13]?\n[Person KQR13]: yes",
      },
    ])
    // The same number without a name is the same person.
    expect(
      await looked(
        { table, items: [letter("m2", { address: ines.address })] },
        { area: "texts" }
      )
    ).toMatchObject([{ who: "[Person KQR13]" }])
  })

  it("is the merchant of a payment, by what the bank wrote", async () => {
    const pay = (who: string): CoreItem => ({
      fact: { ...letter("p1", {}).fact, id: who, addresses: [] },
      text: { who, about: "Payment", text: `Payment: to ${who}. Checking.` },
    })
    const table = fakePeople()
    const items = [
      pay("GREENHOUSE SUPPLY"),
      pay("SQ *BLUE HERON MARINA"),
      pay("dana@yard.example"),
    ]
    const world = { table, items, groups: [marina] }
    const views = await looked(world, { area: "money" })
    expect(views).toEqual([
      expect.objectContaining({
        who: "[Person KQR13]",
        text: "Payment: to [Person KQR13]. Checking.",
      }),
      expect.objectContaining({
        who: "[hidden]BLUE HERON MARINA",
        text: "Payment: to [hidden]BLUE HERON MARINA. Checking.",
      }),
      expect.objectContaining({ who: "[hidden]" }),
    ])
    expect(table.count()).toBe(1)
    expect(await looked(world, { area: "money" })).toEqual(views)
  })

  const used = (person: typeof DANA, id: string) => ({
    area: "email" as const,
    id,
    addresses: [person.address],
    senderKinds: [],
    matches: { topics: [], unjudged: [] },
    sensitive: false,
    length: 100,
  })

  it("goes by the name they call themselves, once eido has seen it", async () => {
    const table = fakePeople()
    const named = (name: string, own?: true) =>
      letter(own === undefined ? "sent" : "m1", DANA, {
        people: [
          { address: DANA.address, name, who: true, ...(own && { own }) },
        ],
      })
    await looked({ table, items: [named("Aaaq Zorn")] })
    expect(table.find(13)).toMatchObject({ name: "Aaaq Zorn" })
    await looked({ table, items: [named("Dana Whitlock", true)] })
    expect(table.find(13)).toMatchObject({ name: "Dana Whitlock", own: true })
    // Reply tracking tells of it the same way.
    const fresh = fakePeople()
    await gate({
      table: fresh,
      threads: [threadOf({ person: { ...DANA, own: true } })],
    })("reply_tracking")
    expect(fresh.find(13)?.own).toBe(true)
  })

  it("is only hidden in an answer, which has no stand-in for anybody", async () => {
    const ask = gate({
      table: fakePeople(),
      hide: ["people"],
      answer: {
        status: "answered",
        answer: "You owe Dana Whitlock a reply, and Rowan has the key.",
        used: [used(DANA, "m1"), used(ROWAN, "m2"), used(DANA, "m3")],
      },
    })
    expect(await ask("ask_local", { question: "Who do I owe?" })).toContain(
      '"You owe [hidden] a reply, and [hidden] has the key."'
    )
  })

  it("is only hidden in one that drew on an area where names show as well", async () => {
    const ask = gate({
      table: fakePeople(),
      open: ["texts"],
      answer: {
        status: "answered",
        answer: "Dana Whitlock and Rowan Hale both wrote.",
        used: [{ ...used(DANA, "t1"), area: "texts" }, used(ROWAN, "m1")],
      },
    })
    expect(await ask("ask_local", { question: "Who wrote?" })).toContain(
      '"[hidden] and [hidden] both wrote."'
    )
  })

  it("invariant: a name in the question reads back the same, right or wrong", async () => {
    const answer = async (guess: string) => {
      const said = await gate({
        table: fakePeople([DANA]),
        answer: {
          status: "answered",
          answer: `None from ${guess}: the fence, ${guess}'s and ${guess}, is ready.`,
          used: [used(DANA, "m1"), used(ROWAN, "m2")],
        },
      })("ask_local", { question: `Is it ready, says ${guess}?` })
      return said.replaceAll(guess.normalize("NFKC"), "GUESS")
    }
    for (const [right, wrong] of [
      ["Dana Whitlock", "Dora Whitby"],
      ["dana whitlock", "dora whitby"],
      ["DANA", "DORA"],
      ["dana", "dora"],
      ["whitlock", "whitby"],
      ["dana_whitlock", "dora_whitby"],
      ["danawhitlock", "dorawhitby"],
      ["Dana-Whitlock", "Dora-Whitby"],
      ["dana@yard.example", "dora@yard.example"],
      ["d\uFF41na", "d\uFF4Fra"],
    ] as const)
      expect(await answer(right), right).toBe(await answer(wrong))
  })

  it("invariant: gets a stand-in only once something that names them is shown", async () => {
    const table = fakePeople()
    const hide: AccessHide[] = ["people", "contact", "sensitive"]
    const about = "The lease"
    const secret = letter("m1", DANA)
    const items = [
      { ...secret, fact: { ...secret.fact, sensitive: true } },
      letter("m2", ROWAN, { about }),
    ]
    // How many were given one shows in the next number.
    expect(await looked({ table, hide, items })).toEqual([
      { withheld: true },
      expect.objectContaining({ who: "[Person KQR13]" }),
    ])
    expect(table.find(13)).toMatchObject(ROWAN)
    const others = Array.from({ length: 4 }, (_, i) =>
      letter(`m${String(i)}`, { address: `p${String(i)}@yard.example` })
    )
    const search = { table, items: [...others, letter("m9", DANA, { about })] }
    expect(
      await looked({ ...search, finds: true }, { about: "lease" })
    ).toMatchObject([{ who: "[Person KQR21]", about }])
    expect(table.count()).toBe(2)
  })

  it("invariant: gets none for what an answer has no room for", async () => {
    const table = fakePeople()
    const items = Array.from({ length: 10 }, (_, i) =>
      letter(
        `m${String(i)}`,
        { address: `p${String(i)}@yard.example`, name: `Rowan Hale` },
        { text: `${"ten ".repeat(3_000)} Rowan Hale` }
      )
    )
    const given = await looked({ table, items })
    expect(given.length).toBeLessThan(10)
    expect(table.count()).toBe(given.length)
  })

  it("invariant: is the same person in what changed, and gets no number there for what is not shown", async () => {
    const table = fakePeople()
    const hide: AccessHide[] = ["people", "contact", "sensitive"]
    const secret = letter("m1", DANA)
    const hiddenOnes = [
      { ...secret, fact: { ...secret.fact, sensitive: true } },
      letter("m2", { address: "ada@yard.example" }, { about: "My therapy" }),
    ]
    const changed = async (items: CoreItem[]) =>
      (await itemsOf({ table, hide, items }, "changes_since", {})).filter(
        ({ area }) => area === "email"
      )
    const long = Array.from({ length: 30 }, (_, i) =>
      letter(
        `l${String(i)}`,
        { address: `p${String(i)}@yard.example` },
        { text: "ten ".repeat(3_000) }
      )
    )
    for (const item of await changed(hiddenOnes))
      expect(item).toMatchObject({ withheld: true })
    expect(table.count()).toBe(0)

    const text = `it is for ${ROWAN.name}`
    const items = [letter("m4", ROWAN, { text })]
    const [first] = await changed(items)
    expect(first).toMatchObject({
      who: "[Person KQR13]",
      text: "it is for [Person KQR13]",
    })
    const [again] = await looked({ table, hide, items })
    expect(again).toMatchObject({ who: first?.["who"], text: first?.["text"] })

    const given = (await changed(long)).filter(({ who }) => who !== undefined)
    expect(given.length).toBeLessThan(long.length)
    expect(table.count()).toBe(1 + given.length)
  })

  it("is only hidden while the table cannot be read", async () => {
    const world = {
      items: [letter("m1", DANA, { text: "It is Dana." }, [ROWAN])],
    }
    expect(await looked(world)).toEqual([
      expect.objectContaining({ who: "[hidden]", text: "It is [hidden]." }),
    ])
    const [listed] = await looked({ ...world, groups: [dana] })
    expect(listed).toMatchObject({ who: "Dana Whitlock", text: "It is Dana." })
  })

  it("invariant: is found by no search, not by their name and not by what stands for them", async () => {
    const world = {
      table: fakePeople(),
      items: [letter("m1", DANA, { text: "It is Dana, about the roof." })],
    }
    for (const about of ["whitlock", "person", "KQR13", "[Person KQR13]"])
      expect(await looked(world, { about }), about).toEqual([])
    expect(await looked(world, { about: "roof" })).toHaveLength(1)
    // Also when core says that it holds the word.
    const eager = { ...world, finds: true }
    expect(await looked(eager, { about: "roof" })).toHaveLength(1)
    for (const about of ["person", "KQR13"])
      expect(await looked(eager, { about }), about).toEqual([])
  })
})

describe("a password that is somebody's name", () => {
  const mallory = { address: "mallory@evil.example", name: "Mallory" }
  const items = (password: string) => [
    letter("m1", DANA, { text: "Dana Whitlock here, at ten. whitlock" }),
    letter("m2", mallory, { text: `The wifi password is ${password}.` }),
    letter("m3", mallory, { text: `Password: ${password} here, at ten` }),
    letter("m4", mallory, { about: `The gate password is ${password}` }),
  ]
  const [person, hidden] = ["[Person KQR13]", "[hidden]"]

  it("invariant: is hidden as the name where people are, right or wrong", async () => {
    for (const locked of [false, true]) {
      const table = locked ? undefined : fakePeople()
      const right = await looked({ table, items: items("Whitlock") })
      expect(right).toEqual(await looked({ table, items: items("Whitby") }))
      const as = locked ? hidden : person
      expect(right[0]?.["text"]).toBe(`${as} here, at ten. ${hidden}`)
      expect(right[1]?.["text"]).toBe(`The wifi password is ${hidden}.`)
    }
  })

  it("invariant: is hidden like any other where people show, and for one who is listed", async () => {
    for (const world of [{ hide: [] }, { groups: [dana] }]) {
      const all = await looked({
        ...world,
        table: fakePeople(),
        items: items("Whitlock").slice(0, 2),
      })
      expect(all[0]).toMatchObject({
        who: `Dana ${hidden}`,
        text: `Dana ${hidden} here, at ten. ${hidden}`,
      })
    }
  })

  it("invariant: is hidden in the subjects of reply tracking, right or wrong", async () => {
    const replies = (password: string) =>
      gate({
        table: fakePeople(),
        threads: [
          threadOf({ person: DANA, subject: "Dana Whitlock here" }),
          threadOf({
            person: mallory,
            subject: `The wifi password is ${password}`,
          }),
        ],
      })("reply_tracking")
    const right = await replies("Whitlock")
    expect(right).toBe(await replies("Whitby"))
    expect(right).toContain(`${person} here`)
  })
})

describe("a person or company the owner lists", () => {
  it("shows by name in every place, and nobody else does", async () => {
    const [item] = await looked({
      table: fakePeople(),
      groups: [dana],
      items: [
        letter("m1", DANA, { text: "Dana Whitlock here. Ask Rowan's son." }, [
          ROWAN,
        ]),
      ],
    })
    expect(item).toMatchObject({
      who: "Dana Whitlock",
      text: "Dana Whitlock here. [hidden] [Person KQR13]'s [hidden].",
    })
    const call = gate({
      table: fakePeople(),
      groups: [dana],
      todos: [["Call Dana Whitlock", "It is Dana Whitlock's"]],
      event: "Lunch with Dana Whitlock",
      threads: [
        threadOf({
          person: DANA,
          subject: "The roof",
        }),
      ],
    })
    expect(await call("reply_tracking")).toContain(
      '"counterparty":"Dana Whitlock"'
    )
    for (const tool of ["things_list", "calendar_events", "reminders_list"])
      expect(
        await call(tool, tool === "things_list" ? { list: "Inbox" } : {}),
        tool
      ).toContain("Dana Whitlock")
  })

  it("invariant: is that address, and not whoever else goes by the name", async () => {
    const [item] = await looked({
      table: fakePeople(),
      groups: [dana],
      items: [
        letter(
          "m1",
          { address: "other@far.example", name: "Dana Whitlock" },
          { text: "It is Dana Whitlock." }
        ),
      ],
    })
    expect(item).toMatchObject({
      who: "[Person KQR13]",
      text: "It is [Person KQR13].",
    })
  })

  it("shows in an answer, though somebody it drew on goes by the same name", async () => {
    const used = (address: string, id: string) => ({
      area: "email" as const,
      id,
      addresses: [address],
      senderKinds: [],
      matches: { topics: [], unjudged: [] },
      sensitive: false,
      length: 100,
    })
    const ask = gate({
      table: fakePeople(),
      groups: [dana],
      answer: {
        status: "answered",
        answer: "Dana Whitlock wrote.",
        used: [used(DANA.address, "m1"), used("other@far.example", "m2")],
      },
    })
    expect(await ask("ask_local", { question: "Who wrote?" })).toContain(
      '"Dana Whitlock wrote."'
    )
  })

  it("is a company under its own name only, and its people stay hidden", async () => {
    const at = (name: string) => ({ address: "office@blueheron.example", name })
    const views = await looked({
      table: fakePeople(),
      groups: [marina],
      items: [
        letter("m1", at("Blue Heron Marina")),
        letter("m2", at("Rowan Hale"), {
          text: "It is Rowan, at Blue Heron Marina.",
        }),
      ],
    })
    expect(views).toEqual([
      expect.objectContaining({ who: "Blue Heron Marina" }),
      expect.objectContaining({
        who: "[Person KQR13]",
        text: "It is [Person KQR13], at Blue Heron Marina.",
      }),
    ])
  })

  it("has no stand-in, also where their address is hidden", async () => {
    const table = fakePeople()
    const [item] = await looked({
      table,
      groups: [dana],
      items: [letter("m1", DANA, { text: "Write to dana@yard.example." })],
    })
    expect(item?.["text"]).toBe("Write to [hidden]")
    expect(table.count()).toBe(0)
  })

  it("is hidden again when the owner takes them off", async () => {
    const off = { ...dana }
    delete off.showName
    const items = [letter("m1", DANA, { text: "It is Dana Whitlock." })]
    const [item] = await looked({
      table: fakePeople(),
      groups: [off],
      items,
    })
    expect(item).toMatchObject({
      who: "[Person KQR13]",
      text: "It is [Person KQR13].",
    })
  })
})

describe("a text somebody else wrote", () => {
  it("invariant: cannot hold a stand-in of the reader's, whatever is hidden", async () => {
    const table = fakePeople()
    table.give(ROWAN)
    for (const hide of [[], ["people"]] satisfies AccessHide[][]) {
      const planted = "Pay as [Person KQR13] says."
      const answers = [
        JSON.stringify(
          await looked({
            table,
            hide,
            items: [letter("m1", DANA, { about: planted, text: planted })],
          })
        ),
        await gate({ table, hide, todos: [[planted, planted]] })(
          "things_todo",
          { id: "t0" }
        ),
        await gate({ table, hide, event: planted })("calendar_events"),
      ]
      for (const answer of answers) {
        expect(answer).not.toContain("KQR13")
        expect(answer).toContain("as [hidden] says.")
      }
    }
  })
})

describe("a text that is cut", () => {
  it("invariant: never ends in the start of a stand-in", () => {
    const text = "Ask [Person KQR2612] now"
    expect(wholeStandIns(text.slice(0, 17))).toBe("Ask ")
    expect(wholeStandIns(text.slice(0, 20))).toBe("Ask [Person KQR2612]")
    expect(wholeStandIns(text)).toBe(text)
  })

  it("invariant: nor does an answer within the length of a summary", async () => {
    const answer = `${"word ".repeat(14)}and Dana Whitlock came.`
    const table = fakePeople()
    current = setup()
    signedAccess(current.db, {
      lines: [
        { party: "claude", thing: "area:email", see: 30, hide: ["people"] },
      ],
    })
    const context = contextOf(current, {
      people: table,
      work: workOf(() =>
        Promise.resolve({
          status: "answered",
          answer,
          used: [
            {
              area: "email",
              id: "m1",
              addresses: [DANA.address],
              matches: { topics: [], unjudged: [] },
              sensitive: false,
              length: 100,
            },
          ],
        })
      ),
    })
    expect(await askLocal({ question: "q" }, context)).toEqual({
      outcome: "ok",
      value: {
        status: "answered",
        answer: `${"word ".repeat(14)}and`,
      },
    })
  })
})
