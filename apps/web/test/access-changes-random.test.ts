import { expect, test } from "vitest"
import {
  ACCESS_AREAS,
  ACCESS_HIDES,
  groupChanges,
  opensAccess,
  type AccessAct,
  type GateAccessGroup,
  type GateAccessLine,
  type GateAccessRules,
} from "@eido/schemas"
import { changeRows } from "../lib/access/changes"
import { changesOf } from "../lib/access/draft"
import { signedGroupChanges } from "../lib/access/holdings"
import {
  accessRules,
  GARDEN,
  NEW,
  NURSERY,
  ROWAN,
  WRITTEN,
} from "./fixtures/access"

// Two sets of rules drawn at random, the second an edit of the first: lines come, go and change,
// topics are looked for elsewhere, people get other addresses, groups go and the dial turns.

/** The same numbers in the same order on every run. */
const random = (seed: number) => {
  let at = seed
  return (below: number): number => {
    at = (at * 48_271) % 2_147_483_647
    return at % below
  }
}
const next = random(11)
const some = <T>(all: readonly T[], one = 2): T[] =>
  all.filter(() => next(one) === 0)

const PARTIES = ["claude", "eido"]
const THINGS = [
  "garden",
  "shed",
  "rowan-hale",
  "example-nursery",
  "written",
  "new",
  "garden+rowan-hale",
  "garden+written",
  "shed+new",
  "email/garden",
  "docs/garden",
  "texts/shed",
  "calendar/rowan-hale",
]
const idsIn = (thing: string) => thing.slice(thing.indexOf("/") + 1).split("+")

const drawGroups = (): GateAccessGroup[] =>
  [
    { ...GARDEN, areas: some(ACCESS_AREAS) },
    { ...GARDEN, id: "shed", name: "Shed", areas: some(ACCESS_AREAS) },
    {
      ...ROWAN,
      match: ["rowan@example.com", "kai@example.com"].slice(next(2)),
    },
    NURSERY,
    WRITTEN,
    NEW,
  ].filter(
    ({ kind, areas }) =>
      next(8) !== 0 && !(kind === "topic" && areas.length === 0)
  )

/** Eido reads what is connected, so its lines only say what it may do. */
function drawLine(party: string, thing: string): GateAccessLine[] {
  const sees = party !== "eido" && next(3) !== 0
  const acts = next(2) === 0
  if (!sees && !acts) return []
  const act = next(3) as AccessAct
  return [
    {
      party,
      thing,
      ...(sees
        ? {
            see: [0, 5, 15, 25, 45, 60, 100][next(7)] ?? 0,
            hide: some(ACCESS_HIDES, 3),
          }
        : {}),
      ...(acts ? { act } : {}),
    },
  ]
}

function draw(from?: GateAccessRules): GateAccessRules {
  const groups =
    from !== undefined && next(2) === 0 ? from.groups : drawGroups()
  const ids = new Set(groups.map((group) => group.id))
  const things = [
    ...ACCESS_AREAS.map((area) => `area:${area}`),
    ...THINGS.filter((thing) => idsIn(thing).every((id) => ids.has(id))).map(
      (thing) => `group:${thing}`
    ),
    "item:docs:one",
  ]
  const lines = PARTIES.flatMap((party) =>
    things.flatMap((thing) =>
      from !== undefined && next(5) !== 0
        ? from.lines.filter(
            (line) => line.party === party && line.thing === thing
          )
        : next(3) === 0
          ? drawLine(party, thing)
          : []
    )
  )
  const dial = from !== undefined && next(3) !== 0 ? from.dial : next(6)
  return accessRules({ dial, groups, lines })
}

test("invariant: whatever takes the passkey is in a line, for any two sets of rules", () => {
  const unseen: unknown[] = []
  for (let run = 0; run < 500; run++) {
    const saved = draw()
    const draft = draw(saved)
    const changes = changesOf(saved, draft)
    const rows = changeRows(saved, draft, changes)
    const opening = new Set(
      rows
        .filter((row) => row.wider)
        .map(({ pair }) => `${pair.party} ${pair.thing}`)
    )
    // Who or what a name stands for takes the passkey too, and is told in a list of its own.
    const named = groupChanges([saved], draft).map(({ group }) => group.id)
    const told = signedGroupChanges(
      { verified: true, rules: saved },
      draft
    ).map(({ id }) => id)
    // The bar says that nothing changes when there is no line at all.
    if (
      (opening.size > 0 || named.length > 0) !==
        opensAccess([saved], [draft], PARTIES) ||
      named.some((id) => !told.includes(id))
    )
      unseen.push({ saved, draft })
    for (const { party, thing, area, wider, opens } of changes)
      if (
        wider &&
        !opening.has(`${party} ${thing}`) &&
        // What only follows its area is told by the area's own line.
        !(opens.length === 0 && opening.has(`${party} area:${area}`))
      )
        unseen.push({ party, thing, area, saved, draft })
    if (rows.some(({ text }) => /^\s*$|undefined|^nothing of/.test(text)))
      unseen.push({ rows })
  }
  expect(unseen.slice(0, 1)).toEqual([])
})
