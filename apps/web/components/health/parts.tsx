"use client"

import { Lock } from "lucide-react"
import * as React from "react"

import type { GateAdminStack } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import { Switch } from "@eido/ui/components/switch"
import { useAdmin } from "@/components/admin-step-up"
import { Section } from "@/components/health/section"
import type { ThingSize } from "@/components/things/context"
import { Bullet } from "@/components/setup/marks"
import { ThingRow, ThingRows, type Mark } from "@/components/things/marks"
import type { Live } from "@/hooks/use-live"
import {
  actable,
  actingMessage,
  inOrder,
  isStopped,
  jobRefusal,
  loadLoginItem,
  moving,
  PART_NAMES,
  partList,
  partsLine,
  requestJob,
  setLoginItem,
  STATE_LABEL,
  stopEffect,
  type ControlledPart,
  type LoginItemState,
  type StackProcess,
  type StackVerb,
} from "@/lib/admin/status"

/** The verb as the owner reads it. */
const VERBS = {
  start: "Turn on",
  stop: "Turn off",
  restart: "Restart",
} satisfies Record<StackVerb, string>

const PART_MARK: Record<StackProcess["state"], Mark> = {
  running: "so",
  starting: "busy",
  stopping: "busy",
  stopped: "stopped",
  // Never set up, so it did not stop: the setup asks for it.
  unavailable: "past",
}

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
  part,
  size,
  busy,
  onAct,
}: {
  part: StackProcess
  size: ThingSize
  busy: boolean
  onAct: Act
}) {
  const running = actable("stop", [part])
  const verbs: readonly StackVerb[] =
    running.length > 0
      ? size === "full"
        ? ["restart", "stop"]
        : ["stop"]
      : ["start"]
  const names = running.length > 0 ? running : actable("start", [part])
  return (
    <li>
      <ThingRow
        mark={<Bullet mark={PART_MARK[part.state]} />}
        title={PART_NAMES[part.name]}
        // The Mac's own message is for its log; what to do about it is under "Needs you".
        detail={
          part.state === "stopped" && part.message !== undefined
            ? `${STATE_LABEL[part.state]}. The last try did not work.`
            : STATE_LABEL[part.state]
        }
      >
        {names.length === 0 ? null : (
          <span className="flex flex-wrap justify-end gap-2">
            {verbs.map((verb) => (
              <ActButton
                key={verb}
                verb={verb}
                names={names}
                disabled={busy}
                onAct={onAct}
              />
            ))}
          </span>
        )}
      </ThingRow>
    </li>
  )
}

/** Core and the model together, when both can go the same way. */
function BothButtons({
  parts,
  size,
  busy,
  onAct,
}: {
  parts: readonly StackProcess[]
  size: ThingSize
  busy: boolean
  onAct: Act
}) {
  const running = actable("stop", parts)
  const stopped = actable("start", parts)
  const button = (
    verb: StackVerb,
    names: readonly ControlledPart[],
    label: string
  ) => (
    <ActButton
      verb={verb}
      names={names}
      label={label}
      disabled={busy}
      onAct={onAct}
    />
  )
  if (stopped.length === 2)
    return <div>{button("start", stopped, "Turn both on")}</div>
  if (size === "card" || running.length < 2) return null
  return (
    <div className="flex flex-wrap gap-2">
      {button("restart", running, "Restart both")}
      {button("stop", running, "Turn both off")}
    </div>
  )
}

/** What eido does when the Mac starts, where the Mac lets it be changed. */
function LoginItemRow({
  onProblem,
}: {
  onProblem: (problem: string | null) => void
}) {
  const id = React.useId()
  const admin = useAdmin()
  const [item, setItem] = React.useState<LoginItemState | null>(null)
  const [pending, setPending] = React.useState(false)
  React.useEffect(() => {
    const controller = new AbortController()
    void loadLoginItem(controller.signal).then((next) => {
      if (!controller.signal.aborted) setItem(next)
    })
    return () => controller.abort()
  }, [])

  async function toggle(enabled: boolean) {
    setPending(true)
    onProblem(null)
    const result = await (enabled
      ? admin.elevated("Start eido at login", () => setLoginItem(true))
      : admin.tapped(
          {
            action: "Stop starting eido at login",
            fields: [["Effect", "After a restart you start eido yourself"]],
          },
          () => setLoginItem(false)
        ))
    setPending(false)
    if (result.kind === "ok")
      setItem({ kind: "ready", enabled: result.value.enabled })
    else if (result.kind !== "cancelled" && result.kind !== "expired")
      onProblem("Could not change Start at login.")
  }

  const detail =
    item === null ? (
      "Checking…"
    ) : item.kind === "failed" ? (
      "Could not read this setting."
    ) : item.kind === "unsupported" ? (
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
    ) : undefined
  return (
    <ThingRow title={<span id={id}>Start at login</span>} detail={detail}>
      {item?.kind === "ready" ? (
        <Switch
          aria-labelledby={id}
          checked={item.enabled}
          disabled={pending}
          onCheckedChange={(enabled) => void toggle(enabled)}
        />
      ) : null}
    </ThingRow>
  )
}

/** What runs on the Mac, and turning on, off and restarting the two parts that can take it. */
export function Parts({
  live,
  size,
  onAsked,
}: {
  live: Live<GateAdminStack>
  size: ThingSize
  /** Something was turned on or off: read everything again, here and in the other cards. */
  onAsked: () => void
}) {
  const admin = useAdmin()
  const [acting, setActing] = React.useState<string | null>(null)
  const [problem, setProblem] = React.useState<string | null>(null)
  if (live.status !== "ready" || live.value.supervisor === "unavailable")
    return null
  const parts = inOrder(live.value.jobs.processes)
  if (parts.length === 0) return null

  async function act(verb: StackVerb, names: readonly ControlledPart[]) {
    setActing(actingMessage(verb, names))
    setProblem(null)
    const action = `${VERBS[verb]} ${partList(names)}`
    const result = await (verb === "stop"
      ? admin.tapped({ action, fields: [["Effect", stopEffect(names)]] }, () =>
          requestJob(verb, names)
        )
      : admin.elevated(action, () => requestJob(verb, names)))
    setActing(null)
    if (result.kind === "cancelled" || result.kind === "expired") return
    if (result.kind !== "ok")
      setProblem(
        jobRefusal(
          verb,
          names,
          result.kind === "refused" ? result.code : result.kind
        )
      )
    onAsked()
  }

  const well = parts.every(({ state }) => state === "running")
  const onTheWay = parts.some(moving)
  const busy = acting !== null || onTheWay
  const message =
    acting ??
    (isStopped(parts) ? "eido cannot answer or sync until these are on." : null)
  return (
    <Section
      // A part that can be turned on here, or the full size, opens the section by itself.
      key={`${String(well)} ${size}`}
      title={partsLine(parts)}
      mark={
        well
          ? "so"
          : onTheWay
            ? "busy"
            : parts.some(({ state }) => state === "stopped")
              ? "stopped"
              : "past"
      }
      open={size === "full" || onTheWay || actable("start", parts).length > 0}
    >
      <div className="flex flex-col gap-2">
        <p
          role="status"
          data-region="parts"
          className={message === null ? "sr-only" : "text-sm"}
        >
          {message}
        </p>
        <ThingRows aria-label="Parts of eido">
          {parts.map((part) => (
            <PartRow
              key={part.name}
              part={part}
              size={size}
              busy={busy}
              onAct={(verb, names) => void act(verb, names)}
            />
          ))}
        </ThingRows>
        <BothButtons
          parts={parts}
          size={size}
          busy={busy}
          onAct={(verb, names) => void act(verb, names)}
        />
        {size === "full" ? <LoginItemRow onProblem={setProblem} /> : null}
        {problem === null ? null : (
          <p role="alert" className="text-sm text-destructive">
            {problem}
          </p>
        )}
      </div>
    </Section>
  )
}
