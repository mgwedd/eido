"use client"

import { Loader, Lock, TriangleAlert } from "lucide-react"
import * as React from "react"

import {
  validateGateAdminStack,
  validateStackJobStatus,
  validateStackModelList,
  type StackModelList,
} from "@eido/schemas"
import { Alert, AlertDescription } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import {
  NativeSelect,
  NativeSelectOption,
} from "@eido/ui/components/native-select"
import { Progress } from "@eido/ui/components/progress"
import { ReadProblem } from "@/components/day-section"
import {
  Group,
  LoadingRows,
  SupervisorDown,
  UNREACHABLE,
} from "@/components/settings-parts"
import type { ThingSize } from "@/components/things/context"
import { Dot, ThingRow, ThingRows } from "@/components/things/marks"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import { useAdmin } from "@/components/admin-step-up"
import { callGate, type GateOutcome } from "@/lib/admin/gate"
import {
  anyRunning,
  canFetch,
  canUse,
  diskLine,
  fetchFailure,
  formatSize,
  loadModels,
  progressLabel,
  progressPercent,
  taskFor,
  type ModelProfile,
  type ModelTask,
} from "@/lib/admin/models"

type ModelsState =
  | { status: "loading" }
  | { status: "unreachable" }
  | { status: "error" }
  | { status: "supervisor-down" }
  | {
      status: "ready"
      list: StackModelList
      tasks: ModelTask[]
      /** The profile being switched to while llama restarts. */
      switching?: string
      /** Why the last Use or Fetch did not start. */
      notice?: string
    }

/** How long between reads of the fetch progress. */
const POLL_MS = 2000

function Command({ children }: { children: React.ReactNode }) {
  return <code className="font-mono">{children}</code>
}

function FetchProgress({ task }: { task: ModelTask }) {
  const percent = progressPercent(task)
  return (
    <div className="flex flex-col gap-1">
      <Progress
        value={percent ?? null}
        aria-label={`Fetching ${task.profile}`}
        className="gap-0"
      />
      <span
        data-slot="fetch-progress"
        className="text-xs text-muted-foreground tabular-nums"
      >
        {progressLabel(task)}
      </span>
    </div>
  )
}

type Handlers = {
  onUse: (id: string) => void
  onFetch: (id: string) => void
}

function Failure({ children }: { children: string }) {
  return (
    <Alert variant="destructive">
      <TriangleAlert aria-hidden />
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  )
}

function ProfileRow({
  profile,
  active,
  task,
  busy,
  switching,
  onUse,
  onFetch,
}: {
  profile: ModelProfile
  active: string
  task: ModelTask | undefined
  /** A switch or a fetch is running, so another one cannot start. */
  busy: boolean
  switching: boolean
} & Handlers) {
  const fetching = task?.state === "running"
  const failure = fetching ? undefined : fetchFailure(profile, task)
  const inUse = profile.id === active
  return (
    <li data-model={profile.id}>
      <ThingRow
        mark={<Dot mark={inUse ? "so" : "past"} />}
        title={profile.model}
        detail={
          fetching ? (
            <FetchProgress task={task} />
          ) : (
            [
              inUse ? "In use" : null,
              profile.isDefault ? "Default" : null,
              profile.quantization,
              formatSize(profile.sizeBytes),
              diskLine(profile),
            ]
              .filter((part) => part !== null)
              .join(" · ")
          )
        }
      >
        {canUse(profile, active) ? (
          <Button
            variant="outline"
            disabled={busy}
            aria-busy={switching || undefined}
            aria-label={`Use ${profile.model}`}
            onClick={() => onUse(profile.id)}
            className="min-h-11"
          >
            {switching ? (
              "Switching…"
            ) : (
              <>
                <Lock aria-hidden />
                Use
              </>
            )}
          </Button>
        ) : null}
        {canFetch(profile) && !fetching ? (
          <Button
            variant="outline"
            disabled={busy}
            aria-label={`Fetch ${profile.model}`}
            onClick={() => onFetch(profile.id)}
            className="min-h-11"
          >
            <Lock aria-hidden />
            {failure === undefined ? "Fetch" : "Fetch again"}
          </Button>
        ) : null}
      </ThingRow>
      {failure ? <Failure>{failure}</Failure> : null}
    </li>
  )
}

/** The card's one row: which model runs here, picked from the ones that are ready to run. */
function ModelPick({
  list,
  tasks,
  switching,
  busy,
  onUse,
}: {
  list: StackModelList
  tasks: readonly ModelTask[]
  switching: string | undefined
  busy: boolean
  onUse: (id: string) => void
}) {
  const fetching = tasks.find((task) => task.state === "running")
  const ready = list.profiles.filter(
    (profile) => profile.id === list.active || canUse(profile, list.active)
  )
  const active = list.profiles.find((profile) => profile.id === list.active)
  return (
    <ThingRows>
      <li>
        <ThingRow
          mark={<Dot mark={active === undefined ? "stopped" : "so"} />}
          title="On your Mac"
          detail={
            active === undefined
              ? "No model is in use"
              : formatSize(active.sizeBytes)
          }
        >
          <NativeSelect
            aria-label="The model on your Mac"
            value={switching ?? active?.id ?? ""}
            disabled={busy}
            className="max-w-[55%] [&_select]:min-h-11"
            onChange={(event) => onUse(event.target.value)}
          >
            {active === undefined ? (
              <NativeSelectOption value="">Pick a model</NativeSelectOption>
            ) : null}
            {ready.map((profile) => (
              <NativeSelectOption key={profile.id} value={profile.id}>
                {profile.model}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </ThingRow>
      </li>
      {fetching === undefined ? null : (
        <li className="py-2">
          <FetchProgress task={fetching} />
        </li>
      )}
    </ThingRows>
  )
}

function ModelsBody({
  state,
  size = "full",
  onRetry,
  onUse,
  onFetch,
}: {
  state: ModelsState
  size?: ThingSize
  onRetry: () => void
} & Handlers) {
  if (state.status === "loading")
    return (
      <LoadingRows label="Loading models…" count={size === "card" ? 1 : 3} />
    )
  if (state.status === "unreachable")
    return <ReadProblem text={UNREACHABLE} onRetry={onRetry} />
  if (state.status === "error")
    return (
      <ReadProblem text="The models could not be read." onRetry={onRetry} />
    )
  if (state.status === "supervisor-down") return <SupervisorDown />
  const { list, tasks, switching, notice } = state
  if (list.profiles.length === 0)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        No models are set up. On the Mac, run{" "}
        <Command>pnpm stack:setup</Command>.
      </p>
    )
  const busy = switching !== undefined || anyRunning(tasks)
  return (
    <>
      {switching === undefined ? (
        <p role="status" className="sr-only" data-slot="count">
          {list.profiles.length === 1
            ? "1 model"
            : `${list.profiles.length} models`}
        </p>
      ) : (
        <Alert role={undefined}>
          <Loader aria-hidden className="motion-safe:animate-spin" />
          <AlertDescription role="status">
            Switching to {nameOf(list, switching)}. Questions wait until it
            answers.
          </AlertDescription>
        </Alert>
      )}
      {notice ? <Failure>{notice}</Failure> : null}
      {size === "card" ? (
        <ModelPick
          list={list}
          tasks={tasks}
          switching={switching}
          busy={busy}
          onUse={onUse}
        />
      ) : (
        <ThingRows>
          {list.profiles.map((profile) => (
            <ProfileRow
              key={profile.id}
              profile={profile}
              active={list.active}
              task={taskFor(tasks, profile.id)}
              busy={busy}
              switching={switching === profile.id}
              onUse={onUse}
              onFetch={onFetch}
            />
          ))}
        </ThingRows>
      )}
    </>
  )
}

/** A model by the name the owner knows it by. */
function nameOf(list: StackModelList, id: string): string {
  return list.profiles.find((profile) => profile.id === id)?.model ?? id
}

/** The words for an action the supervisor or gate refused. */
function refusalNotice(
  outcome: Extract<GateOutcome<unknown>, { kind: "refused" | "invalid" }>,
  what: string
): string {
  return outcome.kind === "refused" && outcome.code === "busy"
    ? "Something else is starting or stopping. Try again when it finishes."
    : `Could not ${what}.`
}

function AdminModelView({ size = "full" }: { size?: ThingSize }) {
  const admin = useAdmin()
  const [state, setState] = React.useState<ModelsState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  const mounted = React.useRef(true)
  // The step-up hook changes identity as the step-up starts and ends; the effects below must not.
  const sessionEnded = React.useRef(admin.sessionEnded)
  React.useEffect(() => {
    sessionEnded.current = admin.sessionEnded
  })

  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  React.useEffect(() => {
    const controller = new AbortController()
    void loadModels(controller.signal).then(
      (next) => {
        if (controller.signal.aborted) return
        if (next.status === "expired") {
          sessionEnded.current()
          return
        }
        // A switch that is running, or why the last one did not start, stays on screen.
        setState((current) =>
          current.status === "ready" && next.status === "ready"
            ? { ...current, ...next }
            : keepShown<ModelsState>(next)(current)
        )
      },
      () => undefined
    )
    return () => controller.abort()
  }, [attempt])

  const retry = React.useCallback(() => {
    setState({ status: "loading" })
    setAttempt((n) => n + 1)
  }, [])
  const tellOthers = useSettingsChanged(() => setAttempt((n) => n + 1))
  // Behind what is shown, and never over a switch that is running.
  useRefreshOnReturn(() => setAttempt((n) => n + 1), {
    paused: state.status === "ready" && state.switching !== undefined,
  })

  const running = state.status === "ready" && anyRunning(state.tasks)
  React.useEffect(() => {
    if (!running) return
    const controller = new AbortController()
    const timer = setInterval(() => {
      void callGate("/admin/stack", validateGateAdminStack, {
        signal: controller.signal,
      }).then(
        (outcome) => {
          if (controller.signal.aborted || outcome.kind !== "ok") return
          const value = outcome.value
          if (value.supervisor === "unavailable") {
            setState({ status: "supervisor-down" })
            return
          }
          // A task that ended changes the disk, so the profiles are read again.
          const tasks = value.jobs.tasks
          setState((current) =>
            current.status === "ready" ? { ...current, tasks } : current
          )
          if (!anyRunning(tasks)) setAttempt((n) => n + 1)
        },
        () => undefined
      )
    }, POLL_MS)
    return () => {
      clearInterval(timer)
      controller.abort()
    }
  }, [running])

  async function use(list: StackModelList, id: string) {
    const name = nameOf(list, id)
    const outcome = await admin.elevated(`Use ${name}`, () => {
      setState((s) =>
        s.status === "ready" ? { ...s, switching: id, notice: undefined } : s
      )
      return callGate(
        `/admin/models/${encodeURIComponent(id)}/use`,
        validateStackModelList,
        { method: "POST" }
      )
    })
    if (outcome.kind === "ok") tellOthers()
    if (!mounted.current || outcome.kind === "expired") return
    setState((s) => {
      if (s.status !== "ready") return s
      const rest = { ...s, switching: undefined }
      if (outcome.kind === "ok") return { ...rest, list: outcome.value }
      if (outcome.kind === "cancelled") return rest
      if (outcome.kind === "unreachable") return { status: "unreachable" }
      if (
        outcome.kind === "refused" &&
        outcome.code === "supervisor_unavailable"
      )
        return { status: "supervisor-down" }
      return {
        ...rest,
        notice:
          outcome.kind === "refused" || outcome.kind === "invalid"
            ? refusalNotice(outcome, `switch to ${name}`)
            : `Could not switch to ${name}.`,
      }
    })
  }

  async function fetchModel(list: StackModelList, id: string) {
    const name = nameOf(list, id)
    const outcome = await admin.elevated(`Fetch ${name}`, () =>
      callGate(
        `/admin/models/${encodeURIComponent(id)}/fetch`,
        validateStackJobStatus,
        { method: "POST" }
      )
    )
    if (outcome.kind === "ok") tellOthers()
    if (!mounted.current || outcome.kind === "expired") return
    setState((s) => {
      if (s.status !== "ready") return s
      if (outcome.kind === "ok")
        return { ...s, tasks: outcome.value.tasks, notice: undefined }
      if (outcome.kind === "cancelled") return s
      if (outcome.kind === "unreachable") return { status: "unreachable" }
      if (
        outcome.kind === "refused" &&
        outcome.code === "supervisor_unavailable"
      )
        return { status: "supervisor-down" }
      return {
        ...s,
        notice:
          outcome.kind === "refused" || outcome.kind === "invalid"
            ? refusalNotice(outcome, `start the fetch of ${name}`)
            : `Could not start the fetch of ${name}.`,
      }
    })
  }

  const list = state.status === "ready" ? state.list : null
  const body = (
    <ModelsBody
      state={state}
      size={size}
      onRetry={retry}
      onUse={(id) => list && void use(list, id)}
      onFetch={(id) => list && void fetchModel(list, id)}
    />
  )
  return size === "card" ? body : <Group title="On your Mac">{body}</Group>
}

export { AdminModelView, ModelsBody }
export type { ModelsState }
