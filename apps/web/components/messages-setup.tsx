"use client"

import * as React from "react"
import { Button } from "@eido/ui/components/button"
import { Skeleton } from "@eido/ui/components/skeleton"
import { InfoTip } from "@/components/info-tip"
import { CommandBlock, type AskState } from "@/components/messages-parts"
import type { ThingSize } from "@/components/things/context"
import { Dot, ThingRow, ThingRows } from "@/components/things/marks"
import { ProblemLine } from "@/components/trace-lines"
import { useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { goToUnlock } from "@/lib/auth/unlock"
import { onConnectionsChanged } from "@/lib/connections"
import {
  askForNames,
  chats,
  checkSending,
  loadMessagesSetup,
  nextAction,
  readyText,
  type BroughtStep,
  type SetupAction,
  type SetupLoad,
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

/**
 * Reads the setup, again when the owner comes back from the Mac's settings, and again when who
 * eido reads was signed.
 */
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
    if (load.status === "expired") goToUnlock()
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
        // A read behind a step already on screen leaves it there.
        setState((current) =>
          current.status === "ready" ? current : { status: "failed" }
        )
      )
    )
  }, [attempt, take])
  const read = React.useCallback(() => setAttempt((n) => n + 1), [])
  useRefreshOnReturn(read, { paused: ask === "asking" })
  React.useEffect(() => onConnectionsChanged(read), [read])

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

/** The control of the next step. While the Mac waits for an answer it says so and cannot be pressed. */
function ActionControl({
  control,
  ask,
  onChoose,
  onSetUp,
  onNames,
  onSending,
  onAgain,
}: {
  control: SetupAction["control"]
  ask: AskState
  onChoose: () => void
  onSetUp: () => void
} & SetupHandlers) {
  const busy = ask === "asking"
  const press = (label: string, waiting: string, onClick: () => void) => (
    <Button
      type="button"
      className="min-h-11"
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
        <>
          <div className="w-full">
            <CommandBlock command={control.command} />
          </div>
          {press("Check again", "Checking…", onAgain)}
        </>
      )
    case "guide":
      return press("Set it up", "Set it up", onSetUp)
    case "again":
      return press("Check again", "Checking…", onAgain)
    case "choose":
      return press("Choose who", "Choose who", onChoose)
    case "sending":
      return press("Check sending", "Answer on the Mac…", onSending)
    case "names":
      return press("Show names", "Answer on the Mac…", onNames)
  }
}

/** The one step that is missing: what it is and how it stands, what to do, and the button for it. */
function NextStep({
  action,
  onSkipNames,
  ...control
}: {
  action: SetupAction
  ask: AskState
  onChoose: () => void
  onSetUp: () => void
  onSkipNames: () => void
} & SetupHandlers) {
  return (
    <div className="flex items-start gap-3 py-2">
      <span className="flex h-6 items-center">
        <Dot mark={action.mark} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex items-center gap-2">
          <p className="flex min-w-0 flex-1 items-center gap-1.5 font-medium">
            {action.label}
            {action.step === "reader" ? (
              <InfoTip label="What the Messages reader is">
                A small program on the Mac that looks texts up for eido. It
                cannot send, change or delete anything.
              </InfoTip>
            ) : null}
          </p>
          <span className="text-right text-sm text-muted-foreground">
            {action.detail}
          </span>
        </div>
        <p role="status" data-region="messages-setup" className="text-sm">
          {action.text}
        </p>
        <div className="flex flex-wrap gap-2">
          <ActionControl control={action.control} {...control} />
          {action.step === "names" ? (
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              disabled={control.ask === "asking"}
              onClick={onSkipNames}
            >
              Not now
            </Button>
          ) : null}
        </div>
        {control.ask === "failed" ? (
          <ProblemLine>That did not go through. Try again.</ProblemLine>
        ) : null}
      </div>
    </div>
  )
}

/**
 * Texts in one card: the one step that is still missing, and who eido reads once someone is
 * chosen. When nothing is missing it is one line.
 */
export function MessagesSetup({
  state,
  ask,
  brought,
  size,
  onChoose,
  onSetUp,
  ...handlers
}: {
  state: SetupState
  ask: AskState
  /** The step the owner came for; it is shown first while it is missing. */
  brought?: BroughtStep | undefined
  /** At full size whom eido reads stands under it, so it has no line here. */
  size: ThingSize
  onChoose: () => void
  /** Opens the guided setup at texts, for the steps that are only there. */
  onSetUp: () => void
} & SetupHandlers) {
  const [namesSkipped, setNamesSkipped] = React.useState(false)
  if (state.status === "loading")
    return (
      <div role="status" aria-label="Checking texts" aria-busy="true">
        <Skeleton className="h-12 w-full" />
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
          className="min-h-11"
          disabled={ask === "asking"}
          aria-busy={ask === "asking"}
          onClick={handlers.onAgain}
        >
          Try again
        </Button>
      </div>
    )
  const { setup } = state
  const next = nextAction(setup, namesSkipped, brought)
  const chosen = setup.open !== null && setup.open > 0
  return (
    <ThingRows>
      {next === undefined ? null : (
        <li>
          <NextStep
            action={next}
            ask={ask}
            onChoose={onChoose}
            onSetUp={onSetUp}
            onSkipNames={() => setNamesSkipped(true)}
            {...handlers}
          />
        </li>
      )}
      {chosen && size === "card" ? (
        <li>
          <ThingRow
            mark={<Dot mark="so" />}
            title={
              next === undefined ? (
                <span role="status" data-region="messages-setup">
                  {readyText(setup)}
                </span>
              ) : (
                chats(setup.open ?? 0)
              )
            }
          >
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={onChoose}
            >
              Change who
            </Button>
          </ThingRow>
        </li>
      ) : null}
    </ThingRows>
  )
}
