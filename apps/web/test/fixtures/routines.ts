// Synthetic fixtures for the Routines card. Imported by tests only; never by app code
// (enforced by the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.mts).
import { createHash } from "node:crypto"
import {
  BRIEF_ROUTINE,
  type CoreApiRoutineRun,
  type CoreApiRoutines,
  type GateConnectorSettings,
  type GateRoutine,
  type GateRoutineProposal,
  type GateRoutineSuggestion,
  type GateRoutinesView,
} from "@eido/schemas"
import { canonicalize } from "../../lib/approval/canonical"

/** Thursday morning in New York, before anything here runs. */
export const ROUTINES_NOW = new Date("2026-12-24T14:00:00.000Z")
const TIMEZONE = "America/New_York"
const SINCE = "2026-09-01T12:00:00.000Z"

export const rentNote: GateRoutine = {
  id: "note-to-the-landlord",
  name: "Note to the landlord",
  on: true,
  when: {
    type: "time",
    time: "09:00",
    repeat: { every: "month", day: 1, step: 1 },
    missed: "once",
  },
  steps: [
    {
      do: "email",
      account: "gmail",
      to: ["rowan@hill.example"],
      subject: "Rent for {month}",
      body: "Hello Rowan,\n\nThe rent for {month} goes out on {next 5}.\n\nAda",
    },
  ],
  alert: true,
}

export const plants: GateRoutine = {
  id: "water-the-plants",
  name: "Water the plants",
  on: true,
  when: {
    type: "time",
    time: "08:00",
    repeat: { every: "week", days: [1], step: 1 },
    missed: "skip",
  },
  steps: [{ do: "todo", title: "Water the plants", dueInDays: 0 }],
  alert: false,
}

export const roundUp: GateRoutine = {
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
}

/** Everything a routine can hold that the others leave out. */
export const everything: GateRoutine = {
  id: "everything",
  name: "Everything at once",
  on: true,
  when: {
    type: "mail",
    people: {
      name: "Rowan Hill",
      match: ["rowan@hill.example", "hill.example"],
    },
    answers: true,
  },
  steps: [
    {
      do: "email",
      account: "proton-mail",
      to: ["rowan@hill.example", "office@hill.example"],
      cc: ["ada@home.example"],
      subject: "Received",
      body: "Thank you. I will answer by {date+7}.",
    },
    {
      do: "todo",
      title: "Answer Rowan",
      notes: "Look at the lease first",
      dueInDays: 7,
    },
    { do: "write", request: "Write an answer to this mail" },
    { do: "ask", question: "What did Rowan ask before?" },
  ],
  alert: false,
  ends: {
    type: "mail",
    people: { name: "Hill Office", match: ["office@hill.example"] },
  },
}

export const suggestedRoutine: GateRoutineSuggestion = {
  id: "6f1c2b7e-3a54-4d0f-9a51-0c2f5be0a711",
  at: "2026-12-24T15:20:00.000Z",
  routine: {
    id: "6f1c2b7e-3a54-4d0f-9a51-0c2f5be0a711",
    name: "Reply to the surveyor",
    on: true,
    when: {
      type: "mail",
      people: { name: "Hill Surveys", match: ["surveys.example"] },
      answers: false,
    },
    steps: [{ do: "todo", title: "Answer the surveyor" }],
    alert: false,
  },
}

export const routinesHash = (routines: readonly GateRoutine[]): string =>
  createHash("sha256").update(canonicalize(routines)).digest("hex")

/** What the gate answers for these routines. */
export function routinesView(
  routines: readonly GateRoutine[] = [BRIEF_ROUTINE, rentNote, plants, roundUp],
  over: Partial<GateRoutinesView> = {}
): GateRoutinesView {
  return {
    verified: true,
    hash: routinesHash(routines),
    routines: routines.map((routine) => ({
      routine,
      since: SINCE,
      endsSince: SINCE,
    })),
    suggested: [],
    proposals: [],
    ...over,
  }
}

const proposal = (
  routineId: string,
  slot: string,
  over: Partial<GateRoutineProposal>
): GateRoutineProposal => ({
  routineId,
  slot,
  step: 0,
  intentId: `${routineId}-${slot}`,
  kind: "email.send",
  state: "executed",
  at: `${slot}T14:00:05.000Z`,
  ...over,
})

/** The rent note went twice and lapsed once, and the plants of this week still wait. */
export const proposals: readonly GateRoutineProposal[] = [
  proposal(plants.id, "2026-12-21", {
    kind: "things.add_todo",
    state: "pending",
  }),
  proposal(rentNote.id, "2026-12-01", {}),
  proposal(rentNote.id, "2026-11-01", {
    state: "rejected",
    reason: "lapsed_replaced",
  }),
  proposal(rentNote.id, "2026-10-01", {}),
]

const run = (
  slot: string,
  hour: string,
  steps: CoreApiRoutineRun["steps"],
  over: Partial<CoreApiRoutineRun> = {}
): CoreApiRoutineRun => ({
  slot,
  at: `${slot}T${hour}:00:04.000Z`,
  state: "done",
  steps,
  ...over,
})

const emailed: CoreApiRoutineRun["steps"] = [
  {
    do: "email",
    words: "prepare an email to rowan@hill.example",
    outcome: "proposed",
  },
]
const lookedUp: CoreApiRoutineRun["steps"][number] = {
  do: "ask",
  words: "look up “What came in this week?”",
  outcome: "done",
  answer: "Rowan asked about the gutters [M1]. Nobody else waits.",
  documentIds: ["a".repeat(64)],
}

/** What core answers beside `routinesView()`. */
export const routineRuns: CoreApiRoutines = {
  timezone: TIMEZONE,
  routines: [
    {
      id: BRIEF_ROUTINE.id,
      next: "2026-12-25T12:00:00.000Z",
      runs: 40,
      history: [],
    },
    {
      id: rentNote.id,
      next: "2027-01-01T14:00:00.000Z",
      runs: 3,
      history: [
        run("2026-12-01", "14", emailed),
        run("2026-11-01", "14", emailed),
        run("2026-10-01", "13", emailed, { late: true }),
      ],
    },
    {
      id: plants.id,
      next: "2026-12-28T13:00:00.000Z",
      runs: 9,
      history: [
        run("2026-12-21", "13", [{ do: "todo", outcome: "proposed" }]),
        run("2026-12-14", "13", [], {
          state: "skipped",
          leftOut: "asleep",
        }),
      ],
    },
    {
      id: roundUp.id,
      next: "2026-12-25T21:00:00.000Z",
      runs: 3,
      history: [
        run("2026-12-18", "21", [
          lookedUp,
          {
            do: "todo",
            words: "add the to-do “Plan next week”",
            outcome: "not_run",
            why: "rules",
          },
        ]),
        run("2026-12-11", "21", [
          { do: "ask", outcome: "nothing" },
          { do: "todo", outcome: "done" },
        ]),
      ],
    },
  ],
}

const sender = (
  name: string,
  accountEmail: string
): GateConnectorSettings["connectors"][number] => ({
  name,
  enabled: true,
  pinnedAt: SINCE,
  scopes: [],
  health: "healthy",
  consecutiveFailures: 0,
  accountEmail,
  manifestHash: "b".repeat(64),
})

export const gmailOnly: GateConnectorSettings = {
  connectors: [sender("gmail", "ada@home.example")],
}
export const twoAccounts: GateConnectorSettings = {
  connectors: [
    sender("gmail", "ada@home.example"),
    sender("proton-mail", "ada@proton.example"),
  ],
}
