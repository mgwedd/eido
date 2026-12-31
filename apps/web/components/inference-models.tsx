"use client"

import { KeyRound, Waypoints } from "lucide-react"
import * as React from "react"

import { areaThing, type InferenceVendor } from "@eido/schemas"
import { Alert, AlertDescription, AlertTitle } from "@eido/ui/components/alert"
import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { Field, FieldLabel } from "@eido/ui/components/field"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@eido/ui/components/select"
import { useAdmin } from "@/components/admin-step-up"
import { ReadProblem } from "@/components/day-section"
import { ProblemLine } from "@/components/trace-lines"
import { KeyForm } from "@/components/inference-key-form"
import { InfoTip } from "@/components/info-tip"
import { Group, LoadingRows, UNREACHABLE } from "@/components/settings-parts"
import { useOpenThing } from "@/components/things/context"
import { Dot, ThingRow, ThingRows, type Mark } from "@/components/things/marks"
import { keepShown, useRefreshOnReturn } from "@/hooks/use-refresh-on-return"
import { useSettingsChanged } from "@/hooks/use-settings-changed"
import {
  dismissEnded,
  loadModelNames,
  notDone,
  removeKey,
  setKey,
  setModel,
  VENDOR_LABELS,
  vendorHost,
  type ModelNames,
  type SaveResult,
} from "@/lib/admin/inference"
import {
  endedWords,
  loadOutside,
  outsideModels,
  type OutsideData,
  type OutsideModel,
} from "@/lib/admin/outside-models"

/** What a line about a change is about, so that it is read out with that field too. */
type About = "key" | "model"

/** What the last change came to: a line for the owner, and whether it is a failure. */
type Notice = { role: "status" | "alert"; text: string; about?: About }

type Provider = NonNullable<OutsideModel["provider"]>

/**
 * Runs one change of a provider and says whether it was saved. `now` is what it changed, `done` the
 * line for that, and `not` starts the line for one that did not go through, which is `about` a field.
 */
type Change = (
  run: () => Promise<SaveResult>,
  to: { now: Partial<Provider>; done: string; not: string; about?: About }
) => Promise<boolean>

/** Which of a provider's models eido asks, picked from the provider's own list. */
function ModelChoice({
  vendor,
  model,
  busy,
  problemId,
  onSave,
}: {
  vendor: InferenceVendor
  model: string | undefined
  busy: boolean
  /** The line that says why the last pick was not saved. */
  problemId: string | undefined
  onSave: (model: string) => void
}) {
  const id = React.useId()
  const { sessionEnded } = useAdmin()
  const [names, setNames] = React.useState<Exclude<
    ModelNames,
    { kind: "expired" }
  > | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  const ended = React.useRef(sessionEnded)
  React.useEffect(() => {
    ended.current = sessionEnded
  })
  React.useEffect(() => {
    const controller = new AbortController()
    void loadModelNames(vendor, controller.signal).then(
      (outcome) => {
        if (controller.signal.aborted) return
        if (outcome.kind === "expired") ended.current()
        else setNames(outcome)
      },
      () => undefined
    )
    return () => controller.abort()
  }, [vendor, attempt])

  if (names === null)
    return <LoadingRows label="Reading the list of models…" count={1} />
  if (names.kind === "failed")
    return (
      <div className="flex flex-col gap-2">
        <ReadProblem
          text={names.problem}
          onRetry={() => {
            setNames(null)
            setAttempt((n) => n + 1)
          }}
        />
        {model === undefined ? null : (
          <p className="text-sm text-muted-foreground">
            Chosen: <span className="font-mono">{model}</span>
          </p>
        )}
      </div>
    )
  const { models } = names
  // One that the provider no longer lists still shows as the one in use.
  const shown =
    model === undefined || models.includes(model) ? models : [model, ...models]
  return (
    <Field data-invalid={problemId !== undefined || undefined}>
      <FieldLabel htmlFor={id}>Model</FieldLabel>
      {/* Read-only rather than off while it saves, so the focus stays where it is. */}
      <Select
        value={model ?? null}
        readOnly={busy}
        onValueChange={(next, { reason }) => {
          // A letter typed on the closed list picks the first match too. Only a pick is saved.
          if (reason === "item-press" && next !== null && next !== model)
            onSave(next)
        }}
      >
        <SelectTrigger
          id={id}
          aria-busy={busy}
          aria-invalid={problemId !== undefined || undefined}
          aria-describedby={problemId}
          className="w-full data-[size=default]:h-11"
        >
          <SelectValue placeholder="Pick a model" />
        </SelectTrigger>
        <SelectContent>
          {shown.map((name) => (
            <SelectItem key={name} value={name} className="min-h-11">
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  )
}

/** One provider's own part: its key, the model eido asks, and the way to its rules. */
function ProviderPart({
  provider: { vendor, key, model },
  busy,
  problem,
  onChange,
  onClose,
}: {
  provider: Provider
  busy: boolean
  /** Why the last change was not saved: the line on screen, and the field it is about. */
  problem: { id: string; about: About } | undefined
  onChange: Change
  onClose: () => void
}) {
  const { signed, tapped } = useAdmin()
  const open = useOpenThing()
  const [replacing, setReplacing] = React.useState(false)
  const name = VENDOR_LABELS[vendor]
  const problemOf = (about: About) =>
    problem?.about === about ? problem.id : undefined
  return (
    <>
      {key && !replacing ? (
        // Gone while a key is replaced, so its list is read again: another key may have other models.
        <ModelChoice
          vendor={vendor}
          model={model}
          busy={busy}
          problemId={problemOf("model")}
          onSave={(next) =>
            void onChange(() => setModel(vendor, next), {
              now: { model: next },
              done: `Model saved: ${next}.`,
              not: "Model not saved",
              about: "model",
            })
          }
        />
      ) : null}
      {!key || replacing ? (
        <KeyForm
          vendor={vendor}
          busy={busy}
          problemId={problemOf("key")}
          onSign={async (read) => {
            const saved = await onChange(() => setKey(signed, vendor, read), {
              now: { key: true },
              done: `${name} key saved.`,
              not: "Key not saved",
              about: "key",
            })
            if (saved) setReplacing(false)
          }}
          onCancel={() => (key ? setReplacing(false) : onClose())}
        />
      ) : null}
      <p className="flex items-center gap-1 text-sm text-muted-foreground">
        <span className="min-w-0 truncate font-mono text-xs">
          {vendorHost(vendor)}
        </span>
        <InfoTip label="Where this key is kept">
          It is sealed on your Mac. It leaves only for this address, with a
          question or to read the list of models.
        </InfoTip>
      </p>
      <div className="flex flex-wrap gap-2">
        {key && !replacing ? (
          <>
            <Button
              variant="outline"
              className="min-h-11"
              disabled={busy}
              onClick={() => setReplacing(true)}
            >
              <KeyRound aria-hidden />
              Replace key
            </Button>
            <Button
              variant="outline"
              className="min-h-11"
              disabled={busy}
              onClick={() =>
                void onChange(() => removeKey(tapped, vendor), {
                  now: { key: false },
                  done: `${name} key removed.`,
                  not: "Key not removed",
                })
              }
            >
              Remove key
            </Button>
          </>
        ) : null}
        <Button
          variant="outline"
          className="min-h-11"
          onClick={() => open("access", { party: vendor })}
        >
          <Waypoints aria-hidden />
          What it may read
        </Button>
      </div>
    </>
  )
}

const MARKS: Readonly<Record<OutsideModel["state"], Mark>> = {
  asks: "so",
  waits: "waits",
  closed: "past",
}

/** The owner's routes from before the access rules, all stopped, until the owner puts this away. */
function Ended({
  ended,
  busy,
  problem,
  onDismiss,
}: {
  ended: OutsideData["capabilities"]["ended"]
  busy: boolean
  problem: string | null
  onDismiss: () => void
}) {
  const open = useOpenThing()
  if (ended.length === 0) return null
  const [party, ...others] = new Set(ended.flatMap(({ to }) => to))
  return (
    <Alert role="status">
      <AlertTitle>
        {ended.length === 1
          ? "One of your old routes stopped"
          : `${String(ended.length)} of your old routes stopped`}
      </AlertTitle>
      <AlertDescription className="flex flex-col gap-2">
        <ul>
          {ended.map((route) => (
            <li key={route.name}>{endedWords(route)}</li>
          ))}
        </ul>
        <span>Your access rules decide now what goes out, and to whom.</span>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() =>
              open(
                "access",
                party === undefined || others.length > 0
                  ? // A rule, so that new defaults waiting for an answer do not come up instead.
                    { thing: areaThing("email"), party: "claude" }
                  : { party }
              )
            }
          >
            <Waypoints aria-hidden />
            Make a rule
          </Button>
          <Button
            variant="outline"
            className="min-h-11 aria-disabled:opacity-50"
            disabled={busy}
            // It stays in reach while this saves, so the focus stays where it is.
            focusableWhenDisabled
            onClick={onDismiss}
          >
            Got it
          </Button>
        </div>
        {problem === null ? null : <ProblemLine>{problem}</ProblemLine>}
      </AlertDescription>
    </Alert>
  )
}

function ModelRow({
  model,
  open,
  busy,
  notice,
  onOpen,
  onChange,
}: {
  model: OutsideModel
  open: boolean
  busy: boolean
  notice: Notice | null
  onOpen: (open: boolean) => void
  onChange: (vendor: InferenceVendor) => Change
}) {
  const openThing = useOpenThing()
  const noticeId = React.useId()
  const { party, name, state, says, provider } = model
  const mark = <Dot mark={MARKS[state]} />
  if (provider === undefined)
    return (
      <ThingRow
        mark={mark}
        title={
          <span className="inline-flex items-center gap-1">
            {name}
            <InfoTip label={`Where ${name} runs`}>
              Apple says it runs on your Mac. It makes no promise that a request
              never leaves it.
            </InfoTip>
          </span>
        }
        detail={says}
      >
        <Button
          variant="outline"
          className="min-h-11"
          aria-label={`Rules for ${name}`}
          onClick={() => openThing("access", { party })}
        >
          Rules
        </Button>
      </ThingRow>
    )
  return (
    <Collapsible open={open} onOpenChange={onOpen}>
      <ThingRow mark={mark} title={name} detail={says}>
        <CollapsibleTrigger
          render={
            <Button
              variant="outline"
              className="min-h-11"
              aria-label={`${provider.key ? "Change" : "Set up"} ${name}`}
            />
          }
        >
          {provider.key ? "Change" : "Set up"}
        </CollapsibleTrigger>
      </ThingRow>
      <CollapsibleContent className="flex flex-col gap-3 pt-1 pb-4">
        <ProviderPart
          provider={provider}
          busy={busy}
          problem={
            notice?.role === "alert" && notice.about !== undefined
              ? { id: noticeId, about: notice.about }
              : undefined
          }
          onChange={onChange(provider.vendor)}
          onClose={() => onOpen(false)}
        />
        {/* On the page while empty too, so that what comes into it is read out. */}
        <p
          role="status"
          className="text-sm text-muted-foreground empty:sr-only"
        >
          {notice?.role === "status" ? notice.text : null}
        </p>
        {notice?.role === "alert" ? (
          <ProblemLine id={noticeId}>{notice.text}</ProblemLine>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  )
}

/** What was just saved shows at once, whatever the read that follows comes to. */
const withProvider = (
  data: OutsideData,
  vendor: InferenceVendor,
  now: Partial<Provider>
): OutsideData => ({
  ...data,
  capabilities: {
    ...data.capabilities,
    providers: data.capabilities.providers.map((provider) =>
      provider.vendor === vendor ? { ...provider, ...now } : provider
    ),
  },
})

const withoutEnded = (data: OutsideData): OutsideData => ({
  ...data,
  capabilities: { ...data.capabilities, ended: [] },
})

type OutsideState =
  | { status: "loading" }
  | { status: "unreachable" }
  | { status: "error" }
  | { status: "ready"; data: OutsideData }

/**
 * The AI models outside eido, the same in the card and at full size: whether eido can ask each one
 * and what the access rules let it read, with its key and model one press away.
 */
export function OutsideModels() {
  const { sessionEnded } = useAdmin()
  const [state, setState] = React.useState<OutsideState>({ status: "loading" })
  const [attempt, setAttempt] = React.useState(0)
  /** The provider whose part is open. */
  const [open, setOpen] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<Notice | null>(null)
  /** Why the notice about old routes could not be put away. */
  const [endedProblem, setEndedProblem] = React.useState<string | null>(null)
  /** That it was put away. */
  const [endedDone, setEndedDone] = React.useState(false)
  const mounted = React.useRef(true)
  const ended = React.useRef(sessionEnded)
  React.useEffect(() => {
    ended.current = sessionEnded
  })
  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  React.useEffect(() => {
    const controller = new AbortController()
    void loadOutside(controller.signal).then(
      (next) => {
        if (controller.signal.aborted) return
        if (next.status === "expired") ended.current()
        else setState(keepShown<OutsideState>(next))
      },
      () => undefined
    )
    return () => controller.abort()
  }, [attempt])
  const again = () => setAttempt((n) => n + 1)
  useRefreshOnReturn(again)
  const tellOthers = useSettingsChanged(again)

  const change =
    (vendor: InferenceVendor): Change =>
    async (run, { now, done, not, about }) => {
      setBusy(true)
      setNotice(null)
      const result = await run()
      if (result.kind === "saved") tellOthers()
      if (!mounted.current) return false
      setBusy(false)
      switch (result.kind) {
        case "saved":
          setNotice({ role: "status", text: done })
          setState((current) =>
            current.status === "ready"
              ? {
                  status: "ready",
                  data: withProvider(current.data, vendor, now),
                }
              : current
          )
          again()
          return true
        case "cancelled":
          setNotice({ role: "status", text: "Cancelled. Nothing changed." })
          return false
        case "expired":
          ended.current()
          return false
        case "refused":
          setNotice({
            role: "alert",
            text: notDone(not, result.reason),
            ...(about === undefined ? {} : { about }),
          })
          return false
      }
    }

  const dismiss = async () => {
    setBusy(true)
    setEndedProblem(null)
    const result = await dismissEnded()
    if (result.kind === "saved") tellOthers()
    if (!mounted.current) return
    setBusy(false)
    if (result.kind === "expired") ended.current()
    else if (result.kind === "refused")
      setEndedProblem(notDone("Could not put this away", result.reason))
    else {
      setState((current) =>
        current.status === "ready"
          ? { status: "ready", data: withoutEnded(current.data) }
          : current
      )
      setEndedDone(true)
      again()
    }
  }

  const body = () => {
    switch (state.status) {
      case "loading":
        return <LoadingRows label="Loading the other models…" count={5} />
      case "unreachable":
      case "error":
        return (
          <ReadProblem
            text={
              state.status === "unreachable"
                ? UNREACHABLE
                : "The other models could not be read."
            }
            onRetry={() => {
              setState({ status: "loading" })
              again()
            }}
          />
        )
      case "ready":
        return (
          <div className="flex flex-col gap-2">
            <Ended
              ended={state.data.capabilities.ended}
              busy={busy}
              problem={endedProblem}
              onDismiss={() => void dismiss()}
            />
            {/* On the page while empty too, so that what comes into it is read out. */}
            <p
              role="status"
              className="text-sm text-muted-foreground empty:sr-only"
            >
              {endedDone ? "Your old routes are put away." : null}
            </p>
            <ThingRows aria-label="Other models">
              {outsideModels(state.data).map((model) => (
                <li key={model.party} data-model={model.party}>
                  <ModelRow
                    model={model}
                    open={open === model.party}
                    busy={busy}
                    notice={open === model.party ? notice : null}
                    onOpen={(next) => {
                      setOpen(next ? model.party : null)
                      setNotice(null)
                    }}
                    onChange={change}
                  />
                </li>
              ))}
            </ThingRows>
          </div>
        )
    }
  }
  return (
    <Group title="Other models">
      <p className="text-sm text-muted-foreground">
        eido asks one of these only to answer a question of yours, never in the
        background.
      </p>
      {body()}
    </Group>
  )
}
