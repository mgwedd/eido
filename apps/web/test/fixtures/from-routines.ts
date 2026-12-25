// Synthetic fixtures for what a routine leaves for the owner: the changes it has waiting, its runs
// and what an assistant suggests. Imported by tests only; never by app code.
import type {
  CoreApiRoutineRun,
  CoreApiRoutines,
  GateIntentRoutine,
  GatePrepareApproval,
  GateRoutine,
  GateRoutinesView,
} from "@eido/schemas"
import type { PendingIntent } from "../../lib/today"

export const landlord = {
  id: "note-to-the-landlord",
  name: "Note to the landlord",
  last: "2026-12-01T14:12:00.000Z",
} as const satisfies GateIntentRoutine

const plants = {
  id: "water-the-plants",
  name: "Water the plants",
} as const satisfies GateIntentRoutine

const waiting = {
  tier: "approval",
  state: "pending",
  origin: "task",
} as const

/** An email of one routine and two to-dos, one of another routine and one of the same. */
export const fromRoutines = [
  {
    ...waiting,
    id: "note-1",
    kind: "email.send",
    title: "Email to rowan@hill.example",
    createdAt: "2027-01-01T14:00:00.000Z",
    confirm: "passkey",
    routine: landlord,
  },
  {
    ...waiting,
    id: "plants-2",
    kind: "things.add_todo",
    title: "Look at the ferns",
    createdAt: "2027-01-01T15:00:00.000Z",
    confirm: "tap",
    routine: plants,
  },
  {
    ...waiting,
    id: "todo-3",
    kind: "things.add_todo",
    title: "Look at the ferns",
    createdAt: "2027-01-01T16:00:00.000Z",
    confirm: "tap",
    routine: landlord,
  },
] as const satisfies readonly PendingIntent[]

const PAYLOADS = {
  "email.send": JSON.stringify({
    args: {
      body: "Hello Rowan,\n\nThe rent for January goes out on January 5, 2027.",
      subject: "Rent for January",
      to: ["rowan@hill.example"],
    },
    connector: "gmail",
    from: "ada@home.example",
    kind: "email.send",
  }),
  "things.add_todo": JSON.stringify({
    args: { title: "Look at the ferns" },
    kind: "things.add_todo",
  }),
} as const

/** The gate's answer when one of them opens. `hashOf` is the test's own hash of the payload. */
export function preparedOf(
  { id, kind, routine, confirm }: (typeof fromRoutines)[number],
  hashOf: (payload: string) => string
): GatePrepareApproval {
  const payload = PAYLOADS[kind]
  return {
    intentId: id,
    kind,
    party: "eido",
    origin: "task",
    state: "pending",
    payload,
    payloadHash: hashOf(payload),
    nonce: "n".repeat(43),
    documentIds: [],
    routine,
    confirm,
  }
}

export const routine = (over: Partial<GateRoutine> = {}): GateRoutine => ({
  id: "friday-round-up",
  name: "Friday round-up",
  on: true,
  when: {
    type: "time",
    time: "16:00",
    repeat: { every: "week", days: [5], step: 1 },
    missed: "once",
  },
  steps: [
    { do: "ask", question: "What came in this week that I haven’t answered?" },
    { do: "todo", title: "Plan next week" },
  ],
  alert: true,
  ...over,
})

const SINCE = "2026-10-01T00:00:00.000Z"
export const inForce = (over: Partial<GateRoutine> = {}, since = SINCE) => ({
  routine: routine(over),
  since,
  endsSince: since,
})

const suggestion = {
  id: "suggestion-1",
  at: "2026-12-24T10:20:00.000Z",
  routine: routine({ id: "suggestion-1", name: "Reply to the surveyor" }),
}

export const gateRoutines = (
  over: Partial<GateRoutinesView> = {}
): GateRoutinesView => ({
  verified: true,
  hash: "a".repeat(64),
  routines: [inForce()],
  suggested: [suggestion],
  proposals: [],
  ...over,
})

export const run = (over: Partial<CoreApiRoutineRun> = {}) =>
  ({
    slot: "2026-12-18",
    at: "2026-12-18T21:00:00.000Z",
    state: "done",
    steps: [
      { do: "ask", outcome: "done", answer: "Two mails wait for you." },
      { do: "todo", outcome: "not_run", why: "rules" },
    ],
    ...over,
  }) satisfies CoreApiRoutineRun

export const coreRoutines = (
  history: CoreApiRoutineRun[] = [run()],
  id = "friday-round-up"
): CoreApiRoutines => ({
  timezone: "America/New_York",
  routines: [{ id, runs: history.length, history }],
})
