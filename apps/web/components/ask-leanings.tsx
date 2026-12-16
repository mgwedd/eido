"use client"

import * as React from "react"
import { ChevronLeft, CircleAlert, Info } from "lucide-react"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Badge } from "@eido/ui/components/badge"
import { Button } from "@eido/ui/components/button"
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@eido/ui/components/card"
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
  ["propose", "Propose"],
  ["chat", "Chat"],
] as const

const AREAS = ["email", "calendar", "files", "things"] as const

function CountCard({
  title,
  rows,
}: {
  title: string
  rows: readonly { label: string; count: number }[]
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{title}</h2>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <dl className="flex flex-col gap-1.5 text-sm">
          {rows.map((row) => (
            <div key={row.label} className="flex items-center justify-between">
              <dt>{row.label}</dt>
              <dd className="font-semibold tabular-nums">
                {row.count.toLocaleString("en-US")}
              </dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  )
}

function CapabilityOrder({
  order,
  isDefault,
}: {
  order: Leanings["order"]
  isDefault: boolean
}) {
  return (
    <Card>
      <CardHeader className="flex items-center justify-between gap-2">
        <CardTitle>
          <h2>Capability order</h2>
        </CardTitle>
        {isDefault && <Badge variant="secondary">Default order</Badge>}
      </CardHeader>
      <CardContent>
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
      </CardContent>
    </Card>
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
      {[0, 1, 2].map((key) => (
        <Card key={key}>
          <CardContent className="flex flex-col gap-2">
            <Skeleton className="h-4 w-[55%]" />
            <Skeleton className="h-4 w-[35%]" />
          </CardContent>
        </Card>
      ))}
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
        <Card role="status">
          <CardContent className="font-semibold">
            No questions counted yet
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="flex flex-col gap-1">
            <span className="text-sm text-muted-foreground tabular-nums">
              {sinceLabel(value.since, now)}
            </span>
            <span className="text-xl font-semibold tabular-nums">
              {questionsLabel(value.questions)}
            </span>
          </CardContent>
        </Card>
      )}
      {confirming && (
        <Card role="status" className="border-destructive">
          <CardContent className="flex flex-col gap-3">
            <p className="font-semibold">Reset leanings?</p>
            <p className="text-sm">
              Counts start again from now. Your conversations are kept.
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
      )}
      {!empty && (
        <div className="grid gap-3 md:grid-cols-2">
          <CountCard
            title="Routes"
            rows={ROUTES.map(([key, label]) => ({
              label,
              count: value.routes[key],
            }))}
          />
          <CountCard
            title="Areas"
            rows={AREAS.map((key) => ({
              label: areaLabel(key),
              count: value.areas[key],
            }))}
          />
        </div>
      )}
      <CapabilityOrder order={value.order} isDefault={empty} />
      <div>
        <Button
          variant="destructive"
          className="min-h-11"
          disabled={empty || resetting}
          onClick={onAskReset}
        >
          Reset leanings
        </Button>
      </div>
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
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-5">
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
        <h1 className="text-2xl font-semibold tracking-tight">Leanings</h1>
      </header>
      {notice === "reset" && (
        <Alert role="status">
          <Info aria-hidden />
          <AlertDescription className="font-semibold">
            Leanings reset. Counting from now.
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
            <span>Couldn&apos;t load leanings. Try again.</span>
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

/** The Leanings page: loads the counts, and resets them after the owner confirms. */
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
