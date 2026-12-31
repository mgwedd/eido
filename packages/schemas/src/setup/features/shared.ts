// The two checks every connection has, with the same codes for each, so the gate and core report
// them with one function: `<id>.connection` is the gate's (can eido reach it, is it allowed to),
// `<id>.sync` is core's (did what was read go in). A connection that is off has no `sync` fact, and
// core sends `failing` only while the gate says the connection works, so one cause is told once.
import type { CheckWords, SetupAction, SetupCheck } from "../model"

/** Opens the card of one connection, by the gate's name for it. */
export const openConnection = <const Label extends string>(
  label: Label,
  connector: string
) =>
  ({
    kind: "open",
    label,
    thing: "connections",
    params: { connector },
  }) as const satisfies SetupAction

/** A page of eido's own guides. They are public, and hold nothing about the owner. */
export const guide = (label: string, path: string) =>
  ({
    kind: "link",
    label,
    url: `https://github.com/mgwedd/eido/blob/main/${path}`,
  }) as const satisfies SetupAction

/** eido removes its own old versions by itself, so what is left to remove is the person's. */
export const makeRoom = {
  kind: "mac",
  label: "Make room on the Mac",
  pane: "storage",
  where: "Storage",
} as const satisfies SetupAction

type ConnectionCode =
  | "healthy"
  | "off"
  | "refused"
  | "not-answering"
  | "retrying"
  | "offline"
  | "slowed"
  | "daily-limit"
  | "signed-out"
  | "changed"
  | "review"
  | "turned-off"

/**
 * The answers that prove a connection was made, a passing trouble included: the doctor speaks of
 * that, and nobody is asked to connect again because the internet was away.
 */
export const CONNECTED = [
  "healthy",
  "not-answering",
  "retrying",
  "offline",
  "slowed",
  "daily-limit",
  "signed-out",
  "review",
] as const satisfies readonly ConnectionCode[]

export function connection<
  const Id extends string,
  const Extra extends string = never,
>(input: {
  id: Id
  /** As the person knows it: "Gmail". */
  name: string
  /** What stops while it does not work: "No new Gmail reaches eido." */
  lost: string
  /** Where it is connected again. */
  again: SetupAction
  /** The service said no: a password, a sign-in or a permission of the Mac. */
  refused: CheckWords
  /** What to do when nothing answers; the connection's card when left out. */
  notAnswering?: CheckWords
  extra?: Readonly<Record<Extra, CheckWords>>
  /** What else can be the reason it does not work, besides eido's own keychain and signatures. */
  after?: readonly string[]
}) {
  const { id, name, lost, again } = input
  const check = { ...again, label: "Check the connection" }
  const words: Record<ConnectionCode, CheckWords> = {
    healthy: { level: "ok", says: `eido is connected to ${name}.` },
    off: { level: "off", says: `eido is not connected to ${name}.` },
    refused: input.refused,
    "not-answering": input.notAnswering ?? {
      level: "warn",
      says: `eido gets no answer from ${name}.`,
      means: `${lost} eido keeps trying.`,
      fix: check,
    },
    retrying: {
      level: "note",
      says: `eido got no answer from ${name} just now.`,
      means: "It tries again by itself.",
    },
    offline: {
      level: "note",
      says: `The Mac cannot reach ${name} right now.`,
      means:
        "It is usually the Mac's internet. eido catches up by itself when it is back.",
    },
    slowed: {
      level: "note",
      says: `eido was asked to read ${name} more slowly.`,
      means: "It waits a little and goes on by itself.",
    },
    "daily-limit": {
      level: "note",
      says: `eido has used up today's reads of ${name}.`,
      means: "It reads again after midnight.",
    },
    "signed-out": {
      level: "warn",
      says: `eido can read ${name} only while you are signed in on the Mac.`,
      means: `${lost} Sign in there, and eido goes on by itself.`,
      fix: check,
    },
    changed: {
      level: "warn",
      says: `What eido may do with ${name} has changed, so eido turned it off.`,
      means: `${lost} You decide whether the change is fine.`,
      fix: { ...again, label: "Review the change" },
    },
    review: {
      level: "note",
      says: `An update changes what eido may do with ${name}, and waits for your yes.`,
      means: "Until then everything works as before.",
      fix: { ...again, label: "Review the update" },
    },
    "turned-off": {
      level: "warn",
      says: `eido turned ${name} off.`,
      means: `${lost} It stays off until you connect it again.`,
      fix: again,
    },
  }
  return {
    id: `${id}.connection`,
    after: ["vault.checkpoint", ...(input.after ?? [])],
    codes: { ...words, ...input.extra },
  } as {
    id: `${Id}.connection`
    after: readonly string[]
    codes: Readonly<Record<ConnectionCode | Extra, CheckWords>>
  } satisfies SetupCheck
}

export function sync<const Id extends string>(input: {
  id: Id
  name: string
  /** What is read, as a plural: "to-dos". */
  what: string
  /** Where the person says whose this account is; their profile when left out. */
  owner?: SetupAction
  /** The checks that say whether it is set up and can be reached; `<id>.connection` when left out. */
  reached?: readonly string[]
}) {
  const { id, name, what } = input
  const codes = {
    synced: { level: "ok", says: `eido has read ${name}.` },
    "not-yet": {
      level: "note",
      says: `eido has not read ${name} yet.`,
      means: "The first read can take a while.",
    },
    failing: {
      level: "warn",
      says: `eido reaches ${name}, but cannot take in what it finds there.`,
      means: `Your newest ${what} are missing from eido.`,
      fix: {
        kind: "repair",
        label: "Restart the reader",
        repair: "restart-core",
      },
    },
    "no-owner": {
      level: "warn",
      says: `eido does not know whose ${what} these are, so it keeps none from ${name}.`,
      means: "It looks connected, and nothing comes in.",
      fix: input.owner ?? {
        kind: "open",
        label: "Say whose they are",
        thing: "you",
      },
    },
  } as const satisfies Record<string, CheckWords>
  return {
    id: `${id}.sync` as const,
    after: ["profile.person", ...(input.reached ?? [`${id}.connection`])],
    codes,
  } as {
    id: `${Id}.sync`
    after: readonly string[]
    codes: Readonly<Record<keyof typeof codes, CheckWords>>
  } satisfies SetupCheck
}
