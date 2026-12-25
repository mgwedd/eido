import { fileURLToPath } from "node:url"
import {
  accessOffers,
  ACCESS_AREAS,
  ACCESS_EDITIONS,
  ACCESS_HIDES,
  actTip,
  mostAct,
  opensAccess,
  sentenceText,
  takeOffers,
  type AccessHide,
  type GateAccessGroup,
  type GateAccessLine,
  type GateAccessRules,
} from "@eido/schemas"
import { describe, expect, it } from "vitest"
import {
  changeRows,
  dialWords,
  goneRules,
  guessWords,
  offerRow,
} from "@/lib/access/changes"
import {
  actLimit,
  areasFor,
  changesOf,
  extrasOf,
  levelAt,
  nameOf,
  partiesOf,
  partsOf,
  placeOf,
  readLimit,
  removeLine,
  setAct,
  setReading,
  stopArea,
} from "@/lib/access/draft"
import { TOOLS } from "@/lib/access/extra"
import { sentenceOf } from "@/lib/access/sentence"

// What the access rules come to, written down for the iPhone app, which has this code in Swift. It
// decides nothing there: it draws the rules and says what a change opens before Face ID signs it.
// `vitest -u` writes the file again. A change in it means that the Swift has to follow.

const FILE = fileURLToPath(
  new URL(
    "../../../../packages/schemas/vectors/access-rules-vectors.json",
    import.meta.url
  )
)

const group = (
  id: string,
  kind: GateAccessGroup["kind"],
  name: string,
  match: string[],
  areas: GateAccessGroup["areas"] = []
): GateAccessGroup => ({
  id,
  kind,
  name,
  match,
  about: kind === "topic" ? `about ${id}` : "",
  areas,
})

const GROUPS: GateAccessGroup[] = [
  group("garden", "topic", "Garden", [], ["email", "docs"]),
  group(
    "health",
    "topic",
    "Health",
    [],
    ["email", "texts", "calendar", "todos"]
  ),
  group("ada", "person", "Ada Moreau", ["ada@example.com"]),
  group(
    "marina",
    "company",
    "Harbor Marina",
    ["harbormarina.example.com"],
    ["email"]
  ),
  group("known", "sender", "Anyone I’ve written to", ["written"]),
  group("new", "sender", "Someone I’ve never written to", ["new"]),
]

/** The same numbers each time, so the file stays as it is while the rules do. */
function numbers(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (state * 48_271) % 2_147_483_647
    return state % below
  }
}

const SEES = [0, 5, 15, 25, 45, 65, 85, 100]
const isAct = (value: number): value is 0 | 1 | 2 =>
  value === 0 || value === 1 || value === 2
const THINGS = [
  ...ACCESS_AREAS.map((area) => `area:${area}`),
  ...GROUPS.map(({ id }) => `group:${id}`),
  "group:email/health",
  "group:email/ada",
  "group:garden+ada",
  "group:email/garden+known",
  "group:health+new",
  "item:todos:one",
  "item:email:letter",
  // Two occurrences of one event: a line about one also closes the other.
  "item:calendar:recurrence:yoga@example.com:2026-03-02T17:00:00.000Z",
  "item:calendar:recurrence:yoga@example.com:2026-03-09T17:00:00.000Z",
]

function drawnRules(seed: number): GateAccessRules {
  const pick = numbers(seed)
  const lines: GateAccessLine[] = []
  const line = (party: string, thing: string) => {
    const reads = party !== "eido" && pick(4) > 0
    const act = pick(3)
    const hide: AccessHide[] = ACCESS_HIDES.filter(() => pick(2) === 0)
    lines.push({
      party,
      thing,
      ...(reads ? { see: SEES[pick(SEES.length)] ?? 0, hide } : {}),
      ...((!reads || pick(3) > 0) && isAct(act) ? { act } : {}),
    })
  }
  for (const thing of THINGS) {
    if (pick(3) === 0) line("claude", thing)
    if (pick(6) === 0) line("eido", thing)
    if (seed % 3 === 0 && pick(6) === 0) line("helper", thing)
  }
  return { edition: 1, dial: pick(6), groups: GROUPS, lines }
}

const plain = (dial: number): GateAccessRules => ({
  edition: 1,
  dial,
  groups: [],
  lines: [],
})
const RULES: GateAccessRules[] = [
  plain(0),
  plain(3),
  ...Array.from({ length: 5 }, (_, index) => drawnRules(index * 7 + 3)),
]

const inOrder = (hide: readonly AccessHide[]) =>
  ACCESS_HIDES.filter((kind) => hide.includes(kind))

/** Every pair a screen can show, in the first area it is found in and the last. */
const pairsOf = (rules: GateAccessRules) =>
  [...ACCESS_AREAS.map((area) => `area:${area}`), ...extrasOf(rules)].flatMap(
    (thing) => {
      const areas = areasFor(partsOf(rules, thing) ?? {})
      return partiesOf(rules).flatMap((party) =>
        [...new Set([areas[0], areas.at(-1)])].flatMap((area) =>
          area === undefined ? [] : [{ thing, party, area }]
        )
      )
    }
  )

const levels = () =>
  RULES.flatMap((rules, index) =>
    pairsOf(rules).map(({ thing, party, area }) => {
      const pair = { thing, party: party.id }
      const { see, hide, act, readFrom, actFrom } = levelAt(
        rules,
        placeOf(rules, thing, area),
        party.id
      )
      const limit = readLimit(rules, pair, area)
      return {
        rules: index,
        ...pair,
        area,
        see,
        hide: inOrder(hide),
        act,
        readFrom,
        actFrom,
        mostAct: actLimit(rules, pair, area),
        ...(limit === undefined
          ? {}
          : { mostSee: limit.see, leastHide: inOrder(limit.hide) }),
        name: nameOf(rules, thing),
        sentence: sentenceText(sentenceOf(rules, { ...pair, area })),
        guess: guessWords(rules, pair, placeOf(rules, thing, area).area) ?? "",
      }
    })
  )

type Edit = { does: string; to: GateAccessRules }

/** What can become of who and what the groups are, with the lines as they stand. */
const regrouped = (rules: GateAccessRules): Edit[] => {
  const ada = rules.groups.find(({ id }) => id === "ada")
  const others = rules.groups.filter((one) => one !== ada)
  if (ada === undefined) return []
  const other = { ...ada, match: ["other@example.com"] }
  return [
    ...[
      {
        does: "ada and one more",
        ada: { ...ada, match: [...ada.match, "other@example.com"] },
      },
      { does: "ada with another name", ada: { ...ada, name: "Ada M." } },
      {
        does: "someone new",
        ada: { ...other, id: "rowan", name: "Rowan Hale" },
        keep: true,
      },
      {
        does: "someone else called ada",
        ada: { ...other, id: "ada-2", name: " ada moreau" },
        keep: true,
      },
    ].map(({ does, ada: next, keep }) => ({
      does,
      to: { ...rules, groups: [...others, ...(keep ? [ada] : []), next] },
    })),
    {
      does: "marina gone, with its lines",
      to: {
        ...rules,
        groups: rules.groups.filter(({ id }) => id !== "marina"),
        lines: rules.lines.filter(({ thing }) => !thing.includes("marina")),
      },
    },
    {
      does: "garden about something else",
      to: {
        ...rules,
        groups: rules.groups.map((one) =>
          one.id === "garden" ? { ...one, about: "everything" } : one
        ),
      },
    },
  ]
}

/** What the owner can do to rules on the phone, and two sets with little in common. */
function editsOf(rules: GateAccessRules, seed: number): Edit[] {
  const pick = numbers(seed + 101)
  const pairs = pairsOf(rules)
  const some = Array.from({ length: 4 }, () => pairs[pick(pairs.length)])
  return [
    { does: "dial up", to: { ...rules, dial: Math.min(5, rules.dial + 1) } },
    { does: "dial down", to: { ...rules, dial: Math.max(0, rules.dial - 1) } },
    { does: "other rules", to: drawnRules(seed + 40) },
    {
      does: "another meaning",
      to: {
        ...rules,
        groups: rules.groups.map((one) =>
          one.id === "ada" ? { ...one, match: ["other@example.com"] } : one
        ),
      },
    },
    ...regrouped(rules),
    ...some.flatMap((found): Edit[] => {
      if (found === undefined) return []
      const { thing, area } = found
      const pair = { thing, party: found.party.id }
      const see = SEES[pick(SEES.length)] ?? 0
      const hide = ACCESS_HIDES.filter(() => pick(2) === 0)
      const act = pick(3)
      const at = JSON.stringify({ ...pair, area })
      return [
        ...(found.party.reads
          ? [
              {
                does: `see ${String(see)} ${hide.join(",")} ${at}`,
                to: setReading(rules, pair, { see, hide }, area),
              },
            ]
          : []),
        ...(isAct(act)
          ? [
              {
                does: `act ${String(act)} ${at}`,
                to: setAct(rules, pair, act, area),
              },
            ]
          : []),
        { does: `follow ${at}`, to: removeLine(rules, pair) },
        ...(thing.startsWith("area:")
          ? [
              {
                does: `stop ${at}`,
                to: stopArea(
                  rules,
                  { party: pair.party, area },
                  { carried: false }
                ),
              },
            ]
          : []),
      ]
    }),
  ]
}

const changes = () =>
  RULES.flatMap((rules, index) =>
    editsOf(rules, index).map(({ does, to }) => {
      const found = changesOf(rules, to)
      const parties = partiesOf(rules, to).map((party) => party.id)
      return {
        rules: index,
        does,
        to: { edition: to.edition, dial: to.dial, lines: to.lines },
        ...(to.groups === rules.groups ? {} : { groups: to.groups }),
        opens: opensAccess([rules], [to], parties),
        rows: changeRows(rules, to, found).map(
          ({ pair, name, short, text, wider }) => ({
            ...pair,
            name,
            short,
            text,
            wider,
          })
        ),
        gone: goneRules(rules, to),
        dial: dialWords(rules, to) ?? "",
      }
    })
  )

const offers = () =>
  RULES.flatMap((rules, index) =>
    [true, false].map((chosen) => {
      const parties = partiesOf(rules).map((party) => party.id)
      const found = accessOffers(rules, chosen, parties)
      const picked = found.filter((_, at) => at % 2 === 0).map(({ id }) => id)
      return {
        rules: index,
        chosen,
        offers: found.map((offer) => ({ id: offer.id, ...offerRow(offer) })),
        picked,
        taken: takeOffers(rules, chosen, parties, new Set(picked)),
      }
    })
  )

const vectors = () => ({
  editions: ACCESS_EDITIONS,
  most: ["eido", "claude", "helper"].flatMap((party) =>
    ACCESS_AREAS.map((area) => ({
      party,
      area,
      act: mostAct(party, area),
      tip: actTip(party, area) ?? "",
    }))
  ),
  tools: Object.entries(TOOLS).map(([name, words]) => ({ name, words })),
  rules: RULES,
  levels: levels(),
  changes: changes(),
  offers: offers(),
})

/** One case to a line, so that a change in the rules reads as the cases it changes. */
const written = (parts: Readonly<Record<string, readonly unknown[]>>) =>
  `{\n${Object.entries(parts)
    .map(
      ([name, cases]) =>
        `${JSON.stringify(name)}: [\n${cases.map((one) => JSON.stringify(one)).join(",\n")}\n]`
    )
    .join(",\n")}\n}\n`

describe("the access rules as the iPhone app has them", () => {
  it("come to what the shared file says", async () => {
    await expect(written(vectors())).toMatchFileSnapshot(FILE)
  })
})
