"use client"

import { ChevronDown, Lock } from "lucide-react"
import * as React from "react"

import { Button } from "@eido/ui/components/button"
import { Switch } from "@eido/ui/components/switch"
import { useAdmin } from "@/components/admin-step-up"
import {
  Group,
  LoadingRows,
  LoadProblem,
  OpenFull,
  SupervisorDown,
  UnlockedFor,
  UNREACHABLE,
} from "@/components/settings-parts"
import {
  useOpenThing,
  useThingTitle,
  type ThingSize,
} from "@/components/things/context"
import { Dot, ThingRow, ThingRows, type Mark } from "@/components/things/marks"
import { useServerFacts } from "@/components/things/server-facts"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import {
  actable,
  actingMessage,
  checksSummary,
  healthTitle,
  isStopped,
  jobRefusal,
  loadProcesses,
  loadStatus,
  PART_NAMES,
  partList,
  requestJob,
  setLoginItem,
  splitChecks,
  STATE_LABEL,
  stopEffect,
  transitMessage,
  type ChecksState,
  type ControlledPart,
  type LoginItemState,
  type StackCheck,
  type StackProcess,
  type StackVerb,
  type StatusState,
} from "@/lib/admin/status"
import { formatDateTime } from "@/lib/connectors"
import {
  aboutInfo,
  chainReason,
  chainSummary,
  loadAuditChain,
  loadBackupStatus,
  type BackupStatus,
  type ChainStatus,
  type SectionLoad,
} from "@/lib/settings"

/** The verb as the owner reads it. */
const VERBS = {
  start: "Turn on",
  stop: "Turn off",
  restart: "Restart",
} satisfies Record<StackVerb, string>

const PART_ORDER = ["core", "gate", "llama", "web"] as const

/** What the gate says of the last backup and of the record of every step. Null while it is read. */
export type RecordState = {
  backup: SectionLoad<BackupStatus> | null
  chain: SectionLoad<ChainStatus> | null
}

type Acting = { verb: StackVerb; names: readonly ControlledPart[] }
type Act = (verb: StackVerb, names: readonly ControlledPart[]) => void

function ActButton({
  verb,
  names,
  label,
  disabled,
  onAct,
}: {
  verb: StackVerb
  names: readonly ControlledPart[]
  label?: string
  disabled: boolean
  onAct: Act
}) {
  return (
    <Button
      variant="outline"
      disabled={disabled}
      aria-label={
        label === undefined ? `${VERBS[verb]} ${partList(names)}` : undefined
      }
      onClick={() => onAct(verb, names)}
      className="min-h-11"
    >
      {verb === "stop" ? null : <Lock aria-hidden />}
      {label ?? VERBS[verb]}
    </Button>
  )
}

/** One part of eido: whether it runs, and the way to turn it on or off where there is one. */
function PartRow({
  process,
  size,
  busy,
  onAct,
}: {
  process: StackProcess
  size: ThingSize
  busy: boolean
  onAct: Act
}) {
  const running = actable("stop", [process])
  const stopped = actable("start", [process])
  return (
    <li>
      <ThingRow
        mark={<Dot mark={process.state === "running" ? "so" : "stopped"} />}
        title={PART_NAMES[process.name]}
        detail={
          process.message === undefined
            ? STATE_LABEL[process.state]
            : `${STATE_LABEL[process.state]}. ${process.message}`
        }
      >
        <span className="flex flex-wrap justify-end gap-2">
          {size === "full" && running.length > 0 ? (
            <ActButton
              verb="restart"
              names={running}
              disabled={busy}
              onAct={onAct}
            />
          ) : null}
          {running.length > 0 ? (
            <ActButton
              verb="stop"
              names={running}
              disabled={busy}
              onAct={onAct}
            />
          ) : null}
          {stopped.length > 0 ? (
            <ActButton
              verb="start"
              names={stopped}
              disabled={busy}
              onAct={onAct}
            />
          ) : null}
        </span>
      </ThingRow>
    </li>
  )
}

/** Core and the model together, when both can go the same way. */
function BothButtons({
  processes,
  size,
  busy,
  onAct,
}: {
  processes: readonly StackProcess[]
  size: ThingSize
  busy: boolean
  onAct: Act
}) {
  const running = actable("stop", processes)
  const stopped = actable("start", processes)
  if (stopped.length === 2)
    return (
      <div>
        <ActButton
          verb="start"
          names={stopped}
          label="Turn both on"
          disabled={busy}
          onAct={onAct}
        />
      </div>
    )
  if (size === "card" || running.length < 2) return null
  return (
    <div className="flex flex-wrap gap-2">
      <ActButton
        verb="restart"
        names={running}
        label="Restart both"
        disabled={busy}
        onAct={onAct}
      />
      <ActButton
        verb="stop"
        names={running}
        label="Turn both off"
        disabled={busy}
        onAct={onAct}
      />
    </div>
  )
}

const CHECK_MARK = {
  fail: "stopped",
  warn: "waits",
  ok: "so",
} as const satisfies Record<StackCheck["status"], Mark>
const CHECK_WORD = {
  fail: "Failed",
  warn: "Warning",
  ok: "OK",
} as const satisfies Record<StackCheck["status"], string>

/** One check. How to fix it, often a command to run on the Mac, is for full size. */
function CheckRow({ check, size }: { check: StackCheck; size: ThingSize }) {
  return (
    <li>
      <ThingRow
        mark={<Dot mark={CHECK_MARK[check.status]} />}
        title={
          <>
            <span className="sr-only">{CHECK_WORD[check.status]}: </span>
            {check.summary}
          </>
        }
        detail={size === "full" ? check.fix?.text : undefined}
      />
    </li>
  )
}

function Checks({ checks }: { checks: ChecksState }) {
  const [open, setOpen] = React.useState(false)
  if (checks.kind === "failed")
    return <p className="text-sm">Could not read the checks.</p>
  const { issues, ok } = splitChecks(checks.checks)
  const shown = open || issues.length === 0
  const row = (check: StackCheck) => (
    <CheckRow key={`${check.id}: ${check.summary}`} check={check} size="full" />
  )
  return (
    <>
      <p className="text-sm text-muted-foreground">
        {checksSummary(checks.checks)}
      </p>
      {issues.length === 0 ? null : (
        <ThingRows aria-label="Needs a look">{issues.map(row)}</ThingRows>
      )}
      {issues.length > 0 && ok.length > 0 ? (
        <Button
          variant="ghost"
          aria-expanded={open}
          aria-controls="checks-ok"
          onClick={() => setOpen((v) => !v)}
          className="min-h-11 self-start"
        >
          <ChevronDown
            aria-hidden
            className={open ? "rotate-180" : undefined}
          />
          {ok.length} more OK
        </Button>
      ) : null}
      {shown && ok.length > 0 ? (
        <ThingRows id="checks-ok" aria-label="OK">
          {ok.map(row)}
        </ThingRows>
      ) : null}
    </>
  )
}

function LoginItemRow({
  loginItem,
  pending,
  onToggle,
}: {
  loginItem: LoginItemState
  pending: boolean
  onToggle: (enabled: boolean) => void
}) {
  const id = React.useId()
  return (
    <li>
      <ThingRow
        title={<span id={id}>Start at login</span>}
        detail={
          loginItem.kind === "ready" ? undefined : loginItem.kind ===
            "unsupported" ? (
            <>
              Not on Windows yet,{" "}
              <a
                href="https://github.com/mgwedd/eido/issues/455"
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-3"
              >
                issue 455
              </a>
            </>
          ) : (
            "Could not read this setting."
          )
        }
      >
        {loginItem.kind === "ready" ? (
          <Switch
            aria-labelledby={id}
            checked={loginItem.enabled}
            disabled={pending}
            onCheckedChange={onToggle}
          />
        ) : null}
      </ThingRow>
    </li>
  )
}

/** The words for a read that did not come back. */
const unread = (load: SectionLoad<unknown> | null): string | null =>
  load === null
    ? "Checking…"
    : load.status === "ready"
      ? null
      : load.status === "offline"
        ? "Can't reach the gate to check"
        : "Could not be checked"

function backupLine(load: RecordState["backup"]): {
  mark: Mark
  detail: React.ReactNode
} {
  if (load?.status !== "ready") return { mark: "past", detail: unread(load) }
  const { status, lastSuccess } = load.value
  if (status === "never_run" || lastSuccess === null)
    return { mark: "stopped", detail: "No backup yet" }
  return {
    mark: status === "fresh" ? "so" : "stopped",
    detail: (
      <>
        <time dateTime={lastSuccess}>{formatDateTime(lastSuccess)}</time>
        {status === "fresh" ? null : ", too old"}
      </>
    ),
  }
}

function RecordRows({
  record,
  checking,
  onCheck,
}: {
  record: RecordState
  checking: boolean
  onCheck: () => void
}) {
  const backup = backupLine(record.backup)
  const chain = record.chain?.status === "ready" ? record.chain.value : null
  const why = chain === null ? null : chainReason(chain)
  return (
    <>
      <li>
        <ThingRow
          mark={<Dot mark={backup.mark} />}
          title="Backup"
          detail={<span data-slot="backup">{backup.detail}</span>}
        />
      </li>
      <li>
        <ThingRow
          mark={
            <Dot mark={chain === null ? "past" : chain.ok ? "so" : "stopped"} />
          }
          title="Record of every step"
          detail={
            <>
              <span role="status" data-slot="record">
                {checking
                  ? "Checking…"
                  : chain === null
                    ? unread(record.chain)
                    : chainSummary(chain)}
              </span>
              {why === null ? null : (
                <span role="alert" className="block text-destructive">
                  {why}
                </span>
              )}
            </>
          }
        >
          <Button
            variant="outline"
            disabled={checking}
            onClick={onCheck}
            className="min-h-11"
          >
            Check now
          </Button>
        </ThingRow>
      </li>
    </>
  )
}

function ThisVersion() {
  const { runningCommit, devPanel } = useServerFacts()
  const open = useOpenThing()
  const about = aboutInfo(undefined, runningCommit)
  if (about === null && !devPanel) return null
  return (
    <Group title="This version">
      <ThingRows>
        {about === null ? null : (
          <li>
            <ThingRow title="Version">
              <span className="text-sm">{about.version}</span>
            </ThingRow>
          </li>
        )}
        {about?.buildId ? (
          <li>
            <ThingRow title="Commit">
              <span className="font-mono text-sm break-all">
                {about.buildId}
              </span>
            </ThingRow>
          </li>
        ) : null}
        {devPanel ? (
          <li>
            <ThingRow title="Logs and diagnostics">
              <Button
                variant="outline"
                className="min-h-11"
                onClick={() => open("dev", {}, { full: true })}
              >
                Open
              </Button>
            </ThingRow>
          </li>
        ) : null}
      </ThingRows>
    </Group>
  )
}

/** How many checks that need a look the card shows itself. */
const CARD_ISSUES = 2

type StatusBodyProps = {
  state: StatusState
  record: RecordState
  size?: ThingSize
  checking?: boolean
  acting: Acting | null
  notice: string | null
  loginPending: boolean
  onAct: Act
  onToggleLogin: (enabled: boolean) => void
  onCheck: () => void
  onRetry: () => void
}

function Parts({
  state,
  size,
  acting,
  onAct,
}: {
  state: Extract<StatusState, { status: "ready" }>
  size: ThingSize
  acting: Acting | null
  onAct: Act
}) {
  const processes = PART_ORDER.flatMap((name) =>
    state.processes.filter((process) => process.name === name)
  )
  const transit = transitMessage(processes)
  const stopped = isStopped(processes)
  const message =
    acting !== null
      ? actingMessage(acting.verb, acting.names)
      : (transit ??
        (stopped ? "eido cannot answer or sync until these are on." : null))
  return (
    <>
      <p
        role="status"
        data-slot="stack-message"
        className={message === null ? "sr-only" : "text-sm"}
      >
        {message ??
          processes
            .map((p) => `${PART_NAMES[p.name]} ${STATE_LABEL[p.state]}`)
            .join(", ")}
      </p>
      <ThingRows aria-label="Parts of eido">
        {processes.map((process) => (
          <PartRow
            key={process.name}
            process={process}
            size={size}
            busy={acting !== null || transit !== undefined}
            onAct={onAct}
          />
        ))}
      </ThingRows>
      <BothButtons
        processes={processes}
        size={size}
        busy={acting !== null || transit !== undefined}
        onAct={onAct}
      />
    </>
  )
}

function StatusBody({
  state,
  record,
  size = "full",
  checking = false,
  acting,
  notice,
  loginPending,
  onAct,
  onToggleLogin,
  onCheck,
  onRetry,
}: StatusBodyProps) {
  if (state.status === "loading")
    return <LoadingRows label="Checking how eido is…" count={5} />
  if (state.status === "unreachable")
    return <LoadProblem message={UNREACHABLE} onRetry={onRetry} />
  if (state.status === "error")
    return (
      <LoadProblem
        message="Could not read how eido is from the gate."
        onRetry={onRetry}
      />
    )
  const parts =
    state.status === "ready" ? (
      <Parts state={state} size={size} acting={acting} onAct={onAct} />
    ) : (
      <SupervisorDown />
    )
  const problem = notice ? (
    <p role="alert" className="text-sm text-destructive">
      {notice}
    </p>
  ) : null
  const recordRows = (
    <RecordRows record={record} checking={checking} onCheck={onCheck} />
  )
  if (size === "card") {
    const issues =
      state.status === "ready" && state.checks.kind === "ready"
        ? splitChecks(state.checks.checks).issues
        : []
    const rest = issues.length - CARD_ISSUES
    return (
      <>
        {parts}
        {problem}
        <ThingRows>
          {recordRows}
          {issues.slice(0, CARD_ISSUES).map((check) => (
            <CheckRow
              key={`${check.id}: ${check.summary}`}
              check={check}
              size="card"
            />
          ))}
        </ThingRows>
        <OpenFull kind="health">
          {rest > 0
            ? `${rest} more, all checks and version`
            : "All checks and version"}
        </OpenFull>
      </>
    )
  }
  return (
    <div className="@container">
      <div className="grid items-start gap-8 @2xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-8">
          <Group title="Parts">
            {parts}
            {problem}
            {state.status === "ready" ? (
              <ThingRows>
                <LoginItemRow
                  loginItem={state.loginItem}
                  pending={loginPending}
                  onToggle={onToggleLogin}
                />
              </ThingRows>
            ) : null}
          </Group>
          <Group title="Backup and record">
            <ThingRows>{recordRows}</ThingRows>
          </Group>
          <ThisVersion />
        </div>
        {state.status === "ready" ? (
          <Group title="Checks">
            <Checks checks={state.checks} />
          </Group>
        ) : null}
      </div>
    </div>
  )
}

function useStatus() {
  const admin = useAdmin()
  const [state, setState] = React.useState<StatusState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  const [tick, setTick] = React.useState(0)
  const sessionEnded = React.useRef(admin.sessionEnded)
  React.useEffect(() => {
    sessionEnded.current = admin.sessionEnded
  })

  React.useEffect(() => {
    const controller = new AbortController()
    void loadStatus(controller.signal).then(
      (next) => {
        if (controller.signal.aborted) return
        if (next.status === "expired") sessionEnded.current()
        else setState(keepShown<StatusState>(next))
      },
      () => undefined
    )
    return () => controller.abort()
  }, [attempt])

  // While a part is starting or stopping, read the parts again until it settles.
  const inTransit =
    state.status === "ready" && transitMessage(state.processes) !== undefined
  React.useEffect(() => {
    if (!inTransit) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void loadProcesses(controller.signal).then(
        (processes) => {
          if (controller.signal.aborted) return
          if (processes)
            setState((s) => (s.status === "ready" ? { ...s, processes } : s))
          setTick((n) => n + 1)
        },
        () => undefined
      )
    }, 2000)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [inTransit, tick])

  const retry = React.useCallback(() => {
    setState({ status: "loading" })
    setAttempt((n) => n + 1)
  }, [])
  const refresh = React.useCallback(() => setAttempt((n) => n + 1), [])
  return { state, setState, retry, refresh, admin }
}

/** The last backup and the record of every step, read together and again on "Check now". */
function useRecord(sessionEnded: () => void) {
  const [record, setRecord] = React.useState<RecordState>({
    backup: null,
    chain: null,
  })
  const [checking, setChecking] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)
  const ended = React.useRef(sessionEnded)
  React.useEffect(() => {
    ended.current = sessionEnded
  })
  React.useEffect(() => {
    const controller = new AbortController()
    void Promise.all([
      loadBackupStatus(controller.signal),
      loadAuditChain(controller.signal),
    ]).then(([backup, chain]) => {
      if (controller.signal.aborted) return
      setChecking(false)
      if ([backup, chain].some((load) => load.status === "unauthenticated"))
        ended.current()
      else setRecord({ backup, chain })
    })
    return () => controller.abort()
  }, [attempt])
  const read = React.useCallback(() => setAttempt((n) => n + 1), [])
  const check = React.useCallback(() => {
    setChecking(true)
    read()
  }, [read])
  return { record, checking, check, read }
}

const valueOf = <T,>(load: SectionLoad<T> | null): T | undefined =>
  load?.status === "ready" ? load.value : undefined

function AdminStatusView({ size = "full" }: { size?: ThingSize }) {
  const { state, setState, retry, refresh, admin } = useStatus()
  const { record, checking, check, read } = useRecord(admin.sessionEnded)
  const [acting, setActing] = React.useState<Acting | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [loginPending, setLoginPending] = React.useState(false)
  useRefreshOnReturn(
    () => {
      refresh()
      read()
    },
    { paused: acting !== null || loginPending }
  )
  const tellOthers = useSettingsChanged(refresh)
  useThingTitle(
    state.status === "ready"
      ? healthTitle(state, {
          backup: valueOf(record.backup),
          chain: valueOf(record.chain),
        })
      : null
  )

  async function act(verb: StackVerb, names: readonly ControlledPart[]) {
    setActing({ verb, names })
    setNotice(null)
    const action = `${VERBS[verb]} ${partList(names)}`
    const result = await (verb === "stop"
      ? admin.tapped({ action, fields: [["Effect", stopEffect(names)]] }, () =>
          requestJob(verb, names)
        )
      : admin.elevated(action, () => requestJob(verb, names)))
    setActing(null)
    if (result.kind === "ok") {
      const { processes } = result.value
      setState((s) => (s.status === "ready" ? { ...s, processes } : s))
      tellOthers()
    } else if (result.kind === "unreachable") {
      setState({ status: "unreachable" })
    } else if (result.kind === "refused") {
      setNotice(jobRefusal(verb, names, result.code))
    } else if (result.kind !== "cancelled" && result.kind !== "expired") {
      setNotice(jobRefusal(verb, names, result.kind))
    }
  }

  async function toggleLogin(enabled: boolean) {
    setLoginPending(true)
    setNotice(null)
    const result = await (enabled
      ? admin.elevated("Start eido at login", () => setLoginItem(true))
      : admin.tapped(
          {
            action: "Stop starting eido at login",
            fields: [["Effect", "After a restart you start eido yourself"]],
          },
          () => setLoginItem(false)
        ))
    setLoginPending(false)
    if (result.kind === "ok") {
      const loginItem: LoginItemState = {
        kind: "ready",
        enabled: result.value.enabled,
      }
      setState((s) => (s.status === "ready" ? { ...s, loginItem } : s))
    } else if (result.kind === "unreachable") {
      setState({ status: "unreachable" })
    } else if (result.kind !== "cancelled" && result.kind !== "expired") {
      setNotice("Could not change Start at login.")
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <UnlockedFor />
      <StatusBody
        state={state}
        record={record}
        size={size}
        checking={checking}
        acting={acting}
        notice={notice}
        loginPending={loginPending}
        onAct={(verb, names) => void act(verb, names)}
        onToggleLogin={(enabled) => void toggleLogin(enabled)}
        onCheck={check}
        onRetry={() => {
          retry()
          read()
        }}
      />
    </div>
  )
}

export { AdminStatusView, StatusBody }
