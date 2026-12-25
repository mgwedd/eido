import type { DatabaseSync } from "node:sqlite"
import {
  ACCESS_AREAS,
  ACCESS_PARTIES,
  accessRulesProblem,
  areaThing,
  CLOSED_RULES,
  matchEntry,
  opensAccess,
  validateGateAccessRules,
  validateGateAccessValue,
} from "@eido/schemas"
import type { GateAccessRules, GateAccessValue } from "@eido/schemas"
import { databaseMark } from "../audit"
import type { DatabaseMark } from "../audit"
import { payloadHash } from "../canonical"
import {
  controlMark,
  ControlStateError,
  controlTransaction,
  withControlView,
} from "../control-checkpoint"
import type { ControlMark } from "../control-checkpoint"
import {
  NarrowingUnverified,
  storedNarrowing,
  storeNarrowing,
} from "../narrowing"
import {
  OpensAccess,
  OwnerTableInvalid,
  ownerTable,
  refusedOpening,
  OwnerTableUnverified,
} from "../owner-table"
import { decideItem, REMOTE_ASSISTANT, todosLine } from "../decisions/places"
import type { CarriedActs } from "../decisions/places"
import { firstRules } from "./first-rules"

// The owner's access rules as every decision in the gate reads them (ADR 0023). Whoever decides
// passes what this returns to `decide` from @eido/schemas; nothing else says who gets what.

const ACCESS_TARGET = "access-rules"

/** The rules in force are no longer the ones a change was made from. */
export class AccessStale extends Error {
  constructor() {
    super("the access rules changed since you opened them")
    this.name = "AccessStale"
  }
}

/**
 * What is wrong with rules, or undefined. An entry that can match nothing would close nothing. For
 * rules about to be saved, `inForce` is what they replace.
 */
function problem(
  rules: GateAccessRules,
  inForce?: readonly GateAccessRules[]
): string | undefined {
  const lost = rules.groups.find(
    (group) =>
      group.kind !== "sender" &&
      group.match.some((entry) => matchEntry(entry) === undefined)
  )
  return (
    accessRulesProblem(rules, inForce) ??
    (lost === undefined
      ? undefined
      : `${lost.name} has an entry that is no address, domain or phone number`)
  )
}

export const accessTable = ownerTable<GateAccessValue | undefined>({
  target: ACCESS_TARGET,
  table: "approved_access_rules",
  action: "access.rules.changed",
  name: "access rules",
  validate: validateGateAccessValue,
  problem: (value) => (value === undefined ? undefined : problem(value.rules)),
  current: (db, value) => {
    if (value !== undefined) checkNewRules(db, value)
  },
  empty: undefined,
})

/** Refuses rules made from others than those in force, or with something new that does nothing. */
export function checkNewRules(
  db: DatabaseSync,
  { rules, replaces }: GateAccessValue
): void {
  const { layers } = accessState(db)
  if (replaces !== accessHash(layers)) throw new AccessStale()
  const wrong = problem(rules, layers)
  if (wrong !== undefined)
    throw new OwnerTableInvalid(`invalid access rules: ${wrong}`)
}

/**
 * What is left when the rules cannot be verified: nothing for anyone outside the Mac, and eido
 * itself asks before every step, because a line that told it to may be what was lost.
 */
const UNVERIFIED: GateAccessRules = {
  ...CLOSED_RULES,
  lines: ACCESS_AREAS.map((area) => ({
    party: "eido",
    thing: areaThing(area),
    act: 1,
  })),
}

export type AccessState = {
  /** Whether the stored rules match what the owner signed and closed. */
  verified: boolean
  /**
   * Whether the owner has rules of their own: signed ones, or the defaults they were shown and took
   * nothing from, which opens nothing and so was not signed.
   */
  chosen: boolean
  /** The rules in force, for `decide`: what was signed, then what the owner closed since. */
  layers: readonly GateAccessRules[]
  /** The rules are what the owner's earlier settings came to: they have signed none of their own. */
  carriedOver?: true
  /**
   * To-do changes that still do as an earlier setting said. They end when the owner signs rules, or
   * closes anything about to-dos (`linesOnly`).
   */
  carried?: CarriedActs
  /** Tools of the assistant that the owner had switched off, which stay off until they sign rules. */
  off?: ReadonlySet<string>
}

function checkedRules(value: unknown): GateAccessRules {
  const parsed = validateGateAccessRules(value)
  const wrong = parsed.ok
    ? problem(parsed.value)
    : parsed.errors.slice(0, 3).join("; ")
  if (!parsed.ok || wrong !== undefined)
    throw new OwnerTableInvalid(`invalid access rules: ${String(wrong)}`)
  return parsed.value
}

function verifiedState(db: DatabaseSync): AccessState {
  return withControlView(db, () => {
    const signed = accessTable.approved(db)
    const first = signed === undefined ? firstRules(db) : undefined
    const base = signed?.rules ?? first?.rules ?? CLOSED_RULES
    const stored = storedNarrowing(db, ACCESS_TARGET)
    const closed = stored === undefined ? undefined : checkedRules(stored)
    // The first rules leave the dial closed, so a higher one that opened nothing is the answer to
    // the defaults (`takeOffers`), and nobody is asked again.
    const chosen =
      signed !== undefined || (closed !== undefined && closed.dial > 0)
    return {
      verified: true,
      chosen,
      layers: closed === undefined ? [base] : [base, closed],
      ...(first === undefined ? {} : { carriedOver: true as const }),
      ...(first === undefined || first.off.size === 0
        ? {}
        : { off: first.off }),
      // Taking nothing from the defaults changes nothing, so it does not end this either.
      ...(first === undefined ||
      first.carried.size === 0 ||
      closed?.linesOnly === true
        ? {}
        : { carried: first.carried }),
    }
  })
}

type Known = {
  database: DatabaseMark
  control: ControlMark
  state: AccessState
}

const known = new WeakMap<DatabaseSync, Known>()

const unmoved = <T extends object>(a: T, b: T): boolean =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].every(
    (key) => Reflect.get(a, key) === Reflect.get(b, key)
  )

/**
 * The rules in force. Never throws for rules that do not verify: those give next to nothing.
 * Every item of a list asks, so what was verified stands until this process or any other writes a
 * row, or the protected record moves; it is then verified again.
 */
export function accessState(db: DatabaseSync): AccessState {
  const now = { database: databaseMark(db), control: controlMark(db) }
  const last = known.get(db)
  if (
    last !== undefined &&
    unmoved(last.database, now.database) &&
    unmoved(last.control, now.control)
  )
    return last.state
  const state = readState(db)
  // What a transaction has written may still be rolled back, and nothing would show it.
  if (!db.isTransaction) known.set(db, { ...now, state })
  return state
}

function readState(db: DatabaseSync): AccessState {
  try {
    return verifiedState(db)
  } catch (error) {
    if (
      error instanceof ControlStateError ||
      error instanceof NarrowingUnverified ||
      error instanceof OwnerTableInvalid ||
      error instanceof OwnerTableUnverified
    )
      return { verified: false, chosen: false, layers: [UNVERIFIED] }
    throw error
  }
}

/** The layers every decision reads. */
export const accessLayers = (db: DatabaseSync): readonly GateAccessRules[] =>
  accessState(db).layers

/** What a change names as the rules it replaces. */
export const accessHash = (layers: readonly GateAccessRules[]): string =>
  payloadHash(layers)

/**
 * Whether new defaults would be offered for nobody: no assistant is linked to this Mac, and the
 * owner has not chosen anything yet. Then nothing waits for them.
 */
export const offeredToNobody = (
  { verified, chosen }: AccessState,
  assistant: boolean
): boolean => verified && !assistant && !chosen

/** Every party with a line in any of the rules, and every one eido knows. */
export function partiesIn(layers: readonly GateAccessRules[]): string[] {
  return [
    ...new Set([
      ...ACCESS_PARTIES.map((party) => party.id),
      ...layers.flatMap((layer) => layer.lines.map((line) => line.party)),
    ]),
  ]
}

/**
 * Whether a closing is about to-dos for the party whose tools were once set one by one: its line for
 * them, what one that no line names gets, or the whole dial turned down.
 */
function touchesTodos(
  before: GateAccessRules,
  after: GateAccessRules
): boolean {
  const own = (rules: GateAccessRules) =>
    payloadHash([
      todosLine(rules) ?? null,
      decideItem([rules], REMOTE_ASSISTANT, { area: "todos" }),
    ])
  return after.dial < before.dial || own(before) !== own(after)
}

function sentRules(value: unknown): GateAccessValue {
  const parsed = validateGateAccessValue(value)
  if (!parsed.ok)
    throw new OwnerTableInvalid(
      `invalid access rules: ${parsed.errors.slice(0, 3).join("; ")}`
    )
  return { ...parsed.value, rules: checkedRules(parsed.value.rules) }
}

const sameRules = (
  sent: GateAccessRules,
  { layers }: Pick<AccessState, "layers">
): boolean => payloadHash(sent) === payloadHash(layers.at(-1))

/** The rules a closing puts in force on top of these. Throws when they would open anything. */
function closing(
  now: Pick<AccessState, "layers" | "carried">,
  { rules: sent, replaces }: GateAccessValue
): GateAccessRules {
  const { layers, carried } = now
  if (replaces !== accessHash(layers)) throw new AccessStale()
  const wrong = problem(sent, layers)
  if (wrong !== undefined)
    throw new OwnerTableInvalid(`invalid access rules: ${wrong}`)
  const last = layers.at(-1)
  // Any closing about to-dos ends what earlier settings let run there. So does sending the rules as
  // they stand: a to-do line that allows nothing already has nothing left to turn down.
  const ends =
    carried !== undefined &&
    (last === undefined || sameRules(sent, now) || touchesTodos(last, sent))
  const rules: GateAccessRules = ends ? { ...sent, linesOnly: true } : sent
  if (opensAccess(layers, [rules], partiesIn([...layers, rules])))
    throw new OpensAccess("access rules")
  return rules
}

/**
 * Puts rules in force that only take access away, with no signature. Refused when they would let
 * any party get or do more anywhere than the rules in force. They are kept beside the signed rules,
 * not in their place, so even one that got past this check could not let more through than those.
 */
export function closeAccess(db: DatabaseSync, value: unknown): void {
  const sent = sentRules(value)
  const current = accessState(db)
  if (
    sent.replaces === accessHash(current.layers) &&
    sameRules(sent.rules, current) &&
    current.carried === undefined
  )
    return
  refusedOpening(db, ACCESS_TARGET, () => {
    controlTransaction(db, "narrowing", () => {
      storeNarrowing(db, ACCESS_TARGET, closing(verifiedState(db), sent))
    })
  })
}

/** What every step would be decided by after a closing, which is refused as `closeAccess` does. */
export function afterClosing(
  db: DatabaseSync,
  value: unknown
): Pick<AccessState, "layers" | "carried"> {
  const { layers, carried } = accessState(db)
  const rules = closing(
    { layers, ...(carried && { carried }) },
    sentRules(value)
  )
  return {
    layers: [...layers.slice(0, 1), rules],
    ...(carried === undefined || rules.linesOnly === true ? {} : { carried }),
  }
}
