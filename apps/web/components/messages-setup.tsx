"use client"

import { Circle, CircleCheck, CircleDashed, RefreshCw } from "lucide-react"
import * as React from "react"
import { Button } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import { cn } from "@eido/ui/lib/utils"
import { CommandBlock, TOUCH, type AskState } from "@/components/messages-parts"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import {
  askForNames,
  checkSending,
  loadMessagesSetup,
  nextAction,
  readyText,
  setupSteps,
  type SetupAction,
  type SetupLoad,
  type SetupStep,
} from "@/lib/messages-setup"

export type SetupState =
  | { status: "loading" }
  | { status: "failed" }
  | Extract<SetupLoad, { status: "ready" }>

/** What the card can ask for; each reads the setup again when it is done. */
type SetupHandlers = {
  onNames: () => void
  onSending: () => void
  onAgain: () => void
}

/** Reads the setup, and again when the owner comes back from the Mac's settings. */
export function useMessagesSetup(): {
  state: SetupState
  ask: AskState
} & SetupHandlers {
  const [state, setState] = React.useState<SetupState>({ status: "loading" })
  const [ask, setAsk] = React.useState<AskState>("idle")
  const alive = React.useRef(true)
  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  /** Takes an answer; one that failed is handed to `failed`, which says what stays on screen. */
  const take = React.useCallback((load: SetupLoad, failed: () => void) => {
    if (!alive.current) return
    if (load.status === "expired")
      window.location.replace(
        expiredUnlockUrl(window.location.pathname + window.location.search)
      )
    else if (load.status === "failed") failed()
    else {
      setState(load)
      setAsk("idle")
    }
  }, [])

  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    void loadMessagesSetup().then((load) =>
      take(load, () =>
        // A read behind steps already on screen leaves them there.
        setState((current) =>
          current.status === "ready" ? current : { status: "failed" }
        )
      )
    )
  }, [attempt, take])
  const read = React.useCallback(() => setAttempt((n) => n + 1), [])
  useRefreshOnReturn(read, { paused: ask === "asking" })

  const press = (request: () => Promise<SetupLoad>) => () => {
    setAsk("asking")
    void request().then((load) => take(load, () => setAsk("failed")))
  }
  return {
    state,
    ask,
    onNames: press(askForNames),
    onSending: press(checkSending),
    onAgain: press(loadMessagesSetup),
  }
}

const ICONS = {
  done: <CircleCheck aria-hidden className="size-4 text-status-ok" />,
  open: <Circle aria-hidden className="size-4 text-status-warn" />,
  left: <CircleDashed aria-hidden className="size-4 text-muted-foreground" />,
} as const

/** The control of the next step. While the Mac waits for an answer it says so and cannot be pressed. */
function ActionControl({
  control,
  ask,
  onChoose,
  onSkipNames,
  onNames,
  onSending,
  onAgain,
}: {
  control: SetupAction["control"]
  ask: AskState
  onChoose: () => void
  onSkipNames: () => void
} & SetupHandlers) {
  const busy = ask === "asking"
  const press = (label: string, waiting: string, onClick: () => void) => (
    <Button
      type="button"
      className={TOUCH}
      disabled={busy}
      aria-busy={busy}
      onClick={onClick}
    >
      {busy ? waiting : label}
    </Button>
  )
  switch (control.kind) {
    case "command":
      return (
        <div className="flex flex-col items-start gap-2">
          <div className="w-full">
            <CommandBlock command={control.command} />
          </div>
          {press("Check again", "Checking…", onAgain)}
        </div>
      )
    case "again":
      return press("Check again", "Checking…", onAgain)
    case "choose":
      return press("Choose who", "Choose who", onChoose)
    case "sending":
      return press("Check sending", "Answer on the Mac…", onSending)
    case "names":
      return (
        <div className="flex flex-wrap gap-2">
          {press("Show names", "Answer on the Mac…", onNames)}
          <Button
            type="button"
            variant="ghost"
            className={TOUCH}
            disabled={busy}
            onClick={onSkipNames}
          >
            Not now
          </Button>
        </div>
      )
  }
}

function StepLine({
  step,
  current,
  children,
}: {
  step: SetupStep
  current: boolean
  children?: React.ReactNode
}) {
  return (
    <li
      aria-current={current ? "step" : undefined}
      className="flex flex-col gap-2 py-2"
    >
      <span className="flex items-center gap-2 text-sm">
        {ICONS[step.state]}
        <span className={cn("min-w-0 flex-1", current && "font-medium")}>
          {step.label}
        </span>
        <span className="text-right text-muted-foreground">{step.detail}</span>
      </span>
      {children}
    </li>
  )
}

/**
 * What texts need, in order, with one thing to do for the first that is missing. When nothing is
 * missing it is one line.
 */
export function MessagesSetup({
  state,
  ask,
  onChoose,
  ...handlers
}: {
  state: SetupState
  ask: AskState
  onChoose: () => void
} & SetupHandlers) {
  const [namesSkipped, setNamesSkipped] = React.useState(false)
  if (state.status === "loading")
    return (
      <div role="status" aria-label="Checking texts" aria-busy="true">
        <Skeleton className="h-24 w-full" />
      </div>
    )
  if (state.status === "failed")
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="min-w-0 flex-1 text-sm">
          Could not check what texts need.
        </p>
        <Button
          type="button"
          variant="outline"
          className={TOUCH}
          disabled={ask === "asking"}
          aria-busy={ask === "asking"}
          onClick={handlers.onAgain}
        >
          <RefreshCw aria-hidden />
          Try again
        </Button>
      </div>
    )
  const { setup } = state
  const next = nextAction(setup, namesSkipped)
  const change = (
    <Button
      type="button"
      variant="outline"
      className={TOUCH}
      onClick={onChoose}
    >
      Change who
    </Button>
  )
  if (next === undefined)
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {ICONS.done}
        <p
          role="status"
          data-region="messages-setup"
          className="min-w-0 flex-1 basis-40"
        >
          {readyText(setup)}
        </p>
        {change}
      </div>
    )
  return (
    <div className="flex flex-col gap-2">
      <ol aria-label="What texts need" className="flex flex-col divide-y">
        {setupSteps(setup).map((step) => (
          <StepLine key={step.id} step={step} current={step.id === next.step}>
            {step.id === next.step ? (
              <div className="flex flex-col items-start gap-2 pl-6">
                <p
                  role="status"
                  data-region="messages-setup"
                  className="text-sm"
                >
                  {next.text}
                </p>
                <div className="w-full">
                  <ActionControl
                    control={next.control}
                    ask={ask}
                    onChoose={onChoose}
                    onSkipNames={() => setNamesSkipped(true)}
                    {...handlers}
                  />
                </div>
                {ask === "failed" ? (
                  <p role="alert" className="text-sm text-destructive">
                    That did not go through. Try again.
                  </p>
                ) : null}
              </div>
            ) : step.id === "people" && step.state === "done" ? (
              <div className="pl-6">{change}</div>
            ) : null}
          </StepLine>
        ))}
      </ol>
    </div>
  )
}
