import type {
  GateInferenceRoutes,
  GateSettingsTools,
  InferenceBucket,
  InferenceTaskKind,
} from "@eido/schemas"
import { ARROW } from "@/lib/access/changes"
import {
  KIND_NAMES,
  providerWay,
  routeProviders,
  TASK_KINDS,
} from "@/lib/admin/inference"

// What a proposed list does to the one in force, worked out on this device from the two lists. A
// signature covers the whole list, so every difference in what it does gets a line. What only moves
// about in a list and sends nothing anywhere else is no difference.

/** "Summaries", "Local model → Anthropic example-1, leaves your Mac". `ArrowText` draws it. */
export type SettingChange = { name: string; text: string }

const differ = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) !== JSON.stringify(b)

/** The routes one kind of work can take, in the order they are tried. */
const routesOf = (
  { buckets }: GateInferenceRoutes,
  kind: InferenceTaskKind
): InferenceBucket[] => buckets.filter((bucket) => bucket.kinds.includes(kind))

/** Everything a route says of the work it takes, but its name. */
const wayOf = (bucket: InferenceBucket): string =>
  [
    routeProviders(bucket).map(providerWay).join(", then "),
    bucket.sources === undefined ? "" : "only for Proton mail",
    bucket.maxInputTokens === undefined
      ? ""
      : `up to ${String(bucket.maxInputTokens)} tokens`,
  ]
    .filter((part) => part !== "")
    .join(", ")

function whereTo(routes: readonly InferenceBucket[], named: boolean): string {
  if (routes.length === 0) return "Local model"
  return routes
    .map((route) => (named ? `${wayOf(route)} (${route.name})` : wayOf(route)))
    .join("; else ")
}

/** Where each kind of work goes, when that is not where it went. */
export function routeChanges(
  before: GateInferenceRoutes,
  after: GateInferenceRoutes
): SettingChange[] {
  return TASK_KINDS.flatMap((kind) => {
    const was = routesOf(before, kind)
    const is = routesOf(after, kind)
    const key = (routes: readonly InferenceBucket[]) =>
      routes.map((route) => [route.name, wayOf(route)])
    if (!differ(key(was), key(is))) return []
    // The names of the routes only say something where the ways are the same.
    const named = whereTo(was, false) === whereTo(is, false)
    const leaves = is
      .flatMap(routeProviders)
      .some((provider) => typeof provider !== "string")
    return {
      name: KIND_NAMES[kind],
      text: `${whereTo(was, named)}${ARROW}${whereTo(is, named)}${leaves ? ", leaves your Mac" : ""}`,
    }
  })
}

type Limit = GateSettingsTools["tools"][number]

const APPROVAL_WORDS: Readonly<Record<Limit["approval"], string>> = {
  none: "no approval",
  "step-up": "needs a recent passkey",
  signed: "needs your passkey each time",
}

/**
 * No limit in the list leaves a tool as eido ships it, which only core knows. What a tool that is
 * off would ask for says something only beside another that is off.
 */
function limitWords(
  limit: Limit | undefined,
  other: Limit | undefined
): string {
  if (limit === undefined) return "as eido ships it"
  const word = limit.enabled ? "on" : "off"
  return limit.enabled || other?.enabled === false
    ? `${word}, ${APPROVAL_WORDS[limit.approval]}`
    : word
}

/** Each tool whose limit is not what it was. */
export function toolChanges(
  before: GateSettingsTools,
  after: GateSettingsTools
): SettingChange[] {
  const limitOf = ({ tools }: GateSettingsTools, name: string) =>
    tools.find((tool) => tool.name === name)
  const names = new Set(
    [...before.tools, ...after.tools].map((tool) => tool.name)
  )
  return [...names].flatMap((name) => {
    const was = limitOf(before, name)
    const is = limitOf(after, name)
    const from = limitWords(was, is)
    const to = limitWords(is, was)
    return from === to ? [] : { name, text: `${from}${ARROW}${to}` }
  })
}
