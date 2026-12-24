"use client"

import * as React from "react"
import { ChevronLeft, CircleAlert, Info } from "lucide-react"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import { Card, CardContent } from "@eido/ui/components/card"
import { Skeleton } from "@eido/ui/components/skeleton"
import {
  areaLabel,
  loadLeanings,
  questionsLabel,
  resetLeanings,
  sinceLabel,
  type Leanings,
} from "@/lib/ask-leanings"

export type LeaningsState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; value: Leanings }

/** What the last reset attempt left behind, shown above the counts. */
export type LeaningsNotice = "reset" | "reset-failed"

const ROUTES = [
  ["search", "Search"],
  ["read", "Read"],
  ["propose", "Act"],
  ["chat", "Chat"],
] as const

const AREAS = ["email", "calendar", "files", "things"] as const

/** How often each came up, as a bar beside its number. */
function CountBars({
  title,
  rows,
}: {
  title: string
  rows: readonly { label: string; count: number }[]
}) {
  const id = React.useId()
  const most = Math.max(1, ...rows.map(({ count }) => count))
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-2">
      <h4 id={id} className="text-sm font-medium text-muted-foreground">
        {title}
      </h4>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5 text-sm">
        {rows.map(({ label, count }) => (
          <React.Fragment key={label}>
            <dt>{label}</dt>
            <dd className="flex items-center gap-2 font-semibold tabular-nums">
              <span className="min-w-0 flex-1">
                <span
                  aria-hidden
                  className="block h-1.5 rounded-full bg-flow"
                  style={{ width: `${String((count / most) * 100)}%` }}
                />
              </span>
              {count.toLocaleString("en-US")}
            </dd>
          </React.Fragment>
        ))}
      </dl>
    </section>
  )
}

/** Where core looks first, once enough questions were counted. */
function LooksFirst({
  order,
  isDefault,
}: {
  order: Leanings["order"]
  isDefault: boolean
}) {
  const id = React.useId()
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h4 id={id} className="text-sm font-medium text-muted-foreground">
          Looks here first
        </h4>
        {isDefault && <Badge variant="secondary">Default</Badge>}
      </div>
      <ol className="flex flex-wrap gap-1.5">
        {order.map((area, index) => (
          <li key={area}>
            <Badge variant="outline">
              <span className="tabular-nums">{index + 1}</span>{" "}
              {areaLabel(area)}
            </Badge>
          </li>
        ))}
      </ol>
    </section>
  )
}

function LoadingSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading leanings"
      aria-busy="true"
      className="flex flex-col gap-3"
    >
      <Skeleton className="h-6 w-[35%]" />
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-4 w-[55%]" />
    </div>
  )
}

function Counts({
  value,
  confirming,
  resetting,
  onAskReset,
  onCancelReset,
  onConfirmReset,
  now,
}: {
  value: Leanings
  confirming: boolean
  resetting: boolean
  onAskReset: () => void
  onCancelReset: () => void
  onConfirmReset: () => void
  now?: Date
}) {
  const cancelRef = React.useRef<HTMLButtonElement>(null)
  React.useEffect(() => {
    if (confirming) cancelRef.current?.focus()
  }, [confirming])
  const empty = value.questions === 0
  return (
    <>
      {empty ? (
        <p role="status" className="text-muted-foreground">
          No questions counted yet.
        </p>
      ) : (
        <p className="flex flex-wrap items-baseline gap-x-2 tabular-nums">
          <span className="text-xl font-semibold">
            {questionsLabel(value.questions)}
          </span>
          <span className="text-sm text-muted-foreground">
            {sinceLabel(value.since, now)}
          </span>
        </p>
      )}
      {!empty && (
        <div className="grid gap-6 @xl:grid-cols-2">
          <CountBars
            title="How you ask"
            rows={ROUTES.map(([key, label]) => ({
              label,
              count: value.routes[key],
            }))}
          />
          <CountBars
            title="What you ask about"
            rows={AREAS.map((key) => ({
              label: areaLabel(key),
              count: value.areas[key],
            }))}
          />
        </div>
      )}
      <LooksFirst order={value.order} isDefault={empty} />
      {confirming ? (
        <Card role="status" className="border-destructive">
          <CardContent className="flex flex-col gap-3">
            <p className="font-semibold">Reset leanings?</p>
            <p className="text-sm">
              Counting starts over. Your chats are kept.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                ref={cancelRef}
                variant="outline"
                className="min-h-11"
                disabled={resetting}
                onClick={onCancelReset}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                className="min-h-11"
                disabled={resetting}
                onClick={onConfirmReset}
              >
                Reset leanings
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <Button
          variant="outline"
          className="min-h-11 self-start"
          disabled={empty}
          onClick={onAskReset}
        >
          Reset leanings
        </Button>
      )}
    </>
  )
}

export function LeaningsScreen({
  state,
  notice,
  confirming = false,
  resetting = false,
  now,
  onBack,
  onRetry,
  onAskReset,
  onCancelReset,
  onConfirmReset,
}: {
  state: LeaningsState
  notice?: LeaningsNotice
  confirming?: boolean
  resetting?: boolean
  /** Decides whether the "Since" date needs a year. Defaults to the current time. */
  now?: Date
  onBack: () => void
  onRetry: () => void
  onAskReset: () => void
  onCancelReset: () => void
  onConfirmReset: () => void
}) {
  return (
    <div className="flex flex-col gap-4">
      <header className="flex items-center gap-2">
        <Button
          variant="ghost"
          size="icon"
          className="min-h-11 min-w-11"
          aria-label="Back"
          onClick={onBack}
        >
          <ChevronLeft aria-hidden />
        </Button>
        <h3 className="font-semibold">Leanings</h3>
      </header>
      {notice === "reset" && (
        <Alert role="status">
          <Info aria-hidden />
          <AlertDescription className="font-semibold">
            Leanings reset.
          </AlertDescription>
        </Alert>
      )}
      {notice === "reset-failed" && (
        <Alert variant="destructive">
          <CircleAlert aria-hidden />
          <AlertDescription className="font-semibold">
            Couldn&apos;t reset leanings. They are unchanged.
          </AlertDescription>
        </Alert>
      )}
      {state.status === "loading" && <LoadingSkeleton />}
      {state.status === "error" && (
        <Alert variant="destructive">
          <CircleAlert aria-hidden />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>Couldn&apos;t load leanings.</span>
            <Button variant="outline" className="min-h-11" onClick={onRetry}>
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {state.status === "ready" && (
        <Counts
          value={state.value}
          confirming={confirming}
          resetting={resetting}
          now={now}
          onAskReset={onAskReset}
          onCancelReset={onCancelReset}
          onConfirmReset={onConfirmReset}
        />
      )}
    </div>
  )
}

/** Leanings, inside Past chats: loads the counts, and resets them after the owner confirms. */
export function LeaningsView({ onBack }: { onBack: () => void }) {
  const [state, setState] = React.useState<LeaningsState>({
    status: "loading",
  })
  const [notice, setNotice] = React.useState<LeaningsNotice>()
  const [confirming, setConfirming] = React.useState(false)
  const [resetting, setResetting] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)
  const controllers = React.useRef(new Set<AbortController>())
  React.useEffect(() => {
    const controller = new AbortController()
    void loadLeanings(controller.signal).then((loaded) => {
      if (controller.signal.aborted) return
      setState(loaded)
    })
    return () => controller.abort()
  }, [attempt])
  React.useEffect(() => {
    const pending = controllers.current
    return () => {
      for (const controller of pending) controller.abort()
    }
  }, [])

  async function confirmReset() {
    if (resetting) return
    setResetting(true)
    const controller = new AbortController()
    controllers.current.add(controller)
    const outcome = await resetLeanings(controller.signal)
    controllers.current.delete(controller)
    if (controller.signal.aborted) return
    setResetting(false)
    setConfirming(false)
    if (outcome.status === "ready") {
      setState(outcome)
      setNotice("reset")
    } else setNotice("reset-failed")
  }

  return (
    <LeaningsScreen
      state={state}
      notice={notice}
      confirming={confirming}
      resetting={resetting}
      onBack={onBack}
      onRetry={() => {
        setState({ status: "loading" })
        setAttempt((previous) => previous + 1)
      }}
      onAskReset={() => {
        setNotice(undefined)
        setConfirming(true)
      }}
      onCancelReset={() => setConfirming(false)}
      onConfirmReset={() => {
        void confirmReset()
      }}
    />
  )
}
