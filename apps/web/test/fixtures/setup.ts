// Synthetic fixtures for the setup, update and health cards. Imported by tests only; never by app
// code (enforced by the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.mts).
import { composeSetup, FEATURES } from "@eido/schemas"
import type { Fact, GateSetup, StackUpdate } from "@eido/schemas"

type Feature = GateSetup["features"][number]
type Step = Feature["steps"][number]
type Problem = GateSetup["problems"][number]
type Action = Step["action"]

const terminal: Action = {
  kind: "terminal",
  label: "Start the bridge",
  command: "pnpm example bridge install",
}

const step = (id: string, over: Partial<Step> = {}): Step => ({
  id,
  version: 1,
  title: `Do ${id}`,
  state: "todo",
  optional: false,
  action: terminal,
  ticks: false,
  ...over,
})

const feature = (
  id: string,
  state: Feature["state"],
  steps: Step[],
  over: Partial<Feature> = {}
): Feature => ({
  id,
  title: `Example ${id}`,
  group: "mail",
  needed: false,
  tip: `What ${id} is for.`,
  state,
  steps,
  ...over,
})

const setup = (over: Partial<GateSetup> = {}): GateSetup => ({
  mac: "answering",
  features: [],
  problems: [],
  settled: false,
  forYou: [],
  repaired: [],
  ...over,
})

const form: Action = {
  kind: "setting",
  label: "Save",
  settings: [
    { key: "EIDO_BRIDGE_USERNAME", ask: "Username" },
    { key: "EIDO_BRIDGE_IMAP_PORT", ask: "IMAP port", hint: "1143" },
  ],
}

/** A first install: the needed feature has two steps left, mail has two and calendar is off. */
const fresh = setup({
  features: [
    feature("mail", "part", [
      step("install", { state: "done" }),
      step("connect"),
      step("name", { action: form }),
    ]),
    feature(
      "basics",
      "part",
      [
        step("phone", { opens: ["Your phone can approve things."] }),
        step("start", {
          how: "Allow it twice.",
          tip: "It comes back by itself after a restart.",
        }),
      ],
      { needed: true }
    ),
    feature("calendar", "off", [step("allow", { optional: true })]),
  ],
  forYou: ["mail/connect", "mail/name", "basics/phone", "basics/start"],
})

/** Everything needed is done: one feature is on, one half on with its rest left for later, one off. */
const settled = setup({
  settled: true,
  features: [
    feature("basics", "on", [step("phone", { state: "done" })], {
      needed: true,
    }),
    feature("mail", "part", [
      step("install", { state: "done" }),
      step("connect", { state: "skipped" }),
    ]),
    feature("calendar", "off", [step("allow")]),
  ],
})

/** After an update one step has to be looked at again. */
const changed = setup({
  settled: true,
  features: [
    feature("mail", "on", [
      step("connect", {
        state: "changed",
        version: 2,
        changed: "Claude can now also draft replies.",
        ticks: true,
      }),
    ]),
  ],
  forYou: ["mail/connect"],
})

const problem = (over: Partial<Problem> = {}): Problem => ({
  check: "mail.bridge",
  code: "stopped",
  feature: "mail",
  title: "Example mail",
  level: "warn",
  says: "The bridge is not running.",
  means: "No new mail reaches eido.",
  fix: terminal,
  ...over,
})

/** The problems as the gate words them for these facts, from eido's own declarations. */
const told = (...facts: readonly Fact[]): GateSetup["problems"] =>
  composeSetup(FEATURES, undefined, facts).problems

const RUNNING = "a".repeat(40)
const NEWER = "b".repeat(40)

const update = (over: Partial<StackUpdate> = {}): StackUpdate => ({
  running: { commit: RUNNING, since: "2026-12-20T15:00:00.000Z" },
  daily: false,
  looking: false,
  ...over,
})

type Offer = NonNullable<StackUpdate["offer"]>
const offer = (over: Partial<Offer> = {}): Offer => ({
  id: "O".repeat(43),
  from: RUNNING,
  commit: NEWER,
  expiresAt: "2099-01-01T00:00:00.000Z",
  news: [
    { title: "Faster search", text: "Answers come sooner.", kind: "better" },
    { title: "Batches", text: "Approve several at once.", kind: "new" },
  ],
  details: ["tidy one thing", "tidy another"],
  more: 3,
  databaseChanges: false,
  macSteps: [],
  testsNotRun: [],
  ...over,
})

type Last = NonNullable<StackUpdate["last"]>
const last = (over: Partial<Last> = {}): Last => ({
  from: RUNNING,
  commit: NEWER,
  result: "installed",
  at: "2026-12-24T10:00:00.000Z",
  news: [],
  seen: false,
  ...over,
})

const run = (
  phase: NonNullable<StackUpdate["run"]>["phase"]
): NonNullable<StackUpdate["run"]> => ({
  commit: NEWER,
  phase,
  startedAt: "2026-12-24T09:55:00.000Z",
})

export {
  changed,
  feature,
  form,
  fresh,
  last,
  NEWER,
  offer,
  problem,
  run,
  RUNNING,
  settled,
  setup,
  step,
  terminal,
  told,
  update,
}
export type { Action, Step }
