"use client"

import { ChevronDown } from "lucide-react"
import * as React from "react"

import type { GateAdminStack, GateSetup } from "@eido/schemas"
import { Button } from "@eido/ui/components/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@eido/ui/components/collapsible"
import { ActionButton } from "@/components/setup/action-button"
import {
  CardFailed,
  CardLoading,
  CheckInTerminal,
  NotHeard,
} from "@/components/setup/card-state"
import { Dot, Headline, type Mark } from "@/components/setup/marks"
import { gentle, useLive, type Live } from "@/hooks/use-live"
import type { StackProcess, StackVerb } from "@/lib/admin/status"
import { formatDateTime } from "@/lib/connectors"
import {
  askPart,
  inOrder,
  loadParts,
  moving,
  PART_NAME,
  partsLine,
  verbsFor,
} from "@/lib/setup/parts"
import { loadSetup, sortProblems, type SetupProblem } from "@/lib/setup/setup"
import type { ThingProps } from "@/lib/setup/thing"
import { count } from "@/lib/setup/words"
import { formatTime } from "@/lib/simplefin-sync"

const LEVEL_MARK: Record<SetupProblem["level"], Mark> = {
  stop: "stopped",
  warn: "waits",
  note: "so",
}

const chevron =
  "size-4 shrink-0 text-muted-foreground transition-transform group-data-panel-open/row:rotate-180 motion-reduce:transition-none"

/** One problem: what is so, then, opened, what it means and the one next step. */
function ProblemRow({
  problem,
  open,
  onAsked,
}: {
  problem: SetupProblem
  open: boolean
  onAsked: () => void
}) {
  return (
    <li>
      <Collapsible defaultOpen={open}>
        <CollapsibleTrigger className="group/row flex min-h-11 w-full items-start gap-2.5 rounded-lg py-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
          <span className="flex h-5 items-center">
            <Dot mark={LEVEL_MARK[problem.level]} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-xs text-muted-foreground">
              {problem.title}
            </span>
            <span className="text-sm">{problem.says}</span>
          </span>
          <ChevronDown aria-hidden className={chevron} />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="flex flex-col gap-3 pb-3 pl-5">
            {problem.means === undefined ? null : (
              <p className="text-sm text-muted-foreground">{problem.means}</p>
            )}
            {problem.fix === undefined ? null : (
              <ActionButton
                action={problem.fix}
                primary={problem.level !== "note"}
                onDone={onAsked}
              />
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  )
}

const keyOf = ({ check, code }: SetupProblem): string => `${check}/${code}`

function Problems({
  problems,
  label,
  onAsked,
}: {
  problems: readonly SetupProblem[]
  label: string
  onAsked: () => void
}) {
  if (problems.length === 0) return null
  return (
    <ul aria-label={label} className="divide-y">
      {problems.map((problem, index) => (
        <ProblemRow
          key={keyOf(problem)}
          problem={problem}
          open={problem.level !== "note" && index === 0}
          onAsked={onAsked}
        />
      ))}
    </ul>
  )
}

/** A quiet section that opens. */
function Section({
  title,
  mark,
  open = false,
  children,
}: {
  title: string
  mark: Mark
  open?: boolean
  children: React.ReactNode
}) {
  return (
    <Collapsible defaultOpen={open} className="border-t pt-1">
      <CollapsibleTrigger className="group/row flex min-h-11 w-full items-center gap-2.5 rounded-lg text-left text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
        <Dot mark={mark} />
        <span className="flex-1">{title}</span>
        <ChevronDown aria-hidden className={chevron} />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="pb-2 pl-5">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  )
}

const PART_MARK: Record<StackProcess["state"], Mark> = {
  running: "so",
  starting: "busy",
  stopping: "busy",
  stopped: "stopped",
  unavailable: "stopped",
}
const PART_STATE: Record<StackProcess["state"], string> = {
  running: "Running",
  starting: "Starting…",
  stopping: "Stopping…",
  stopped: "Stopped",
  unavailable: "Not running",
}
const VERB: Record<StackVerb, string> = {
  start: "Start",
  stop: "Stop",
  restart: "Restart",
}

function PartRow({
  part,
  busy,
  onAsk,
}: {
  part: StackProcess
  busy: boolean
  onAsk: (verb: StackVerb, name: StackProcess["name"]) => void
}) {
  const verbs = verbsFor(part)
  return (
    <li className="flex flex-wrap items-center gap-x-2.5 py-0.5">
      <span className="flex min-h-9 flex-1 basis-48 items-center gap-2.5 text-sm">
        <Dot mark={PART_MARK[part.state]} />
        <span className="flex-1">{PART_NAME[part.name]}</span>
        <span className="text-muted-foreground">{PART_STATE[part.state]}</span>
      </span>
      {verbs.length === 0 ? null : (
        <span className="ml-auto flex">
          {verbs.map((verb) => (
            <Button
              key={verb}
              variant={verb === "start" ? "outline" : "ghost"}
              disabled={busy}
              aria-label={`${VERB[verb]} ${PART_NAME[part.name]}`}
              onClick={() => onAsk(verb, part.name)}
              className="h-11 px-3"
            >
              {VERB[verb]}
            </Button>
          ))}
        </span>
      )}
      {part.message === undefined ? null : (
        <p className="line-clamp-3 basis-full pl-5 text-xs break-words text-muted-foreground">
          {part.message}
        </p>
      )}
    </li>
  )
}

/** What runs on the Mac, with start, stop and restart for the two parts that can take it. */
function Parts({
  live,
  full,
  onAsked,
}: {
  live: Live<GateAdminStack>
  full: boolean
  onAsked: () => void
}) {
  const [busy, setBusy] = React.useState(false)
  const [problem, setProblem] = React.useState<string | null>(null)
  if (live.status !== "ready" || live.value.supervisor === "unavailable")
    return null
  const processes = inOrder(live.value.jobs.processes)
  if (processes.length === 0) return null

  async function ask(verb: StackVerb, name: StackProcess["name"]) {
    setBusy(true)
    setProblem(null)
    const outcome = await askPart(verb, name)
    setBusy(false)
    if (outcome.status === "failed") setProblem(outcome.message)
    onAsked()
  }

  const well = processes.every(({ state }) => state === "running")
  return (
    <Section
      // A part that stops opens the section by itself.
      key={String(well)}
      title={partsLine(processes)}
      mark={well ? "so" : processes.some(moving) ? "busy" : "stopped"}
      open={full || !well}
    >
      <ul aria-label="Parts" className="flex flex-col">
        {processes.map((part) => (
          <PartRow
            key={part.name}
            part={part}
            busy={busy || processes.some(moving)}
            onAsk={(verb, name) => void ask(verb, name)}
          />
        ))}
      </ul>
      {problem === null ? null : (
        <p role="alert" className="pt-1 text-sm text-destructive">
          {problem}
        </p>
      )}
    </Section>
  )
}

/** What the headline says about the problems found, or not found. */
function headline(
  setup: GateSetup,
  wrong: readonly SetupProblem[]
): { text: string; mark: Mark } {
  const [first] = wrong
  if (first !== undefined)
    return {
      text: count(wrong.length, "thing needs you", "things need you"),
      mark: LEVEL_MARK[first.level],
    }
  return setup.mac === "answering"
    ? { text: "Everything works", mark: "so" }
    : { text: "Only half of eido is answering", mark: "stopped" }
}

/** The doctor: what is wrong and its one next step, what eido fixed by itself, what runs. */
export default function HealthCard({ size }: ThingProps) {
  const setup = useLive(loadSetup, (now, tries) => {
    if (now.status === "failed")
      return now.why === "expired" ? null : gentle(tries)
    if (now.status !== "ready") return null
    const calm =
      now.missedSince === null &&
      now.value.mac === "answering" &&
      sortProblems(now.value).wrong.length === 0
    return calm ? null : gentle(tries)
  })
  const parts = useLive(loadParts, (now) =>
    now.status === "ready" &&
    now.value.supervisor === "available" &&
    now.value.jobs.processes.some(moving)
      ? 2_000
      : null
  )
  /** Pressed by the person; the reads the card makes by itself stay quiet. */
  const [looking, setLooking] = React.useState(false)
  const again = () => {
    setup.refresh()
    parts.refresh()
  }

  if (setup.live.status === "loading")
    return <CardLoading label="Checking eido…" />
  if (setup.live.status === "failed")
    return <CardFailed why={setup.live.why} onRetry={again} />
  const { value, at, missedSince } = setup.live
  const { wrong, notes } = sortProblems(value)
  const top = headline(value, wrong)
  return (
    <div className="@container flex flex-col gap-3">
      <div className="flex min-h-11 items-center justify-between gap-2">
        <div role="status" data-region="health">
          <Headline mark={top.mark}>{top.text}</Headline>
        </div>
        <Button
          variant="ghost"
          disabled={looking && setup.reading}
          onClick={() => {
            setLooking(true)
            again()
          }}
          className="-mr-2 h-auto min-h-11 flex-col gap-0 px-3 py-1"
        >
          {looking && setup.reading ? "Looking…" : "Look again"}
          <span className="text-xs font-normal text-muted-foreground">
            Looked at {formatTime(new Date(at).toISOString())}
          </span>
        </Button>
      </div>
      {value.mac === "answering" ? null : (
        <div className="flex flex-col gap-2">
          <p className="text-sm">
            The part that keeps eido running is not answering on the Mac, so
            some checks are missing here.
          </p>
          <CheckInTerminal />
        </div>
      )}
      <Problems problems={wrong} label="Needs you" onAsked={again} />
      <Problems problems={notes} label="Worth knowing" onAsked={again} />
      <div className="flex flex-col">
        {value.repaired.length === 0 ? null : (
          <Section title="Fixed by itself" mark="so" open={size === "full"}>
            <ul className="flex flex-col gap-2">
              {value.repaired.map(({ says, at }) => (
                <li key={`${at} ${says}`} className="flex flex-col text-sm">
                  {says}
                  <time dateTime={at} className="text-xs text-muted-foreground">
                    {formatDateTime(at)}
                  </time>
                </li>
              ))}
            </ul>
          </Section>
        )}
        <Parts live={parts.live} full={size === "full"} onAsked={again} />
      </div>
      <NotHeard since={missedSince} />
    </div>
  )
}
