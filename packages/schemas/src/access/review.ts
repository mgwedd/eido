import type { AccessArea, GateAccessRules } from "../generated/types"
import { areaThing, decide, noWider, parseThing } from "./decide"
import type { AccessDecision } from "./decide"
import { ACCESS_AREAS, LATEST_EDITION, SUGGESTED_DIAL } from "./model"

// The one list of what eido's newest defaults would open that the owner's rules do not (ADR 0023).
// It is worked out from the published dial, so whoever adds a party or a default has nothing else
// to add. Nothing opens until the owner has picked from it and signed; what they leave out stays
// as it is today, as a line of its own.

export type AccessOffer = {
  /** `party area`, to pick it by. */
  id: string
  party: string
  area: AccessArea
  before: AccessDecision
  after: AccessDecision
}

/** The rules as the newest defaults would have them, before the owner picks. */
function suggested(rules: GateAccessRules, chosen: boolean): GateAccessRules {
  return {
    ...rules,
    edition: LATEST_EDITION,
    dial: chosen ? rules.dial : SUGGESTED_DIAL,
    // Until the owner chose, an area's line only repeats an earlier setting. What they had eido
    // itself wait for stays.
    lines: chosen
      ? rules.lines
      : rules.lines.filter(
          (line) =>
            line.party === "eido" || parseThing(line.thing)?.kind !== "area"
        ),
  }
}

const at = (rules: GateAccessRules, area: AccessArea, party: string) =>
  decide([rules], { area, groups: [] }, party)

/** What taking up an offer gives: the new default, and nothing less than the owner has today. */
function added(before: AccessDecision, after: AccessDecision): AccessDecision {
  const read = noWider(after, before) ? before : after
  const act = after.act < before.act ? before : after
  return {
    see: read.see,
    hide: read.hide,
    ...(read.when === undefined ? {} : { when: read.when }),
    readFrom: read.readFrom,
    act: act.act,
    actFrom: act.actFrom,
  }
}

const same = (a: AccessDecision, b: AccessDecision) =>
  noWider(a, b) && noWider(b, a) && a.act === b.act

/** What the newest defaults would open, for the owner to pick from. */
export function accessOffers(
  rules: GateAccessRules,
  chosen: boolean,
  parties: readonly string[]
): AccessOffer[] {
  const next = suggested(rules, chosen)
  return parties.flatMap((party) =>
    ACCESS_AREAS.flatMap((area) => {
      const before = at(rules, area, party)
      const after = added(before, at(next, area, party))
      return same(before, after)
        ? []
        : [{ id: `${party} ${area}`, party, area, before, after }]
    })
  )
}

/**
 * The rules with the picked offers taken up. An offer adds to what the owner has and takes nothing
 * away; whatever they did not pick, and whatever the defaults would narrow, stays as it is today.
 */
export function takeOffers(
  rules: GateAccessRules,
  chosen: boolean,
  parties: readonly string[],
  picked: ReadonlySet<string>
): GateAccessRules {
  const next = suggested(rules, chosen)
  const kept = parties.flatMap((party) =>
    ACCESS_AREAS.flatMap((area) => {
      const before = at(rules, area, party)
      const after = at(next, area, party)
      const want = picked.has(`${party} ${area}`)
        ? added(before, after)
        : before
      if (same(want, after)) return []
      const { see, hide, act, when } = want
      return [
        {
          party,
          thing: areaThing(area),
          see,
          hide: [...hide],
          act,
          ...(when === undefined ? {} : { when }),
        },
      ]
    })
  )
  const replaced = new Set(kept.map(({ party, thing }) => `${party} ${thing}`))
  return {
    ...next,
    lines: [
      ...next.lines.filter(
        ({ party, thing }) => !replaced.has(`${party} ${thing}`)
      ),
      ...kept,
    ],
  }
}
