"use client"

import * as React from "react"

import {
  stepInWords,
  type CoreApiRoutineTry,
  type GateRoutine,
  type GateRoutineStep,
} from "@eido/schemas"
import { Answer, MarkedLine, NotRun } from "@/components/routines/step-result"
import { ApprovalBody } from "@/components/queue-bodies"
import type { Mark } from "@/components/things/marks"
import { RunningLine } from "@/components/trace-lines"
import { tryRoutine } from "@/lib/routines/api"
import { capital } from "@/lib/routines/shown"
import { signedOut } from "@/hooks/use-read"

type TryStep = CoreApiRoutineTry["steps"][number]

export type Trial =
  | { status: "running"; routine: GateRoutine }
  | { status: "failed"; message: string }
  | {
      status: "done"
      routine: GateRoutine
      steps: readonly TryStep[]
    }

/** Tries a routine once. A new try, or leaving the card, stops the last one. */
export function useTrial(): {
  trial: Trial | null
  start: (routine: GateRoutine) => Promise<void>
  clear: () => void
} {
  const [trial, setTrial] = React.useState<Trial | null>(null)
  const running = React.useRef<AbortController>(null)
  const stop = React.useCallback(() => running.current?.abort(), [])
  React.useEffect(() => stop, [stop])
  return {
    trial,
    clear: () => {
      stop()
      setTrial(null)
    },
    start: async (routine) => {
      stop()
      const controller = new AbortController()
      running.current = controller
      setTrial({ status: "running", routine })
      const answer = await tryRoutine(routine, controller.signal)
      if (controller.signal.aborted) return
      if (answer.status === "expired") return signedOut()
      setTrial(
        answer.status === "ready"
          ? { status: "done", routine, steps: answer.value.steps }
          : {
              status: "failed",
              message:
                answer.status === "busy"
                  ? "The model on your Mac is not ready. Nothing was sent."
                  : "It could not be tried now. Nothing was sent.",
            }
      )
    },
  }
}

const MARK: Readonly<Record<TryStep["outcome"], Mark>> = {
  done: "so",
  runs: "so",
  waits: "waits",
  nothing: "past",
  not_run: "stopped",
}

/** What would become of a step, beside what it does. */
function outcomeWords({ do: kind, outcome, confirm }: TryStep): string | null {
  switch (outcome) {
    case "done":
      return kind === "brief" ? "It would be ready on My day." : null
    case "nothing":
      return kind === "ask" ? "It found nothing." : "It wrote nothing."
    case "runs":
      return "It would do this by itself, as your rules let it."
    case "waits":
      return confirm === "tap"
        ? "It would wait for your tap."
        : "It would wait for your passkey."
    case "not_run":
      return null
  }
}

function TriedStep({
  tried,
  step,
}: {
  tried: TryStep
  step: GateRoutineStep | undefined
}) {
  const words = outcomeWords(tried)
  const { intent, answer } = tried
  const kind = intent?.["kind"]
  return (
    <MarkedLine
      mark={MARK[tried.outcome]}
      title={step === undefined ? "" : capital(stepInWords(step))}
    >
      {words === null ? null : <p>{words}</p>}
      {tried.outcome === "not_run" ? (
        <NotRun step={step} {...(tried.why ? { why: tried.why } : {})} />
      ) : null}
      {answer === undefined ? null : <Answer text={answer} />}
      {typeof kind === "string" ? (
        <div className="flex w-full min-w-0 flex-col gap-3 rounded-xl border p-3.5">
          <ApprovalBody
            intent={{ intentId: "", kind, payload: JSON.stringify(intent) }}
          />
        </div>
      ) : null}
    </MarkedLine>
  )
}

/** What a try came to, step by step. */
export function TrialResult({ trial }: { trial: Trial }) {
  const heading = React.useRef<HTMLParagraphElement>(null)
  const { status } = trial
  React.useEffect(() => {
    if (status !== "running") heading.current?.focus()
  }, [status])
  if (trial.status === "running") return <RunningLine label="Trying it…" />
  if (trial.status === "failed")
    return (
      <p
        ref={heading}
        role="alert"
        tabIndex={-1}
        className="text-sm text-destructive outline-none"
      >
        {trial.message}
      </p>
    )
  return (
    <section
      aria-label="What the try came to"
      className="flex flex-col gap-3 rounded-xl bg-muted/50 p-3.5"
    >
      <p
        ref={heading}
        role="status"
        tabIndex={-1}
        className="font-semibold outline-none"
      >
        Tried, and nothing was sent.
      </p>
      <ul className="flex flex-col gap-4">
        {trial.steps.map((tried, at) => (
          <li key={at}>
            <TriedStep tried={tried} step={trial.routine.steps[at]} />
          </li>
        ))}
      </ul>
    </section>
  )
}
