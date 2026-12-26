import {
  ACCESS_AREAS,
  ACCESS_DIAL,
  ACCESS_EDITIONS,
  ACCESS_HIDES,
  ACCESS_PARTIES,
  actShort,
  accessChanges,
  areaThing,
  AREA_WORDS,
  decide,
  groupAreas,
  groupChanges,
  groupThing,
  itemThing,
  joinReading,
  levelWords,
  shortLevelWords,
  mostAct,
  noWider,
  parseThing,
  possibleAreas,
  SENDER_KINDS,
  type AccessAct,
  type AccessArea,
  type AccessChange,
  type AccessConfirm,
  type AccessDecision,
  type AccessHide,
  type AccessParty,
  type AccessPlace,
  type DialTick,
  type GateAccessGroup,
  type GateAccessLine,
  type GateAccessRules,
  type GateAccessView,
} from "@eido/schemas"

// Editing the access rules (ADR 0023). Every question about who gets what goes to the shared
// `decide` and `accessChanges`; this only changes the document they read and names what they found.

/** One line of the graph: a thing and a party. */
export type AccessPair = { thing: string; party: string }

/** Every party eido knows, then any other the rules draw a line to. */
export function partiesOf(
  ...layers: readonly GateAccessRules[]
): readonly AccessParty[] {
  const known = new Set(ACCESS_PARTIES.map((party) => party.id))
  const others = new Set(
    layers.flatMap((rules) => rules.lines.map((line) => line.party))
  )
  return [
    ...ACCESS_PARTIES,
    ...[...others]
      .filter((id) => !known.has(id))
      .map((id): AccessParty => ({
        id,
        name: id,
        zone: "outside",
        reads: true,
      })),
  ]
}

/** What a line's `thing` is made of: the blanks it fills. */
export type AccessParts = {
  area?: AccessArea
  item?: string
  topic?: GateAccessGroup
  who?: GateAccessGroup
}

/** Undefined when it starts at an area or a group these rules do not have. */
export function partsOf(
  rules: GateAccessRules,
  thing: string
): AccessParts | undefined {
  const parsed = parseThing(thing)
  // The line for one conversation is drawn by the email that opened it, never on this page.
  if (parsed === undefined || parsed.kind === "conversation") return undefined
  if (parsed.kind === "area") return { area: parsed.area }
  if (parsed.kind === "item") return { area: parsed.area, item: parsed.id }
  const groups = rules.groups.filter((group) => parsed.ids.includes(group.id))
  if (groups.length !== parsed.ids.length) return undefined
  const topic = groups.find((group) => group.kind === "topic")
  const who = groups.find((group) => group.kind !== "topic")
  return {
    ...(parsed.area === undefined ? {} : { area: parsed.area }),
    ...(topic === undefined ? {} : { topic }),
    ...(who === undefined ? {} : { who }),
  }
}

/** The `thing` for the blanks filled, or undefined when none is. */
export function thingOf({
  area,
  item,
  topic,
  who,
}: AccessParts): string | undefined {
  if (item !== undefined && area !== undefined) return itemThing(area, item)
  const first = topic ?? who
  if (first === undefined)
    return area === undefined ? undefined : areaThing(area)
  return groupThing(first.id, {
    ...(area === undefined ? {} : { area }),
    ...(topic === undefined || who === undefined ? {} : { from: who.id }),
  })
}

/** The group a `thing` is, when it is one group and nothing else. */
export const groupOf = (
  rules: GateAccessRules,
  thing: string
): GateAccessGroup | undefined =>
  rules.groups.find((group) => groupThing(group.id) === thing)

/** The areas a combination counts in: the one it names, or those all its groups count in. */
export const areasFor = ({
  area,
  topic,
  who,
}: AccessParts): readonly AccessArea[] =>
  ACCESS_AREAS.filter(
    (one) =>
      (area === undefined || area === one) &&
      [topic, who].every(
        (group) => group === undefined || groupAreas(group).includes(one)
      )
  )

/** The one place of a thing to show, in `area` when the thing is found there. */
export function placeOf(
  rules: GateAccessRules,
  thing: string,
  area: AccessArea
): AccessPlace {
  const parts = partsOf(rules, thing) ?? {}
  if (parts.item !== undefined)
    return { area: parts.area ?? area, groups: [], item: parts.item }
  const areas = areasFor(parts)
  return {
    area: areas.includes(area) ? area : (areas[0] ?? area),
    groups: [parts.topic, parts.who].flatMap((group) =>
      group === undefined ? [] : [{ id: group.id, sure: 100 }]
    ),
  }
}

/** A kind of sender reads on from the words before it. */
export const midSentence = (group: GateAccessGroup): string =>
  group.kind === "sender"
    ? group.name.charAt(0).toLowerCase() + group.name.slice(1)
    : group.name

export function nameOf(rules: GateAccessRules, thing: string): string {
  if (thing === "dial") return "The main dial"
  const { area, item, topic, who } = partsOf(rules, thing) ?? {}
  const where = area === undefined ? "" : AREA_WORDS[area]
  if (item !== undefined) return `One item in ${where}`
  const name =
    topic === undefined
      ? who?.name
      : who === undefined
        ? topic.name
        : `${topic.name} from ${midSentence(who)}`
  if (name === undefined) return where
  return where === "" ? name : `${name} in ${where}`
}

/** Whether it names a kind of sender that anyone can be, so a line from it only takes away. */
export const onlyCloses = (rules: GateAccessRules, thing: string): boolean => {
  const who = partsOf(rules, thing)?.who
  return (
    who?.kind === "sender" &&
    !SENDER_KINDS.some((kind) => kind.opens && who.match.includes(kind.id))
  )
}

/** What a party gets and may do, never more than eido can do there at all. */
export function levelAt(
  rules: GateAccessRules,
  place: AccessPlace,
  party: string
): AccessDecision {
  const level = decide([rules], place, party)
  const most = mostAct(party, place.area)
  return level.act > most ? { ...level, act: most } : level
}

export const lineOf = (
  rules: GateAccessRules,
  { thing, party }: AccessPair
): GateAccessLine | undefined =>
  rules.lines.find((line) => line.thing === thing && line.party === party)

/** Puts a line in the place of the pair's own; one that sets nothing is taken out. */
export function withLine(
  rules: GateAccessRules,
  pair: AccessPair,
  line: Omit<GateAccessLine, "party" | "thing">
): GateAccessRules {
  const empty = line.see === undefined && line.act === undefined
  const next = { party: pair.party, thing: pair.thing, ...line }
  const drawn = lineOf(rules, pair)
  return {
    ...rules,
    lines:
      drawn === undefined
        ? empty
          ? rules.lines
          : [...rules.lines, next]
        : rules.lines.flatMap((old) =>
            old === drawn ? (empty ? [] : [next]) : [old]
          ),
  }
}

const inOrder = (hide: readonly AccessHide[]) =>
  ACCESS_HIDES.filter((kind) => hide.includes(kind))

/**
 * The most this pair can get, or undefined when that is everything. A kind of sender anyone can be
 * only takes away, so a line from it never gives more than there is without it.
 */
export function readLimit(
  rules: GateAccessRules,
  pair: AccessPair,
  area: AccessArea
): { see: number; hide: readonly AccessHide[] } | undefined {
  if (!onlyCloses(rules, pair.thing)) return undefined
  const without = removeLine(rules, pair)
  return levelAt(without, placeOf(without, pair.thing, area), pair.party)
}

export function setReading(
  rules: GateAccessRules,
  pair: AccessPair,
  reading: { see: number; hide: readonly AccessHide[] },
  area: AccessArea
): GateAccessRules {
  const act = lineOf(rules, pair)?.act
  const most = readLimit(rules, pair, area)
  const { see, hide } =
    most === undefined ? reading : joinReading(reading, most)
  return withLine(rules, pair, {
    see,
    hide: inOrder(hide),
    ...(act === undefined ? {} : { act }),
  })
}

/** Takes the pair's line out, so it follows the next wider setting again. */
export const removeLine = (
  rules: GateAccessRules,
  pair: AccessPair
): GateAccessRules => withLine(rules, pair, {})

/** Drops one half of a line, so it follows the next wider setting again. */
export function resetPart(
  rules: GateAccessRules,
  pair: AccessPair,
  part: "reading" | "act"
): GateAccessRules {
  const line = lineOf(rules, pair)
  if (line === undefined) return rules
  const { see, hide, act } = line
  return withLine(
    rules,
    pair,
    part === "reading"
      ? act === undefined
        ? {}
        : { act }
      : see === undefined
        ? {}
        : { see, hide: hide ?? [] }
  )
}

/**
 * The most this pair can be allowed to do. A topic is a guess and some kinds of sender can be
 * anyone, so those only hold steps back.
 */
export function actLimit(
  rules: GateAccessRules,
  pair: AccessPair,
  area: AccessArea
): AccessAct {
  if (
    partsOf(rules, pair.thing)?.topic === undefined &&
    !onlyCloses(rules, pair.thing)
  )
    return mostAct(pair.party, placeOf(rules, pair.thing, area).area)
  const without = resetPart(rules, pair, "act")
  return levelAt(without, placeOf(without, pair.thing, area), pair.party).act
}

/**
 * Sets what the party may do. At the most it could do with no line of its own the line has nothing
 * to say, so it goes: a topic could not raise it, and elsewhere it would only repeat the wider one.
 */
export function setAct(
  rules: GateAccessRules,
  pair: AccessPair,
  act: AccessAct,
  area: AccessArea
): GateAccessRules {
  const without = resetPart(rules, pair, "act")
  const most = actLimit(rules, pair, area)
  if (
    act >= most &&
    levelAt(without, placeOf(without, pair.thing, area), pair.party).act >= most
  )
    return without
  const line = lineOf(rules, pair)
  return withLine(rules, pair, {
    ...(line?.see === undefined
      ? {}
      : { see: line.see, hide: line.hide ?? [] }),
    act,
  })
}

/** Nothing gets through and nothing may be done, whatever the wider settings say. */
export const closePair = (
  rules: GateAccessRules,
  pair: AccessPair,
  reads: boolean
): GateAccessRules =>
  withLine(rules, pair, {
    ...(reads ? { see: 0, hide: [...ACCESS_HIDES] } : {}),
    act: 0,
  })

const readsAnything = (rules: GateAccessRules, party: string): boolean =>
  partiesOf(rules).find((one) => one.id === party)?.reads === true

/** Whether a rule by itself lets something through, or lets something be done. */
function gives(rules: GateAccessRules, line: GateAccessLine): boolean {
  if ((line.see ?? 0) > 0) return !onlyCloses(rules, line.thing)
  // A topic only ever holds a change back.
  return (
    (line.act ?? 0) > 0 &&
    partsOf(rules, line.thing)?.topic === undefined &&
    !onlyCloses(rules, line.thing)
  )
}

/**
 * A party gets nothing from an area any more, or with `changes` only may change nothing there.
 * Every rule of theirs that counts in the area is closed with it, because a closer one would go on
 * letting things through; one that counts elsewhere too stays as it is there. With `carried`, to-do
 * changes that still run from an earlier setting end as well.
 */
export function stopArea(
  rules: GateAccessRules,
  { party, area }: { party: string; area: AccessArea },
  {
    what = "all",
    carried = false,
  }: { what?: "all" | "changes"; carried?: boolean } = {}
): GateAccessRules {
  const reads = what === "all" && readsAnything(rules, party)
  const shut = (line: GateAccessLine | undefined) => {
    const { see, hide } = line ?? {}
    return reads
      ? { see: 0, hide: [...ACCESS_HIDES], act: 0 as const }
      : {
          ...(see === undefined ? {} : { see, hide: hide ?? [] }),
          act: 0 as const,
        }
  }
  let next = rules
  for (const line of rules.lines) {
    if (line.party !== party) continue
    const parts = partsOf(rules, line.thing)
    if (parts === undefined) continue
    const counts = areasFor(parts)
    if (!counts.includes(area)) continue
    if (what === "changes" ? (line.act ?? 0) === 0 : !gives(rules, line))
      continue
    const thing =
      parts.area !== undefined || counts.length === 1
        ? line.thing
        : (thingOf({ ...parts, area }) ?? line.thing)
    const pair = { party, thing }
    // One that names the area already has its own turn.
    if (thing === line.thing || lineOf(rules, pair) === undefined)
      next = withLine(next, pair, shut(lineOf(rules, pair)))
  }
  const own = { party, thing: areaThing(area) }
  next = withLine(next, own, shut(lineOf(rules, own)))
  return carried && area === "todos" && party !== "eido"
    ? { ...next, linesOnly: true }
    : next
}

/** A rule that goes on giving something, and the areas where it does. */
export type Still = { pair: AccessPair; areas: AccessArea[] }

/**
 * The rules that go on letting this party have something once `pair` is closed: those inside an
 * area, or those about the same topic or sender elsewhere or from someone.
 */
export function stillGives(rules: GateAccessRules, pair: AccessPair): Still[] {
  const closed = partsOf(rules, pair.thing)
  if (closed === undefined || closed.item !== undefined) return []
  const idsOf = ({ topic, who }: AccessParts) =>
    [topic, who].flatMap((group) => (group === undefined ? [] : [group.id]))
  const own = idsOf(closed)
  if (own.length === 0 && closed.area === undefined) return []
  const lines = rules.lines.flatMap((line) => {
    if (line.party !== pair.party) return []
    const parts = partsOf(rules, line.thing)
    return parts === undefined ? [] : [{ line, parts, ids: idsOf(parts) }]
  })
  return lines.flatMap(({ line, parts, ids }): Still[] => {
    if (line.thing === pair.thing || !gives(rules, line)) return []
    if (!own.every((id) => ids.includes(id))) return []
    // Only rules about no more than this one bear on what it gives.
    const near: GateAccessRules = {
      ...rules,
      groups: [parts.topic, parts.who].filter((group) => group !== undefined),
      lines: lines
        .filter((other) => other.ids.every((id) => ids.includes(id)))
        .map((other) => other.line),
    }
    const areas = areasFor(parts).filter((area) => {
      if (own.length === 0 && area !== closed.area) return false
      const { see, act } = levelAt(
        near,
        placeOf(near, line.thing, area),
        pair.party
      )
      return see > 0 || act > 0
    })
    return areas.length === 0
      ? []
      : [{ pair: { thing: line.thing, party: line.party }, areas }]
  })
}

/** What a line starts with when it is drawn from nothing: who and when, all else hidden. */
const DRAWN = 15

export function drawLine(
  rules: GateAccessRules,
  pair: AccessPair,
  area: AccessArea
): GateAccessRules {
  const party = partiesOf(rules).find((known) => known.id === pair.party)
  const level = levelAt(rules, placeOf(rules, pair.thing, area), pair.party)
  return party?.reads !== true ||
    level.see > 0 ||
    readLimit(rules, pair, area) !== undefined
    ? rules
    : setReading(rules, pair, { see: DRAWN, hide: ACCESS_HIDES }, area)
}

/** Adds a group, or puts it in the place of the one with its id. */
export const saveGroup = (
  rules: GateAccessRules,
  group: GateAccessGroup
): GateAccessRules => ({
  ...rules,
  groups: rules.groups.some((old) => old.id === group.id)
    ? rules.groups.map((old) => (old.id === group.id ? group : old))
    : [...rules.groups, group],
})

const names = (thing: string, id: string): boolean => {
  const parsed = parseThing(thing)
  return parsed?.kind === "group" && parsed.ids.includes(id)
}

/** Takes a group out, with every line that names it. */
export const removeGroup = (
  rules: GateAccessRules,
  id: string
): GateAccessRules => ({
  ...rules,
  groups: rules.groups.filter((group) => group.id !== id),
  lines: rules.lines.filter((line) => !names(line.thing, id)),
})

/** The rules with a suggested line in place. Undefined when its group is no longer there. */
export function withSuggestion(
  rules: GateAccessRules,
  { party, thing, ...line }: GateAccessLine
): GateAccessRules | undefined {
  return partsOf(rules, thing) === undefined
    ? undefined
    : withLine(rules, { party, thing }, line)
}

/** Most of two lists are the same objects, so only what differs is looked into. */
const sameList = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a === b ||
  (a.length === b.length &&
    a.every(
      (one, i) => one === b[i] || JSON.stringify(one) === JSON.stringify(b[i])
    ))

export const sameRules = (a: GateAccessRules, b: GateAccessRules): boolean =>
  a.edition === b.edition &&
  a.dial === b.dial &&
  a.linesOnly === b.linesOnly &&
  sameList(a.groups, b.groups) &&
  sameList(a.lines, b.lines)

/** Everything the draft changes, for every party in either set of rules. */
export const changesOf = (
  saved: GateAccessRules,
  draft: GateAccessRules
): AccessChange[] => {
  if (saved === draft) return []
  const same =
    saved.edition === draft.edition &&
    saved.dial === draft.dial &&
    saved.groups === draft.groups
  const lines = (rules: GateAccessRules, party: string) =>
    rules.lines.filter((line) => line.party === party)
  return accessChanges(
    [saved],
    [draft],
    partiesOf(saved, draft)
      .map((party) => party.id)
      .filter((id) => {
        // A drag moves one party's line, and nothing changes for the others.
        if (!same) return true
        const now = lines(draft, id)
        const was = lines(saved, id)
        return (
          now.length !== was.length || now.some((line, i) => line !== was[i])
        )
      })
  )
}

/**
 * How saving is confirmed: the passkey when something opens, and when a group's name comes to stand
 * for something else, since every rule about it goes by that. Rules eido could not verify are
 * nobody's yet, so putting any in their place is signed too.
 */
export const saveStrength = (
  view: Pick<GateAccessView, "verified" | "rules">,
  draft: GateAccessRules,
  changes: readonly AccessChange[] = changesOf(view.rules, draft)
): AccessConfirm =>
  !view.verified ||
  changes.some((change) => change.wider) ||
  groupChanges([view.rules], draft).length > 0
    ? "passkey"
    : "tap"

/** The rules that hold back what the main dial would give, and those that go further than it. */
export function besideDial(rules: GateAccessRules): {
  held: AccessPair[]
  further: AccessPair[]
} {
  const areaLines = rules.lines.filter((line) => line.thing.startsWith("area:"))
  const held: AccessPair[] = []
  const further: AccessPair[] = []
  for (const line of rules.lines) {
    const { thing, party } = line
    const parts = partsOf(rules, thing)
    if (parts === undefined) continue
    const groups = [parts.topic, parts.who].filter(
      (group) => group !== undefined
    )
    // Only the area's rule and this one bear on the place, and with 300 groups that is quicker.
    const near: GateAccessRules = {
      ...rules,
      groups,
      lines: areaLines.includes(line) ? [line] : [...areaLines, line],
    }
    const without: GateAccessRules = {
      ...near,
      lines: near.lines.filter((other) => other !== line),
    }
    const bare: GateAccessRules = { ...rules, groups, lines: [] }
    let more = false
    let less = false
    for (const area of areasFor(parts)) {
      const place = placeOf(near, thing, area)
      const now = levelAt(near, place, party)
      // It may only follow its area, whose own rule is told by itself.
      if (sameLevel(now, levelAt(without, place, party))) continue
      const dial = levelAt(bare, place, party)
      more ||= !noWider(now, dial) || now.act > dial.act
      less ||= !noWider(dial, now) || now.act < dial.act
    }
    if (more) further.push({ thing, party })
    else if (less) held.push({ thing, party })
  }
  return { held, further }
}

/** The main dial's stops as these rules know them: the ones published when they were signed. */
export const dialOf = (
  rules: Pick<GateAccessRules, "edition">
): readonly DialTick[] => ACCESS_EDITIONS[rules.edition - 1] ?? ACCESS_DIAL

export const dialNameOf = (rules: GateAccessRules): string =>
  dialOf(rules)[rules.dial]?.name ?? "Closed"

/** What a party gets and may do, in a few words. eido reads everything, so only what it may do shows. */
export const levelText = (
  party: AccessParty,
  level: AccessDecision,
  area: AccessArea
): string =>
  party.reads
    ? levelWords(level, area)
    : level.act === 0
      ? "Changes nothing"
      : actShort(level.act)

/** The same where a node is small. What it leaves out, its line draws and its label says. */
export const shortLevelText = (
  party: AccessParty,
  level: AccessDecision
): string =>
  party.reads || level.act > 0
    ? shortLevelWords({ ...level, see: party.reads ? level.see : 0 })
    : "Changes nothing"

/** Whether two results look and work the same. */
export const sameLevel = (a: AccessDecision, b: AccessDecision): boolean =>
  a.act === b.act &&
  a.see === b.see &&
  (a.see === 0 || (noWider(a, b) && noWider(b, a)))

/** Every group, then every combination and single item with a line of its own. */
export const extrasOf = (rules: GateAccessRules): string[] => [
  ...new Set([
    ...rules.groups.map((group) => groupThing(group.id)),
    ...rules.lines
      .map((line) => line.thing)
      .filter((thing) => !thing.startsWith("area:")),
  ]),
]

const linesByThing = (
  rules: GateAccessRules
): Map<string, GateAccessLine[]> => {
  const found = new Map<string, GateAccessLine[]>()
  for (const line of rules.lines) {
    const lines = found.get(line.thing)
    if (lines === undefined) found.set(line.thing, [line])
    else lines.push(line)
  }
  return found
}

/**
 * The few of them the graph has room for: the one selected, then what the draft changes, then the
 * ones with a line. The rest are in the list.
 */
export function shownExtras(
  saved: GateAccessRules,
  draft: GateAccessRules,
  selected: string,
  room: number
): { shown: string[]; rest: number } {
  const extras = extrasOf(draft)
  const all =
    selected.startsWith("area:") || extras.includes(selected)
      ? extras
      : [...extras, selected]
  const was = linesByThing(saved)
  const now = linesByThing(draft)
  const rank = (thing: string) =>
    thing === selected
      ? 0
      : JSON.stringify(was.get(thing)) !== JSON.stringify(now.get(thing))
        ? 1
        : now.has(thing)
          ? 2
          : 3
  const ranks = new Map(all.map((thing) => [thing, rank(thing)]))
  const kept = new Set(
    [...all]
      .sort((a, b) => (ranks.get(a) ?? 3) - (ranks.get(b) ?? 3))
      .slice(0, room)
  )
  return {
    shown: all.filter((thing) => kept.has(thing)),
    rest: all.length - kept.size,
  }
}

const sourceOf = (rules: GateAccessRules, from: string): string =>
  from === "dial" ? "the main dial" : `your ${nameOf(rules, from)} rule`

/** Where one half of a result came from, for the rule it is shown on. Null when the main dial says it. */
export const sourceWords = (
  rules: GateAccessRules,
  from: string,
  thing: string
): string | null =>
  from === thing
    ? "Set here"
    : from === "dial"
      ? null
      : `Set by ${sourceOf(rules, from)}`

/** "Set by the main dial." Where two rules decide, it says which decides what. */
export function decidedBy(
  rules: GateAccessRules,
  { readFrom, actFrom }: Pick<AccessDecision, "readFrom" | "actFrom">,
  acts: boolean
): string {
  const read = sourceOf(rules, readFrom)
  return !acts || readFrom === actFrom
    ? `Set by ${read}.`
    : `What it gets is set by ${read}, what it may do by ${sourceOf(rules, actFrom)}.`
}

/** The group counting in one area more, or one less. All it can, for a person, is none named. */
export function toggleArea(
  rules: GateAccessRules,
  group: GateAccessGroup,
  area: AccessArea
): GateAccessRules {
  const now = groupAreas(group)
  const most = possibleAreas(group)
  const next = most.filter((one) =>
    one === area ? !now.includes(one) : now.includes(one)
  )
  if (next.length === 0) return rules
  const everywhere = group.kind !== "topic" && next.length === most.length
  return saveGroup(rules, { ...group, areas: everywhere ? [] : next })
}
